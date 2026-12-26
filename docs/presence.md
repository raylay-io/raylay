# Presence API

Track who's online, cursor positions, status indicators, and custom presence data — broadcast automatically to all peers in a room.

## Overview

The Presence API lets each peer publish arbitrary presence data that is automatically broadcast to all other peers in the room. Common use cases:

- **Cursor tracking** — show other users' cursors on a canvas
- **Online status** — "typing...", "idle", "active"
- **User info** — name, avatar, color
- **Selection** — which element a user has selected

## WebSocket Messages

### Update Presence

Send `update-presence` to set/update your presence data. Data is **merged** with existing presence (partial updates).

```json
{
  "type": "update-presence",
  "data": {
    "cursor": { "x": 150, "y": 300 },
    "name": "Alice",
    "status": "active"
  }
}
```

The server broadcasts a `presence-update` to all other peers:

```json
{
  "type": "presence-update",
  "peerId": "123e4567-e89b-12d3-a456-426614174000",
  "data": {
    "cursor": { "x": 150, "y": 300 },
    "name": "Alice",
    "status": "active"
  }
}
```

### Get All Presence

Request current presence for all peers in the room:

```json
{ "type": "get-presence" }
```

Server responds with `presence-list`:

```json
{
  "type": "presence-list",
  "peers": [
    {
      "peerId": "123e4567-...",
      "data": { "cursor": { "x": 150, "y": 300 }, "name": "Alice" }
    },
    {
      "peerId": "456f7890-...",
      "data": { "name": "Bob", "status": "idle" }
    }
  ]
}
```

## Configuration

| Env Variable | Default | Description |
|---|---|---|
| `PRESENCE_MAX_SIZE` | `2048` | Maximum presence object size in bytes |

## Client Usage (WebSocket)

Presence frames (`update-presence` / `get-presence`) are WebSocket protocol messages sent over an authenticated room socket:

```typescript
// After authenticating on ws://localhost:3802:
socket.send(JSON.stringify({
  type: 'update-presence',
  data: { cursor: { x: mouseX, y: mouseY }, name: 'participant-a' },
}));

socket.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.type === 'presence-update') {
    console.log(`${msg.peerId} updated presence:`, msg.data);
  }
  if (msg.type === 'presence-list') {
    for (const peer of msg.peers) {
      console.log(peer.peerId, peer.data);
    }
  }
});
```

::: tip Using `RaylayClient`
If you are using `RaylayClient` for high-frequency cursor or status broadcasts without raw socket access, you can also send ephemeral presence payloads via `client.relay('all', { type: 'cursor', x, y })`.
:::

## Lifecycle

- Presence data is stored **in-memory** per connection
- When a peer disconnects, their presence is automatically removed
- On reconnect, presence starts empty (client should re-send)
- Presence is scoped to the room — no cross-room presence
