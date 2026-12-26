# Use cases

## 1. Add calls to an existing app (without a new backend)

**Scenario:** You already have a chat app, support desk, CRM, or LMS with user authentication and a WebSocket / Socket.IO / Pusher / Phoenix channel. You want 1:1 or small-group voice/video calls without migrating your backend to a third-party media platform.

- **What you use:** `@raylay-io/client` (`createTransport`, `joinCall` or `Room` + `CallController` + `AudioSink`, or `useMediaRoom` / `useCall` in React).
- **What your backend does:** Forwards one opaque `rtc-signal` message type between authenticated users and mints short-lived TURN credentials (e.g. `coturn`). Zero call state in your database.
- **Next step:** Follow [Embed calls in your app](./calls.md).

## 2. Build a custom interactive room

**Scenario:** You are building a multiplayer lobby, collaborative whiteboard, live poll, synced presentation, or team workshop tool. You need room membership, host vs participant roles, shared state for late joiners, ephemeral cursors/presence, and reliable reconnects.

- **What you use:** Self-hosted Raylay server (`bun run dev` or Docker) + `RaylayClient` (or `@raylay-io/client/react` / `@raylay-io/client/vue`).
- **Included by default:** `POST /create-room` token minting, 4 canonical roles (`host`, `cohost`, `client`, `viewer`), host-owned shared JSON state, presence, typed messages (`send`, `relay`, `broadcast`), and exponential reconnect backoff.
Run `bun examples/quickstart.js` with the server running to see the state round trip.
- **Next step:** Follow [Quickstart](./getting-started.md) and [Collaborative rooms & state](./rooms-and-state.md).

## 3. Pair devices by QR

One device creates a WebRTC offer and the other returns an answer. Pass both through QR codes or another channel your app controls. Once the data channel opens, the devices can exchange messages directly.

Read [Edge and direct data](./edge.md) for policies, compact QR payloads and ICE configuration.
