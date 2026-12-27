import { EdgeSession, type EdgeSessionOptions, type EdgeSessionDebugInfo } from './edge-session.js'
import { TypedEmitter } from './emitter.js'
import { NeighborTransport } from './neighbor-transport.js'
import type { SignalingMessage, TransportAdapter } from './transport-adapter.js'

export type EdgeMeshDataPolicy = 'direct-preferred' | 'direct-only'

export interface EdgeMeshOptions {
  peerId?: string;
  /** Пространство приложения. Чужой протокол не принимается и не пересылается. */
  namespace?: string;
  /** Верхняя граница, включая себя: от 2 до 8. */
  maxPeers?: number;
  iceServers?: RTCIceServer[];
  halfTrickleTimeoutMs?: number;
  heartbeatMs?: number;
  /** Необязательное знакомство через сервер; прикладные данные туда не отправляются. */
  signaling?: TransportAdapter;
}

export interface EdgeMeshEventMap {
  peerschange: string[];
  leaderchange: string;
  data: { from: string; data: unknown; path: 'direct' | 'neighbor' };
  topologychange: EdgeMeshDebugInfo;
  error: { reason: string };
  close: void;
}

export interface EdgeMeshDebugInfo {
  peerId: string;
  leader: string;
  peers: string[];
  links: Array<{
    peerId: string;
    state: EdgeSessionDebugInfo;
    /** Логический WebRTC путь; candidateType=relay обозначает физический TURN. */
    path: 'direct' | 'unavailable';
    candidateType?: RTCIceCandidateType;
    roundTripTimeMs?: number;
    reason?: string;
  }>;
  routes: Array<{ peerId: string; via: string; path: 'direct' | 'neighbor' }>;
}

interface Bootstrap {
  version: 1;
  namespace: string;
  peerId: string;
  handshakeId: string;
  type: 'offer' | 'answer';
  info: string;
}

interface Link {
  session: EdgeSession;
  transport: NeighborTransport;
  handshakeId: string;
  createdAt: number;
  open: boolean;
  statsInFlight: boolean;
  sampledAt: number;
  candidateType?: RTCIceCandidateType;
  roundTripTimeMs?: number;
  statsReason?: string;
}

interface Roster { sequence: number; neighbors: string[]; receivedAt: number }

interface Packet {
  __raylayMesh: 1;
  namespace: string;
  id: string;
  from: string;
  to?: string;
  hops: number;
  kind: 'roster' | 'offer' | 'answer' | 'signal' | 'data' | 'leave';
  payload: unknown;
}

const MAX_INFO_LENGTH = 128_000
const MAX_PACKET_LENGTH = 256_000
const MAX_SEEN = 2048
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * Сетка небольшой группы без WebSocket и сигнального сервера.
 * Пара знакомится вручную; остальные прямые связи договариваются через соседей.
 * Приложение владеет состоянием комнаты: leader — только детерминированный ID.
 */
export class EdgeMesh extends TypedEmitter<EdgeMeshEventMap> {
  readonly peerId: string
  readonly namespace: string
  private readonly maxPeers: number
  private readonly heartbeatMs: number
  private readonly options: EdgeMeshOptions
  private readonly links = new Map<string, Link>()
  private readonly pending = new Map<string, Link>()
  private readonly rosters = new Map<string, Roster>()
  private readonly seen = new Set<string>()
  private readonly retryAfter = new Map<string, number>()
  private readonly serverPeers = new Set<string>()
  private sequence = 0
  private closed = false
  private lastPeers = ''
  private lastTopology = ''
  private lastLeader: string
  private timer: ReturnType<typeof setInterval>

  private readonly onSignaling = (message: SignalingMessage): void => {
    void this.receiveServerSignaling(message).catch(error => this.emit('error', { reason: String(error) }))
  }

  constructor(options: EdgeMeshOptions = {}) {
    super()
    this.peerId = options.peerId ?? crypto.randomUUID()
    this.namespace = options.namespace ?? 'raylay-edge-mesh'
    this.maxPeers = options.maxPeers ?? 8
    this.heartbeatMs = options.heartbeatMs ?? 1000
    if (!validId(this.peerId) || !validId(this.namespace)) {
      throw new Error('Invalid mesh peerId or namespace')
    }
    if (!Number.isInteger(this.maxPeers) || this.maxPeers < 2 || this.maxPeers > 8) {
      throw new Error('maxPeers must be between 2 and 8')
    }
    if (!Number.isFinite(this.heartbeatMs) || this.heartbeatMs < 50) {
      throw new Error('heartbeatMs must be at least 50')
    }
    this.options = options
    this.lastLeader = this.peerId
    this.timer = setInterval(() => this.tick(), this.heartbeatMs)
    options.signaling?.onMessage(this.onSignaling)
  }

  get peers(): string[] {
    return [...this.routes().keys()].sort()
  }
  get leader(): string {
    return [this.peerId, ...this.peers].sort()[0]!
  }

  /** Не возвращает статистику маршрута через соседа как статистику прямой связи. */
  async getStats(peerId: string): Promise<RTCStatsReport | null> {
    const link = this.links.get(peerId)
    if (!link || this.closed) {
      return null
    }

    return link.session.getStats()
  }

  /** Вызывать при peer:leave серверной комнаты; общий transport остаётся у приложения. */
  forgetPeer(peerId: string): void {
    this.serverPeers.delete(peerId)
    this.rosters.delete(peerId)
    this.removeLink(peerId)
    this.retryAfter.delete(peerId)
    if (!this.closed) {
      this.updatePeers()
    }
  }

  async createOffer(): Promise<string> {
    this.assertOpen()
    if (this.pending.size) {
      throw new Error('A manual offer is already pending')
    }
    this.assertCapacity()
    const handshakeId = crypto.randomUUID()
    const link = this.createLink('', handshakeId)
    this.pending.set(handshakeId, link)

    try {
      await link.session.prepare()
      this.assertOpen()

      return await this.encodeBootstrap('offer', link)
    } catch (error) {
      this.pending.delete(handshakeId)
      this.disposeLink(link)
      throw error
    }
  }

  async acceptOffer(info: string): Promise<string> {
    this.assertOpen()
    const offer = this.decodeBootstrap(info, 'offer')
    if (this.links.has(offer.peerId)) {
      throw new Error('Peer already has a mesh link')
    }
    this.assertCapacity()
    const link = this.createLink(offer.peerId, offer.handshakeId)
    this.links.set(offer.peerId, link)

    try {
      await link.session.join(offer.info)
      this.assertOpen()

      return await this.encodeBootstrap('answer', link)
    } catch (error) {
      this.removeLink(offer.peerId)
      throw error
    }
  }

  async acceptAnswer(info: string): Promise<void> {
    this.assertOpen()
    const answer = this.decodeBootstrap(info, 'answer')
    const link = this.pending.get(answer.handshakeId) ?? this.links.get(answer.peerId)
    if (!link || link.handshakeId !== answer.handshakeId) {
      throw new Error('No pending offer for answer')
    }
    if (this.links.has(answer.peerId) && this.links.get(answer.peerId) !== link) {
      throw new Error('Peer already has a mesh link')
    }
    this.pending.delete(answer.handshakeId)
    link.transport.setRemotePeer(answer.peerId)
    this.links.set(answer.peerId, link)

    try {
      await link.session.acceptAnswer(answer.info)
    } catch (error) {
      this.removeLink(answer.peerId)
      throw error
    }
  }

  /** false означает, что хотя бы один адресат недоступен или данные не сериализуются. */
  sendData(data: unknown, to?: string, policy: EdgeMeshDataPolicy = 'direct-preferred'): boolean {
    if (this.closed) {
      return false
    }
    const targets = to ? [to] : this.peers
    if (!targets.length) {
      return false
    }
    let success = true

    for (const target of targets) {
      const direct = this.links.get(target)?.session.dataChannelState === 'open'
      if (policy === 'direct-only' && !direct) {
        success = false
        continue
      }
      if (!this.route(this.packet('data', data, target))) {
        success = false
      }
    }

    return success
  }

  getDebugInfo(): EdgeMeshDebugInfo {
    return {
      peerId: this.peerId, leader: this.leader, peers: this.peers,
      links: [...this.links].map(([peerId, link]) => ({
        peerId, state: link.session.getDebugInfo(), path: link.session.dataChannelState === 'open' ? 'direct' : 'unavailable',
        candidateType: link.candidateType, roundTripTimeMs: link.roundTripTimeMs,
        reason: link.session.dataChannelState !== 'open'
          ? `datachannel_${link.session.dataChannelState}; ice_${link.session.iceConnectionState}`
          : link.statsReason,
      })),
      routes: [...this.routes()].map(([peerId, via]) => ({ peerId, via, path: peerId === via ? 'direct' : 'neighbor' })),
    }
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.flood(this.packet('leave', null))
    this.closed = true
    this.options.signaling?.offMessage?.(this.onSignaling)
    clearInterval(this.timer)

    for (const link of [...this.links.values(), ...this.pending.values()]) {
      this.disposeLink(link)
    }

    this.links.clear()
    this.pending.clear()
    this.rosters.clear()
    this.seen.clear()
    this.retryAfter.clear()
    this.serverPeers.clear()
    this.emit('close', undefined)
    this.removeAllListeners()
  }

  private createLink(remotePeerId: string, handshakeId: string): Link {
    const transport = new NeighborTransport(this.peerId, remotePeerId, message => {
      this.route(this.packet('signal', message, message.to))
    })
    const sessionOptions: EdgeSessionOptions = {
      iceServers: this.options.iceServers, halfTrickleTimeoutMs: this.options.halfTrickleTimeoutMs,
      peerId: this.peerId, targetPeerId: remotePeerId || undefined,
      transport, autoRestartIce: false, autoNegotiate: false, dataChannelOrdered: true,
    }
    const session = new EdgeSession(sessionOptions)
    const link: Link = { session, transport, handshakeId, createdAt: Date.now(), open: false, sampledAt: 0, statsInFlight: false }
    session.on('data', raw => this.receive(raw, this.linkPeer(link)))
    session.on('error', error => this.emit('error', error))
    session.on('connectionstatechange', state => {
      if (state === 'closed' || state === 'failed') {
        const peer = this.linkPeer(link)
        if (peer) {
          this.removeLink(peer, `connection_${state}`)
        }
      }
    })

    return link
  }

  private linkPeer(link: Link): string {
    for (const [peerId, current] of this.links) {
      if (current === link) {
        return peerId
      }
    }

    return ''
  }

  private disposeLink(link: Link): void {
    link.session.removeAllListeners()
    link.transport.destroy()
    link.session.close()
  }

  private removeLink(peerId: string, reason?: string): void {
    const link = this.links.get(peerId)
    if (!link) {
      return
    }
    this.links.delete(peerId)
    this.disposeLink(link)
    this.retryAfter.set(peerId, Date.now() + this.heartbeatMs * 5)
    if (reason && !this.closed) {
      this.emit('error', { reason: `${peerId}: ${reason}` })
    }
    if (!this.closed) {
      this.announce()
      this.updatePeers()
    }
  }

  private tick(): void {
    if (this.closed) {
      return
    }
    const now = Date.now()

    for (const [peerId, roster] of this.rosters) {
      if (now - roster.receivedAt > this.heartbeatMs * 6) {
        this.rosters.delete(peerId)
      }
    }

    for (const [peerId, deadline] of this.retryAfter) {
      if (now >= deadline) {
        this.retryAfter.delete(peerId)
      }
    }

    for (const [id, link] of this.pending) {
      if (now - link.createdAt > Math.max(60_000, this.heartbeatMs * 10)) {
        this.pending.delete(id)
        this.disposeLink(link)
      }
    }

    for (const [peerId, link] of this.links) {
      const open = link.session.dataChannelState === 'open'
      if (open && !link.open) {
        link.open = true
        link.transport.activate()
      }
      if (open && !link.statsInFlight && now - link.sampledAt >= Math.max(1000, this.heartbeatMs * 5)) {
        void this.sampleStats(peerId, link)
      }
      if ((!open && link.open) || (!open && now - link.createdAt > Math.max(15_000, this.heartbeatMs * 10))) {
        this.removeLink(peerId, link.open ? 'datachannel_closed' : `connection_timeout; ice_${link.session.iceConnectionState}`)
      }
    }

    this.announce()
    this.updatePeers()

    for (const peerId of new Set([...this.serverPeers, ...this.peers])) {
      // Только одна сторона инициирует новую связь: нет glare и дублей.
      if (this.peerId < peerId && !this.links.has(peerId) && !this.retryAfter.has(peerId)) {
        void this.connectPeer(peerId, this.serverPeers.has(peerId)).catch(error => this.emit('error', { reason: String(error) }))
      }
    }
  }

  private async sampleStats(peerId: string, link: Link): Promise<void> {
    link.statsInFlight = true
    link.sampledAt = Date.now()

    try {
      const stats = await link.session.getStats()
      if (this.closed || this.links.get(peerId) !== link) {
        return
      }
      const entries = new Map<string, unknown>()
      stats.forEach((value: unknown, key: string) => entries.set(key, value))
      let pair: Record<string, unknown> | undefined
      stats.forEach((raw: unknown) => {
        if (!record(raw)) {
          return
        }
        if (raw.type === 'transport' && typeof raw.selectedCandidatePairId === 'string') {
          const selected: unknown = entries.get(raw.selectedCandidatePairId)
          if (record(selected)) {
            pair = selected
          }
        }
      })
      if (!pair) {
        stats.forEach((raw: unknown) => {
          if (record(raw) && raw.type === 'candidate-pair' && raw.state === 'succeeded' && raw.nominated === true) {
            pair = raw
          }
        })
      }
      const local: unknown = pair && typeof pair.localCandidateId === 'string' ? entries.get(pair.localCandidateId) : undefined
      const remote: unknown = pair && typeof pair.remoteCandidateId === 'string' ? entries.get(pair.remoteCandidateId) : undefined
      const localType = record(local) ? local.candidateType : undefined
      const remoteType = record(remote) ? remote.candidateType : undefined
      const type = localType === 'relay' || remoteType === 'relay' ? 'relay' : localType
      link.candidateType = type === 'host' || type === 'srflx' || type === 'prflx' || type === 'relay' ? type : undefined
      link.roundTripTimeMs = typeof pair?.currentRoundTripTime === 'number' ? pair.currentRoundTripTime * 1000 : undefined
      link.statsReason = pair ? undefined : 'selected_candidate_pair_unavailable'
      this.updatePeers()
    } catch {
      if (this.links.get(peerId) === link) {
        link.statsReason = 'stats_unavailable'
      }
    } finally {
      link.statsInFlight = false
    }
  }

  private async connectPeer(peerId: string, throughServer = false): Promise<void> {
    if (this.closed || this.links.size + this.pending.size >= this.maxPeers - 1) {
      return
    }
    const link = this.createLink(peerId, crypto.randomUUID())
    this.links.set(peerId, link)

    try {
      await link.session.prepare()
      if (this.closed || this.links.get(peerId) !== link) {
        return
      }
      const info = await this.encodeBootstrap('offer', link)
      if (this.closed || this.links.get(peerId) !== link) {
        return
      }
      if (throughServer) {
        this.sendServerBootstrap('offer', info, peerId)
      } else if (!this.route(this.packet('offer', info, peerId))) {
        this.removeLink(peerId)
      }
    } catch (error) {
      this.removeLink(peerId)
      throw error
    }
  }

  private sendServerBootstrap(type: 'offer' | 'answer', info: string, to: string): void {
    this.options.signaling?.send({
      type, from: this.peerId, to,
      payload: { __raylayMeshBootstrap: 1, namespace: this.namespace, info },
    })
  }

  private async receiveServerSignaling(message: SignalingMessage): Promise<void> {
    if (this.closed) {
      return
    }
    if (message.type === 'join') {
      const peerId = message.from ?? (record(message.payload) ? message.payload.peerId : undefined)
      if (!validId(peerId) || peerId === this.peerId || (message.to && message.to !== this.peerId)) {
        return
      }
      // Комнаты большего размера продолжают работать через основной server path.
      // Ограничиваем только число фоновых WebRTC-связей, не всю комнату.
      if (!this.serverPeers.has(peerId) && this.serverPeers.size >= this.maxPeers - 1) {
        return
      }
      this.serverPeers.add(peerId)
      if (this.peerId < peerId && !this.links.has(peerId) && !this.retryAfter.has(peerId)) {
        await this.connectPeer(peerId, true)
      }

      return
    }
    if ((message.type !== 'offer' && message.type !== 'answer') || message.to !== this.peerId || !validId(message.from)) {
      return
    }
    const payload = message.payload
    if (!record(payload) || payload.__raylayMeshBootstrap !== 1 || payload.namespace !== this.namespace || typeof payload.info !== 'string') {
      return
    }
    const bootstrap = this.decodeBootstrap(payload.info, message.type)
    if (bootstrap.peerId !== message.from) {
      throw new Error('Bootstrap sender mismatch')
    }
    if (message.type === 'offer') {
      if (this.links.has(message.from)) {
        return
      }
      if (this.links.size + this.pending.size >= this.maxPeers - 1 || this.peers.length >= this.maxPeers - 1) {
        return
      }
      if (!this.serverPeers.has(message.from) && this.serverPeers.size >= this.maxPeers - 1) {
        return
      }
      this.serverPeers.add(message.from)
      const answer = await this.acceptOffer(payload.info)
      if (!this.closed) {
        this.sendServerBootstrap('answer', answer, message.from)
      }
    } else {
      await this.acceptAnswer(payload.info)
    }
  }

  private announce(): void {
    this.flood(this.packet('roster', { sequence: ++this.sequence, neighbors: this.directPeers() }))
  }

  private directPeers(): string[] {
    return [...this.links].filter(([, link]) => link.session.dataChannelState === 'open').map(([peerId]) => peerId).sort()
  }

  private routes(): Map<string, string> {
    const result = new Map<string, string>()
    const queue = this.directPeers()

    for (const peer of queue) {
      result.set(peer, peer)
    }

    for (let i = 0; i < queue.length && result.size < this.maxPeers - 1; i++) {
      const current = queue[i]!

      for (const peer of this.rosters.get(current)?.neighbors ?? []) {
        if (peer === this.peerId || result.has(peer) || !this.rosters.has(peer)) {
          continue
        }
        result.set(peer, result.get(current)!)
        queue.push(peer)
        if (result.size >= this.maxPeers - 1) {
          break
        }
      }
    }

    return result
  }

  private updatePeers(): void {
    const peers = this.peers
    const key = JSON.stringify(peers)
    if (key !== this.lastPeers) {
      this.lastPeers = key
      this.emit('peerschange', peers)
    }
    const topology = this.getDebugInfo()
    const topologyKey = JSON.stringify({ routes: topology.routes, links: topology.links.map(link => ({ peerId: link.peerId, state: link.state, candidateType: link.candidateType, reason: link.reason })) })
    if (topologyKey !== this.lastTopology) {
      this.lastTopology = topologyKey
      this.emit('topologychange', topology)
    }
    const leader = this.leader
    if (leader !== this.lastLeader) {
      this.lastLeader = leader
      this.emit('leaderchange', leader)
    }
  }

  private packet(kind: Packet['kind'], payload: unknown, to?: string): Packet {
    const packet: Packet = { __raylayMesh: 1, namespace: this.namespace, id: crypto.randomUUID(), from: this.peerId, to, hops: 0, kind, payload }
    this.remember(packet.id)

    return packet
  }

  private remember(id: string): void {
    if (this.seen.size >= MAX_SEEN) {
      this.seen.delete(this.seen.values().next().value!)
    }
    this.seen.add(id)
  }

  private send(link: Link | undefined, packet: Packet): boolean {
    if (!link) {
      return false
    }

    try {
      if (JSON.stringify(packet).length > MAX_PACKET_LENGTH) {
        return false
      }

      return link.session.sendData(packet)
    } catch {
      return false
    }
  }

  private route(packet: Packet, incoming?: string): boolean {
    if (!packet.to || packet.hops >= this.maxPeers) {
      return false
    }
    const via = this.routes().get(packet.to)
    if (!via || via === incoming) {
      return false
    }

    return this.send(this.links.get(via), { ...packet, hops: packet.hops + 1 })
  }

  private flood(packet: Packet, incoming?: string): void {
    if (packet.hops >= this.maxPeers) {
      return
    }

    for (const peer of this.directPeers()) {
      if (peer !== incoming) {
        this.send(this.links.get(peer), { ...packet, hops: packet.hops + 1 })
      }
    }
  }

  private receive(raw: unknown, incoming: string): void {
    if (this.closed || !incoming || !record(raw)) {
      return
    }
    if (raw.__raylayMesh !== 1 || raw.namespace !== this.namespace || !validId(raw.id) || !validId(raw.from)) {
      return
    }
    if (raw.to !== undefined && !validId(raw.to)) {
      return
    }
    if (!Number.isInteger(raw.hops) || (raw.hops as number) < 1 || (raw.hops as number) > this.maxPeers) {
      return
    }
    if (!['roster', 'offer', 'answer', 'signal', 'data', 'leave'].includes(String(raw.kind))) {
      return
    }
    if (this.seen.has(raw.id)) {
      return
    }
    const packet = raw as unknown as Packet
    this.remember(packet.id)
    if (packet.to && packet.to !== this.peerId) {
      this.route(packet, incoming)

      return
    }
    if (packet.kind === 'roster') {
      if (!record(packet.payload) || !Number.isSafeInteger(packet.payload.sequence) || !Array.isArray(packet.payload.neighbors)) {
        return
      }
      if (packet.payload.neighbors.length >= this.maxPeers || !packet.payload.neighbors.every(validId)) {
        return
      }
      if (packet.from === this.peerId) {
        return
      }
      const previous = this.rosters.get(packet.from)
      if (previous && previous.sequence >= (packet.payload.sequence as number)) {
        return
      }
      if (!previous && this.rosters.size >= this.maxPeers - 1) {
        return
      }
      this.rosters.set(packet.from, { sequence: packet.payload.sequence as number, neighbors: packet.payload.neighbors, receivedAt: Date.now() })
      this.flood(packet, incoming)
      this.updatePeers()
    } else if (packet.kind === 'leave') {
      this.rosters.delete(packet.from)
      this.flood(packet, incoming)
      this.removeLink(packet.from)
      this.updatePeers()
    } else if (packet.kind === 'data') {
      this.emit('data', { from: packet.from, data: packet.payload, path: packet.hops === 1 ? 'direct' : 'neighbor' })
    } else if (packet.kind === 'signal') {
      this.links.get(packet.from)?.transport.receive(packet.payload)
    } else if (typeof packet.payload === 'string') {
      void this.handleBootstrap(packet).catch(error => this.emit('error', { reason: String(error) }))
    }
  }

  private async handleBootstrap(packet: Packet): Promise<void> {
    const info = packet.payload as string
    const bootstrap = this.decodeBootstrap(info, packet.kind as 'offer' | 'answer')
    if (bootstrap.peerId !== packet.from) {
      throw new Error('Bootstrap sender mismatch')
    }
    if (packet.kind === 'offer') {
      const answer = await this.acceptOffer(info)
      this.route(this.packet('answer', answer, packet.from))
    } else {
      await this.acceptAnswer(info)
    }
  }

  private async encodeBootstrap(type: Bootstrap['type'], link: Link): Promise<string> {
    // Компактный JSON-массив: без имён ключей, устойчив к любым символам в namespace/peerId.
    const info = await link.session.getCompactConnectionInfo(2200)
    const shortType = type === 'offer' ? 'o' : 'a'
    const encoded = JSON.stringify([shortType, this.namespace, this.peerId, link.handshakeId, info])
    if (new TextEncoder().encode(encoded).byteLength > 2950) {
      throw new Error('Mesh connection info does not fit the QR size limit')
    }

    return encoded
  }

  private decodeBootstrap(encoded: string, type: Bootstrap['type']): Bootstrap {
    if (encoded.length > MAX_INFO_LENGTH) {
      throw new Error('Mesh connection info is too large')
    }
    let value: unknown

    try {
      value = JSON.parse(encoded)
    } catch {
      throw new Error('Invalid mesh connection info')
    }

    if (Array.isArray(value)) {
      const [shortType, namespace, peerId, handshakeId, info] = value
      const expectedType = type === 'offer' ? 'o' : 'a'
      if (shortType !== expectedType || namespace !== this.namespace || !validId(peerId) || peerId === this.peerId || !validId(handshakeId) || typeof info !== 'string') {
        throw new Error('Invalid mesh connection info or namespace')
      }

      return { version: 1, namespace, peerId, handshakeId, type, info }
    }
    if (!record(value) || value.version !== 1 || value.namespace !== this.namespace || value.type !== type ||
        !validId(value.peerId) || value.peerId === this.peerId || !validId(value.handshakeId) || typeof value.info !== 'string') {
      throw new Error('Invalid mesh connection info or namespace')
    }

    return value as unknown as Bootstrap
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('Mesh is closed')
    }
  }
  private assertCapacity(): void {
    if (this.peers.length >= this.maxPeers - 1 || this.links.size + this.pending.size >= this.maxPeers - 1) {
      throw new Error('Mesh participant limit reached')
    }
  }
}
