/*
 * @raylay-io/sfu — SfuRoom
 * Одна SFU-комната: управляет peers, продюсерами и консьюмерами.
 *
 * Модель транспортов:
 * - один publisher-transport на peer (клиент переиспользует его при renegotiation);
 * - по одному subscriber-transport на пару (subscriber, target publisher),
 *   чтобы peer мог одновременно получать медиа нескольких publishers.
 */

import { RtpRouter } from './RtpRouter.js'
import { SfuEmitter } from './Emitter.js'
import {
  attachProducerTrack,
  createServerPeerConnection,
  EgressBitrateLimiter,
  handleOffer,
  addIceCandidate,
  closeTransport,
} from './WebRtc.js'
import type {
  SfuPeer,
  SfuPeerDescriptor,
  SfuRoomEvents,
  MediaProducer,
  MediaConsumer,
  SfuRoomOptions,
  SfuTrackDescriptor,
} from './types.js'
import type { RTCIceServer } from 'werift'

export interface SfuPeerOptions {
  iceServers?: RTCIceServer[];
  onIceCandidate?: (candidate: string) => void;
}

export interface SfuSubscribeOptions extends SfuPeerOptions {
  /** Подписаться только на эти треки; без списка — на все треки target. */
  trackIds?: string[];
}

/**
 * Комната SFU — содержит набор peers с медиа-потоками.
 */
export class SfuRoom extends SfuEmitter<SfuRoomEvents> {
  private readonly _roomId: string
  private readonly _opts: Required<Pick<SfuRoomOptions,
    'maxPeers' | 'maxTracksPerPeer' | 'maxTracksPerRoom' | 'maxEgressBitrateBps'
    | 'iceAdditionalHostAddresses'>> & { iceServers: RTCIceServer[] }
  private readonly _router: RtpRouter
  private readonly _peers = new Map<string, SfuPeer>()
  private readonly _egressLimiter: EgressBitrateLimiter

  constructor(roomId: string, options: SfuRoomOptions = {}) {
    super()
    this._roomId = roomId
    this._opts = {
      maxPeers: options.maxPeers ?? 10,
      maxTracksPerPeer: options.maxTracksPerPeer ?? 2,
      maxTracksPerRoom: options.maxTracksPerRoom ?? 20,
      maxEgressBitrateBps: options.maxEgressBitrateBps ?? 25_000_000,
      // Без явно переданного coturn разрешаем только host-candidates.
      iceServers: options.iceServers ?? [],
      iceAdditionalHostAddresses: options.iceAdditionalHostAddresses ?? [],
    }
    this._router = new RtpRouter()
    this._egressLimiter = new EgressBitrateLimiter(this._opts.maxEgressBitrateBps)
  }

  get roomId(): string {
    return this._roomId
  }
  get peers(): ReadonlyMap<string, SfuPeer> {
    return this._peers
  }
  get router(): RtpRouter {
    return this._router
  }
  get peerCount(): number {
    return this._peers.size
  }

  /**
   * Зарегистрировать peer в комнате до публикации.
   * Идемпотентно: повторный join возвращает существующую запись.
   */
  join(peerId: string): SfuPeerDescriptor {
    let peer = this._peers.get(peerId)
    if (!peer) {
      if (this._peers.size >= this._opts.maxPeers) {
        throw new Error('Room peer limit reached')
      }
      peer = {
        peerId,
        subscribers: new Map(),
        producers: new Map(),
        consumers: new Map(),
        joinedAt: Date.now(),
      }
      this._peers.set(peerId, peer)
      this.emit('peerjoined', { roomId: this._roomId, peerId })
    }

    return this.describePeer(peer)
  }

  /** Текущий roster: кто в комнате и какие треки публикует. */
  listPeers(): SfuPeerDescriptor[] {
    return Array.from(this._peers.values()).map((peer) => this.describePeer(peer))
  }

  /** Найти продюсера по trackId во всей комнате. */
  getProducer(trackId: string): MediaProducer | undefined {
    for (const peer of this._peers.values()) {
      const producer = peer.producers.get(trackId)
      if (producer) {
        return producer
      }
    }

    return undefined
  }

  /**
   * Добавить publisher (клиент, который отправляет медиа).
   * Повторный вызов переиспользует publisher-transport и делает renegotiation.
   * Возвращает SDP answer для клиента.
   */
  async addPublisher(
    peerId: string,
    offerSdp: string,
    options: SfuPeerOptions = {},
  ): Promise<string> {
    let peer = this._peers.get(peerId)
    if (!peer) {
      this.join(peerId)
      peer = this._peers.get(peerId)!
    }

    if (!peer.transport) {
      const created = await createServerPeerConnection(
        options.iceServers ?? this._opts.iceServers,
        (producer) => {
          if (peer!.producers.size >= this._opts.maxTracksPerPeer
            || this._router.getAllProducers().length >= this._opts.maxTracksPerRoom) {
            return
          }
          producer.peerId = peerId
          peer!.producers.set(producer.id, producer)
          this._router.registerProducer(producer)
          this.emit('trackpublished', {
            roomId: this._roomId,
            peerId,
            trackId: producer.id,
            kind: producer.kind,
          })
        },
        this._opts.iceAdditionalHostAddresses,
        options.onIceCandidate,
      )
      peer.transport = created

      try {
        return await handleOffer(peer.transport, offerSdp)
      } catch (err) {
        closeTransport(created)
        peer.transport = undefined
        throw err
      }
    }

    return handleOffer(peer.transport, offerSdp)
  }

  /**
   * Добавить subscriber (клиент, который получает медиа).
   * Один subscriber-transport на (subscriber, target publisher). Повторная
   * подписка на того же target пересоздаёт transport (renegotiation).
   *
   * @param trackIds если задано — подписаться только на эти треки target;
   *   иначе на все его текущие треки.
   */
  async addSubscriber(
    peerId: string,
    targetPeerId: string,
    offerSdp: string,
    options: SfuSubscribeOptions = {},
  ): Promise<{ answerSdp: string; producers: MediaProducer[] }> {
    let peer = this._peers.get(peerId)
    if (!peer) {
      this.join(peerId)
      peer = this._peers.get(peerId)!
    }

    // Пересоздание подписки: закрываем прежний транспорт этой пары и снимаем
    // накопленные consumer-записи по её трекам.
    const previous = peer.subscribers.get(targetPeerId)
    if (previous) {
      closeTransport(previous)
    }
    const target = this._peers.get(targetPeerId)
    if (target) {
      for (const [consumerId, consumer] of peer.consumers) {
        if (target.producers.has(consumer.producerId)) {
          peer.consumers.delete(consumerId)
        }
      }
    }

    const transport = await createServerPeerConnection(
      options.iceServers ?? this._opts.iceServers,
      undefined,
      this._opts.iceAdditionalHostAddresses,
      options.onIceCandidate,
    )
    peer.subscribers.set(targetPeerId, transport)

    const producers = this._selectProducers(targetPeerId, options.trackIds)
    const producerIds = producers.map((p) => p.id)
    this._router.subscribe(peerId, producerIds)

    // До answer: server-side sender становится sendonly относительно
    // browser recvonly transceiver, и RTP начинает идти после DTLS.
    const addedConsumerIds: string[] = []

    for (const producer of producers) {
      attachProducerTrack(transport, producer, this._egressLimiter)
      const consumer: MediaConsumer = {
        id: `consumer_${peerId}_${producer.id}`,
        peerId,
        producerId: producer.id,
        producerPeerId: targetPeerId,
        kind: producer.kind,
      }
      peer.consumers.set(consumer.id, consumer)
      addedConsumerIds.push(consumer.id)
    }

    try {
      const answerSdp = await handleOffer(transport, offerSdp)

      return { answerSdp, producers }
    } catch (err) {
      closeTransport(transport)
      peer.subscribers.delete(targetPeerId)

      for (const id of addedConsumerIds) {
        peer.consumers.delete(id)
      }

      this._router.unsubscribe(peerId, producerIds)
      throw err
    }
  }

  /**
   * Удалить peer из комнаты.
   */
  removePeer(peerId: string): void {
    const peer = this._peers.get(peerId)
    if (!peer) {
      return
    }

    const removedTracks = Array.from(peer.producers.values())
    if (peer.transport) {
      closeTransport(peer.transport)
    }

    for (const transport of peer.subscribers.values()) {
      closeTransport(transport)
    }

    this._router.unregisterPeer(peerId)
    this._peers.delete(peerId)

    for (const producer of removedTracks) {
      this.emit('trackunpublished', {
        roomId: this._roomId,
        peerId,
        trackId: producer.id,
      })
    }

    this.emit('peerleft', { roomId: this._roomId, peerId })
  }

  /**
   * Отменить публикацию трека peer'ом.
   */
  unpublishProducer(peerId: string, trackId: string): void {
    const peer = this._peers.get(peerId)
    if (!peer) {
      return
    }

    const producer = peer.producers.get(trackId)
    if (!producer) {
      return
    }

    this._router.unregisterProducer(producer.id)
    peer.producers.delete(trackId)

    for (const other of this._peers.values()) {
      for (const [consumerId, consumer] of other.consumers) {
        if (consumer.producerId === producer.id) {
          other.consumers.delete(consumerId)
        }
      }
    }

    this.emit('trackunpublished', {
      roomId: this._roomId,
      peerId,
      trackId: producer.id,
    })
  }

  /**
   * Отписать consumer от конкретного publisher: закрыть subscriber-transport
   * и снять подписки на его треки.
   */
  removeSubscriber(peerId: string, targetPeerId: string): void {
    const peer = this._peers.get(peerId)
    if (!peer) {
      return
    }
    const transport = peer.subscribers.get(targetPeerId)
    if (!transport) {
      return
    }
    closeTransport(transport)
    peer.subscribers.delete(targetPeerId)

    const target = this._peers.get(targetPeerId)
    const removedProducerIds: string[] = []

    for (const [consumerId, consumer] of peer.consumers) {
      const belongsToTarget = consumer.producerPeerId
        ? consumer.producerPeerId === targetPeerId
        : (target?.producers.has(consumer.producerId) ?? false)
      if (belongsToTarget) {
        peer.consumers.delete(consumerId)
        removedProducerIds.push(consumer.producerId)
      }
    }

    if (removedProducerIds.length > 0) {
      this._router.unsubscribe(peerId, removedProducerIds)
    } else if (target) {
      this._router.unsubscribe(peerId, Array.from(target.producers.keys()))
    }
  }

  /**
   * Добавить ICE-кандидат для peer.
   * transport: 'publisher' (default) или subscriber-target id.
   */
  async addIceCandidate(peerId: string, candidate: string, targetPeerId?: string): Promise<void> {
    const peer = this._peers.get(peerId)
    if (!peer) {
      return
    }
    const transport = targetPeerId ? peer.subscribers.get(targetPeerId) : peer.transport
    if (!transport) {
      return
    }
    await addIceCandidate(transport, candidate)
  }

  /**
   * Закрыть комнату и всех peers.
   */
  close(): void {
    for (const peer of this._peers.values()) {
      if (peer.transport) {
        closeTransport(peer.transport)
      }

      for (const transport of peer.subscribers.values()) {
        closeTransport(transport)
      }
    }

    this._peers.clear()
    this._router.clear()
  }

  private describePeer(peer: SfuPeer): SfuPeerDescriptor {
    const tracks: SfuTrackDescriptor[] = Array.from(peer.producers.values()).map((producer) => ({
      trackId: producer.id,
      kind: producer.kind,
    }))

    return { peerId: peer.peerId, tracks }
  }

  private _selectProducers(targetPeerId: string, trackIds?: string[]): MediaProducer[] {
    const target = this._peers.get(targetPeerId)
    if (!target) {
      return []
    }

    if (!trackIds) {
      return Array.from(target.producers.values())
    }
    const selected: MediaProducer[] = []

    for (const trackId of trackIds) {
      const producer = target.producers.get(trackId)
      if (producer) {
        selected.push(producer)
      }
    }

    return selected
  }
}
