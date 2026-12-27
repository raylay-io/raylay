/*
 * Bridge: Raylay room → SfuRoom
 *
 * Связывает Raylay-комнаты с @raylay-io/sfu SfuRoom (включается через SFU_ENABLED).
 * Обрабатывает SFU-signalling сообщения через существующий WS-канал.
 */

import { SfuServer } from '@raylay-io/sfu'
import type { SfuRoom } from '@raylay-io/sfu'
import { config } from '@/config'
import createLogger from '@/utils/logger'
import { buildIceServers } from './ice'

const logger = createLogger()

// ─── Типы signalling-сообщений ──────────────────────────────────────────────

export interface SfuSignalingMessage {
  [key: string]: unknown;
  type: 'sfu:join' | 'sfu:publish' | 'sfu:subscribe' | 'sfu:unsubscribe'
    | 'sfu:ice' | 'sfu:message' | 'sfu:unpublish';
  roomId?: string;
  peerId?: string;
  token?: string;
  targetPeerId?: string;
  kind?: 'audio' | 'video';
  /** Треки для подписки; без списка — все треки target. */
  trackIds?: string[];
  /** Какому транспорту адресован ICE-кандидат. */
  transport?: 'publisher' | 'subscriber';
  /** Клиентский id negotiate-запроса; эхо в ответе для сопоставления. */
  requestId?: string;
  sdp?: string;
  candidate?: string;
  trackId?: string;
  payload?: unknown;
}

export interface SfuSignalingResponse {
  [key: string]: unknown;
  type: 'sfu:ready' | 'sfu:published' | 'sfu:subscribed' | 'sfu:peer-joined'
    | 'sfu:peer-left' | 'sfu:track-published' | 'sfu:track-unpublished'
    | 'sfu:ice' | 'sfu:message' | 'sfu:error';
  roomId?: string;
  peerId?: string;
  trackId?: string;
  targetPeerId?: string;
  kind?: 'audio' | 'video';
  transport?: 'publisher' | 'subscriber';
  candidate?: string;
  peers?: unknown[];
  sdp?: string;
  payload?: unknown;
  reason?: string;
}

/** Куда bridge отправляет серверно-инициированные сообщения. */
export interface SfuSignalSink {
  toPeer(roomId: string, peerId: string, message: Record<string, unknown>): void;
  broadcast(roomId: string, message: Record<string, unknown>, exceptPeerId?: string): void;
}

// ─── Bridge ──────────────────────────────────────────────────────────────────

/**
 * Мост между WebSocket-сервером Raylay и @raylay-io/sfu.
 * Создаёт/управляет SfuServer и маршрутизирует signalling.
 */
export class SfuBridge {
  private readonly _server: SfuServer
  private _sink: SfuSignalSink | null = null
  private readonly _subscribedRooms = new Set<string>()

  constructor() {
    this._server = new SfuServer({
      enabled: config.sfu.enabled,
      maxRooms: 100,
      maxPeersPerRoom: config.sfu.maxPeers,
      iceServers: buildIceServers(
        config.turn.urls,
        config.turn.sharedSecret,
        config.turn.credentialTtlSeconds,
        'sfu',
      ),
      codecs: config.sfu.codecs.split(',').map((codec) => {
        const isAudio = ['opus', 'red', 'ulaw'].includes(codec)

        return {
          kind: isAudio ? 'audio' as const : 'video' as const,
          mimeType: isAudio ? `audio/${codec}` : `video/${codec}`,
        }
      }),
    })
  }

  get server(): SfuServer {
    return this._server
  }

  get enabled(): boolean {
    return config.sfu.enabled
  }

  /** WS-сервер регистрирует здесь свой канал доставки до клиентов. */
  setSink(sink: SfuSignalSink): void {
    this._sink = sink
  }

  /**
   * Обработать входящее SFU-signalling сообщение от клиента.
   * Возвращает ответ для отправки обратно.
   */
  async handleMessage(
    roomId: string,
    peerId: string,
    msg: SfuSignalingMessage,
    sendResponse: (response: Record<string, unknown>) => void,
  ): Promise<void> {
    if (!this.enabled) {
      sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'SFU not enabled' })

      return
    }

    try {
      switch (msg.type) {
        case 'sfu:join': {
          const room = this._ensureRoom(roomId)
          room.join(peerId)

          sendResponse({
            type: 'sfu:ready',
            roomId,
            peerId,
            peers: room.listPeers(),
          })
          break
        }

        case 'sfu:publish': {
          const room = this._server.getRoom(roomId)
          if (!room) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Room not found' })

            return
          }

          if (!msg.sdp) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Missing SDP' })

            return
          }

          const startedAt = Date.now()
          const answerSdp = await room.addPublisher(peerId, msg.sdp, {
            iceServers: this._iceServers(),
            onIceCandidate: (candidate) => {
              this._sink?.toPeer(roomId, peerId, {
                type: 'sfu:ice',
                transport: 'publisher',
                candidate,
              })
            },
          })
          const tracks = (() => {
            const peer = room.peers.get(peerId)
            const pc = peer?.transport?.peerConnection as {
              getTransceivers(): Array<{ mid?: string; receiver: { track?: { id?: string } } }>;
            } | undefined

            return (pc?.getTransceivers() ?? []).flatMap(transceiver => {
              const trackId = transceiver.receiver.track?.id

              return transceiver.mid != null && trackId && peer?.producers.has(trackId)
                ? [{ mid: transceiver.mid, trackId }]
                : []
            })
          })()
          logger.info('sfu_publish_done', {
            roomId,
            peerId,
            dtMs: Date.now() - startedAt,
            tracksCount: tracks.length,
          })
          sendResponse({
            type: 'sfu:published',
            requestId: msg.requestId,
            sdp: answerSdp,
            // Werift может выдать иной track id; MID одинаков на обеих сторонах SDP.
            tracks,
          })
          break
        }

        case 'sfu:subscribe': {
          const room = this._server.getRoom(roomId)
          if (!room) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Room not found' })

            return
          }

          if (!msg.targetPeerId) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Missing targetPeerId' })

            return
          }

          if (!msg.sdp) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Missing SDP for subscriber' })

            return
          }

          const targetPeerId = msg.targetPeerId
          const startedAt = Date.now()
          const result = await room.addSubscriber(peerId, targetPeerId, msg.sdp, {
            trackIds: msg.trackIds,
            iceServers: this._iceServers(),
            onIceCandidate: (candidate) => {
              this._sink?.toPeer(roomId, peerId, {
                type: 'sfu:ice',
                transport: 'subscriber',
                targetPeerId,
                candidate,
              })
            },
          })
          logger.info('sfu_subscribe_done', {
            roomId,
            peerId,
            targetPeerId,
            dtMs: Date.now() - startedAt,
            producersCount: result.producers.length,
            kinds: result.producers.map(p => p.kind),
          })
          sendResponse({
            type: 'sfu:subscribed',
            targetPeerId,
            requestId: msg.requestId,
            sdp: result.answerSdp,
            peers: result.producers.map((producer) => ({
              peerId: producer.peerId,
              trackId: producer.id,
              kind: producer.kind,
            })),
          })
          break
        }

        case 'sfu:unsubscribe': {
          const room = this._server.getRoom(roomId)
          if (!room || !msg.targetPeerId) {
            return
          }
          room.removeSubscriber(peerId, msg.targetPeerId)
          break
        }

        case 'sfu:ice': {
          const room = this._server.getRoom(roomId)
          if (!room || !msg.candidate) {
            return
          }

          await room.addIceCandidate(
            peerId,
            msg.candidate,
            msg.transport === 'subscriber' ? msg.targetPeerId : undefined,
          )
          break
        }

        case 'sfu:message': {
          sendResponse({
            type: 'sfu:message',
            payload: msg.payload,
          })
          break
        }

        case 'sfu:unpublish': {
          const room = this._server.getRoom(roomId)
          if (!room) {
            return
          }

          if (!msg.trackId) {
            sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: 'Missing trackId' })

            return
          }

          room.unpublishProducer(peerId, msg.trackId)
          break
        }

        default:
          sendResponse({ type: 'sfu:error', requestId: msg.requestId, targetPeerId: msg.targetPeerId, reason: `Unknown message type: ${(msg as unknown as Record<string, unknown>).type}` })
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      logger.warn('sfu_message_error', { roomId, peerId, type: msg.type, targetPeerId: msg.targetPeerId, reason })
      sendResponse({
        type: 'sfu:error',
        requestId: msg.requestId,
        targetPeerId: msg.targetPeerId,
        reason,
      })
    }
  }

  /**
   * Удалить peer из всех SFU-комнат (при disconnect).
   */
  removePeer(roomId: string, peerId: string): void {
    const room = this._server.getRoom(roomId)
    if (room) {
      room.removePeer(peerId)
    }
  }

  /**
   * Закрыть SFU-комнату при удалении Raylay-комнаты.
   */
  closeRoom(roomId: string): void {
    this._subscribedRooms.delete(roomId)
    this._server.closeRoom(roomId)
  }

  /**
   * Остановить bridge.
   */
  destroy(): void {
    this._subscribedRooms.clear()
    this._server.close()
  }

  // ── Private ──────────────────────────────────────────────────────────────

  /** Свежие ICE-серверы: TURN credentials живут ограниченное время. */
  private _iceServers(): ReturnType<typeof buildIceServers> {
    return buildIceServers(
      config.turn.urls,
      config.turn.sharedSecret,
      config.turn.credentialTtlSeconds,
      'sfu',
    )
  }

  /** Получить/создать комнату и один раз подписаться на её события. */
  private _ensureRoom(roomId: string): SfuRoom {
    const room = this._server.getOrCreateRoom(roomId, {
      maxPeers: config.sfu.maxPeers,
      iceAdditionalHostAddresses: config.sfu.iceAdditionalHostAddresses,
    })

    if (!this._subscribedRooms.has(roomId)) {
      this._subscribedRooms.add(roomId)
      room.on('peerjoined', ({ peerId }) => {
        this._sink?.broadcast(roomId, { type: 'sfu:peer-joined', peerId }, peerId)
      })
      room.on('peerleft', ({ peerId }) => {
        this._sink?.broadcast(roomId, { type: 'sfu:peer-left', peerId }, peerId)
      })
      room.on('trackpublished', ({ peerId, trackId, kind }) => {
        logger.info('sfu_track_published', { roomId, peerId, trackId, kind })
        this._sink?.broadcast(roomId, {
          type: 'sfu:track-published',
          peerId,
          trackId,
          kind,
        }, peerId)
      })
      room.on('trackunpublished', ({ peerId, trackId }) => {
        logger.info('sfu_track_unpublished', { roomId, peerId, trackId })
        this._sink?.broadcast(roomId, {
          type: 'sfu:track-unpublished',
          peerId,
          trackId,
        }, peerId)
      })
    }

    return room
  }
}
