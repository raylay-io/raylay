import type { RaylayClient } from './client.js'
import type { DataReceivedMessage } from './types.js'
import type { EdgeMesh } from './edge-mesh.js'

export type DataPathPolicy = 'server' | 'direct-preferred' | 'direct-only'
export type DataDelivery = 'ordered' | 'unordered'
export type DataServerLocation = 'cloud' | 'edge'
export type DataLinkPath = 'server' | 'direct' | 'turn' | 'neighbor'
export type ChannelPayload = null | boolean | number | string | ChannelPayload[] | { [key: string]: ChannelPayload }

export interface DataTransportAvailability {
  available: boolean;
  reason?: string;
  /** Прямой транспорт обязан раскрывать пересылку через соседей. */
  path?: Exclude<DataLinkPath, 'server'>;
}
export interface DataTransportMessage {
  /** Подтверждённый транспортом отправитель, а не поле из payload. */
  from: string;
  data: unknown;
  path?: DataLinkPath;
}
export interface ServerDataTransport {
  availability(peerId: string, delivery: DataDelivery): DataTransportAvailability;
  /** true: принято транспортом, не подтверждение доставки. false: НЕ принято.
   * Исключение означает неизвестный результат; повторной отправки не будет. */
  send(peerId: string, data: DataChannelEnvelope): boolean;
  subscribe(listener: (message: DataTransportMessage) => void): () => void;
  onChange(listener: () => void): () => void;
}
export type DirectDataTransport = ServerDataTransport
export interface DataChannelEnvelope {
  protocol: 'raylay-channel-v1';
  channel: string;
  id: string;
  from: string;
  to: string;
  payload: ChannelPayload;
}
export interface DataChannelOptions {
  path: DataPathPolicy;
  /** По умолчанию unordered. Ordered direct-preferred остаётся на сервере:
   * два независимых транспорта не сохраняют общий порядок при переключении. */
  delivery?: DataDelivery;
}
export interface DataLinkDiagnostic {
  peerId: string;
  state: 'available' | 'unavailable';
  path?: DataLinkPath;
  reason?: string;
  serverLocation: DataServerLocation;
}
export interface DataChannelState {
  state: 'available' | 'partial' | 'unavailable' | 'closed';
  links: DataLinkDiagnostic[];
  reason?: string;
}
export interface DataChannelMessage {
  from: string;
  payload: ChannelPayload;
  path: DataLinkPath;
}
export interface DataChannelSendResult {
  /** Частичный broadcast не откатывает уже принятые сообщения. */
  accepted: boolean;
  recipients: Array<DataLinkDiagnostic & { accepted: boolean }>;
}
export interface DataChannelsOptions {
  localPeerId: string;
  peers: () => readonly string[];
  serverLocation?: DataServerLocation;
  server?: ServerDataTransport;
  direct?: DirectDataTransport;
  /** Ограничение всего wire envelope, а не только payload. */
  maxMessageBytes?: number;
  deduplicationLimit?: number;
}

function serializeEnvelope(envelope: unknown): string {
  return JSON.stringify(envelope, (_key, value: unknown) => {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol'
      || typeof value === 'bigint' || (typeof value === 'number' && !Number.isFinite(value))) {
      throw new Error('Channel payload must be JSON')
    }

    return value
  })
}

/** Каналы поверх транспортов. Нет очереди, ACK, replay или гарантии доставки;
 * direct unordered может терять пакеты. Дедупликация ограничена окном в памяти. */
export class DataChannels {
  private readonly channels = new Map<string, RoomDataChannel>()
  private readonly cleanup: Array<() => void> = []
  private readonly sessionId = globalThis.crypto.randomUUID()
  private sequence = 0
  private closed = false
  readonly maxMessageBytes: number
  readonly deduplicationLimit: number

  constructor(readonly options: DataChannelsOptions) {
    if (!options.localPeerId) {
      throw new Error('localPeerId is required')
    }
    this.maxMessageBytes = options.maxMessageBytes ?? 16_384
    this.deduplicationLimit = options.deduplicationLimit ?? 1024
    if (!Number.isSafeInteger(this.maxMessageBytes) || this.maxMessageBytes < 256
      || !Number.isSafeInteger(this.deduplicationLimit) || this.deduplicationLimit < 1) {
      throw new Error('Invalid channel limits')
    }

    for (const [transport, kind] of [[options.server, 'server'], [options.direct, 'direct']] as const) {
      if (!transport) {
        continue
      }
      this.cleanup.push(transport.subscribe(message => this.receive(message, kind)))
      this.cleanup.push(transport.onChange(() => this.refresh()))
    }
  }

  channel(name: string, options: DataChannelOptions): RoomDataChannel {
    if (this.closed) {
      throw new Error('Data channels are closed')
    }
    if (!/^[\w.-]{1,128}$/.test(name)) {
      throw new Error('Invalid channel name')
    }
    if (!['server', 'direct-preferred', 'direct-only'].includes(options.path)
      || (options.delivery !== undefined && !['ordered', 'unordered'].includes(options.delivery))) {
      throw new Error('Invalid channel options')
    }
    const existing = this.channels.get(name)
    if (existing) {
      if (existing.options.path !== options.path || existing.delivery !== (options.delivery ?? 'unordered')) {
        throw new Error('Channel already has different options')
      }

      return existing
    }
    const channel = new RoomDataChannel(this, name, { ...options })
    this.channels.set(name, channel)

    return channel
  }

  /** Вызывать также после изменения roster, если оно не меняет transport state. */
  refresh(): void {
    for (const channel of this.channels.values()) {
      channel.notifyState()
    }
  }
  peers(): string[] {
    return [...new Set(this.options.peers())].filter(id => id !== this.options.localPeerId)
  }
  nextId(): string {
    return `${this.sessionId}:${++this.sequence}`
  }
  remove(name: string): void {
    this.channels.delete(name)
  }
  dispose(): void {
    if (this.closed) {
      return
    }
    this.closed = true

    for (const unsubscribe of this.cleanup.splice(0)) {
      unsubscribe()
    }

    for (const channel of [...this.channels.values()]) {
      channel.close()
    }
  }

  private receive(message: DataTransportMessage, kind: 'server' | 'direct'): void {
    if (this.closed || !message.data || typeof message.data !== 'object') {
      return
    }
    const envelope = message.data as Partial<DataChannelEnvelope>
    if (envelope.protocol !== 'raylay-channel-v1' || typeof envelope.channel !== 'string'
      || typeof envelope.id !== 'string' || envelope.id.length > 128
      || envelope.from !== message.from || envelope.to !== this.options.localPeerId
      || !this.peers().includes(message.from)) {
      return
    }
    const channel = this.channels.get(envelope.channel)
    if (!channel) {
      return
    }
    if (channel.options.path === 'server' && kind !== 'server') {
      return
    }
    if (channel.options.path === 'direct-only' && kind === 'server') {
      return
    }

    try {
      const serialized = serializeEnvelope(envelope)
      if (new TextEncoder().encode(serialized).byteLength > this.maxMessageBytes) {
        return
      }
      // Нормализация JSON не позволяет передать функции/нечисловые значения.
      const normalized = JSON.parse(serialized) as DataChannelEnvelope
      if (!Object.hasOwn(normalized, 'payload')) {
        return
      }
      channel.receive(normalized, kind === 'server' ? 'server' : (message.path ?? 'direct'))
    } catch { /* Некорректные и циклические входящие данные игнорируются. */ }
  }
}

export class RoomDataChannel {
  readonly delivery: DataDelivery
  private closed = false
  private readonly messages = new Set<(message: DataChannelMessage) => void>()
  private readonly states = new Set<(state: DataChannelState) => void>()
  private readonly seen = new Set<string>()
  constructor(private readonly owner: DataChannels, readonly name: string, readonly options: DataChannelOptions) {
    this.delivery = options.delivery ?? 'unordered'
  }

  getDiagnostics(peerId: string): DataLinkDiagnostic {
    const base = { peerId, serverLocation: this.owner.options.serverLocation ?? 'cloud' }
    if (this.closed) {
      return { ...base, state: 'unavailable', reason: 'channel-closed' }
    }
    if (!this.owner.peers().includes(peerId)) {
      return { ...base, state: 'unavailable', reason: 'peer-not-in-room' }
    }
    const useDirect = this.options.path === 'direct-only'
      || (this.options.path === 'direct-preferred' && this.delivery === 'unordered')
    let directReason = 'direct-transport-unavailable'
    if (useDirect && this.owner.options.direct) {
      const direct = this.owner.options.direct.availability(peerId, this.delivery)
      if (direct.available) {
        return { ...base, state: 'available', path: direct.path ?? 'direct' }
      }
      directReason = direct.reason ?? 'direct-link-unavailable'
    }
    if (this.options.path === 'direct-only') {
      return { ...base, state: 'unavailable', reason: directReason }
    }
    const server = this.owner.options.server?.availability(peerId, this.delivery)
    if (server?.available) {
      return { ...base, state: 'available', path: 'server', reason: useDirect ? directReason : undefined }
    }

    return { ...base, state: 'unavailable', reason: server?.reason ?? 'server-transport-unavailable' }
  }

  getState(): DataChannelState {
    if (this.closed) {
      return { state: 'closed', links: [], reason: 'channel-closed' }
    }
    const links = this.owner.peers().map(peer => this.getDiagnostics(peer))
    const available = links.filter(link => link.state === 'available').length
    if (!links.length) {
      return { state: 'unavailable', links, reason: 'no-peers' }
    }

    if (available) {
      return { state: available === links.length ? 'available' : 'partial', links, reason: undefined }
    }

    const reason = links.every(link => link.reason === links[0].reason) ? links[0].reason : 'links-unavailable'

    return { state: 'unavailable', links, reason }
  }

  send(payload: ChannelPayload, to?: string): DataChannelSendResult {
    const peers = to === undefined ? this.owner.peers() : [to]
    const id = this.owner.nextId()
    // Подготавливаем ВСЕ envelopes до отправки: ошибочный payload не создаёт partial broadcast.
    const envelopes = peers.map(peerId => {
      const envelope: DataChannelEnvelope = { protocol: 'raylay-channel-v1', channel: this.name,
        id, from: this.owner.options.localPeerId, to: peerId, payload }
      const serialized = serializeEnvelope(envelope)
      if (new TextEncoder().encode(serialized).byteLength > this.owner.maxMessageBytes) {
        throw new Error('Channel message is too large')
      }
      const normalized = JSON.parse(serialized) as DataChannelEnvelope
      if (!Object.hasOwn(normalized, 'payload')) {
        throw new Error('Channel payload must be JSON')
      }

      return normalized
    })
    const recipients = envelopes.map(envelope => {
      let diagnostic = this.getDiagnostics(envelope.to)
      if (diagnostic.state !== 'available') {
        return { ...diagnostic, accepted: false }
      }
      const transport = diagnostic.path === 'server' ? this.owner.options.server : this.owner.options.direct

      try {
        if (transport?.send(envelope.to, envelope)) {
          return { ...diagnostic, accepted: true }
        }
        // Повтор безопасен ТОЛЬКО после явного отказа принять сообщение.
        if (diagnostic.path !== 'server' && this.options.path === 'direct-preferred'
          && this.owner.options.server?.availability(envelope.to, this.delivery).available) {
          diagnostic = { ...diagnostic, path: 'server', reason: 'direct-send-rejected' }
          if (this.owner.options.server.send(envelope.to, envelope)) {
            return { ...diagnostic, accepted: true }
          }
        }

        return { ...diagnostic, state: 'unavailable' as const, reason: 'transport-send-rejected', accepted: false }
      } catch {
        return { ...diagnostic, state: 'unavailable' as const, reason: 'send-outcome-unknown', accepted: false }
      }
    })

    return { accepted: recipients.length > 0 && recipients.every(result => result.accepted), recipients }
  }

  onMessage(listener: (message: DataChannelMessage) => void): () => void {
    if (!this.closed) {
      this.messages.add(listener)
    }

    return () => this.messages.delete(listener)
  }
  onStateChange(listener: (state: DataChannelState) => void): () => void {
    if (!this.closed) {
      this.states.add(listener)
    }

    return () => this.states.delete(listener)
  }
  notifyState(): void {
    for (const listener of this.states) {
      try {
        listener(this.getState())
      } catch { /* Listener не должен блокировать cleanup и другие callbacks. */ }
    }
  }
  receive(envelope: DataChannelEnvelope, path: DataLinkPath): void {
    if (this.closed) {
      return
    }
    const key = JSON.stringify([envelope.from, envelope.id])
    if (this.seen.has(key)) {
      return
    }
    this.seen.add(key)
    if (this.seen.size > this.owner.deduplicationLimit) {
      this.seen.delete(this.seen.values().next().value!)
    }

    for (const listener of this.messages) {
      try {
        listener({ from: envelope.from, payload: envelope.payload, path })
      } catch { /* Изоляция пользовательских callbacks. */ }
    }
  }
  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.notifyState()
    this.messages.clear()
    this.states.clear()
    this.seen.clear()
    this.owner.remove(this.name)
  }
}

/** Адаптер WS SDK. from берётся из server-stamped сообщения.
 * relayEnabled=false нужен для signaling-only комнат, где сервер отвергает payload.
 * direct-only исключает сервер Raylay, но соседский relay НЕ скрывает данные от соседа. */
export function createServerDataTransport(client: RaylayClient, options: { relayEnabled?: boolean } = {}): ServerDataTransport {
  const availability = (peerId: string): DataTransportAvailability => {
    if (options.relayEnabled === false) {
      return { available: false, reason: 'server-relay-disabled' }
    }
    if (client.state !== 'authenticated') {
      return { available: false, reason: 'server-disconnected' }
    }
    if (!client.peers.has(peerId)) {
      return { available: false, reason: 'peer-not-in-room' }
    }

    return { available: true }
  }

  return {
    availability,
    send(peerId, envelope) {
      if (!availability(peerId).available) {
        return false
      }
      client.send(peerId, { ...envelope })

      return true
    },
    subscribe(listener) {
      const handler = (message: DataReceivedMessage) => listener({ from: message.from, data: message.payload, path: 'server' })
      client.on('message', handler)

      return () => {
        client.off('message', handler)
      }
    },
    onChange(listener) {
      client.on('state:change', listener)
      client.on('peer:join', listener)
      client.on('peer:leave', listener)

      return () => {
        client.off('state:change', listener)
        client.off('peer:join', listener)
        client.off('peer:leave', listener)
      }
    },
  }
}

/** Адаптер не обещает общий порядок при смене маршрута direct/neighbor.
 * Даже ordered WebRTC link не упорядочивает сообщения двух разных маршрутов.
 * Neighbor виден в диагностике; этот relay-сосед читает пересылаемый payload. */
export function createDirectDataTransport(mesh: EdgeMesh): DirectDataTransport {
  return {
    availability(peerId, delivery) {
      if (delivery === 'ordered') {
        return { available: false, reason: 'ordered-direct-unsupported' }
      }
      const route = mesh.getDebugInfo().routes.find(route => route.peerId === peerId)

      return route ? { available: true, path: route.path } : { available: false, reason: 'direct-link-unavailable' }
    },
    send(peerId, envelope) {
      return mesh.sendData(envelope, peerId, 'direct-preferred')
    },
    subscribe(listener) {
      const handler = (message: { from: string; data: unknown; path: 'direct' | 'neighbor' }) => listener(message)
      mesh.on('data', handler)

      return () => {
        mesh.off('data', handler)
      }
    },
    onChange(listener) {
      mesh.on('topologychange', listener)
      mesh.on('close', listener)

      return () => {
        mesh.off('topologychange', listener)
        mesh.off('close', listener)
      }
    },
  }
}
