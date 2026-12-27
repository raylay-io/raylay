/*
 * @raylay-io/client — RaylayClient
 * Full-featured WebSocket client with auto-reconnect, message buffering,
 * exponential backoff, and typed events.
 */

import { TypedEmitter } from './emitter.js'
import type {
  RaylayClientOptions,
  RaylayEventMap,
  ConnectionState,
  PeerRole,
  PeerInfo,
  ServerMessage,
  ClientMessage,
  ClockSyncState,
  PongMessage,
} from './types.js'

const DEFAULT_OPTIONS = {
  autoReconnect: true,
  maxReconnectAttempts: Infinity,
  reconnectBaseDelay: 500,
  reconnectMaxDelay: 30_000,
  bufferWhileDisconnected: true,
  maxBufferSize: 100,
  connectTimeout: 10_000,
} as const

/**
 * Raylay WebSocket client.
 *
 * Framework-agnostic — works with React, Vue, Svelte, Vanilla JS, and any other
 * JavaScript environment that supports WebSocket.
 *
 * @example
 * ```ts
 * // Works in any framework
 * const client = new RaylayClient({
 *   url: 'ws://localhost:3802',
 *   token: 'your-access-or-host-token',
 * });
 *
 * client.on('connected', ({ peerId, role, roomId }) => {
 *   console.log(`Connected as ${role} (${peerId}) in room ${roomId}`);
 * });
 *
 * client.connect();
 * ```
 */
export class RaylayClient extends TypedEmitter<RaylayEventMap> {
  // ── Options ────────────────────────────────────────────────────────────────
  private readonly opts: Required<RaylayClientOptions>

  // ── State ──────────────────────────────────────────────────────────────────
  private _state: ConnectionState = 'disconnected'
  private _ws: WebSocket | null = null

  /** Populated after authentication */
  private _peerId: string | null = null
  private _roomId: string | null = null
  private _role: PeerRole | null = null

  /** Outbound message buffer (when disconnected) */
  private _buffer: ClientMessage[] = []
  /** Reconnect bookkeeping */
  private _reconnectAttempt = 0
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private _connectTimer: ReturnType<typeof setTimeout> | null = null
  /** Track intentional close */
  private _intentionalClose = false
  /** Set when the server rejects auth before we ever reach 'authenticated' — retrying would just fail again */
  private _fatalAuthError: string | null = null
  private _pingSeq = 0

  // ── Known peers ────────────────────────────────────────────────────────────
  private _peers = new Map<string, PeerInfo>()
  private _roomState: Record<string, unknown> = {}
  private _clockSync: ClockSyncState = {
    offsetMs: 0,
    rttMs: Number.POSITIVE_INFINITY,
    sampleCount: 0,
    syncedAt: null,
  }
  private _pendingPings = new Map<string, {
    sentAt: number;
    timeout: ReturnType<typeof setTimeout>;
    resolve: (msg: PongMessage) => void;
    reject: (error: Error) => void;
  }>()

  constructor(options: RaylayClientOptions) {
    super()
    this.opts = { ...DEFAULT_OPTIONS, ...options } as Required<RaylayClientOptions>

    // WSS warning for non-localhost connections
    if (this.opts.url.startsWith('ws://') && !this.opts.url.includes('localhost') && !this.opts.url.includes('127.0.0.1')) {
      console.warn('[RaylayClient] Using ws:// in production is insecure. Use wss:// for encrypted connections.')
    }
  }

  // ── Public getters ─────────────────────────────────────────────────────────

  get state(): ConnectionState {
    return this._state
  }
  get peerId(): string | null {
    return this._peerId
  }
  get roomId(): string | null {
    return this._roomId
  }
  get role(): PeerRole | null {
    return this._role
  }
  get peers(): ReadonlyMap<string, PeerInfo> {
    return this._peers
  }
  get roomState(): Readonly<Record<string, unknown>> {
    return this._roomState
  }
  get bufferedCount(): number {
    return this._buffer.length
  }
  get clockSync(): Readonly<ClockSyncState> {
    return { ...this._clockSync }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * Open WebSocket and authenticate.
   * Safe to call multiple times — will no-op if already connecting/connected.
   */
  connect(): void {
    if (this._state === 'connecting' || this._state === 'connected' || this._state === 'authenticated') {
      return // already active
    }
    this._intentionalClose = false
    this._openSocket()
  }

  /**
   * Gracefully disconnect. Will NOT auto-reconnect.
   */
  disconnect(): void {
    this._intentionalClose = true
    this._clearTimers()
    this._reconnectAttempt = 0
    if (this._ws) {
      try {
        this._ws.close(1000, 'client_disconnect')
      } catch { /* ignore */ }
    }
    this._setState('disconnected')
  }

  /**
   * Destroy the client — removes all listeners and closes connection.
   */
  destroy(): void {
    this.disconnect()
    this._buffer = []
    this._peers.clear()
    this._clearPendingPings('client_destroyed')
    this.removeAllListeners()
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /**
   * Send a direct message to a specific peer.
   */
  send(to: string, payload: Record<string, unknown>): void {
    this._sendOrBuffer({ type: 'message', to, payload })
  }

  /**
   * Relay a message to one, all, or host peer(s).
   */
  relay(target: string, payload: Record<string, unknown>, reliable?: boolean): void {
    this._sendOrBuffer({ type: 'relay', target, payload, reliable })
  }

  /**
   * Broadcast payload to all peers (host only).
   */
  broadcast(payload: Record<string, unknown>): void {
    this._sendOrBuffer({ type: 'broadcast', payload })
  }

  /**
   * Set room state (host only). Sends to server and broadcasts to all peers.
   */
  setRoomState(state: Record<string, unknown>): void {
    this._sendOrBuffer({ type: 'set-room-state', state })
  }

  /**
   * Send a WebRTC signaling message (offer/answer/ice/reconnect).
   */
  signal(type: 'offer' | 'answer' | 'ice' | 'reconnect', to: string, payload?: unknown): void {
    this._sendOrBuffer({ type, to, payload })
  }

  /**
   * Request the list of connected peers.
   */
  getPeers(): void {
    this._sendOrBuffer({ type: 'get-peers' })
  }

  /**
   * Measure latency to the server.
   */
  ping(): void {
    this._sendOrBuffer({ type: 'ping', timestamp: Date.now() })
  }

  /**
   * Returns the best known estimate of current server time in ms.
   */
  getSyncedTime(now = Date.now()): number {
    return now + this._clockSync.offsetMs
  }

  /**
   * Samples server time via ping/pong and estimates local clock offset.
   */
  async syncClock(options?: {
    samples?: number;
    sampleIntervalMs?: number;
    timeoutMs?: number;
  }): Promise<ClockSyncState> {
    if (this._state !== 'authenticated') {
      throw new Error('clock_sync_requires_authenticated_connection')
    }

    const samples = Math.max(1, options?.samples ?? 5)
    const sampleIntervalMs = Math.max(0, options?.sampleIntervalMs ?? 150)
    const timeoutMs = Math.max(100, options?.timeoutMs ?? 2_000)
    const measurements: Array<{ offsetMs: number; rttMs: number }> = []

    for (let index = 0; index < samples; index++) {
      measurements.push(await this._sampleClock(timeoutMs))
      if (index < samples - 1 && sampleIntervalMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, sampleIntervalMs))
      }
    }

    const best = [...measurements]
      .sort((left, right) => left.rttMs - right.rttMs)
      .slice(0, Math.min(3, measurements.length))

    const offsetMs = Math.round(best.reduce((sum, sample) => sum + sample.offsetMs, 0) / best.length)
    const rttMs = Math.round(best.reduce((sum, sample) => sum + sample.rttMs, 0) / best.length)

    this._clockSync = {
      offsetMs,
      rttMs,
      sampleCount: measurements.length,
      syncedAt: Date.now(),
    }
    this.emit('clock:sync', this.clockSync)

    return this.clockSync
  }

  // ── Private: Socket lifecycle ──────────────────────────────────────────────

  private _openSocket(): void {
    this._setState('connecting')
    const ws = new WebSocket(this.opts.url)
    this._ws = ws

    // Connection timeout
    this._connectTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        ws.close()
      }
    }, this.opts.connectTimeout)

    ws.onopen = () => {
      if (this._ws !== ws) {
        return
      }
      this._clearConnectTimer()
      this._setState('connected')
      // Send auth immediately
      const reconnectPeerId = this._peerId ?? this.opts.peerId
      const authMsg: ClientMessage = {
        type: 'auth',
        token: this.opts.token,
        ...(reconnectPeerId ? { peerId: reconnectPeerId } : {}),
        ...(this.opts.hidden ? { hidden: true } : {}),
        ...(this.opts.adminToken ? { adminToken: this.opts.adminToken } : {}),
      }
      ws.send(JSON.stringify(authMsg))
    }

    ws.onmessage = (event) => {
      if (this._ws !== ws) {
        return
      }
      this._handleMessage(event.data)
    }

    ws.onclose = (event) => {
      if (this._ws !== ws) {
        return
      }
      this._clearTimers()
      this._ws = null
      const authError = this._fatalAuthError
      this._fatalAuthError = null

      if (this._intentionalClose) {
        this._clearPendingPings('client_disconnect')
        this._setState('disconnected')
        this.emit('disconnected', { reason: event.reason || 'client_disconnect', willReconnect: false })

        return
      }

      // The server rejected auth (e.g. invalid/expired token) before we got here —
      // reconnecting would just send the same doomed token again.
      const willReconnect = !authError
        && this.opts.autoReconnect
        && this._reconnectAttempt < this.opts.maxReconnectAttempts
      this._clearPendingPings(authError || event.reason || `closed_${event.code}`)
      this._setState('disconnected')
      this.emit('disconnected', {
        reason: authError || event.reason || `closed (code ${event.code})`,
        willReconnect,
      })

      if (willReconnect) {
        this._scheduleReconnect()
      }
    }

    ws.onerror = () => {
      // Error fires before close; we handle in onclose
    }
  }

  private _scheduleReconnect(): void {
    this._reconnectAttempt++
    const jitter = Math.random() * 0.3 + 0.85 // 0.85-1.15
    const delay = Math.min(
      this.opts.reconnectBaseDelay * Math.pow(2, this._reconnectAttempt - 1) * jitter,
      this.opts.reconnectMaxDelay,
    )
    this._setState('reconnecting')
    this.emit('reconnecting', { attempt: this._reconnectAttempt, delay: Math.round(delay) })

    this._reconnectTimer = setTimeout(() => {
      this._openSocket()
    }, delay)
  }

  // ── Private: Message handling ──────────────────────────────────────────────

  private _handleMessage(raw: unknown): void {
    let msg: ServerMessage

    try {
      const str = typeof raw === 'string' ? raw : String(raw)
      msg = JSON.parse(str) as ServerMessage
    } catch {
      return // ignore unparseable messages
    }

    switch (msg.type) {
      case 'authenticated': {
        this._peerId = msg.peerId
        this._roomId = msg.roomId
        this._role = msg.role
        this._setState('authenticated')

        if (this._reconnectAttempt > 0) {
          this.emit('reconnected', msg)
          // После authenticated сервер пришлёт актуальный состав заново.
          this._peers.clear()
          this._reconnectAttempt = 0
        } else {
          this.emit('connected', msg)
        }

        // Flush buffer
        this._flushBuffer()
        break
      }
      case 'error': {
        if (this._state !== 'authenticated') {
          this._fatalAuthError = msg.reason
        }
        this.emit('error', { reason: msg.reason })
        break
      }
      case 'peer_connected':
      case 'peer_reconnected': {
        this._peers.set(msg.peerId, { peerId: msg.peerId, role: msg.role })
        this.emit('peer:join', msg)
        break
      }
      case 'peer_disconnected': {
        this._peers.delete(msg.peerId)
        this.emit('peer:leave', msg)
        break
      }
      case 'room-state': {
        this._roomState = msg.state
        this.emit('room:state', msg)
        break
      }
      case 'peers-list': {
        this._peers.clear()

        for (const p of msg.peers) {
          this._peers.set(p.peerId, p)
        }

        // Don't emit a generic event, users call getPeers() and listen for this
        break
      }
      case 'broadcast': {
        this.emit('broadcast', msg)
        break
      }
      case 'message': {
        this.emit('message', msg)
        break
      }
      case 'relay': {
        this.emit('relay', msg)
        break
      }
      case 'pong': {
        if (msg.requestId) {
          const pending = this._pendingPings.get(msg.requestId)
          if (pending) {
            clearTimeout(pending.timeout)
            this._pendingPings.delete(msg.requestId)
            pending.resolve(msg)
          }
        }
        this.emit('pong', msg)
        break
      }
      default: {
        // Signaling messages (offer, answer, ice, reconnect) are forwarded as-is
        const raw = msg as Record<string, unknown>
        if (raw.type && ['offer', 'answer', 'ice', 'reconnect'].includes(raw.type as string)) {
          this.emit('signaling', raw)
        }
        break
      }
    }
  }

  // ── Private: Sending helpers ───────────────────────────────────────────────

  private _sendOrBuffer(msg: ClientMessage): void {
    if (this._ws && this._ws.readyState === WebSocket.OPEN && this._state === 'authenticated') {
      this._ws.send(JSON.stringify(msg))
    } else if (this.opts.bufferWhileDisconnected) {
      if (this._buffer.length >= this.opts.maxBufferSize) {
        this._buffer.shift() // drop oldest
      }
      this._buffer.push(msg)
    }
  }

  private _flushBuffer(): void {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      return
    }
    const toSend = this._buffer.splice(0)

    for (let i = 0; i < toSend.length; i++) {
      try {
        this._ws.send(JSON.stringify(toSend[i]))
      } catch {
        // Возвращаем в буфер текущее и все оставшиеся сообщения.
        this._buffer.unshift(...toSend.slice(i))
        break
      }
    }
  }

  // ── Private: State management ──────────────────────────────────────────────

  private _setState(next: ConnectionState): void {
    const prev = this._state
    if (prev === next) {
      return
    }
    this._state = next
    this.emit('state:change', { from: prev, to: next })
  }

  // ── Private: Timers ────────────────────────────────────────────────────────

  private _clearTimers(): void {
    this._clearConnectTimer()
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
  }

  private _clearConnectTimer(): void {
    if (this._connectTimer) {
      clearTimeout(this._connectTimer)
      this._connectTimer = null
    }
  }

  private async _sampleClock(timeoutMs: number): Promise<{ offsetMs: number; rttMs: number }> {
    const requestId = `ping-${Date.now()}-${++this._pingSeq}`
    const sentAt = Date.now()

    const pong = await new Promise<PongMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._pendingPings.delete(requestId)
        reject(new Error('clock_sync_timeout'))
      }, timeoutMs)

      this._pendingPings.set(requestId, {
        sentAt,
        timeout,
        resolve,
        reject,
      })

      this._sendOrBuffer({ type: 'ping', timestamp: sentAt, requestId })
    })

    const receivedAt = Date.now()
    const rttMs = Math.max(0, receivedAt - sentAt)
    const midpoint = sentAt + rttMs / 2
    const offsetMs = pong.serverTime - midpoint

    return { offsetMs, rttMs }
  }

  private _clearPendingPings(reason: string): void {
    for (const [requestId, pending] of this._pendingPings) {
      clearTimeout(pending.timeout)
      pending.reject(new Error(reason))
      this._pendingPings.delete(requestId)
    }
  }
}
