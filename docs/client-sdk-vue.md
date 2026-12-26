# Client SDK — Vue

Vue 3 composables for `@raylay-io/client` live in `@raylay-io/client/vue`.

```bash
npm install @raylay-io/client
# or
bun add @raylay-io/client
```

## `useRaylayClient(options)`

Connects to a Raylay server room with reactive refs and cleans up automatically when the component unmounts.

```vue
<script setup lang="ts">
import { useRaylayClient } from '@raylay-io/client/vue';

const { state, peerId, roomId, peers, connect, disconnect } = useRaylayClient({
  url: 'wss://example.com/ws',
  token: roomToken,
  peerId: 'participant-a',
});

connect();
</script>

<template>
  <div>
    <p>State: {{ state }}</p>
    <p>Peer ID: {{ peerId }}</p>
    <p>Room: {{ roomId }}</p>
    <p>Peers: {{ peers.length }}</p>
    <button @click="disconnect">Disconnect</button>
  </div>
</template>
```

### Return value

| Property | Type | Description |
|---|---|---|
| `client` | `RaylayClient \| null` | Underlying `RaylayClient` instance |
| `state` | `Ref<ConnectionState>` | Connection state |
| `peerId` | `Ref<string \| null>` | Assigned peer ID |
| `roomId` | `Ref<string \| null>` | Connected room ID |
| `peers` | `Ref<PeerInfo[]>` | Known room peers |
| `connect` | `() => void` | Connect or reconnect |
| `disconnect` | `() => void` | Disconnect cleanly |

## `useSfuRoom(config)`

Composable for real-time media sessions (P2P mesh or server-side SFU).

```vue
<script setup lang="ts">
import { useSfuRoom } from '@raylay-io/client/vue';

const { tracks, peers, mode, state, publish, sendData, leave } = useSfuRoom({
  url: 'wss://example.com/sfu',
  token: roomToken,
});
</script>

<template>
  <div>
    <p>State: {{ state }} · Mode: {{ mode }} · Peers: {{ peers.length }}</p>
    <div v-for="[peerId, peerTracks] in Array.from(tracks.entries())" :key="peerId">
      <span>{{ peerId }} ({{ peerTracks.length }} tracks)</span>
    </div>
    <button @click="leave">Leave</button>
  </div>
</template>
```

### Parameters

| Parameter | Type | Description |
|---|---|---|
| `url` | `string` | Optional SFU WebSocket URL |
| `token` | `string` | Room access token |
| `transport` | `TransportAdapter` | Signaling transport (required for mesh mode) |
| `mode` | `'auto' \| 'mesh' \| 'sfu'` | Session topology mode |

### Return value

| Property | Type | Description |
|---|---|---|
| `session` | `Ref<SfuSession \| null>` | Underlying `SfuSession` instance |
| `tracks` | `Ref<Map<string, SfuTrackEvent[]>>` | Incoming remote tracks keyed by `peerId` |
| `peers` | `Ref<SfuPeerInfo[]>` | Connected media peers |
| `mode` | `Ref<'mesh' \| 'sfu'>` | Active transport topology |
| `dataMessages` | `Ref<Array<{ from: string; data: unknown }>>` | Incoming data-channel messages |
| `state` | `Ref<string>` | Session state |
| `publish` | `(track) => void` | Publish a local media track |
| `sendData` | `(data: unknown) => void` | Broadcast data to peers |
| `leave` | `() => void` | Leave and release tracks |

## See also

- [Core SDK](./client-sdk-core.md) — framework-agnostic `RaylayClient`
- [Media sessions & SFU](./media-sessions.md) — `Room` and `SfuSession` details
- [Edge & zero-server QR](./edge.md) — direct P2P data channels
