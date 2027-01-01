<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/public/raylay-wordmark-dark.svg">
    <img alt="Raylay" src="docs/public/raylay-wordmark.svg" width="207">
  </picture>
</h1>

**Connect people and devices inside your JavaScript or TypeScript app.** Sync shared room state, add WebRTC audio/video calls to an existing backend, or pair two nearby devices without a server.

Raylay has two clear parts:

- **`@raylay-io/client`** — the TypeScript client SDK you embed in your app (plain JS, React, or Vue). Standard ESM that runs in browsers, **Node.js 18+**, **Bun**, and **Deno**, with your own signaling channel, Raylay Server, or peer-to-peer with no server at all.
- **Raylay Server** — an optional self-hosted **Bun** server (also ships as a single compiled binary or Docker image) you run when you want ready-made rooms, tokens, presence, shared state, WebRTC signaling, TURN credentials, and an optional experimental SFU.

```text
Your App (Browser / JS / React / Vue)
  └── @raylay-io/client
        ├── Own backend      → createTransport() + joinCall() / Room
        ├── No server (QR)   → EdgeSession / EdgeMesh (WebRTC DataChannel)
        └── Raylay Server    → RaylayClient + HTTP/WS rooms + optional SFU
```

---

## Try a shared room in 30 seconds

In this example, a host sets `slide: 3`, a guest joins and receives the current slide from room state, replies back to the host, and both clients disconnect.

With [Bun](https://bun.sh/) installed, start the local server from the repository root:

```sh
bun install
HOST=127.0.0.1 bun run dev
```

In a second terminal in the same directory, run the two-participant script:

```sh
bun examples/quickstart.js
```

You should see:

```text
participant-b saw slide 3
```

Change `slide: 3` to `slide: 4` in [`examples/quickstart.js`](./examples/quickstart.js) and run it again. Stop the server with `Ctrl+C` when done.

[How the quickstart works](./docs/getting-started.md) · [Rooms & state](./docs/rooms-and-state.md) · [HTTP API](./docs/http-api.md)

---

## Choose your starting point

| What you want to build | Start with | What you run |
| --- | --- | --- |
| **Keep participants in sync** (state, presence, messages) | [`RaylayClient`](./docs/rooms-and-state.md) | Raylay Server (Bun or [Docker](./docs/deployment.md)) |
| **Add a call to an existing app** (1:1 or small group) | [`createTransport` + `joinCall`](./docs/calls.md) | Your existing WebSocket / signaling backend |
| **Pair two nearby devices** (QR / copy-paste, no backend) | [`EdgeSession` / `EdgeMesh`](./docs/edge.md) | Static pages only — devices connect directly |

---

## Code examples

### 1. Sync room state (`RaylayClient`)

Your backend creates a room via `POST /create-room` and hands each participant their own token (`hostToken` for the host, `accessToken` for guests). Guests automatically receive the latest state even if they join late.

```ts
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({
  url: 'ws://127.0.0.1:3802',
  token: accessToken,
  peerId: 'participant-b',
});

client.on('room:state', ({ state }) => {
  console.log('Current slide:', state.slide);
});

client.on('peer:join', ({ peerId }) => {
  console.log('Joined:', peerId);
});

client.connect();

// Call client.destroy() when leaving the room.
```

### 2. Add a WebRTC call over your own backend (`joinCall`)

No Raylay server is required. Wrap your existing WebSocket or messaging channel with [`createTransport`](./docs/calls.md#wiring-the-transport) and pass it to `joinCall`:

```ts
import { joinCall } from '@raylay-io/client';

const call = await joinCall({
  roomId: 'standup',
  peerId: 'participant-a',
  transport, // your TransportAdapter
  mic: true,
});

call.on('peer.joined', ({ peerId }) => console.log('Joined:', peerId));
call.on('speaking', ({ peerId, speaking }) => console.log(peerId, speaking));

// Mute, toggle video, or leave:
call.toggleMic();
call.leave();
```

Or in React with [`@raylay-io/client/react-media`](./docs/client-sdk-react.md):

```tsx
import { useMediaRoom } from '@raylay-io/client/react-media';

export function CallBar({ roomId, peerId, transport, iceServers }) {
  const call = useMediaRoom({ roomId, peerId, transport, iceServers, autoMic: true });

  return (
    <div>
      <span>{call.state} · {call.peers.length + 1} in call</span>
      <button onClick={call.toggleMic}>{call.micEnabled ? 'Mute' : 'Unmute'}</button>
      <button onClick={call.toggleCamera}>{call.cameraEnabled ? 'Stop video' : 'Start video'}</button>
      <button onClick={call.leave}>Leave</button>
    </div>
  );
}
```

See [Embed calls in your app](./docs/calls.md) for `CallController` (ringing / accept / decline / busy), `AudioSink`, `AudioLevelMonitor`, and TURN credentials.

### 3. Pair two devices without a server (`EdgeSession`)

Exchange a compact offer and answer via QR code, link, or chat — once connected, messages and media travel directly peer-to-peer:

```ts
import { EdgeSession } from '@raylay-io/client';

// Device A: create an invitation
const host = new EdgeSession();
host.on('data', (payload) => console.log('From device B:', payload));
await host.prepare();
const offer = host.getConnectionInfo(); // compact string for QR / copy-paste

// Device B: accept the invitation and produce an answer
const guest = new EdgeSession();
guest.on('data', (payload) => console.log('From device A:', payload));
const answer = await guest.join(offer);

// Device A: complete the handshake
await host.acceptAnswer(answer);

// Once open, send messages directly over WebRTC DataChannel
guest.sendData({ type: 'hello', from: 'device-b' });
```

---

## What Raylay Server provides

When you choose to run **Raylay Server** (locally via `bun run dev`, as a single compiled binary, or via [Docker](./docs/deployment.md)):

- **HTTP room management:** create/delete rooms, issue `host` and `guest` tokens, 6-character host PINs, role updates, snapshots, and OpenAPI docs (`/docs`).
- **WebSocket room hub:** token auth, presence (`peer:join` / `peer:leave`), host-owned `roomState` with late-join sync, `broadcast`, `relay`, direct messages, and clock sync.
- **WebRTC signaling & TURN:** trusted `offer`/`answer`/`ice` forwarding and short-lived `coturn` credentials (`/turn-credentials`).
- **Persistence & extensibility:** In-memory or SQLite storage, rate limiting, API-key & admin auth, webhooks, lifecycle hooks, middleware, `/healthz`, and `/metrics`.
- **Optional SFU (`sfu/`, experimental):** single-node WebRTC RTP/RTCP router for group calls larger than P2P mesh.

---

## Repository layout

```text
raylay/
├── client/       # @raylay-io/client — framework-free TypeScript SDK + React/Vue bindings
├── server/       # Raylay Server — HTTP API, WebSocket hub, TURN credentials, SQLite/Memory
├── sfu/          # @raylay-io/sfu — experimental single-node WebRTC SFU
├── examples/     # quickstart.js — two-participant terminal example
├── specs/        # OpenAPI 3.0 specification for the HTTP API
└── docs/         # VitePress documentation site
```

## Documentation

[Read the documentation](https://raylay.justanorange.net/).

- [What is Raylay](https://raylay.justanorange.net/overview.html) · [Core concepts](https://raylay.justanorange.net/concepts.html) · [Use cases](https://raylay.justanorange.net/use-cases.html)
- [Quickstart](https://raylay.justanorange.net/getting-started.html) · [Client SDK](https://raylay.justanorange.net/client-sdk.html) · [Calls](https://raylay.justanorange.net/calls.html) · [Edge & QR](https://raylay.justanorange.net/edge.html)
- [HTTP API](https://raylay.justanorange.net/http-api.html) · [WebSocket API](https://raylay.justanorange.net/websocket-api.html) · [Deployment](https://raylay.justanorange.net/deployment.html) · [Security](https://raylay.justanorange.net/security.html)
- Full map: [`docs/README.md`](./docs/README.md)

## Local checks

```sh
bun run typecheck   # Server, Client SDK, and SFU
bun run lint        # ESLint across all sources
bun run docs:build  # Build VitePress documentation
bun run ci          # Run all checks and builds
```

## License

[MIT](./LICENSE)
