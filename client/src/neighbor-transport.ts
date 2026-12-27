import { isSignalingMessage, type SignalingMessage, type TransportAdapter } from './transport-adapter.js'

/** Изолированный сигналинг одной связи, доставляемый по уже открытой сетке. */
export class NeighborTransport implements TransportAdapter {
  private handlers = new Set<(message: SignalingMessage) => void>()
  private active = false
  private destroyed = false

  constructor(
    private readonly localPeerId: string,
    private remotePeerId: string,
    private readonly route: (message: SignalingMessage) => void,
  ) {}

  setRemotePeer(peerId: string): void {
    this.remotePeerId = peerId
  }
  activate(): void {
    this.active = true
  }

  onMessage(handler: (message: SignalingMessage) => void): void {
    if (!this.destroyed) {
      this.handlers.add(handler)
    }
  }

  offMessage(handler: (message: SignalingMessage) => void): void {
    this.handlers.delete(handler)
  }

  send(message: SignalingMessage): void {
    // Первое знакомство использует half-trickle info. Не смешиваем его с
    // negotiationneeded/ICE, которые браузер генерирует во время prepare().
    if (!this.active || this.destroyed || !this.remotePeerId) {
      return
    }
    this.route({ ...message, from: this.localPeerId, to: this.remotePeerId })
  }

  receive(message: unknown): void {
    if (!this.active || this.destroyed || !isSignalingMessage(message)) {
      return
    }
    if (message.from !== this.remotePeerId || message.to !== this.localPeerId) {
      return
    }

    for (const handler of this.handlers) {
      handler(message)
    }
  }

  destroy(): void {
    this.destroyed = true
    this.handlers.clear()
  }
}
