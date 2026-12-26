# Client SDK — React

Raylay ships dedicated React entry points so you only pull in the hooks you need:

| Entry point | Hooks | Purpose |
|---|---|---|
| `@raylay-io/client/react` | `useRaylay`, `useOnMessage`, `useOnBroadcast`, `useOnPeerChange` | WebSocket room state, peers, and messaging (`RaylayClient`) |
| `@raylay-io/client/react-media` | `useMediaRoom`, `useCall` | Audio/video calls, speaking detection, autoplay recovery, and call invite lifecycle |
| `@raylay-io/client/react-room` | `useRoom` | Unified room hook adapting between relay and Edge modes |
| `@raylay-io/client/react-edge` | `useEdgeHost`, `useEdgeClient` | Browser-hosted WebRTC data-channel rooms |
| `@raylay-io/client/connection` | `useRoomConnection` | Connection helper for `EdgeSession` and QR handshakes |

## Room hooks (`@raylay-io/client/react`)

### `useRaylay(options)`

Connects to a Raylay server room on mount, cleans up on unmount, and reconnects automatically when `url` or `token` changes.

```tsx
import { useRaylay, useOnBroadcast, useOnPeerChange } from '@raylay-io/client/react';

export function CollaborativeRoom({ token }: { token: string }) {
  const {
    client,
    state,
    peerId,
    roomId,
    peers,
    roomState,
    send,
    broadcast,
    relay,
    setRoomState,
  } = useRaylay({
    url: 'ws://localhost:3802',
    token,
  });

  useOnBroadcast(client, (msg) => {
    console.log('Broadcast:', msg.payload);
  });

  useOnPeerChange(client, {
    onJoin: ({ peerId: id }) => console.log(`${id} joined`),
    onLeave: ({ peerId: id }) => console.log(`${id} left`),
  });

  return (
    <div>
      <p>{state} · room {roomId} · {peers.length} peers</p>
      <button onClick={() => relay('all', { type: 'ping' })}>Send event</button>
      <button onClick={() => setRoomState({ ...roomState, updatedAt: Date.now() })}>
        Update state
      </button>
    </div>
  );
}
```

### Event subscription hooks

- `useOnMessage(client, handler)` — subscribe to direct messages (`send`).
- `useOnBroadcast(client, handler)` — subscribe to host broadcasts (`broadcast`).
- `useOnPeerChange(client, { onJoin, onLeave })` — subscribe to peer joins and leaves.

## Media & call hooks (`@raylay-io/client/react-media`)

`useMediaRoom` composes `Room`, `AudioSink`, `AudioLevelMonitor`, and a reactive snapshot store. `useCall` wraps `CallController` for ringing, accept/decline, busy, and timeout flows.

```tsx
import { useMediaRoom, useCall } from '@raylay-io/client/react-media';

export function CallScreen({ transport, myUserId, peerUserId }) {
  const calls = useCall({ selfId: myUserId, transport });
  const room = useMediaRoom({
    roomId: calls.current?.callId,
    peerId: myUserId,
    transport,
    autoJoin: false,
  });

  if (calls.state === 'idle') {
    return <button onClick={() => calls.call(peerUserId)}>Call</button>;
  }
  if (calls.state === 'incoming') {
    return (
      <div>
        <button onClick={calls.accept}>Accept</button>
        <button onClick={calls.decline}>Decline</button>
      </div>
    );
  }

  return (
    <div>
      <p>{room.peers.length + 1} in call</p>
      {room.audioBlocked && <button onClick={room.resumeAudio}>Enable sound</button>}
      <button onClick={room.toggleMic}>{room.micEnabled ? 'Mute' : 'Unmute'}</button>
      <button onClick={calls.hangup}>Hang up</button>
    </div>
  );
}
```

See [Embed calls in your app](./calls.md) for the complete `TransportAdapter` and TURN setup.

## Edge & adaptive hooks

- `useRoom` (`@raylay-io/client/react-room`) — unified hook for apps that switch between server relay and Edge rooms.
- `useEdgeHost` / `useEdgeClient` (`@raylay-io/client/react-edge`) — React bindings for `EdgeHost` and `EdgeClient`.
- `useRoomConnection` (`@raylay-io/client/connection`) — manages `EdgeSession` handshakes and compact QR invites; see [Edge & zero-server QR](./edge.md).
