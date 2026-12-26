/*
 * @raylay-io/client — Edge mode
 *
 * EdgeHost:  Browser-side host that manages WebRTC peer connections.
 *            Connects to signaling server for handshake only.
 *            All data flows via WebRTC data channels (no server relay).
 *
 * EdgeClient: Browser-side client that connects to EdgeHost via WebRTC.
 *             Uses signaling server for handshake, then data channel for data.
 */

import { RaylayClient } from './client.js'
import { TypedEmitter } from './emitter.js'
import type {
  EdgeHostOptions,
  EdgeClientOptions,
  EdgeHostEventMap,
  EdgeClientEventMap,
  EdgeDataMessage,
  EdgePeerState,
  PeerRole,
} from './types.js'

const DEFAULT_CHANNEL_LABEL = 'raylay'

// ─── EdgeHost ────────────────────────────────────────────────────────────────

/**
 * Edge mode host — runs in the browser.
 *
 * 1. Connects to signaling server with hostToken (mode=edge room).
 * 2. For each joining peer, creates RTCPeerConnection + data channel.
 * 3. Exchanges offer/answer/ICE via signaling server.
 * 4. After data channel opens, all data flows P2P. Server is no longer needed.
 *
 * @example
 * ```ts
 * // Framework-agnostic — works in any JS environment
 * const host = new EdgeHost({
 *   url: 'ws://localhost:3802',
 *   token: hostToken,
 * });
 *
 * host.on('peer:channel-open', ({ peerId }) => {
 *   host.send(peerId, { type: 'welcome', payload: { msg: 'hello' } });
 * });
 *
 * host.start();
 * ```
 */
export class EdgeHost extends TypedEmitter<EdgeHostEventMap> {
  private readonly opts: EdgeHostOptions
  private _signaling: RaylayClient | null = null
  private _peers = new Map<string, EdgePeerState>()
  private _peerId: string | null = null
  private _roomId: string | null = null
  private _roomState: Record<string, unknown> = {}
  private _destroyed = false

  constructor(options: EdgeHostOptions) {
    super()
    this.opts = options
  }

  get peerId(): string | null {
    return this._peerId
  }
  get roomId(): string | null {
    return this._roomId
  }
  get connectedPeers(): ReadonlyMap<string, EdgePeerState> {
    return this._peers
  }
  get roomState(): Readonly<Record<string, unknown>> {
    return this._roomState
  }
  get signalingClient(): RaylayClient | null {
    return this._signaling
  }

  /**
   * Connect to signaling server and start listening for peers.
   */
  start(): void {
    if (this._signaling) {
      return
    }
    this._destroyed = false

    const client = new RaylayClient({
      url: this.opts.url,
      token: this.opts.token,
      autoReconnect: true,
    })

    client.on('connected', (msg) => {
      this._peerId = msg.peerId
      this._roomId = msg.roomId
      this.emit('ready', { peerId: msg.peerId, roomId: msg.roomId })
    })

    client.on('reconnected', (msg) => {
      this._peerId = msg.peerId
      this._roomId = msg.roomId
    })

    client.on('peer:join', (msg) => {
      this.emit('peer:join', { peerId: msg.peerId, role: msg.role })
      // Only initiate WebRTC to clients, not to self
      if (msg.peerId !== this._peerId) {
        this._initiatePeerConnection(msg.peerId, msg.role)
      }
    })

    client.on('peer:leave', (msg) => {
      this._cleanupPeer(msg.peerId)
      this.emit('peer:leave', { peerId: msg.peerId })
    })

    client.on('signaling', (msg) => {
      this._handleSignaling(msg)
    })

    client.on('error', (err) => {
      this.emit('error', err)
    })

    client.on('disconnected', ({ reason }) => {
      if (this._destroyed) {
        this.emit('closed', { reason })
      }
    })

    this._signaling = client
    client.connect()
  }

  /**
   * Send a message to a specific peer via data channel.
   */
  send(peerId: string, message: EdgeDataMessage): void {
    const peer = this._peers.get(peerId)
    if (!peer?.channel || !peer.channelOpen) {
      return
    }
    const msg = { ...message, from: this._peerId ?? undefined }
    peer.channel.send(JSON.stringify(msg))
  }

  /**
   * Broadcast a message to all connected peers.
   */
  broadcast(message: EdgeDataMessage): void {
    const msg = { ...message, from: this._peerId ?? undefined }
    const json = JSON.stringify(msg)

    for (const peer of this._peers.values()) {
      if (peer.channel && peer.channelOpen) {
        peer.channel.send(json)
      }
    }
  }

  /**
   * Set room state (host-side). Broadcasts to all connected peers.
   */
  setRoomState(state: Record<string, unknown>): void {
    this._roomState = state
    this.broadcast({ type: 'room-state', payload: state })
  }

  /**
   * Disconnect all peers and close signaling.
   */
  destroy(): void {
    this._destroyed = true

    for (const [peerId] of this._peers) {
      this._cleanupPeer(peerId)
    }

    this._peers.clear()
    this._signaling?.destroy()
    this._signaling = null
  }

  // ── Private: WebRTC lifecycle ──────────────────────────────────────────────

  private _initiatePeerConnection(peerId: string, role: PeerRole): void {
    // Закрываем прежнее соединение при переподключении того же peerId.
    if (this._peers.has(peerId)) {
      this._cleanupPeer(peerId)
    }
    const pc = new RTCPeerConnection(this.opts.rtcConfig)
    const label = this.opts.channelLabel ?? DEFAULT_CHANNEL_LABEL
    const channel = pc.createDataChannel(label, {
      ordered: this.opts.ordered ?? true,
    })

    const peerState: EdgePeerState = {
      peerId,
      role,
      connection: pc,
      channel,
      channelOpen: false,
    }
    this._peers.set(peerId, peerState)

    this._setupChannel(channel, peerId, peerState)
    this._setupPeerConnection(pc, peerId)

    // Half-trickle: ждём завершения сбора ICE-кандидатов перед отправкой offer
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete' && pc.localDescription) {
        this._signaling?.signal('offer', peerId, {
          sdp: pc.localDescription.sdp,
          type: pc.localDescription.type,
        })
      }
    }

    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .catch((err) => {
        this.emit('error', { reason: `offer_failed: ${err}` })
      })
  }

  private _setupPeerConnection(pc: RTCPeerConnection, peerId: string): void {
    // Half-trickle: ICE-кандидаты включены в SDP, отдельная сигнализация не нужна
    pc.onconnectionstatechange = () => {
      if (this._peers.get(peerId)?.connection !== pc) {
        return
      }
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this._cleanupPeer(peerId)
        this.emit('peer:channel-close', { peerId })
      }
    }
  }

  private _setupChannel(channel: RTCDataChannel, peerId: string, peerState: EdgePeerState): void {
    channel.onopen = () => {
      peerState.channelOpen = true
      this.emit('peer:channel-open', { peerId })

      // Send current room state to newly connected peer
      if (Object.keys(this._roomState).length > 0) {
        channel.send(JSON.stringify({
          type: 'room-state',
          from: this._peerId,
          payload: this._roomState,
        }))
      }
    }

    channel.onclose = () => {
      peerState.channelOpen = false
      this.emit('peer:channel-close', { peerId })
    }

    channel.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as EdgeDataMessage
        msg.from = peerId
        this.emit('message', msg)
      } catch {
        // Ignore unparseable messages
      }
    }
  }

  private _handleSignaling(msg: Record<string, unknown>): void {
    const from = msg.from as string
    if (!from) {
      return
    }

    if (msg.type === 'answer') {
      const peer = this._peers.get(from)
      if (!peer) {
        return
      }
      const payload = msg.payload as { sdp: string; type: RTCSdpType }
      peer.connection
        .setRemoteDescription(new RTCSessionDescription(payload))
        .catch((err) => this.emit('error', { reason: `answer_failed: ${err}` }))
    }
    // Half-trickle: ICE-кандидаты включены в offer/answer, отдельная обработка не нужна
  }

  private _cleanupPeer(peerId: string): void {
    const peer = this._peers.get(peerId)
    if (!peer) {
      return
    }

    try {
      peer.channel?.close()
    } catch { /* ignore */ }

    try {
      peer.connection.close()
    } catch { /* ignore */ }

    this._peers.delete(peerId)
  }
}

// ─── EdgeClient ──────────────────────────────────────────────────────────────

/**
 * Edge mode client — runs in the browser.
 *
 * 1. Connects to signaling server with accessToken (mode=edge room).
 * 2. Receives WebRTC offer from the host.
 * 3. Creates answer, exchanges ICE via signaling.
 * 4. After data channel opens, all data flows P2P.
 *
 * @example
 * ```ts
 * // Framework-agnostic — works in any JS environment
 * const client = new EdgeClient({
 *   url: 'ws://localhost:3802',
 *   token: accessToken,
 * });
 *
 * client.on('channel:open', () => {
 *   client.send({ type: 'hello', payload: { name: 'User' } });
 * });
 *
 * client.connect();
 * ```
 */
export class EdgeClient extends TypedEmitter<EdgeClientEventMap> {
  private readonly opts: EdgeClientOptions
  private _signaling: RaylayClient | null = null
  private _pc: RTCPeerConnection | null = null
  private _channel: RTCDataChannel | null = null
  private _channelOpen = false
  private _peerId: string | null = null
  private _roomId: string | null = null
  private _hostId: string | null = null
  private _roomState: Record<string, unknown> = {}
  private _destroyed = false

  constructor(options: EdgeClientOptions) {
    super()
    this.opts = options
  }

  get peerId(): string | null {
    return this._peerId
  }
  get roomId(): string | null {
    return this._roomId
  }
  get hostId(): string | null {
    return this._hostId
  }
  get isChannelOpen(): boolean {
    return this._channelOpen
  }
  get roomState(): Readonly<Record<string, unknown>> {
    return this._roomState
  }
  get signalingClient(): RaylayClient | null {
    return this._signaling
  }

  /**
   * Connect to signaling server and wait for host's WebRTC offer.
   */
  connect(): void {
    if (this._signaling) {
      return
    }
    this._destroyed = false

    const client = new RaylayClient({
      url: this.opts.url,
      token: this.opts.token,
      autoReconnect: true,
    })

    client.on('connected', (msg) => {
      this._peerId = msg.peerId
      this._roomId = msg.roomId
    })

    client.on('reconnected', (msg) => {
      this._peerId = msg.peerId
      this._roomId = msg.roomId
    })

    client.on('peer:join', (msg) => {
      // Track the host peer
      if (msg.role === 'host') {
        this._hostId = msg.peerId
      }
    })

    client.on('signaling', (msg) => {
      this._handleSignaling(msg)
    })

    client.on('error', (err) => {
      this.emit('error', err)
    })

    client.on('disconnected', ({ reason }) => {
      if (this._destroyed) {
        this.emit('closed', { reason })
      }
    })

    this._signaling = client
    client.connect()
  }

  /**
   * Send a message to the host via data channel.
   */
  send(message: EdgeDataMessage): void {
    if (!this._channel || !this._channelOpen) {
      return
    }
    const msg = { ...message, from: this._peerId ?? undefined }
    this._channel.send(JSON.stringify(msg))
  }

  /**
   * Disconnect from host and signaling.
   */
  destroy(): void {
    this._destroyed = true

    try {
      this._channel?.close()
    } catch { /* ignore */ }

    try {
      this._pc?.close()
    } catch { /* ignore */ }

    this._channel = null
    this._pc = null
    this._channelOpen = false
    this._signaling?.destroy()
    this._signaling = null
  }

  // ── Private: WebRTC lifecycle ──────────────────────────────────────────────

  private _handleSignaling(msg: Record<string, unknown>): void {
    const from = msg.from as string
    if (!from) {
      return
    }

    if (msg.type === 'offer') {
      this._hostId = from
      this._handleOffer(from, msg.payload as { sdp: string; type: RTCSdpType })
    }
    // Half-trickle: ICE-кандидаты включены в offer/answer, отдельная обработка не нужна
  }

  private _handleOffer(hostPeerId: string, payload: { sdp: string; type: RTCSdpType }): void {
    // Clean up existing connection if any
    try {
      this._pc?.close()
    } catch { /* ignore */ }

    const pc = new RTCPeerConnection(this.opts.rtcConfig)
    this._pc = pc

    // Half-trickle: ждём завершения сбора ICE-кандидатов перед отправкой answer
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete' && pc.localDescription) {
        this._signaling?.signal('answer', hostPeerId, {
          sdp: pc.localDescription.sdp,
          type: pc.localDescription.type,
        })
      }
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this._channelOpen = false
        this.emit('channel:close', undefined as never)
      }
    }

    // Listen for data channel from host
    pc.ondatachannel = (event) => {
      const channel = event.channel
      const expectedLabel = this.opts.channelLabel ?? DEFAULT_CHANNEL_LABEL
      if (channel.label !== expectedLabel) {
        return
      }

      this._channel = channel

      channel.onopen = () => {
        this._channelOpen = true
        this.emit('channel:open', undefined as never)
        this.emit('ready', {
          peerId: this._peerId!,
          roomId: this._roomId!,
          hostId: hostPeerId,
        })
      }

      channel.onclose = () => {
        this._channelOpen = false
        this.emit('channel:close', undefined as never)
      }

      channel.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data) as EdgeDataMessage
          // Handle room-state messages from host
          if (msg.type === 'room-state' && msg.payload) {
            this._roomState = msg.payload as Record<string, unknown>
          }
          this.emit('message', msg)
        } catch {
          // Ignore unparseable messages
        }
      }
    }

    // Устанавливаем remote description (offer), создаём и устанавливаем локальный answer
    // Отправка answer — в pc.onicegatheringstatechange (half-trickle)
    pc.setRemoteDescription(new RTCSessionDescription(payload))
      .then(() => pc.createAnswer())
      .then((answer) => pc.setLocalDescription(answer))
      .catch((err) => {
        this.emit('error', { reason: `answer_failed: ${err}` })
      })
  }
}
