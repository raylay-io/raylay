import { describe, expect, test } from 'bun:test'
import { Event, MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket } from 'werift'
import { attachProducerTrack, closeTransport, createServerPeerConnection, handleOffer } from '../WebRtc'
import type { MediaProducer, PeerConnectionTransport } from '../types'

describe('SFU WebRTC regression', () => {
  test('attachProducerTrack clones RTP packets per subscriber and preserves keyframe bursts', () => {
    const sourceTrack = new MediaStreamTrack({ kind: 'video' })
    const producer: MediaProducer = {
      id: 'prod-video',
      peerId: 'publisher',
      kind: 'video',
      trackId: 'prod-video',
      sourceTrack,
    }

    const createFakeSubscriber = (mutateHeader: boolean) => {
      const received: Array<{ ssrc: number; seq: number; pt: number; bytes: number }> = []
      const transport: PeerConnectionTransport = {
        peerConnection: {
          addTrack(forwardingTrack: MediaStreamTrack) {
            forwardingTrack.onReceiveRtp.subscribe((packet) => {
              received.push({
                ssrc: packet.header.ssrc,
                seq: packet.header.sequenceNumber,
                pt: packet.header.payloadType,
                bytes: packet.payload.length,
              })
              if (mutateHeader) {
                // Имитируем in-place перезапись RTP-заголовка первым RTCRtpSender в werift.
                packet.header.ssrc = 999999
                packet.header.sequenceNumber = 42
                packet.header.payloadType = 127
              }
            })

            return {
              ssrc: 1001,
              onGenericNack: new Event(),
              onPictureLossIndication: new Event(),
              onRtcp: new Event(),
            }
          },
          close() {},
        },
        iceState: 'connected',
        dtlsState: 'connected',
      }

      return { transport, received }
    }

    const subA = createFakeSubscriber(true)
    const subB = createFakeSubscriber(false)
    attachProducerTrack(subA.transport, producer)
    attachProducerTrack(subB.transport, producer)

    try {
      // Отправляем burst из 30 пакетов по 1200 байт (имитация ключевого кадра ~36 КБ).
      for (let i = 0; i < 30; i++) {
        const header = new RtpHeader({
          ssrc: 123456,
          sequenceNumber: 1000 + i,
          timestamp: 90000 + i * 3000,
          payloadType: 96,
        })
        const packet = new RtpPacket(header, Buffer.alloc(1200, i))
        sourceTrack.onReceiveRtp.execute(packet)
      }

      expect(subA.received).toHaveLength(30)
      expect(subB.received).toHaveLength(30)
      // Второй подписчик должен получить неиспорченные исходные заголовки всех 30 пакетов.
      expect(subB.received[0]).toEqual({ ssrc: 123456, seq: 1000, pt: 96, bytes: 1200 })
      expect(subB.received[29]).toEqual({ ssrc: 123456, seq: 1029, pt: 96, bytes: 1200 })
    } finally {
      closeTransport(subA.transport)
      closeTransport(subB.transport)
    }
  })

  test('handleOffer returns SDP answer without waiting for 5s ICE gathering', async () => {
    const clientPc = new RTCPeerConnection({ iceServers: [] })
    clientPc.addTransceiver('audio', { direction: 'sendonly' })
    clientPc.addTransceiver('video', { direction: 'sendonly' })
    const offer = await clientPc.createOffer()
    const serverTransport = await createServerPeerConnection([], undefined, undefined, () => {})

    try {
      const startedAt = Date.now()
      const answerSdp = await handleOffer(serverTransport, offer.sdp)
      const elapsedMs = Date.now() - startedAt

      expect(answerSdp).toContain('v=0')
      expect(elapsedMs).toBeLessThan(1000)
    } finally {
      closeTransport(serverTransport)
      await clientPc.close()
    }
  })
})
