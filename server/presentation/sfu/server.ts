/*
 * SFU WebSocket server
 *
 * Отдельный WS endpoint для SFU-сигнализации.
 * Слушает порт из конфига (SFU_PORT), принимает sfu:* сообщения.
 * Не зависит от основного Raylay WS.
 */

import WebSocket, { WebSocketServer } from 'ws'
import { config } from '@/config'
import { SfuBridge } from './bridge'
import type { IRoomRepository } from '@/domain/interfaces/RoomRepository'
import createLogger from '@/utils/logger'
import crypto from 'crypto'

const logger = createLogger()

interface SfuConnection {
  ws: WebSocket;
  peerId: string;
  roomId: string;
  role: 'host' | 'cohost' | 'client' | 'viewer';
}

function sfuConnKey(roomId: string, peerId: string): string {
  return `${roomId}:${peerId}`
}

interface SfuWsServerOptions {
  port?: number;
  host?: string;
}

export class SfuWsServer {
  private _wss: WebSocketServer | null = null
  private _bridge: SfuBridge
  private _connections = new Map<string, SfuConnection>() // `${roomId}:${peerId}` → conn
  private _repo: IRoomRepository
  private _port: number
  private _host: string

  constructor(bridge: SfuBridge, repo: IRoomRepository, options: SfuWsServerOptions = {}) {
    this._bridge = bridge
    this._repo = repo
    this._port = options.port ?? config.sfu.port
    this._host = options.host ?? config.ws.host
  }

  start(): void {
    if (this._wss) {
      return
    }
    if (!config.sfu.enabled || !this._port) {
      return
    }

    // Мост отправляет серверно-инициированные сообщения (roster, треки,
    // trickle ICE) через этот sink поверх уже открытых соединений.
    this._bridge.setSink({
      toPeer: (roomIdTarget, peerIdTarget, message) => {
        const connection = this._connections.get(sfuConnKey(roomIdTarget, peerIdTarget))
        if (connection && connection.ws.readyState === WebSocket.OPEN) {
          try {
            connection.ws.send(JSON.stringify(message))
          } catch { /* dead socket */ }
        }
      },
      broadcast: (roomIdTarget, message, exceptPeerId) => {
        for (const connection of this._connections.values()) {
          if (connection.roomId !== roomIdTarget || connection.peerId === exceptPeerId) {
            continue
          }
          if (connection.ws.readyState !== WebSocket.OPEN) {
            continue
          }

          try {
            connection.ws.send(JSON.stringify(message))
          } catch { /* dead socket */ }
        }
      },
    })

    this._wss = new WebSocketServer({
      port: this._port,
      host: this._host,
      maxPayload: config.ws.maxMessageSize,
    })

    this._wss.on('connection', (ws) => {
      let peerId: string | null = null
      let roomId: string | null = null
      let msgCount = 0
      let windowStart = Date.now()
      const authTimer = setTimeout(() => {
        if (!peerId || !roomId) {
          try {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Auth timeout' }))
          } catch { /* ignore */ }

          ws.close()
        }
      }, config.ws.authTimeoutMs)

      ws.on('message', (raw: WebSocket.Data) => {
        const now = Date.now()
        if (now - windowStart >= 1000) {
          windowStart = now
          msgCount = 0
        }
        msgCount += 1
        if (msgCount > Math.max(20, config.rateLimit.messagesPerSecond)) {
          try {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Rate limited' }))
          } catch { /* ignore */ }

          return
        }

        let msg: Record<string, unknown>

        try {
          msg = JSON.parse(raw.toString())
        } catch {
          ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Invalid JSON' }))

          return
        }

        const msgType = msg.type as string

        // sfu:join — первый запрос, устанавливаем roomId/peerId
        if (msgType === 'sfu:join') {
          if (peerId && roomId) {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Already joined' }))

            return
          }
          const token = typeof msg.token === 'string' ? msg.token : undefined
          const hostRoom = token ? this._repo.findByHostToken(token) : null
          const matchedRoom = hostRoom ?? (token ? this._repo.findByAccessToken(token) : null)
          const requestedRoomId = typeof msg.roomId === 'string' ? msg.roomId : undefined
          const nextRoomId = matchedRoom?.id ?? requestedRoomId ?? null
          const nextPeerId = (typeof msg.peerId === 'string' && msg.peerId.trim()) ? msg.peerId.trim() : crypto.randomUUID()

          if (!matchedRoom || !nextRoomId || !nextPeerId) {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Invalid SFU token or room' }))
            ws.close()

            return
          }
          if (requestedRoomId && matchedRoom.id !== requestedRoomId) {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'SFU room/token mismatch' }))
            ws.close()

            return
          }
          const key = sfuConnKey(nextRoomId, nextPeerId)
          const existingConn = this._connections.get(key)
          if (
            existingConn &&
            existingConn.ws !== ws &&
            (existingConn.ws.readyState === WebSocket.OPEN || existingConn.ws.readyState === WebSocket.CONNECTING)
          ) {
            ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Peer ID already connected' }))
            ws.close()

            return
          }
          roomId = nextRoomId
          peerId = nextPeerId
          const role = hostRoom ? 'host' : (matchedRoom.peers.get(peerId)?.role ?? 'client')
          clearTimeout(authTimer)
          this._connections.set(key, { ws, peerId, roomId, role })

          // Через bridge: создаёт комнату, регистрирует peer в roster и
          // возвращает sfu:ready со списком участников и их треков.
          this._bridge.handleMessage(
            roomId,
            peerId,
            msg as import('./bridge').SfuSignalingMessage,
            (response: Record<string, unknown>) => {
              try {
                ws.send(JSON.stringify(response))
              } catch { /* ignore */ }
            },
          ).catch((err) => {
            logger.error('sfu_bridge_error', { error: String(err), roomId, peerId })
          })
          logger.info('sfu_peer_connected', { roomId, peerId, role })

          return
        }

        // Остальные sfu:* — через bridge (требуется roomId и peerId)
        if (!roomId || !peerId) {
          ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Send sfu:join first' }))

          return
        }

        const currentConn = this._connections.get(sfuConnKey(roomId, peerId))
        if (currentConn?.role === 'viewer' && (msgType === 'sfu:publish' || msgType === 'sfu:message')) {
          ws.send(JSON.stringify({ type: 'sfu:error', reason: 'Viewer role is read-only' }))

          return
        }

        if (msgType === 'sfu:message') {
          for (const connection of this._connections.values()) {
            if (connection.roomId !== roomId || connection.peerId === peerId) {
              continue
            }

            try {
              connection.ws.send(JSON.stringify({
                type: 'sfu:message',
                from: peerId,
                payload: msg.payload,
              }))
            } catch {
              // ignore dead peers; normal cleanup happens on close
            }
          }

          return
        }

        this._bridge.handleMessage(
          roomId,
          peerId,
          msg as import('./bridge').SfuSignalingMessage,
          (response: Record<string, unknown>) => {
            try {
              ws.send(JSON.stringify(response))
            } catch { /* ignore */ }
          },
        ).catch((err) => {
          logger.error('sfu_bridge_error', { error: String(err), roomId, peerId })
        })
      })

      ws.on('close', () => {
        clearTimeout(authTimer)
        if (peerId && roomId) {
          const key = sfuConnKey(roomId, peerId)
          const current = this._connections.get(key)
          if (!current || current.ws === ws) {
            this._bridge.removePeer(roomId, peerId)
            this._connections.delete(key)
            logger.info('sfu_peer_disconnected', { roomId, peerId })

            // Если комната пуста — закрываем через bridge, чтобы очистить _subscribedRooms
            const server = this._bridge.server
            const room = server.getRoom(roomId)
            if (room && room.peerCount === 0) {
              this._bridge.closeRoom(roomId)
              logger.info('sfu_room_closed', { roomId, reason: 'last_peer_left' })
            }
          }
        }
      })

      ws.on('error', () => {
        // onclose will fire
      })
    })

    logger.info('sfu_listening', {
      hostname: this._host,
      port: this._port,
    })
  }

  /** Принудительно закрыть SFU-соединение участника (например, при HTTP kick). */
  kickPeer(roomId: string, peerId: string): boolean {
    const key = sfuConnKey(roomId, peerId)
    const conn = this._connections.get(key)
    if (!conn) {
      return false
    }
    this._bridge.removePeer(roomId, peerId)
    this._connections.delete(key)

    try {
      conn.ws.send(JSON.stringify({ type: 'sfu:error', reason: 'kicked' }))
    } catch { /* ignore */ }

    try {
      conn.ws.close(4003, 'kicked')
    } catch { /* ignore */ }

    return true
  }

  /** Обновить роль активного SFU-подключения при смене роли в комнате. */
  updatePeerRole(roomId: string, peerId: string, role: 'host' | 'cohost' | 'client' | 'viewer'): void {
    const conn = this._connections.get(sfuConnKey(roomId, peerId))
    if (conn) {
      conn.role = role
    }
  }

  /** Закрыть все SFU-соединения комнаты при её удалении. */
  closeRoom(roomId: string): void {
    for (const [key, conn] of this._connections) {
      if (conn.roomId !== roomId) {
        continue
      }
      this._connections.delete(key)

      try {
        conn.ws.close(4004, 'room_closed')
      } catch { /* ignore */ }
    }

    this._bridge.closeRoom(roomId)
  }

  stop(): void {
    this._wss?.close()
    this._wss = null
    this._connections.clear()
  }

  get connectionCount(): number {
    return this._connections.size
  }

  get port(): number {
    return this._port
  }
}
