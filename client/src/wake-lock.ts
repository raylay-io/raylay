/**
 * @raylay-io/client — Screen Wake Lock helper
 *
 * Удерживает экран устройства активным, когда браузер (особенно смартфон)
 * выступает хостом Edge-комнаты. Безопасно деградирует в no-op в средах
 * без поддержки Screen Wake Lock API.
 */

export interface WakeLockController {
  /** Текущее состояние блокировки сна экрана. */
  isActive(): boolean;
  /** Принудительно освободить Wake Lock и отписаться от visibilitychange. */
  release(): Promise<void>;
  /** Подписаться на смену активности блокировки. */
  onChange(listener: (active: boolean) => void): () => void;
}

interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener?: (type: 'release', listener: () => void) => void;
  removeEventListener?: (type: 'release', listener: () => void) => void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

/**
 * Запрашивает Screen Wake Lock и автоматически восстанавливает его
 * при возвращении вкладки в фокус (visibilitychange).
 */
export async function acquireScreenWakeLock(): Promise<WakeLockController> {
  const listeners = new Set<(active: boolean) => void>()
  let sentinel: WakeLockSentinelLike | null = null
  let active = false
  let disposed = false

  const notify = (next: boolean) => {
    if (active === next) {
      return
    }
    active = next

    for (const listener of listeners) {
      try {
        listener(active)
      } catch { /* noop */ }
    }
  }

  const handleSentinelRelease = () => {
    sentinel = null
    notify(false)
  }

  const request = async (): Promise<void> => {
    if (disposed) {
      return
    }
    const nav = typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorWithWakeLock) : null
    if (!nav?.wakeLock?.request) {
      return
    }

    try {
      const next = await nav.wakeLock.request('screen')
      if (disposed) {
        await next.release().catch(() => {})

        return
      }
      sentinel = next
      sentinel.addEventListener?.('release', handleSentinelRelease)
      notify(true)
    } catch {
      notify(false)
    }
  }

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && !sentinel && !disposed) {
      void request()
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibility)
  }

  await request()

  return {
    isActive: () => active,
    onChange(listener) {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
    async release() {
      disposed = true
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
      const current = sentinel
      sentinel = null
      if (current) {
        current.removeEventListener?.('release', handleSentinelRelease)

        try {
          await current.release()
        } catch { /* noop */ }
      }
      notify(false)
      listeners.clear()
    },
  }
}
