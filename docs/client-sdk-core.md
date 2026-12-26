# Client SDK — Core

The `@raylay-io/client` package gives your app real-time superpowers in a few lines of code.

- **Auto-reconnect** — exponential backoff with jitter, transparent to your app
- **Message buffering** — sends queue while offline, flushes on reconnect
- **Framework-agnostic core** — `RaylayClient` works with any JS environment
- **Zero dependencies** — browser-native WebSocket under the hood
- **TypeScript-first** — fully typed events, options, and state

## Installation

```bash
npm install @raylay-io/client
# or
bun add @raylay-io/client
```

## Basic Usage

```typescript
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({
  url: 'ws://localhost:3802',
  token: 'your-access-or-host-token',
});

// Listen for events
client.on('connected', ({ peerId, role, roomId }) => {
  console.log(`Connected as ${role} (${peerId}) in room ${roomId}`);
});

client.on('message', ({ from, payload }) => {
  console.log(`Message from ${from}:`, payload);
});

client.on('broadcast', ({ from, payload }) => {
  console.log(`Broadcast from ${from}:`, payload);
});

client.on('peer:join', ({ peerId, role }) => {
  console.log(`${peerId} joined as ${role}`);
});

client.on('peer:leave', ({ peerId }) => {
  console.log(`${peerId} left`);
});

client.on('error', ({ reason }) => {
  console.error(`Error: ${reason}`);
});

// Connect
client.connect();
```

## Options

```typescript
interface RaylayClientOptions {
  /** WebSocket server URL */
  url: string;
  /** Room access token or host token */
  token: string;
  /** Custom peerId (optional) */
  peerId?: string;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean;
  /** Max reconnect attempts (default: Infinity) */
  maxReconnectAttempts?: number;
  /** Base delay for exponential backoff in ms (default: 500) */
  reconnectBaseDelay?: number;
  /** Max delay between reconnects in ms (default: 30000) */
  reconnectMaxDelay?: number;
  /** Buffer messages while disconnected (default: true) */
  bufferWhileDisconnected?: boolean;
  /** Max buffered messages (default: 100) */
  maxBufferSize?: number;
  /** Connection timeout in ms (default: 10000) */
  connectTimeout?: number;
  /** Join without announcing peer presence to other participants (requires adminToken) */
  hidden?: boolean;
  /** Server superadmin token for privileged observer/admin connections */
  adminToken?: string;
}
```

## Methods

### `connect()`

Open WebSocket connection and authenticate. Safe to call multiple times.

### `disconnect()`

Gracefully close. Will NOT auto-reconnect.

### `destroy()`

Disconnect + remove all listeners + clear buffer.

### `send(to, payload)`

Send a direct message to a specific peer.

```typescript
client.send('peer-id', { action: 'move', x: 100, y: 200 });
```

### `relay(target, payload, reliable?)`

Relay message to one or more peers.

```typescript
client.relay('all', { action: 'update', data: '...' });
client.relay('host', { action: 'input', key: 'w' });
client.relay('specific-peer-id', { action: 'whisper', text: 'hi' });
```

### `broadcast(payload)`

Broadcast to all peers (host only).

```typescript
client.broadcast({ gameState: { score: 42 } });
```

### `setRoomState(state)`

Set room state (host only).

```typescript
client.setRoomState({ level: 2, map: 'desert' });
```

### `signal(type, to, payload?)`

Send WebRTC signaling message.

```typescript
client.signal('offer', 'peer-id', { sdp: offerSdp });
client.signal('answer', 'peer-id', { sdp: answerSdp });
client.signal('ice', 'peer-id', { candidate: iceCandidate });
```

### `getPeers()`

Request connected peers list (listen for `peers-list` response).

### `ping()`

Measure server latency (listen for `pong` event).

## Properties

| Property | Type | Description |
|---|---|---|
| `state` | `ConnectionState` | Current state: `connecting` \| `connected` \| `authenticated` \| `disconnected` \| `reconnecting` |
| `peerId` | `string \| null` | Assigned peer ID |
| `roomId` | `string \| null` | Connected room ID |
| `role` | `PeerRole \| null` | `'host' \| 'cohost' \| 'client' \| 'viewer'` |
| `peers` | `ReadonlyMap<string, PeerInfo>` | Known peers in the room |
| `roomState` | `Record<string, unknown>` | Current room state |
| `clockSync` | `ClockSyncState` | Current server clock offset & RTT samples |
| `bufferedCount` | `number` | Number of buffered messages |

## Events

| Event | Payload | Description |
|---|---|---|
| `connected` | `AuthenticatedMessage` | Initial connection authenticated |
| `disconnected` | `{ reason, willReconnect }` | Connection lost |
| `reconnecting` | `{ attempt, delay }` | About to reconnect |
| `reconnected` | `AuthenticatedMessage` | Reconnection authenticated |
| `error` | `{ reason }` | Server error |
| `peer:join` | `{ peerId, role }` | Peer joined the room |
| `peer:leave` | `{ peerId }` | Peer left the room |
| `room:state` | `{ state }` | Room state updated |
| `message` | `{ from, payload }` | Direct message received |
| `broadcast` | `{ from, payload }` | Broadcast received |
| `relay` | `{ from, target, payload }` | Relay message received |
| `signaling` | `Record<string, unknown>` | Signaling message (offer/answer/ice) |
| `pong` | `{ latency }` | Pong response |
| `clock:sync` | `ClockSyncState` | Updated server-client clock offset sample |
| `state:change` | `{ from, to }` | Connection state changed |

## Auto-Reconnect

When a network drop occurs, `RaylayClient` retries with exponential backoff (`500 ms → 1000 ms → 2000 ms …`, capped at `30000 ms`) plus `±15%` jitter to avoid thundering herds. Outgoing messages sent while disconnected are buffered up to `maxBufferSize` and flushed after `reconnected`.

Disable auto-reconnect:
```typescript
const client = new RaylayClient({
  url: 'ws://localhost:3802',
  token: 'token',
  autoReconnect: false,
});
```

## Usage with Vue

```typescript
import { useRaylayClient } from '@raylay-io/client/vue';
```

See [Vue SDK](./client-sdk-vue.md) for details.

## Usage with Vanilla JS

RaylayClient works in any JavaScript environment that has WebSocket:

```typescript
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({
  url: 'wss://example.com/ws',
  token: roomToken,
  peerId: 'participant-a',
});
client.connect();
```

For a complete browser example, see `examples/quickstart.js` in the repository.

## Sub-path exports

See the complete 13-subpath export table in [Client SDK overview](./client-sdk.md#package-entry-points).

## See also
- [React SDK](./client-sdk-react.md) — React hooks
- [Vue SDK](./client-sdk-vue.md) — Vue composables
- [Edge mode](./edge.md) — WebRTC P2P mode
- [Media Sessions](./media-sessions.md) — P2P and SFU media
