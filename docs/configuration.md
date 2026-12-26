# Configuration

Everything is configured via environment variables. Defaults are sensible — most apps work without changing anything.

## Environment Variables

### Server Mode & HTTP

| Variable | Default | Description |
|---|---|---|
| `SERVER_MODE` | `hybrid` | Accepted room modes: `full`, `edge`, or `hybrid` |
| `HTTP_PORT` | `3801` | HTTP server port |
| `HOST` | `0.0.0.0` | Bind address (shared with WS) |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` / `X-Real-IP` behind a reverse proxy |

### API Key

| Variable | Default | Description |
|---|---|---|
| `API_KEY` | _(empty)_ | Protects room creation for regular app clients. When set, `create-room` accepts `x-api-key: <key>` or `Authorization: Bearer <key>`. When empty, the server runs in **open mode** for room creation. Generate one: `openssl rand -hex 32` |

### Superadmin

| Variable | Default | Description |
|---|---|---|
| `SUPERADMIN_TOKEN` | _(empty)_ | Protects operator and server-inspection surfaces. When set, `rooms`, `stats`, `delete`, room detail endpoints, and hidden observer WebSocket connections require `x-superadmin-token: <token>` (or `Authorization: Bearer <token>`). If unset, these paths fall back to `API_KEY` when present, otherwise they stay open. |

### WebSocket Server

| Variable | Default | Description |
|---|---|---|
| `WS_PORT` | `3802` | WebSocket server port |
| `WS_PUBLIC_URL` | _(empty)_ | Public WebSocket URL returned to clients (falls back to `ws://<host>:<WS_PORT>`) |
| `WS_MAX_MESSAGE_SIZE` | `65536` | Max incoming message size (bytes). 64 KB default |
| `WS_AUTH_TIMEOUT_MS` | `10000` | Auth timeout (ms). Disconnects unauthenticated clients after this |

### Rate Limiting

| Variable | Default | Description |
|---|---|---|
| `RATE_LIMIT_PER_SEC` | `50` | Max WebSocket messages per second per peer |
| `HTTP_RATE_LIMIT_CREATE_ROOM` | `10` | Max `POST /create-room` requests per minute per IP |
| `HTTP_RATE_LIMIT_RESOLVE_TOKEN` | `60` | Max `POST /resolve-token` requests per minute per IP |

### Room Settings

| Variable | Default | Description |
|---|---|---|
| `ROOM_MAX_PEERS` | `11` | Max peers per room (1 host + 10 clients) |
| `ROOM_MAX_AGE_MS` | `3600000` | Max room lifetime (1 hour) |
| `ROOM_EMPTY_IDLE_MS` | `600000` | Empty room idle timeout (10 min) |
| `ROOM_CLEANUP_INTERVAL_MS` | `60000` | Cleanup check interval (60 sec) |
| `ROOM_MAX_STATE_SIZE` | `65536` | Max room state JSON size in bytes (64 KB) |

### Storage

| Variable | Default | Description |
|---|---|---|
| `STORAGE_BACKEND` | `memory` | Storage backend: `memory` or `sqlite` |
| `SQLITE_PATH` | `./data/raylay.db` | SQLite database file path |

### CORS

| Variable | Default | Description |
|---|---|---|
| `CORS_ORIGINS` | `*` | Allowed origins (comma-separated). `*` = all |

### Logging

| Variable | Default | Description |
|---|---|---|
| `LOG_LEVEL` | `info` | Log level: `debug`, `info`, `warn`, `error` |
| `DEBUG` | `false` | Set to `true` for debug logging (if `LOG_LEVEL` not set) |

### Webhooks

| Variable | Default | Description |
|---|---|---|
| `WEBHOOK_URL` | _(empty)_ | Target URL for webhook events. Disabled if empty. |
| `WEBHOOK_SECRET` | _(empty)_ | HMAC-SHA256 secret for signing webhook payloads |
| `WEBHOOK_TIMEOUT_MS` | `5000` | Webhook HTTP request timeout (ms) |

### Presence

| Variable | Default | Description |
|---|---|---|
| `PRESENCE_MAX_SIZE` | `2048` | Maximum presence data size in bytes per peer |

### Cron / Alarms

| Variable | Default | Description |
|---|---|---|
| `CRON_ENABLED` | `false` | Enable room alarm scheduling |

### TURN / STUN

| Variable | Default | Description |
|---|---|---|
| `TURN_URLS` | _(empty)_ | Comma-separated STUN/TURN URLs (`stun:`, `turn:`, `turns:`) |
| `TURN_SHARED_SECRET` | _(empty)_ | Shared HMAC secret matching `coturn` (`use-auth-secret`) |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | Ephemeral TURN credential TTL in seconds |

### SFU (Experimental)

| Variable | Default | Description |
|---|---|---|
| `SFU_ENABLED` | `false` | Enable the embedded SFU signaling server |
| `SFU_PORT` | `3803` | SFU WebSocket port |
| `SFU_MAX_PEERS` | `10` | Max peers per SFU room |
| `SFU_CODECS` | `opus,red,ulaw,H264,VP8,VP9` | Allowed media codecs (comma-separated) |
| `SFU_ICE_HOST_ADDRESSES` | _(empty)_ | Public host IP(s) for SFU behind 1:1 NAT (comma-separated) |

## `.env` File

Create a `.env` file in the project root:

```dotenv
HTTP_PORT=3801
WS_PORT=3802
HOST=0.0.0.0

# Protect room creation (optional)
API_KEY=your-secret-key-here

# Protect operator / server-inspection endpoints (optional)
SUPERADMIN_TOKEN=your-superadmin-token-here

STORAGE_BACKEND=sqlite
SQLITE_PATH=./data/raylay.db

LOG_LEVEL=info
CORS_ORIGINS=https://myapp.com

ROOM_MAX_PEERS=20
ROOM_MAX_AGE_MS=7200000
ROOM_EMPTY_IDLE_MS=300000

WS_MAX_MESSAGE_SIZE=131072
WS_AUTH_TIMEOUT_MS=15000
RATE_LIMIT_PER_SEC=100

WEBHOOK_URL=https://myapi.com/webhooks
WEBHOOK_SECRET=my-secret
PRESENCE_MAX_SIZE=4096
```

## Configuration Object

Internally, `src/config.ts` reads all env vars and exports a typed, frozen config object:

```typescript
import { config } from '@/config';

config.http.port        // 3801
config.ws.port          // 3802
config.ws.maxMessageSize // 65536
config.storage.backend  // 'memory' | 'sqlite'
config.room.maxPeers    // 11
config.cors.origins     // ['*']
config.log.level        // 'info'
```

All values are parsed once at startup. Config is `as const` — fully immutable.
