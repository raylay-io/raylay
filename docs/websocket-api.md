# WebSocket API

Connect to the WebSocket server (default: `ws://localhost:3802`).

## Authentication

Every connection MUST authenticate within `WS_AUTH_TIMEOUT_MS` (default: 10 seconds) or it will be disconnected.

### Auth Request

```json
{
  "type": "auth",
  "token": "access-or-host-token",
  "peerId": "optional-custom-peer-id"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `type` | `"auth"` | Yes | Fixed |
| `token` | `string` | Yes | Room `accessToken` or `hostToken` |
| `peerId` | `string` | No | Custom peerId. If omitted, a deterministic ID is generated from the token hash |

### Auth Response

```json
{
  "type": "authenticated",
  "peerId": "00000000-0000-0117-8474-438219862843",
  "role": "host",
  "roomId": "675df6ee071f903d410cf0d5487796a8",
  "isReconnect": false,
  "mode": "broadcast"
}
```

The `mode` field indicates the room mode: `controller`, `broadcast`, or `edge`. In edge mode, only signaling messages are allowed — see [Edge Mode](./edge.md).

After authentication, if the room has state, you'll also receive:
```json
{
  "type": "room-state",
  "state": { "key": "value" }
}
```

---

## Message Types

### Signaling (WebRTC)

Used for WebRTC peer-to-peer connection establishment.

```json
{"type": "offer",  "to": "target-peer-id", "payload": {"sdp": "..."}}
{"type": "answer", "to": "target-peer-id", "payload": {"sdp": "..."}}
{"type": "ice",    "to": "target-peer-id", "payload": {"candidate": "..."}}
```

The server forwards these to the target peer, adding a `from` field.

---

### Relay

Send data through the server to one or more peers.

```json
{
  "type": "relay",
  "target": "all" | "host" | "specific-peer-id",
  "payload": { "any": "data" },
  "reliable": true
}
```

| Target | Description |
|---|---|
| `"all"` | All peers in the room except sender |
| `"host"` | Only the host peer |
| `"peer-id"` | A specific peer by ID |

---

### Broadcast (Host Only)

Broadcast payload to all peers. Only the host can send this.

```json
{
  "type": "broadcast",
  "payload": { "gameState": "..." }
}
```

Received by other peers as:
```json
{
  "type": "broadcast",
  "from": "host-peer-id",
  "payload": { "gameState": "..." }
}
```

---

### Direct Message

Send a message to a specific peer.

```json
{
  "type": "message",
  "to": "target-peer-id",
  "payload": { "text": "hello" }
}
```

Received as:
```json
{
  "type": "message",
  "from": "sender-peer-id",
  "payload": { "text": "hello" }
}
```

---

### Room State (Host Only)

Set or update the room state. Automatically broadcast to all peers.

```json
{
  "type": "set-room-state",
  "state": { "level": 1, "settings": { "difficulty": "hard" } }
}
```

All peers (including new connections) receive:
```json
{
  "type": "room-state",
  "state": { "level": 1, "settings": { "difficulty": "hard" } }
}
```

---

### Per-Connection State

Each connection can store arbitrary state visible to other peers.

**Set your state:**
```json
{
  "type": "set-connection-state",
  "state": { "name": "Alice", "color": "#ff0000" },
  "merge": true
}
```

`merge: true` merges with existing state; `merge: false` (default) replaces it.

Response:
```json
{
  "type": "connection-state-updated",
  "state": { "name": "Alice", "color": "#ff0000" }
}
```

Other peers receive:
```json
{
  "type": "peer-state-changed",
  "peerId": "sender-peer-id",
  "state": { "name": "Alice", "color": "#ff0000" }
}
```

**Query state:**
```json
{
  "type": "get-connection-state",
  "peerId": "optional-peer-id"
}
```

Response:
```json
{
  "type": "connection-state",
  "peerId": "target-peer-id",
  "state": { "name": "Alice", "color": "#ff0000" }
}
```

---

### Connection Tags

Tag your connection for filtered message delivery.

**Set tags:**
```json
{
  "type": "set-tags",
  "tags": ["team-red", "vip"]
}
```

**Send to tagged peers:**
```json
{
  "type": "tagged-relay",
  "tags": ["team-red"],
  "match": "any",
  "payload": { "action": "team-update" }
}
```

| `match` | Description |
|---|---|
| `"any"` (default) | Deliver to peers matching **at least one** tag |
| `"all"` | Deliver to peers matching **all** tags |

---

### Get Peers

Request the list of connected peers.

```json
{ "type": "get-peers" }
```

Response:
```json
{
  "type": "peers-list",
  "peers": [
    {
      "peerId": "abc123",
      "role": "host",
      "connectionType": "webrtc",
      "networkLocation": "local"
    }
  ]
}
```

---

### Ping/Pong

Measure server latency.

```json
{ "type": "ping", "timestamp": 1700000000000 }
```

Response:
```json
{ "type": "pong", "latency": 12 }
```

---

## Binary Messages

Send binary data (ArrayBuffer/Buffer) for high-performance scenarios.

### Protocol

The first byte indicates the target type:

| Byte 0 | Target | Remaining bytes |
|---|---|---|
| `0x00` | All peers | Payload data |
| `0x01` | Host only | Payload data |
| `0x02` | Specific peer | Bytes 1-36: peerId (ASCII), bytes 37+: payload |

### Received Format

Incoming binary messages are prefixed with a sender header:

```
[0xFF][36-byte ASCII peerId][payload...]
```

- Byte 0: always `0xFF` (sender header marker)
- Bytes 1-36: sender's peerId in ASCII
- Bytes 37+: original payload

---

## Server Events

Events sent by the server:

| Type | When |
|---|---|
| `authenticated` | After successful auth |
| `room-state` | Room state update |
| `peer_connected` | New peer joined |
| `peer_reconnected` | Peer reconnected |
| `peer_disconnected` | Peer left |
| `peers-list` | Response to `get-peers` |
| `error` | Error occurred |
| `pong` | Response to `ping` |
| `connection-state-updated` | Own state was set |
| `connection-state` | Response to state query |
| `peer-state-changed` | Another peer's state changed |
| `tags-updated` | Own tags were set |

---

## Error Codes

| Reason | Description |
|---|---|
| `invalid_token` | Auth token not recognized |
| `auth_timeout` | No auth within timeout |
| `not_authenticated` | Message before auth |
| `rate_limited` | Too many messages per second |
| `invalid_json` | Unparseable message |
| `unknown_message_type` | Unrecognized type |
| `not_authorized_for_broadcast` | Non-host tried to broadcast |
| `not_authorized_for_room_state` | Non-host tried to set room state |
| `target_peer_not_found` | Direct message target offline |
| `room_not_found` | Room no longer exists |
| `connection_rejected` | Blocked by onConnect hook |
| `blocked_by_middleware` | Blocked by middleware pipeline |
| `edge_mode_no_relay` | Relay/broadcast/state messages not allowed in edge rooms |
| `internal_error` | Unexpected server error |

---

## Rate Limiting

Each peer is limited to `RATE_LIMIT_PER_SEC` messages per second (default: 50). Exceeding the limit returns `rate_limited` errors until the next second.

## Max Message Size

Incoming messages are limited to `WS_MAX_MESSAGE_SIZE` bytes (default: 64 KB). The WebSocket server will close connections that exceed this limit.
