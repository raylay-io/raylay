# HTTP API

The HTTP server runs on port `3801` by default (configurable via `HTTP_PORT`).

## Endpoints

### Health Check

```
GET /healthz
```

Response:
```json
{
  "status": "ok",
  "uptime": 1234.56
}
```

---

### API Documentation

```
GET /api-docs
```

Returns the OpenAPI YAML specification.

---

### Create Room

```
POST /create-room
Content-Type: application/json
```

Request body:
```json
{
  "mode": "broadcast",
  "relayEnabled": true
}
```

| Field | Type | Default | Description |
|---|---|---|---|
| `mode` | `"broadcast"` \| `"controller"` \| `"edge"` | `"broadcast"` | Room mode |
| `relayEnabled` | `boolean` | `true` | Enable server relay |

Response (`200`):
```json
{
  "roomId": "675df6ee071f903d410cf0d5487796a8",
  "accessToken": "a1b2c3d4...",
  "hostToken": "e5f6g7h8...",
  "mode": "broadcast",
  "relayEnabled": true
}
```

Error (`400`):
```json
{
  "error": "invalid_input",
  "message": "Invalid mode"
}
```

---

### List Rooms

```
GET /rooms
```

Response:
```json
[
  {
    "id": "675df6ee...",
    "mode": "broadcast",
    "relayEnabled": true,
    "peerCount": 3,
    "hostId": "00000000-0000-0117-8474-438219862843",
    "createdAt": 1700000000000,
    "updatedAt": 1700000060000
  }
]
```

> **Note:** This endpoint does not return tokens. Tokens are only returned on creation.

---

### Get Room Details

```
GET /rooms/:id
```

Response (`200`):
```json
{
  "id": "675df6ee...",
  "mode": "broadcast",
  "relayEnabled": true,
  "hostId": "00000000-0000-0117-8474-438219862843",
  "state": { "level": 1 },
  "peers": [
    {
      "peerId": "00000000-0000-0117-8474-438219862843",
      "role": "host",
      "connectionType": "webrtc",
      "networkLocation": "local",
      "lastSeen": 1700000060000
    }
  ],
  "peerCount": 1,
  "createdAt": 1700000000000,
  "updatedAt": 1700000060000
}
```

Error (`404`):
```json
{
  "error": "not_found",
  "message": "Room not found"
}
```

---

### Delete Room

```
DELETE /rooms/:id
```

Response (`200`):
```json
{
  "success": true,
  "roomId": "675df6ee..."
}
```

Error (`404`):
```json
{
  "error": "not_found",
  "message": "Room not found"
}
```

---

### Get Room Peers

```
GET /rooms/:id/peers
```

Response (`200`):
```json
[
  {
    "peerId": "00000000-0000-0117-8474-438219862843",
    "role": "host",
    "connectionType": "webrtc",
    "networkLocation": "local",
    "lastSeen": 1700000060000
  }
]
```

---

### Server Stats

```
GET /stats
```

Response:
```json
{
  "totalRooms": 15,
  "activeRooms": 8,
  "totalPeers": 42,
  "uptime": 3600.0,
  "memoryUsage": {
    "rss": 52428800,
    "heapTotal": 20971520,
    "heapUsed": 15728640,
    "external": 1048576,
    "arrayBuffers": 524288
  }
}
```

---

### Additional Endpoints

Beyond the core room CRUD above, the HTTP server exposes:

| Method & Path | Purpose | Auth |
|---|---|---|
| `POST /resolve-token` | Resolve a room token into `{ roomId, role, mode, app }` | Public (rate-limited) |
| `POST /turn-credentials` | Mint short-lived `coturn` HMAC-SHA1 `iceServers` for a room token | Room token |
| `GET /rooms/:id/permissions` | Return caller's role and effective permissions | Room token |
| `POST /rooms/:id/peers/:peerId/role` | Update a peer's role (`cohost`, `client`, `viewer`) and push live WS `role-updated` | Host token or admin |
| `GET /rooms/:id/audit` | Read room audit trail | Host token or admin |
| `GET /rooms/:id/snapshot` | Read stored room snapshots | Room token or admin |
| `POST /rooms/:id/snapshot` | Save a room state snapshot | Host token or admin |
| `GET /admin/events` | Server-Sent Events stream (heartbeat / admin channel) | Admin token |
| `POST /admin/rooms/:id/peers/:peerId/kick` | Remove a peer and immediately close their live WS & SFU sockets | Host token or admin |
| `GET /info` | Server version, mode, limits, and enabled features | Public |
| `GET /metrics` | Prometheus-compatible metrics snapshot | Admin token (when configured) |

---

## CORS

CORS is configured via the `CORS_ORIGINS` environment variable. Default: `*` (all origins).

```bash
CORS_ORIGINS=https://example.com,https://staging.example.com
```
