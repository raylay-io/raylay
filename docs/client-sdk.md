# Client SDK

`@raylay-io/client` is a framework-independent TypeScript SDK with zero UI dependencies and thin React and Vue bindings. Pick the entry point that matches what you are building:

## Package entry points

| Entry point | Key exports | When to use |
|---|---|---|
| `@raylay-io/client` | `RaylayClient`, `joinCall`, `Room`, `CallController`, `AudioSink`, `AudioLevelMonitor`, `createTransport`, `DataChannels`, `EdgeMesh`, `encodeCompactConnectionInfo`, `decodeConnectionInfo`, `createRoomStore`, `createIceServerProvider` | Main entry point — everything framework-free |
| `@raylay-io/client/react` | `useRaylay`, `useOnMessage`, `useOnBroadcast`, `useOnPeerChange` | React hooks for `RaylayClient` rooms |
| `@raylay-io/client/react-media` | `useMediaRoom`, `useCall` | React hooks for audio/video calls and call lifecycle |
| `@raylay-io/client/react-room` | `useRoom` | Unified React hook adapting relay and Edge rooms |
| `@raylay-io/client/react-edge` | `useEdgeHost`, `useEdgeClient` | React hooks for browser-hosted Edge data rooms |
| `@raylay-io/client/connection` | `useRoomConnection` | React hook for `EdgeSession` / QR connection setup |
| `@raylay-io/client/vue` | `useRaylayClient`, `useSfuRoom` | Vue 3 composables for rooms and media sessions |
| `@raylay-io/client/call` | `CallController`, `createCallController` | Tree-shakeable call invite/accept/decline/busy state machine |
| `@raylay-io/client/audio` | `AudioSink`, `createAudioSink` | Tree-shakeable hidden audio playback & autoplay recovery |
| `@raylay-io/client/transport` | `WsAdapter`, `SIGNALING_TYPES`, `isSignalingMessage`, `TransportAdapter` | Signaling transport interface and `RaylayClient` adapter |
| `@raylay-io/client/edge` | `EdgeHost`, `EdgeClient` | Browser-hosted WebRTC data channels |
| `@raylay-io/client/edge-session` | `EdgeSession` | Low-level P2P WebRTC media/data session |
| `@raylay-io/client/sfu` | `SfuSession` | Mesh ↔ SFU media session controller |

## Installation

```bash
npm install @raylay-io/client
# or
bun add @raylay-io/client
```

## Drop-in call in React

A 1:1 call and a small group call share the same `useMediaRoom` API. Pass any `TransportAdapter` wired to your own backend (or connect directly to a Raylay server):

```tsx
import { useMediaRoom } from '@raylay-io/client/react-media';

export function CallControls({ roomId, peerId, transport, iceServers }) {
  const call = useMediaRoom({ roomId, peerId, transport, iceServers, autoMic: true });

  return (
    <div>
      <span>{call.state} · {call.peers.length + 1} participants</span>
      <button onClick={call.toggleMic}>{call.micEnabled ? 'Mute' : 'Unmute'}</button>
      <button onClick={call.toggleCamera}>{call.cameraEnabled ? 'Stop camera' : 'Camera'}</button>
      {call.audioBlocked && <button onClick={call.resumeAudio}>Enable audio</button>}
      <button onClick={call.leave}>Leave</button>
    </div>
  );
}
```

## Server room vs media `Room`

- Use **`RaylayClient`** when a Raylay server owns room membership, shared JSON state, roles, and presence.
- Use **media `Room` / `joinCall()`** when you need camera, microphone, audio playback, speaking detection, and WebRTC tracks (over either a Raylay server or your own backend).

## Lifecycle rule

Subscribe before calling `connect()`, wait for `connected` or `reconnected` before relying on identity, and call `destroy()` when tearing down permanently:

```ts
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({ url, token });
const onState = ({ to }: { to: string }) => renderConnection(to);

client.on('state:change', onState);
client.connect();

// Teardown:
client.off('state:change', onState);
client.destroy();
```

`disconnect()` closes intentionally while keeping listeners and queued messages. `destroy()` stops reconnect timers, closes the socket, and clears listeners, peers, clock sync state, and buffers.

## Minimal Vanilla JS (no framework)

You can connect to any Raylay room directly with plain HTML and JavaScript — no React or Vue required:

```ts
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({
  url: 'ws://localhost:3802',
  token: 'your-access-or-host-token',
});

client.on('state:change', ({ to }) => console.log('State:', to));
client.on('connected', ({ peerId, roomId, role }) => {
  console.log('Connected:', { peerId, roomId, role });
});
client.on('peer:join', ({ peerId, role }) => console.log('Peer joined:', peerId, role));
client.on('peer:leave', ({ peerId }) => console.log('Peer left:', peerId));
client.on('broadcast', ({ from, payload }) => console.log('Broadcast:', from, payload));
client.on('error', ({ reason }) => console.error('Error:', reason));

client.connect();

// Later:
// client.destroy();
```

## Deep dives

- [Core SDK](./client-sdk-core.md) — `RaylayClient` options, methods, events, and backoff
- [React](./client-sdk-react.md) — all React hooks across rooms, media, and edge
- [Vue](./client-sdk-vue.md) — `useRaylayClient` and `useSfuRoom`
- [Embed calls in your app](./calls.md) — `joinCall`, `CallController`, `AudioSink`, `TransportAdapter`
- [Media sessions & SFU](./media-sessions.md) — `Room`, `SfuSession`, `EdgeSession`
- [Edge](./edge.md) — `DataChannels`, `EdgeMesh`, `EdgeHost` / `EdgeClient`
