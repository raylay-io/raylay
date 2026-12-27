/*
 * @raylay-io/client — TransportAdapter
 * Универсальный интерфейс для signalling-транспорта WebRTC.
 * Позволяет EdgeSession работать с любым транспортом (WS, Chat, QR, Email).
 */

import type { RaylayClient } from './client.js'

// ─── Типы ───────────────────────────────────────────────────────────────────

export interface SignalingMessage {
  type: typeof SIGNALING_TYPES[number];
  payload: unknown;
  from?: string;
  to?: string;
}

/** Полный перечень типов сигнальных сообщений транспорта. */
export const SIGNALING_TYPES = ['offer', 'answer', 'ice', 'reconnect', 'chat', 'join', 'leave', 'call', 'mode'] as const

/**
 * Проверить, что произвольные входящие данные — сигнальное сообщение Raylay.
 * Позволяет отдавать адаптеру весь трафик канала: чужое будет отброшено.
 */
export function isSignalingMessage(value: unknown): value is SignalingMessage {
  if (!value || typeof value !== 'object') {
    return false
  }
  const raw = value as Partial<SignalingMessage>
  if (typeof raw.type !== 'string') {
    return false
  }
  if (!(SIGNALING_TYPES as readonly string[]).includes(raw.type)) {
    return false
  }
  if (raw.from !== undefined && typeof raw.from !== 'string') {
    return false
  }
  if (raw.to !== undefined && typeof raw.to !== 'string') {
    return false
  }

  return true
}

export interface TransportAdapter {
  /** Подписаться на сигналы. Передайте false, если начальный список участников не нужен. */
  onMessage(handler: (msg: SignalingMessage) => void, replayPeers?: boolean): void;
  /** Снять одну подписку, сохранив общий канал и остальных слушателей. */
  offMessage?(handler: (msg: SignalingMessage) => void): void;
  /** Отправить signalling-сообщение */
  send(msg: SignalingMessage): void;
  /** Освободить ресурсы (опционально) */
  destroy?(): void;
}

interface WrappedTransportPayload {
  __raylayTransport: true;
  type: 'join' | 'call' | 'mode';
  payload: unknown;
}

function isWrappedTransportPayload(value: unknown): value is WrappedTransportPayload {
  if (!value || typeof value !== 'object') {
    return false
  }
  const raw = value as Partial<WrappedTransportPayload>

  return raw.__raylayTransport === true && (raw.type === 'join' || raw.type === 'call' || raw.type === 'mode')
}

// ─── WsAdapter — обёртка над RaylayClient ──────────────────────────────────

/**
 * Адаптер для использования RaylayClient как WebRTC signalling-транспорта.
 *
 * @example
 * ```ts
 * const client = new RaylayClient({ url, token });
 * const transport = new WsAdapter(client);
 * const call = new EdgeSession({ transport });
 * ```
 */
export class WsAdapter implements TransportAdapter {
  private _client: RaylayClient
  private _handlers = new Set<(msg: SignalingMessage) => void>()
  private _subscribed = false

  private _onSignaling: ((raw: Record<string, unknown>) => void) | null = null
  private _onRelay: ((raw: { from: string; target: string; payload: Record<string, unknown> }) => void) | null = null
  private _onBroadcast: ((raw: { from: string; payload: Record<string, unknown> }) => void) | null = null

  // В edge-комнатах relay недоступен, источником состава служат события сервера.
  private readonly _onPeerJoin = ({ peerId }: { peerId: string }): void => {
    this._emit({ type: 'join', from: peerId, payload: { peerId } })
  }

  // Выход подтверждает сервер. Не принимаем его из произвольного relay.
  private readonly _onPeerLeave = ({ peerId }: { peerId: string }): void => {
    this._emit({ type: 'leave', from: peerId, payload: { peerId } })
  }

  // После повторной авторизации сервер заново присылает состав. На другой
  // стороне старый WebRTC уже закрыт по peer:leave.
  private readonly _onReconnected = (): void => {
    for (const peer of this._client.peers.values()) {
      this._emit({ type: 'leave', from: peer.peerId, payload: { peerId: peer.peerId, reset: true } })
    }
  }

  constructor(client: RaylayClient) {
    this._client = client
  }

  onMessage(handler: (msg: SignalingMessage) => void, replayPeers = true): void {
    if (this._handlers.has(handler)) {
      return
    }
    this._handlers.add(handler)
    if (!this._subscribed) {
      this._subscribe()
    }

    if (!replayPeers) {
      return
    }

    // При повторном входе общий адаптер уже может обслуживать CallController.
    for (const peer of this._client.peers.values()) {
      handler({
        type: 'join',
        payload: { peerId: peer.peerId },
        from: peer.peerId,
      })
    }
  }

  offMessage(handler: (msg: SignalingMessage) => void): void {
    this._handlers.delete(handler)
    if (!this._handlers.size) {
      this._unsubscribe()
    }
  }

  private _subscribe(): void {
    this._subscribed = true

    // WebRTC signalling: offer/answer/ice/reconnect
    this._onSignaling = (raw) => {
      const type = raw.type as string
      if (!['offer', 'answer', 'ice', 'reconnect'].includes(type)) {
        return
      }
      if (!raw.from) {
        return
      }
      this._emit({
        type: type as 'offer' | 'answer' | 'ice' | 'reconnect',
        payload: raw.payload,
        from: raw.from as string,
        to: raw.to as string | undefined,
      })
    }
    this._client.on('signaling', this._onSignaling as ((data: unknown) => void))

    // Data messages: relay → transport
    this._onRelay = (raw) => {
      if (isWrappedTransportPayload(raw.payload)) {
        this._emit({ type: raw.payload.type, payload: raw.payload.payload, from: raw.from, to: raw.target })

        return
      }
      this._emit({ type: 'chat', payload: raw.payload, from: raw.from, to: raw.target })
    }
    this._client.on('relay', this._onRelay as ((data: unknown) => void))

    // Data messages: broadcast → transport
    this._onBroadcast = (raw) => {
      if (isWrappedTransportPayload(raw.payload)) {
        this._emit({ type: raw.payload.type, payload: raw.payload.payload, from: raw.from })

        return
      }
      this._emit({ type: 'chat', payload: raw.payload, from: raw.from })
    }
    this._client.on('broadcast', this._onBroadcast as ((data: unknown) => void))

    this._client.on('peer:join', this._onPeerJoin)
    this._client.on('peer:leave', this._onPeerLeave)
    this._client.on('reconnected', this._onReconnected)
  }

  send(msg: SignalingMessage): void {
    // Data messages: используем relay/broadcast
    if (msg.type === 'chat') {
      if (msg.to) {
        this._client.relay(msg.to, msg.payload as Record<string, unknown>)
      } else {
        this._client.broadcast(msg.payload as Record<string, unknown>)
      }

      return
    }

    if (msg.type === 'join' || msg.type === 'call') {
      if (msg.to) {
        this._client.relay(msg.to, {
          __raylayTransport: true,
          type: msg.type,
          payload: msg.payload,
        })
      } else if (msg.type === 'call') {
        this._client.broadcast({
          __raylayTransport: true,
          type: 'call',
          payload: msg.payload,
        })
      } else {
        // Edge-mode rooms reject server relay/broadcast, so join discovery relies on synthetic peer:join events.
      }

      return
    }

    if (msg.type === 'mode') {
      const wrapped = { __raylayTransport: true, type: 'mode' as const, payload: msg.payload }
      if (msg.to) {
        this._client.relay(msg.to, wrapped)
      } else {
        this._client.broadcast(wrapped)
      }

      return
    }

    if (!msg.to) {
      return
    }
    if (!['offer', 'answer', 'ice', 'reconnect'].includes(msg.type)) {
      return
    }
    this._client.signal(msg.type as 'offer' | 'answer' | 'ice' | 'reconnect', msg.to, msg.payload)
  }

  destroy(): void {
    this._handlers.clear()
    this._unsubscribe()
  }

  private _unsubscribe(): void {
    if (this._onSignaling) {
      this._client.off('signaling', this._onSignaling as ((data: unknown) => void))
      this._onSignaling = null
    }
    if (this._onRelay) {
      this._client.off('relay', this._onRelay as ((data: unknown) => void))
      this._onRelay = null
    }
    if (this._onBroadcast) {
      this._client.off('broadcast', this._onBroadcast as ((data: unknown) => void))
      this._onBroadcast = null
    }
    this._client.off('peer:join', this._onPeerJoin)
    this._client.off('peer:leave', this._onPeerLeave)
    this._client.off('reconnected', this._onReconnected)
    this._subscribed = false
  }

  private _emit(message: SignalingMessage): void {
    for (const handler of this._handlers) {
      handler(message)
    }
  }
}
