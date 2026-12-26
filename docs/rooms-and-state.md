# Collaborative rooms & state

A Server Room is a running real-time session created over HTTP and joined over WebSocket. This guide covers tokens, the client connection lifecycle, messaging patterns, shared JSON state, roles, and reconnect behavior.

## 1. Creating a room and issuing tokens

`POST /create-room` creates a room and returns a `roomId`, a `hostToken`, a participant `accessToken`, the `mode`, and `relayEnabled`.

- **`hostToken`** authenticates the room owner (`host` role).
- **`accessToken`** authenticates guests (`client` role by default).
- **Treat both tokens as secrets.** The token selects the room; clients never pass a room ID in the WebSocket URL.
- **`peerId`** identifies a participant and is reused automatically by `RaylayClient` on reconnect.

## 2. Connection lifecycle

<RaylayDiagram name="lifecycle" caption="RaylayClient state transitions from initial connect() through authentication, reconnect backoff, and clean shutdown." />

`connected` means the WebSocket opened; wait for `authenticated` before treating the session as ready. Initial authentication emits the `connected` event; a successful retry emits `reconnected`.

- Invalid or expired tokens emit `error` and **stop automatic retry** (retrying the same credentials cannot succeed).
- Network drops emit `disconnected` with `willReconnect: true`, then `reconnecting`.
- Call `disconnect()` for an intentional pause, or `destroy()` for permanent teardown (stops timers, closes socket, clears listeners and queued messages).

## 3. Messaging patterns

| SDK call | Recipient | Typical use |
|---|---|---|
| `send(peerId, payload)` | One participant | Private / direct application message |
| `relay('all', payload)` | All room peers | Symmetric collaborative event (chat, cursor, stroke) |
| `relay('host', payload)` | Host only | Participant input in `controller` mode |
| `broadcast(payload)` | All room peers (host/cohost only) | Authoritative update |
| `signal(type, peerId, payload)` | One participant | WebRTC offer, answer, ICE, reconnect |

Payloads are JSON objects (binary framing is also supported at the WebSocket protocol level). The server validates the envelope and routes the payload without imposing an application schema — include a `type` or version field when multiple client versions share a room.

## 4. Shared room state

`setRoomState(next)` **replaces** the current room state object — it does not deep-merge with the previous value. All connected participants receive `room:state`, and late joiners receive the latest snapshot immediately after authentication.

```ts
client.on('room:state', ({ state }) => render(state));

function updateTopic(topic: string) {
  client.setRoomState({ ...client.roomState, topic });
}
```

- Only authorized roles (`host` / `cohost`) can set state.
- Payloads larger than `ROOM_MAX_STATE_SIZE` bytes are rejected.
- For high-frequency edits (drawing, typing), broadcast lightweight domain operations over `relay` or `DataChannels` and write periodic state snapshots instead of replacing a large object on every keystroke.

## 5. Roles and permissions

The server and SDK share four canonical peer roles:

| Role | Typical responsibilities |
|---|---|
| `host` | Owns room state, `broadcast`, moderation, and role changes |
| `cohost` | Elevated participant with host-like state and moderation rights |
| `client` | Standard participant (`relay`, `send`, presence) |
| `viewer` | Read-only observer |

Always enforce sensitive actions on the server or host authority — never rely on hidden UI controls alone.

## 6. Reconnect and outbound buffering

By default, `RaylayClient` retries transient network failures with exponential backoff and jitter while preserving the assigned `peerId`. Outbound messages sent while unauthenticated are queued up to `maxBufferSize` (oldest entries are dropped when full).

::: warning Stale buffered commands
The outbound buffer is a convenience for brief drops, not durable delivery. For time-sensitive actions, disable buffering or attach an operation ID, revision, and timestamp so receivers can ignore obsolete commands.
:::

## 7. Presence

Presence is ephemeral per-participant metadata (cursors, availability, raised hand), separate from room state and automatically cleared on disconnect. Keep each payload within `PRESENCE_MAX_SIZE`. See [Presence](./presence.md).
