/*
 * @raylay-io/client — createTransport
 * Фабрика TransportAdapter поверх произвольного канала доставки сообщений.
 *
 * Приложение описывает только две вещи: как отправить сообщение наружу и как
 * подписаться на входящие. Всё остальное — фильтрация чужого трафика,
 * буферизация на время переподключения канала и очистка — берёт на себя SDK.
 */

import type { SignalingMessage, TransportAdapter } from './transport-adapter.js'
import { isSignalingMessage } from './transport-adapter.js'

export interface CreateTransportOptions {
  /** Отправить сигнальное сообщение наружу (в свой сокет, шину, канал). */
  send(message: SignalingMessage): void;
  /**
   * Подписаться на входящие сообщения канала.
   * Обработчику можно отдавать любой трафик — не сигнальные сообщения
   * отбрасываются самим адаптером. Вернуть функцию отписки, если она есть.
   */
  subscribe(deliver: (raw: unknown) => void): (() => void) | void;
  /**
   * Готов ли канал прямо сейчас. Пока возвращает false, исходящие сообщения
   * копятся в буфере и уходят при `flush()`.
   */
  isReady?: () => boolean;
  /** Максимум сообщений в буфере, старейшие вытесняются (по умолч. 100). */
  maxBufferSize?: number;
}

/** TransportAdapter с управляемым буфером исходящих сообщений. */
export interface CustomTransport extends TransportAdapter {
  /** Отправить всё накопленное, если канал снова готов. */
  flush(): void;
  /** Сколько сообщений ждёт отправки. */
  readonly pendingCount: number;
}

const DEFAULT_MAX_BUFFER_SIZE = 100

/**
 * Создать TransportAdapter поверх собственного канала связи.
 *
 * @example
 * ```ts
 * const transport = createTransport({
 *   send: (message) => socket.send(JSON.stringify({ kind: 'rtc', message })),
 *   subscribe: (deliver) => {
 *     const onMessage = (event) => deliver(JSON.parse(event.data).message);
 *     socket.addEventListener('message', onMessage);
 *     return () => socket.removeEventListener('message', onMessage);
 *   },
 *   isReady: () => socket.readyState === WebSocket.OPEN,
 * });
 * ```
 */
export function createTransport(options: CreateTransportOptions): CustomTransport {
  const maxBufferSize = Math.max(0, options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE)
  const handlers = new Set<(message: SignalingMessage) => void>()
  const buffer: SignalingMessage[] = []
  let destroyed = false

  const deliver = (raw: unknown): void => {
    if (destroyed) {
      return
    }
    if (!isSignalingMessage(raw)) {
      return
    }
    const message: SignalingMessage = {
      type: raw.type,
      payload: raw.payload,
      from: raw.from,
      to: raw.to,
    }

    for (const handler of handlers) {
      try {
        handler(message)
      } catch { /* ошибка обработчика не рвёт канал */ }
    }
  }

  const unsubscribe = options.subscribe(deliver) ?? undefined

  const isReady = (): boolean => (options.isReady ? options.isReady() : true)

  const flush = (): void => {
    if (destroyed) {
      return
    }

    while (buffer.length > 0 && isReady()) {
      options.send(buffer.shift()!)
    }
  }

  return {
    onMessage(handler) {
      if (destroyed) {
        return
      }
      handlers.add(handler)
    },

    offMessage(handler) {
      handlers.delete(handler)
    },

    send(message) {
      if (destroyed) {
        return
      }
      if (!isReady()) {
        buffer.push(message)

        while (buffer.length > maxBufferSize) {
          buffer.shift()
        }

        return
      }
      flush()
      options.send(message)
    },

    flush,

    get pendingCount() {
      return buffer.length
    },

    destroy() {
      if (destroyed) {
        return
      }
      destroyed = true
      handlers.clear()
      buffer.length = 0
      unsubscribe?.()
    },
  }
}
