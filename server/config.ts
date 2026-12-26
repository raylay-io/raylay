function intEnv(value: string | undefined, fallback: number, min = 1): number {
  if (!value) {
    return fallback
  }
  const parsed = parseInt(value, 10)

  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback
}

export const config = {
  /** Server mode: 'full' | 'edge' | 'hybrid'
   *  - full:   standard relay rooms only (controller/broadcast)
   *  - edge:   signaling-only rooms (WebRTC data flows P2P)
   *  - hybrid: both full and edge rooms on the same server
   */
  mode: (process.env.SERVER_MODE || 'hybrid') as 'full' | 'edge' | 'hybrid',

  /** HTTP server */
  http: {
    port: intEnv(process.env.HTTP_PORT, 3801, 0),
    host: process.env.HOST || '0.0.0.0',
    /** Trust X-Forwarded-For / X-Real-IP. Only enable behind a known reverse proxy. */
    trustProxy: process.env.TRUST_PROXY === 'true',
  },

  /** WebSocket server */
  ws: {
    port: intEnv(process.env.WS_PORT, 3802, 0),
    host: process.env.HOST || '0.0.0.0',
    /** Max incoming message size in bytes (64 KB) */
    maxMessageSize: intEnv(process.env.WS_MAX_MESSAGE_SIZE, 65536),
    /** Auth timeout (ms): disconnect client if not authenticated */
    authTimeoutMs: intEnv(process.env.WS_AUTH_TIMEOUT_MS, 10000),
    /** Public URL the Edge shell / clients should connect to. When unset, falls back to `ws://<host-header>:<ws.port>`. */
    publicUrl: process.env.WS_PUBLIC_URL || '',
  },

  /** Rate limiting */
  rateLimit: {
    /** Max messages per second from a single peer */
    messagesPerSecond: intEnv(process.env.RATE_LIMIT_PER_SEC, 50),
  },

  /** HTTP rate limiting */
  httpRateLimit: {
    /** Max create-room requests per minute per IP */
    createRoomPerMinute: intEnv(process.env.HTTP_RATE_LIMIT_CREATE_ROOM, 10),
    /** Max resolve-token requests per minute per IP */
    resolveTokenPerMinute: intEnv(process.env.HTTP_RATE_LIMIT_RESOLVE_TOKEN, 60),
  },

  /** Room settings */
  room: {
    /** Max peers per room (1 host + N clients) */
    maxPeers: intEnv(process.env.ROOM_MAX_PEERS, 11),
    /** Max room age (ms) — default 1 hour */
    maxAgeMs: intEnv(process.env.ROOM_MAX_AGE_MS, 3600000),
    /** Empty room idle time before deletion (ms) — default 10 min */
    emptyIdleMs: intEnv(process.env.ROOM_EMPTY_IDLE_MS, 600000),
    /** Auto-cleanup interval (ms) — default 60 sec */
    cleanupIntervalMs: intEnv(process.env.ROOM_CLEANUP_INTERVAL_MS, 60000),
    /** Max room state JSON size in bytes (default: 64 KB) */
    maxStateSizeBytes: intEnv(process.env.ROOM_MAX_STATE_SIZE, 65536),
  },

  /** Storage backend: 'memory' | 'sqlite' */
  storage: {
    backend: (process.env.STORAGE_BACKEND || 'memory') as 'memory' | 'sqlite',
    /** SQLite database file path (used when backend = 'sqlite') */
    sqlitePath: process.env.SQLITE_PATH || './data/raylay.db',
  },

  /** CORS */
  cors: {
    /** Allowed origins (comma-separated). '*' = all */
    origins: process.env.CORS_ORIGINS?.split(',').map((s) => s.trim()) || ['*'],
  },

  /** Logging */
  log: {
    level: (process.env.LOG_LEVEL ?? (process.env.DEBUG === 'true' ? 'debug' : 'info')) as
      | 'debug'
      | 'info'
      | 'warn'
      | 'error',
  },

  /** Webhooks — fire HTTP POST on events */
  webhooks: {
    /** Target URL for webhook events. Disabled if empty. */
    url: process.env.WEBHOOK_URL || '',
    /** Secret for HMAC-SHA256 signature (X-Webhook-Signature header) */
    secret: process.env.WEBHOOK_SECRET || '',
    /** Timeout for webhook HTTP calls (ms) */
    timeoutMs: parseInt(process.env.WEBHOOK_TIMEOUT_MS || '5000', 10),
  },

  /** Presence settings */
  presence: {
    /** Maximum presence object size in bytes */
    maxSizeBytes: parseInt(process.env.PRESENCE_MAX_SIZE || '2048', 10),
  },

  /** TURN/STUN для WebRTC-клиентов и SFU. В production обязателен TURN_URLS. */
  turn: {
    /** Список URL через запятую: stun:, turn:, turns:. Нет небезопасного внешнего default. */
    urls: process.env.TURN_URLS || '',
    /** Общее HMAC-секрет coturn (`use-auth-secret`). Не отдаётся клиенту. */
    sharedSecret: process.env.TURN_SHARED_SECRET || '',
    /** Время жизни REST credentials в секундах. */
    credentialTtlSeconds: parseInt(process.env.TURN_CREDENTIAL_TTL_SECONDS || '3600', 10),
  },

  /** API key — protects room-management endpoints when set.
   *  If empty, anyone can create/list/delete rooms (open mode).
   *  Tip: generate one with `openssl rand -hex 32`.
   */
  apiKey: process.env.API_KEY || '',

  /** Superadmin token — protects operator/server-inspection paths when set.
   *  When present, room browsing, stats, room inspection, and hidden observer
   *  connections require this token instead of the regular API key.
   */
  superadminToken: process.env.SUPERADMIN_TOKEN || '',

  /** Cron / scheduled alarms */
  cron: {
    /** Enable room alarm scheduling */
    enabled: process.env.CRON_ENABLED === 'true',
  },

  /** SFU (Selective Forwarding Unit) settings */
  sfu: {
    /** Enable SFU rooms (requires @raylay-io/sfu) */
    enabled: process.env.SFU_ENABLED === 'true',
    /** SFU WebSocket port for media signalling */
    port: parseInt(process.env.SFU_PORT || '3803', 10),
    /** Max peers per SFU room */
    maxPeers: parseInt(process.env.SFU_MAX_PEERS || '10', 10),
    /** Allowed codecs (comma-separated) */
    codecs: process.env.SFU_CODECS || 'opus,red,ulaw,H264,VP8,VP9',
    /** ICE-серверы для SFU; использует единый TURN_URLS без внешнего default. */
    stunServers: process.env.TURN_URLS || '',
    /** Публичные host-адреса SFU (через запятую) для окружений за NAT. */
    iceAdditionalHostAddresses: (process.env.SFU_ICE_HOST_ADDRESSES || '')
      .split(',').map((host) => host.trim()).filter(Boolean),
  },
} as const
