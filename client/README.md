# @raylay-io/client

TypeScript client SDK for **Raylay** — sync shared room state, add WebRTC audio/video calls over any backend, or pair two devices directly without a server.

- **Framework-agnostic core** (`sideEffects: false`) — zero UI dependencies in the main entry point.
- **Multi-runtime ESM** — works in modern browsers, **Node.js 18+**, **Bun**, and **Deno** (standard ESM with explicit `.js` imports and `NodeNext`-compatible types).
- **Optional React & Vue bindings** — tree-shaken behind dedicated subpaths.
- **Works with or without Raylay Server** — plug in your own WebSocket via `createTransport`, connect directly via `EdgeSession`, or pair with Raylay Server.

## Install

```bash
npm install @raylay-io/client
# or
bun add @raylay-io/client
```

---

## Quick examples

### 1. Receive room state from Raylay Server

Pass the WebSocket URL of your Raylay Server and the participant token issued by your backend. Guests receive the latest state immediately on join and on every subsequent update.

```ts
import { RaylayClient } from '@raylay-io/client';

export function watchSlides(url: string, accessToken: string) {
  const guest = new RaylayClient({ url, token: accessToken, peerId: 'participant-b' });

  guest.on('room:state', ({ state }) => {
    console.log('Current slide:', state.slide);
  });

  guest.connect();
  return () => guest.destroy();
}
```

### 2. Add a WebRTC call over your existing backend

Adapt your existing WebSocket or signaling channel with `createTransport`, then call `joinCall`:

```ts
import { joinCall } from '@raylay-io/client';

const call = await joinCall({
  roomId: 'standup',
  peerId: 'participant-a',
  transport,
  mic: true,
});

call.on('peer.joined', ({ peerId }) => console.log('Joined:', peerId));
call.on('speaking', ({ peerId, speaking }) => console.log(peerId, speaking));

// Leave and release devices:
call.leave();
```

While the call is active, use `await call.listDevices()` to build input pickers.
Pass an `audioinput` device ID to `call.switchMic(deviceId)` or a `videoinput`
ID to `call.switchCamera(deviceId)`. Omit the ID to cycle through available
inputs. Both methods preserve mute. Refresh the list on `devicechange`.
Use `await call.getMediaStats()` to read bitrate, FPS, packet loss, jitter, and
overall/per-peer connection quality (`excellent | good | fair | poor | unknown`),
and listen to `reconfiguring` while `auto` mode transitions from mesh to SFU.

### 3. Pair two devices without a server (`EdgeSession`)

```ts
import { EdgeSession } from '@raylay-io/client';

const host = new EdgeSession();
host.on('data', (msg) => console.log('Received:', msg));
await host.prepare();
const offer = host.getConnectionInfo();

const guest = new EdgeSession();
const answer = await guest.join(offer);
await host.acceptAnswer(answer);

guest.sendData({ type: 'ping' });
```

---

## Entry points

| Import path | What it exports | Peer dependency |
| --- | --- | --- |
| `@raylay-io/client` | `RaylayClient`, `joinCall`, `Room`, `CallController`, `createTransport`, `EdgeSession`, `EdgeMesh`, `AudioSink`, `AudioLevelMonitor`, `IceServerProvider` | None |
| `@raylay-io/client/react` | `useRaylay` hook for `RaylayClient` | `react >= 18` |
| `@raylay-io/client/react-media` | `useMediaRoom` hook for WebRTC audio/video calls | `react >= 18` |
| `@raylay-io/client/react-room` | `useRoom` hook for room state & presence | `react >= 18` |
| `@raylay-io/client/react-edge` | React hooks for `EdgeHost` / `EdgeClient` | `react >= 18` |
| `@raylay-io/client/vue` | Vue 3 composables (`useRaylayClient`, `useSfuRoom`) | `vue >= 3` |
| `@raylay-io/client/call` | `CallController` (invite / accept / decline / busy) | None |
| `@raylay-io/client/audio` | `AudioSink` (autoplay recovery for remote tracks) | None |
| `@raylay-io/client/transport` | `WsAdapter`, `TransportAdapter`, signaling helpers | None |
| `@raylay-io/client/edge` | `EdgeHost`, `EdgeClient` | None |
| `@raylay-io/client/edge-session` | `EdgeSession` | None |
| `@raylay-io/client/sfu` | `SfuSession` | None |

---

## Documentation

Full guides, protocols, and self-hosting docs live in the [Raylay repository](https://github.com/raylay-io/raylay):

- [Quickstart](https://github.com/raylay-io/raylay/blob/main/docs/getting-started.md)
- [Embed calls in your app](https://github.com/raylay-io/raylay/blob/main/docs/calls.md)
- [Collaborative rooms & state](https://github.com/raylay-io/raylay/blob/main/docs/rooms-and-state.md)
- [Edge & zero-server QR pairing](https://github.com/raylay-io/raylay/blob/main/docs/edge.md)
