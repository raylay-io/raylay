# Architecture

This page covers the internal runtime boundaries of a self-hosted Raylay deployment. For the high-level mental model, start with [Core concepts](./concepts.md).

## Runtime boundaries

<RaylayDiagram name="concepts" caption="The client connects to a server room over WebSocket." />

- **Server (`server/`):** Owns HTTP room lifecycle, token verification, WebSocket membership, relay/broadcast rules, shared state size limits, rate limiting, cleanup timers, TURN credential minting, and management APIs.
- **Client SDK (`client/`):** Owns WebSocket connection state, authentication handshake, reconnect backoff, outbound buffering, `DataChannels`, `EdgeMesh`, and WebRTC media session orchestration. UI frameworks stay strictly outside the core bundle.

## Room modes vs `SERVER_MODE`

Each room is created with a `mode`, while the server deployment sets `SERVER_MODE`:

| Room `mode` | Behavior |
|---|---|
| `broadcast` | Participants relay events across the room; host-only operations (`broadcast`, `setRoomState`, moderation) remain restricted |
| `controller` | Non-host participants send input to the host; the host owns broadcasts and state |
| `edge` | Server handles authentication and WebRTC signaling; application data flows over host-led WebRTC data channels |

`SERVER_MODE` (`full`, `edge`, or `hybrid` — default `hybrid`) controls which room modes a server instance accepts.

## State and persistence

A Server Room holds one current JSON object (`roomState`, capped by `ROOM_MAX_STATE_SIZE`, default 64 KB).

- Authorized roles (`host`, `cohost`) replace the object atomically via `setRoomState`.
- Late joiners receive the current value immediately after authentication.
- With `STORAGE_BACKEND=memory`, rooms are lost on restart. With `STORAGE_BACKEND=sqlite`, room metadata and state persist across restarts.
- Edge room state is held by the host browser process and ends when the host leaves.

::: note Not a CRDT engine
State replacement is intentionally simple and predictable. Applications that need concurrent multi-user document editing should exchange domain operations over `relay` or `DataChannels` (or pair Raylay with a CRDT such as Yjs).
:::

## Media topology

<RaylayDiagram name="media" caption="Mesh mode runs directly between browsers; auto mode escalates to sfu/ when an SFU URL is configured." />

- **Mesh (default):** Peer-to-peer connections between browsers via a `TransportAdapter` (`WsAdapter` or your own backend). Best for 1:1 and small groups up to `meshThreshold`.
- **SFU (`sfu/`, experimental):** Single-node selective forwarding unit built on `werift` (RTP/RTCP forwarding, roster, auto-subscribe, trickle ICE). Runs on `SFU_PORT` (`3803`) when `SFU_ENABLED=true`.
- **NAT traversal:** Production deployments behind firewalls require STUN/TURN (`coturn`). See [TURN / STUN](./turn.md).

## Extensibility boundaries

Custom server-side logic belongs in [Lifecycle hooks](./lifecycle-hooks.md), [Middleware](./middleware.md), or an external service called via [Webhooks](./webhooks.md).
