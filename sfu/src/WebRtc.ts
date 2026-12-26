/*
 * @raylay-io/sfu — WebRtc
 * Изолированная обёртка над werift для server-side WebRTC.
 * Все зависимости от werift — только в этом файле.
 */

import type { MediaProducer, PeerConnectionTransport } from './types.js'
import { FullIntraRequest, isFullIntraRequest } from './Rtcp.js'
import {
  GenericNack,
  MediaStreamTrack,
  PictureLossIndication,
  RtcpPayloadSpecificFeedback,
  RtcpTransportLayerFeedback,
} from 'werift'
import type { RTCIceServer, RTCRtpSender, RtcpPacket } from 'werift'

/** Общий token-bucket для ограничения RTP-egress комнаты. */
export class EgressBitrateLimiter {
  private _tokens = 0
  private _lastUpdatedAt = Date.now()

  constructor(private readonly _bitrateBps: number) {}

  allow(packetBytes: number): boolean {
    const now = Date.now()
    const bytesPerSecond = this._bitrateBps / 8
    const capacity = Math.max(packetBytes, bytesPerSecond / 10)
    this._tokens = Math.min(
      capacity,
      this._tokens + ((now - this._lastUpdatedAt) / 1_000) * bytesPerSecond,
    )
    this._lastUpdatedAt = now

    if (this._tokens < packetBytes) {
      return false
    }
    this._tokens -= packetBytes

    return true
  }
}

/** Минимальный token-bucket pacer, применяющий REMB от конкретного receiver-а. */
class RembPacer {
  private _tokens = 0
  private _lastUpdatedAt = Date.now()

  allow(packetBytes: number, bitrateBps: bigint): boolean {
    if (bitrateBps <= 0n) {
      return true
    }

    const now = Date.now()
    const bytesPerSecond = Number(bitrateBps) / 8
    // Короткий burst не даёт накопить секунды media после паузы.
    const capacity = Math.max(packetBytes, bytesPerSecond / 10)
    this._tokens = Math.min(
      capacity,
      this._tokens + ((now - this._lastUpdatedAt) / 1_000) * bytesPerSecond,
    )
    this._lastUpdatedAt = now

    if (this._tokens < packetBytes) {
      return false
    }
    this._tokens -= packetBytes

    return true
  }
}

/**
 * Создать server-side RTCPeerConnection для SFU.
 */
export async function createServerPeerConnection(
  iceServers: RTCIceServer[],
  onTrack?: (producer: MediaProducer, track: MediaStreamTrack) => void,
  iceAdditionalHostAddresses?: string[],
  onIceCandidate?: (candidate: string) => void,
): Promise<PeerConnectionTransport> {
  const { RTCPeerConnection } = await import('werift')

  const pc = new RTCPeerConnection({ iceServers, iceAdditionalHostAddresses })

  const transport: PeerConnectionTransport = {
    peerConnection: pc,
    iceState: 'new',
    dtlsState: 'new',
  }

  // Trickle ICE: отдаём серверные candidates signalling-слою, чтобы клиент
  // добавил их до завершения сбора. Без этого browser ждёт полный ICE.
  if (onIceCandidate) {
    pc.onIceCandidate.subscribe((candidate) => {
      const value = candidate?.candidate
      if (value) {
        onIceCandidate(value)
      }
    })
  }

  // Проброс медиа-треков
  if (onTrack) {
    pc.ontrack = (event) => {
      const trackId = event.track.id ?? `track_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      const producer: MediaProducer = {
        id: trackId,
        peerId: '',
        kind: (event.track.kind ?? 'video') === 'audio' ? 'audio' : 'video',
        trackId,
        sourceTrack: event.track,
        sendRtcp: async (packets: RtcpPacket[]) => {
          await event.receiver.dtlsTransport.sendRtcp(packets)
        },
      }
      // При переполнении лимита не сохраняем source track в router: он не
      // становится producer-ом и не получает RTP-forwarding state.
      onTrack(producer, event.track)
    }
  }

  return transport
}

const transportCleanups = new WeakMap<PeerConnectionTransport, Array<() => void>>()

function registerTransportCleanup(transport: PeerConnectionTransport, fn: () => void): void {
  const list = transportCleanups.get(transport)
  if (list) {
    list.push(fn)
  } else {
    transportCleanups.set(transport, [fn])
  }
}

function unsubHandle(sub: unknown): () => void {
  return () => {
    const h = sub as { unSubscribe?: () => void; unsubscribe?: () => void } | undefined

    try {
      h?.unSubscribe?.()
      h?.unsubscribe?.()
    } catch {
      // already unsubscribed
    }
  }
}

/**
 * Подключить входящий RTP-трек producer к sender-у subscriber transport.
 * Werift переписывает SSRC, sequence number и timestamp на стороне sender-а;
 * payload media при этом не декодируется и не перекодируется.
 */
export function attachProducerTrack(
  transport: PeerConnectionTransport,
  producer: MediaProducer,
  egressLimiter?: EgressBitrateLimiter,
): void {
  if (!producer.sourceTrack) {
    throw new Error(`Producer ${producer.id} has no source RTP track`)
  }

  const pc = transport.peerConnection as {
    addTrack: (track: MediaStreamTrack) => RTCRtpSender;
  }
  const sourceTrack = producer.sourceTrack as MediaStreamTrack
  const forwardingTrack = new MediaStreamTrack({ kind: sourceTrack.kind })
  const upstreamByDownstreamSequence = new Map<number, number>()
  const forwardedNacks = new Map<number, number>()
  const sender = pc.addTrack(forwardingTrack)
  const pacer = new RembPacer()

  const rtpSub = sourceTrack.onReceiveRtp.subscribe((packet) => {
    // werift обновляет receiverEstimatedMaxBitrate до вызова onRtcp.
    // Пока receiver не прислал REMB (=0), SFU не вводит искусственный лимит.
    if (!pacer.allow(packet.payload.length, sender.receiverEstimatedMaxBitrate)) {
      return
    }
    if (egressLimiter && !egressLimiter.allow(packet.payload.length)) {
      return
    }
    const upstreamSequence = packet.header.sequenceNumber
    // A retransmission resolves the request and permits a later genuine loss.
    forwardedNacks.delete(upstreamSequence)
    forwardingTrack.onReceiveRtp.execute(packet)
    // RTCRtpSender переписывает RTP-header синхронно до первого await в
    // sendRtp. Откладываем чтение на microtask, чтобы сохранить его
    // downstream sequence для обратного NACK.
    queueMicrotask(() => {
      upstreamByDownstreamSequence.set(packet.header.sequenceNumber, upstreamSequence)
      if (upstreamByDownstreamSequence.size > 128) {
        upstreamByDownstreamSequence.delete(upstreamByDownstreamSequence.keys().next().value!)
      }
    })
  })

  const upstreamMediaSsrc = () => sourceTrack.ssrc ?? sourceTrack.header?.ssrc ?? sender.ssrc

  const sendPayloadSpecificFeedback = (feedback: PictureLossIndication | FullIntraRequest): void => {
    if (!producer.sendRtcp) {
      return
    }
    void producer.sendRtcp([
      // werift не экспортирует свой FullIntraRequest type, хотя serializes
      // payload по общему contract (`count`, `length`, `serialize`).
      new RtcpPayloadSpecificFeedback({ feedback: feedback as never }),
    ]).catch(() => {})
  }

  const nackSub = sender.onGenericNack.subscribe((nack) => {
    const now = Date.now()
    const lost = nack.lost
      // При первом attached track werift сохраняет sequence; после смены
      // источника используем сохранённую таблицу переписывания.
      .map((downstreamSequence) => upstreamByDownstreamSequence.get(downstreamSequence) ?? downstreamSequence)
      // Browsers can emit the same NACK in adjacent RTCP compound packets before
      // the publisher has a chance to retransmit. Forward it once per short
      // recovery window; receiving that sequence clears the guard above.
      .filter((upstreamSequence) => {
        const previous = forwardedNacks.get(upstreamSequence)
        if (previous !== undefined && now - previous < 500) {
          return false
        }
        forwardedNacks.set(upstreamSequence, now)
        if (forwardedNacks.size > 128) {
          forwardedNacks.delete(forwardedNacks.keys().next().value!)
        }

        return true
      })

    if (!producer.sendRtcp || lost.length === 0) {
      return
    }

    const feedback = new GenericNack({
      senderSsrc: nack.senderSsrc,
      mediaSourceSsrc: sourceTrack.ssrc ?? sourceTrack.header?.ssrc ?? nack.mediaSourceSsrc,
      lost,
    })
    void producer.sendRtcp([
      new RtcpTransportLayerFeedback({ feedback }),
    ]).catch(() => {})
  })

  // PLI не содержит sequence numbers: upstream publisher должен запросить
  // новый keyframe для исходного SSRC. Werift декодирует PLI на sender-е и
  // выдаёт отдельное событие, поэтому не полагаемся на внутренние RTCP поля.
  const pliSub = sender.onPictureLossIndication.subscribe(() => {
    sendPayloadSpecificFeedback(new PictureLossIndication({
      senderSsrc: sender.ssrc,
      mediaSsrc: upstreamMediaSsrc(),
    }))
  })

  // FIR werift не поднимает отдельным событием, однако оставляет пакет в
  // onRtcp. Сохраняем FIR sequence number, заменяя SSRC на upstream track.
  const rtcpSub = sender.onRtcp.subscribe((packet) => {
    if (!(packet instanceof RtcpPayloadSpecificFeedback)
      || !isFullIntraRequest(packet.feedback)) {
      return
    }

    const mediaSsrc = upstreamMediaSsrc()
    sendPayloadSpecificFeedback(new FullIntraRequest({
      senderSsrc: sender.ssrc,
      mediaSsrc,
      fir: packet.feedback.fir.map(({ sequenceNumber }) => ({
        ssrc: mediaSsrc,
        sequenceNumber,
      })),
    }))
  })

  registerTransportCleanup(transport, unsubHandle(rtpSub))
  registerTransportCleanup(transport, unsubHandle(nackSub))
  registerTransportCleanup(transport, unsubHandle(pliSub))
  registerTransportCleanup(transport, unsubHandle(rtcpSub))
}

/**
 * Обработать входящий SDP offer от клиента.
 * Возвращает answer SDP.
 */
export async function handleOffer(
  transport: PeerConnectionTransport,
  offerSdp: string,
): Promise<string> {
  const pc = transport.peerConnection as {
    setRemoteDescription: (desc: { type: string; sdp: string }) => Promise<void>;
    createAnswer: () => Promise<{ sdp: string; type: string }>;
    setLocalDescription: (desc: { sdp: string; type: string }) => Promise<void>;
  }

  await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
  const answer = await pc.createAnswer()
  // Werift включает все исторические MID в BUNDLE и активирует отклонённые
  // m-lines при renegotiation. Chrome удаляет остановленный MID из offer group:
  // answer обязан сохранить m-line с port=0 и не расширять предложенный BUNDLE.
  const offerLines = offerSdp.split(/\r?\n/)
  const offeredBundle = offerLines.find(line => line.startsWith('a=group:BUNDLE'))
    ?.trim().split(/\s+/).slice(1) ?? []
  const rejectedMids = new Set<string>()
  let rejected = false

  for (const line of offerLines) {
    if (line.startsWith('m=')) {
      rejected = line.trim().split(/\s+/)[1] === '0'
    }
    if (rejected && line.startsWith('a=mid:')) {
      rejectedMids.add(line.slice(6).trim())
    }
  }

  const sections = answer.sdp.split(/(?=^m=)/m)
  const correctedSdp = sections.map((section, index) => {
    if (index === 0) {
      return section.replace(/^a=group:BUNDLE[^\r\n]*(?:\r?\n)?/gm,
        offeredBundle.length ? `a=group:BUNDLE ${offeredBundle.join(' ')}\r\n` : '')
    }
    const mid = section.match(/^a=mid:([^\r\n]+)/m)?.[1]?.trim()
    if (!mid || !rejectedMids.has(mid)) {
      return section
    }

    return section.replace(/^(m=\S+)\s+\d+/m, '$1 0')
      .replace(/^a=(sendrecv|sendonly|recvonly)(\r?)$/gm, 'a=inactive$2')
  }).join('')
  await pc.setLocalDescription({ sdp: correctedSdp, type: answer.type })

  return correctedSdp
}

/**
 * Добавить ICE-кандидат к peer connection.
 */
export async function addIceCandidate(
  transport: PeerConnectionTransport,
  candidate: string,
): Promise<void> {
  const { RTCIceCandidate } = await import('werift')

  const pc = transport.peerConnection as {
    addIceCandidate: (candidate: { candidate: string }) => Promise<void>;
  }

  try {
    await pc.addIceCandidate(new RTCIceCandidate({ candidate }))
  } catch {
    // ignore invalid candidates
  }
}

/**
 * Закрыть peer connection.
 */
export function closeTransport(transport: PeerConnectionTransport): void {
  const cleanups = transportCleanups.get(transport)
  if (cleanups) {
    transportCleanups.delete(transport)

    for (const fn of cleanups) {
      fn()
    }
  }
  const pc = transport.peerConnection as { close: () => void }

  try {
    pc.close()
  } catch {
    // already closed
  }
}
