/*
 * @raylay-io/client — Typed EventEmitter
 * Minimal typed event emitter for Raylay client.
 */

export type EventHandler<T = unknown> = (data: T) => void

/**
 * Minimal typed EventEmitter — works in browser and Node.
 * No external dependencies, framework-agnostic.
 *
 * @example
 * ```ts
 * const emitter = new TypedEmitter<{ event: { data: string } }>();
 * emitter.on('event', (msg) => console.log(msg.data));
 * emitter.emit('event', { data: 'hello' });
 * ```
 */
export class TypedEmitter<EventMap extends { [K in keyof EventMap]: unknown }> {
  private _handlers = new Map<keyof EventMap, Set<EventHandler<never>>>()

  on<K extends keyof EventMap>(event: K, handler: EventHandler<EventMap[K]>): this {
    let set = this._handlers.get(event)
    if (!set) {
      set = new Set()
      this._handlers.set(event, set)
    }
    set.add(handler)

    return this
  }

  once<K extends keyof EventMap>(event: K, handler: EventHandler<EventMap[K]>): this {
    const wrapper: EventHandler<EventMap[K]> = (data) => {
      this.off(event, wrapper)
      handler(data)
    }

    return this.on(event, wrapper)
  }

  off<K extends keyof EventMap>(event: K, handler: EventHandler<EventMap[K]>): this {
    this._handlers.get(event)?.delete(handler)

    return this
  }

  removeAllListeners(event?: keyof EventMap): this {
    if (event) {
      this._handlers.delete(event)
    } else {
      this._handlers.clear()
    }

    return this
  }

  protected emit<K extends keyof EventMap>(event: K, data: EventMap[K]): boolean {
    const handlers = this._handlers.get(event) as Set<EventHandler<EventMap[K]>> | undefined
    if (!handlers || handlers.size === 0) {
      return false
    }

    for (const fn of handlers) {
      try {
        fn(data)
      } catch {
        // swallow handler errors to protect the event loop
      }
    }

    return true
  }

  listenerCount(event: keyof EventMap): number {
    return this._handlers.get(event)?.size ?? 0
  }
}
