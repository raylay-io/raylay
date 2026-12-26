/*
 * @raylay-io/sfu — минимальный типизированный emitter без внешних зависимостей.
 */

export type SfuEventHandler<T> = (data: T) => void

export class SfuEmitter<EventMap extends Record<string, unknown>> {
  private readonly _handlers = new Map<keyof EventMap, Set<SfuEventHandler<never>>>()

  on<K extends keyof EventMap>(event: K, handler: SfuEventHandler<EventMap[K]>): this {
    let set = this._handlers.get(event)
    if (!set) {
      set = new Set()
      this._handlers.set(event, set)
    }
    set.add(handler as SfuEventHandler<never>)

    return this
  }

  off<K extends keyof EventMap>(event: K, handler: SfuEventHandler<EventMap[K]>): this {
    this._handlers.get(event)?.delete(handler as SfuEventHandler<never>)

    return this
  }

  protected emit<K extends keyof EventMap>(event: K, data: EventMap[K]): boolean {
    const handlers = this._handlers.get(event)
    if (!handlers || handlers.size === 0) {
      return false
    }

    for (const fn of handlers) {
      try {
        (fn as SfuEventHandler<EventMap[K]>)(data)
      } catch { /* swallow handler errors */ }
    }

    return true
  }
}
