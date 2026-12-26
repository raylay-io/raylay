/*
 * @raylay-io/sfu — RtpRouter
 * Selective Forwarding Unit (SFU): RTP-форвардер.
 * Решает, какие продюсеры форвардятся каким консьюмерам.
 */

import type { MediaProducer } from './types.js'

export interface RtpRouterOptions {
  /** Форвардить только выбранные кодеки */
  allowedCodecs?: string[];
}

/**
 * RTP-роутер: управляет подписками и форвардингом медиа.
 *
 * По умолчанию форвардит все треки всем подписчикам (full mesh внутри SFU).
 * Можно настроить выборочную подписку.
 */
export class RtpRouter {
  private readonly _opts: RtpRouterOptions
  private _producers = new Map<string, MediaProducer>()
  private _subscriptions = new Map<string, Set<string>>() // consumerPeerId → Set<producerId>

  constructor(options: RtpRouterOptions = {}) {
    this._opts = options
  }

  /**
   * Зарегистрировать нового продюсера.
   */
  registerProducer(producer: MediaProducer): void {
    this._producers.set(producer.id, producer)
  }

  /**
   * Удалить продюсера (peer отключился).
   */
  unregisterProducer(producerId: string): void {
    this._producers.delete(producerId)

    // Удаляем из всех подписок
    for (const subs of this._subscriptions.values()) {
      subs.delete(producerId)
    }
  }

  /**
   * Удалить все продюсеры peer и очистить подписки на них.
   */
  unregisterPeer(peerId: string): void {
    const removed: string[] = []

    for (const [id, producer] of this._producers) {
      if (producer.peerId === peerId) {
        this._producers.delete(id)
        removed.push(id)
      }
    }

    for (const id of removed) {
      for (const subs of this._subscriptions.values()) {
        subs.delete(id)
      }
    }

    this._subscriptions.delete(peerId)
  }

  /**
   * Подписать consumer на все/выбранные треки.
   */
  subscribe(consumerPeerId: string, producerIds?: string[]): void {
    if (producerIds) {
      const subs = this._subscriptions.get(consumerPeerId) || new Set()

      for (const id of producerIds) {
        if (this._producers.has(id)) {
          subs.add(id)
        }
      }

      this._subscriptions.set(consumerPeerId, subs)
    } else {
      // Подписка на все треки
      const allIds = new Set(this._producers.keys())
      this._subscriptions.set(consumerPeerId, allIds)
    }
  }

  /**
   * Отписать consumer от треков.
   */
  unsubscribe(consumerPeerId: string, producerIds?: string[]): void {
    const subs = this._subscriptions.get(consumerPeerId)
    if (!subs) {
      return
    }

    if (producerIds) {
      for (const id of producerIds) {
        subs.delete(id)
      }
    } else {
      this._subscriptions.delete(consumerPeerId)
    }
  }

  /**
   * Получить список продюсеров для указанного consumer.
   */
  getProducersForConsumer(consumerPeerId: string): MediaProducer[] {
    const subs = this._subscriptions.get(consumerPeerId)
    if (!subs) {
      return []
    }

    const result: MediaProducer[] = []

    for (const producerId of subs) {
      const producer = this._producers.get(producerId)
      if (producer) {
        result.push(producer)
      }
    }

    return result
  }

  /**
   * Получить всех активных продюсеров.
   */
  getAllProducers(): MediaProducer[] {
    return Array.from(this._producers.values())
  }

  /**
   * Очистить все подписки и продюсеры.
   */
  clear(): void {
    this._producers.clear()
    this._subscriptions.clear()
  }
}
