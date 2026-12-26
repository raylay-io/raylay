/*
 * @raylay-io/client — Поставщик ICE-серверов
 * Короткоживущие TURN-креденшелы нужно обновлять посреди длинной сессии.
 * Провайдер кеширует их, обновляет заранее и сообщает об обновлении, чтобы
 * приложение переприменило конфигурацию к живым соединениям.
 */

import { TypedEmitter } from './emitter.js'

export interface IceCredentials {
  iceServers: RTCIceServer[];
  /** Время жизни выданных креденшелов в секундах. */
  ttlSeconds?: number;
}

export interface IceServerProviderOptions {
  /** Запросить свежие креденшелы у своего бэкенда. */
  fetch(): Promise<IceCredentials>;
  /** За сколько секунд до истечения обновлять (по умолч. 60). */
  refreshMarginSeconds?: number;
  /** Источник времени, подменяется в тестах. */
  now?: () => number;
  /** Обновлять по таймеру в фоне (по умолч. true). */
  autoRefresh?: boolean;
}

export interface IceServerProviderEventMap {
  refresh: { iceServers: RTCIceServer[] };
  error: { reason: string };
}

export class IceServerProvider extends TypedEmitter<IceServerProviderEventMap> {
  private readonly _opts: Required<Omit<IceServerProviderOptions, 'fetch'>> & { fetch: () => Promise<IceCredentials> }
  private _cached: RTCIceServer[] | null = null
  private _expiresAt = 0
  private _inFlight: Promise<RTCIceServer[]> | null = null
  private _timer: ReturnType<typeof setTimeout> | null = null
  private _destroyed = false

  constructor(options: IceServerProviderOptions) {
    super()
    this._opts = {
      fetch: options.fetch,
      refreshMarginSeconds: options.refreshMarginSeconds ?? 60,
      now: options.now ?? (() => Date.now()),
      autoRefresh: options.autoRefresh ?? true,
    }
  }

  /** Актуальные ICE-серверы: из кеша либо свежий запрос. */
  async get(): Promise<RTCIceServer[]> {
    if (this._destroyed) {
      throw new Error('IceServerProvider destroyed')
    }
    if (this._cached && this._opts.now() < this._expiresAt) {
      return this._cached
    }

    return this.refresh()
  }

  /** Принудительно запросить новые креденшелы. */
  async refresh(): Promise<RTCIceServer[]> {
    if (this._destroyed) {
      throw new Error('IceServerProvider destroyed')
    }
    if (this._inFlight) {
      return this._inFlight
    }

    this._inFlight = Promise.resolve().then(() => this._opts.fetch())
      .then((credentials) => {
        if (this._destroyed) {
          throw new Error('IceServerProvider destroyed')
        }
        const ttl = credentials.ttlSeconds ?? 0
        this._cached = credentials.iceServers
        this._expiresAt = ttl > 0
          ? this._opts.now() + Math.max(0, ttl - this._opts.refreshMarginSeconds) * 1000
          : 0
        this._scheduleRefresh(ttl)
        this.emit('refresh', { iceServers: credentials.iceServers })

        return credentials.iceServers
      })
      .catch((error: unknown) => {
        this.emit('error', { reason: error instanceof Error ? error.message : String(error) })
        throw error
      })
      .finally(() => {
        this._inFlight = null
      })

    return this._inFlight
  }

  destroy(): void {
    this._destroyed = true
    if (this._timer) {
      clearTimeout(this._timer)
    }
    this._timer = null
    this._cached = null
    this.removeAllListeners()
  }

  private _scheduleRefresh(ttlSeconds: number): void {
    if (!this._opts.autoRefresh || this._destroyed || ttlSeconds <= 0) {
      return
    }
    if (this._timer) {
      clearTimeout(this._timer)
    }
    const delay = Math.max(1, ttlSeconds - this._opts.refreshMarginSeconds) * 1000
    this._timer = setTimeout(() => {
      void this.refresh().catch(() => {})
    }, delay);
    // Таймер обновления не должен удерживать процесс в Node/Bun.
    (this._timer as unknown as { unref?: () => void }).unref?.()
  }
}

/** Создать поставщика ICE-серверов поверх собственного эндпоинта креденшелов. */
export function createIceServerProvider(options: IceServerProviderOptions): IceServerProvider {
  return new IceServerProvider(options)
}

/**
 * Источник ICE-серверов: статический список, управляемый провайдер с автообновлением
 * или асинхронная функция получения креденшелов.
 */
export type IceServerSource =
  | RTCIceServer[]
  | IceServerProvider
  | (() => Promise<RTCIceServer[] | IceCredentials>)

/** Разрешить любой поддерживаемый источник ICE-серверов в готовый массив `RTCIceServer[]`. */
export async function resolveIceServers(source?: IceServerSource): Promise<RTCIceServer[]> {
  if (!source) {
    return []
  }
  if (Array.isArray(source)) {
    return source
  }
  if (typeof source === 'function') {
    const result = await source()

    return Array.isArray(result) ? result : result.iceServers
  }

  return source.get()
}

export interface RoomIceServerProviderOptions extends Omit<IceServerProviderOptions, 'fetch'> {
  /** Базовый HTTP URL control plane (без токена в URL). */
  httpUrl: string;
  /** Токен комнаты, отправляется только в POST body. */
  token: string;
  /** Таймаут всего запроса, включая чтение body (по умолчанию 10 секунд). */
  timeoutMs?: number;
  /** Внешняя отмена запросов (например, при выходе из комнаты). */
  signal?: AbortSignal;
  /** Подмена HTTP-клиента для тестов или окружения. */
  fetch?: typeof globalThis.fetch;
}

/** Поставщик краткоживущих TURN credentials из control plane комнаты. */
export function createRoomIceServerProvider(options: RoomIceServerProviderOptions): IceServerProvider {
  let endpoint: URL

  try {
    endpoint = new URL('turn-credentials', options.httpUrl.replace(/\/$/, '') + '/')
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      throw new Error()
    }
  } catch {
    throw new Error('Invalid TURN credentials HTTP URL')
  }

  if (!options.token) {
    throw new Error('Room token is required for TURN credentials')
  }
  const timeoutMs = options.timeoutMs ?? 10000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30000) {
    throw new Error('TURN credentials timeout must be between 1 and 30000 milliseconds')
  }
  const fetchRequest = options.fetch ?? globalThis.fetch

  return new IceServerProvider({
    autoRefresh: options.autoRefresh,
    refreshMarginSeconds: options.refreshMarginSeconds,
    now: options.now,
    fetch: async () => {
      const controller = new AbortController()
      let timedOut = false
      const requestError = (fallback: string) => {
        if (timedOut) {
          return new Error('TURN credentials request timed out')
        }

        return new Error(controller.signal.aborted ? 'TURN credentials request aborted' : fallback)
      }
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
      const abort = () => controller.abort()
      options.signal?.addEventListener('abort', abort, { once: true })
      if (options.signal?.aborted) {
        controller.abort()
      }

      try {
        // Ошибки fetch и ответ сервера не попадают в сообщение: в них могут быть токены.
        let response: Response

        try {
          response = await fetchRequest(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: options.token }),
            signal: controller.signal,
          })
        } catch {
          throw requestError('TURN credentials request failed')
        }

        if (!response.ok) {
          throw new Error(`TURN credentials request failed (HTTP ${response.status})`)
        }
        let credentials: unknown

        try {
          credentials = await response.json()
        } catch {
          throw requestError('Invalid TURN credentials response')
        }

        const raw = credentials as { iceServers?: unknown; ttlSeconds?: unknown; ttl?: unknown } | null
        const ttl = raw?.ttlSeconds ?? raw?.ttl
        const servers = raw?.iceServers
        if (!Array.isArray(servers) || servers.length === 0 || !servers.every(server => {
          if (!server || typeof server !== 'object') {
            return false
          }
          const entry = server as Partial<RTCIceServer>
          const urls = typeof entry.urls === 'string' ? [entry.urls] : entry.urls

          return Array.isArray(urls) && urls.length > 0 && urls.every(url => typeof url === 'string' && /^(stun|stuns|turn|turns):/.test(url))
            && (entry.username === undefined || typeof entry.username === 'string')
            && (entry.credential === undefined || typeof entry.credential === 'string')
        }) || typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
          throw new Error('Invalid TURN credentials response')
        }

        return { iceServers: servers as RTCIceServer[], ttlSeconds: ttl }
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
      }
    },
  })
}
