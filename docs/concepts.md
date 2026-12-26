# Core concepts

The server owns membership and shared state. A browser can also manage its own media session over an existing signaling channel.

<RaylayDiagram name="concepts" caption="The client manages its connection to the server and its local media tracks." />

## 1. Server rooms and media sessions

| Concept | Created by | Lifetime | Owns |
|---|---|---|---|
| **Server Room** | `POST /create-room` | Until expiry or deletion | Tokens, participants, roles, shared JSON state, presence, message routing |
| **Media `Room`** | `joinCall()` or `new Room()` in a browser | Until `leave()` / `destroy()` | Local mic/camera tracks, peer WebRTC connections (mesh or SFU), media events |

You can use these independently:
- Use **Media `Room` alone** over your own backend (`TransportAdapter`) without running a Raylay server.
- Use **Server Room + `RaylayClient`** with your own custom React/Vue/Vanilla UI.

## 2. Tokens, identity, and roles

When you create a Server Room (`POST /create-room`), the server returns a `roomId`, a `hostToken`, and an `accessToken`.

- **Tokens select the room and initial role.** Clients connect to the WebSocket endpoint and authenticate with a token — the room ID is never passed in the WebSocket URL. Treat both tokens as secrets.
- **`peerId` identifies a participant.** Clients can request a `peerId` and the SDK reuses it across reconnects so peers stay recognizable.
- **Four canonical roles:** `host`, `cohost`, `client`, and `viewer`.
  - `host` and `cohost` own authoritative actions (`broadcast`, `setRoomState`, moderation/role changes).
  - `client` participates in the room (`relay`, `send`, presence, proposing actions).
  - `viewer` receives updates in read-only mode.

## 3. Messaging, shared state, and presence

Raylay separates three kinds of real-time data so you do not overload one mechanism for everything:

| Mechanism | Scope | Persistence | Best for |
|---|---|---|---|
| **Messages** (`send`, `relay`, `broadcast`, `signal`) | Ephemeral JSON or binary frames | Not stored | Chat messages, domain operations, WebRTC signaling, game/tool actions |
| **Shared State** (`setRoomState`) | One JSON object per room | Kept for room lifetime (and in SQLite if enabled); sent to late joiners | Current slide, active poll, room topic, mode flags |
| **Presence** (`update-presence`) | Per-participant metadata | Ephemeral (cleared on disconnect) | Cursors, raised hands, typing indicators, live status |

::: tip State is replacement, not CRDT
`setRoomState(next)` replaces the entire room state object and is restricted to authorized roles (`host` / `cohost` by default). For high-frequency collaborative edits (like drawing strokes or rich text), emit lightweight operations over `relay` or `DataChannels` and snapshot to state periodically.
:::

## 4. Room modes and data paths

A Server Room runs in one of three modes:

- **`broadcast`** — Symmetric collaboration: participants can relay events to peers while host-only operations remain guarded.
- **`controller`** — Hub-and-spoke: participants send input to the host; the host broadcasts authoritative updates.
- **`edge`** — Server authenticates peers and relays WebRTC signaling; application data flows directly over host-led WebRTC data channels.

In Raylay, **Edge** always refers to device-side or local-network coordination (direct WebRTC DataChannels, zero-server `EdgeMesh`, or a LAN host), not cloud edge workers. On the client side, `DataChannels` lets you declare per-channel routing policies (`server`, `direct-preferred`, or `direct-only`) so latency-sensitive streams can take direct P2P paths while critical state stays on the server.

## 5. Media & calls topology

<RaylayDiagram name="media" caption="Media sessions start as direct P2P mesh for small groups and can escalate to the experimental server SFU when configured." />

- **Signaling is decoupled from media.** Media sessions talk through a `TransportAdapter` — either Raylay's built-in `WsAdapter` or a 10-line `createTransport(...)` wrapper around your existing WebSocket.
- **Mesh by default:** Up to `meshThreshold` participants connect directly browser-to-browser.
- **Optional SFU:** When an SFU URL is supplied (`sfu/`), `auto` mode escalates larger rooms to server-forwarded RTP tracks.
- **TURN is required for real-world NAT traversal:** Both mesh and SFU need STUN/TURN (`coturn`) outside local networks. Raylay's server can mint ephemeral HMAC credentials at `POST /turn-credentials`.
