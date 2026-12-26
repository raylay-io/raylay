# Edge and Direct Data

::: info What "Edge" means in Raylay
In Raylay, **Edge** means running room coordination at the physical edge of the network — on the participants' own devices or on a local machine in the room — rather than on a cloud CDN or edge-worker platform. It covers zero-server P2P pairing (`EdgeSession`, `EdgeMesh`, `EdgeMeshRoom`), signaling-only rooms where a browser host owns state (`mode: 'edge'`), and running Raylay Server locally on a LAN (`serverLocation: 'edge'`).
:::

Server placement and data transport are configured independently. `serverLocation: 'edge'` runs the Raylay core on a machine inside the room; `cloud` uses a remote core. Both can route data through the server or directly over WebRTC. For phone access on a LAN, use an HTTPS proxy with WebSocket support and a certificate trusted by the devices.

## Channel Policies

`DataChannels` is a UI-independent manager for named JSON channels.

| `path` | Behavior |
|---|---|
| `server` | Always through the room transport |
| `direct-preferred` | Direct WebRTC link or neighbor route when available; falls back to server |
| `direct-only` | WebRTC only, never sends payload through the Raylay core; rejects sends when no direct route exists |

```ts
import { DataChannels, EdgeMesh, createDirectDataTransport,
  createServerDataTransport } from '@raylay-io/client';

const mesh = new EdgeMesh({ peerId: client.peerId, signaling: signalingAdapter });
const channels = new DataChannels({
  localPeerId: mesh.peerId,
  peers: () => [...client.peers.keys()],
  serverLocation: 'cloud',
  server: createServerDataTransport(client),
  direct: createDirectDataTransport(mesh),
});
const strokes = channels.channel('strokes', { path: 'direct-preferred' });
strokes.onMessage(({ from, payload, path }) => draw(from, payload, path));
const result = strokes.send({ x: 10, y: 20 });
// result reports per-recipient acceptance, not end-to-end delivery confirmation.
channels.dispose();
mesh.close();
signalingAdapter.destroy(); // caller owns external adapters
```

Inside a server-backed room, set `EdgeMesh.peerId` to the authenticated `client.peerId`; the channel `peers` provider should list all room recipients (including those not yet connected to the mesh) so server fallback works immediately. `direct-only` never falls back to the Raylay server (TURN may still relay encrypted WebRTC traffic). Neighbor-routed JSON is visible to the forwarding neighbor — this API does not add application-layer E2EE.

Default delivery is `unordered`. For `ordered` + `direct-preferred`, the manager stays on the server path because ordering across mixed transports is not guaranteed. Message size is capped at 16 KiB.

## Small Groups Without a Signaling Server

`EdgeMesh` connects up to 8 participants. Initial neighbors exchange an offer/answer via QR or text; subsequent roster updates and background signaling for remaining pairs flow over the established DataChannels. The mesh uses ordered reliable channels, bounds flood/heartbeat traffic, and elects a leader by lowest `peerId`.

```ts
const a = new EdgeMesh();
const b = new EdgeMesh();
const offer = await a.createOffer();
const answer = await b.acceptOffer(offer);
await a.acceptAnswer(answer);
a.on('data', ({ from, data, path }) => consume(from, data, path));
a.sendData({ type: 'ping' });
```

When two peers lack a direct link, messages can route through a neighbor; `getDebugInfo()` exposes routes, ICE/DataChannel states, candidate types, RTT, and failure reasons. External signaling adapters belong to the caller — destroy them on room teardown. The leader does not provide consensus, durable state, or conflict resolution across network partitions.

## Compact QR and ICE

`EdgeSession.getCompactConnectionInfo(maxBytes = 2500)` emits an `r2.` deflate + base64url payload (plain base64 is also accepted). SDP is preserved, duplicate embedded candidates are omitted, and both encoded size and decompression output are bounded. `EdgeMesh` wraps this with its `peerId` and namespace within a 2500-byte QR cap, returning an error rather than silently truncating if SDP exceeds the limit. Requesting camera permission before creating an offer can help browsers expose host candidates instead of mDNS, though it does not guarantee traversal on restrictive venue Wi-Fi.

```ts
import { EdgeSession, createRoomIceServerProvider } from '@raylay-io/client';
const provider = createRoomIceServerProvider({
  httpUrl: 'https://example.com', token: roomToken,
});
const session = new EdgeSession({ iceServerProvider: provider });
await session.prepare();
const qr = await session.getCompactConnectionInfo();
// session uses credentials before negotiation and updates config on refresh.
session.close();
provider.destroy();
```

The provider calls `/turn-credentials`, normalizes TTL, and enforces request timeouts. Closing `EdgeSession` unsubscribes without destroying an externally owned provider. See [TURN](./turn.md) for `coturn` deployment details.

## Signaling-Only Rooms (`mode: 'edge'`)

In `mode: 'edge'`, a browser host manages the room while the Raylay server handles authentication and WebRTC signaling only. It is independent of `serverLocation` and does not automatically enable `EdgeMesh` or `DataChannels`.

## Server Modes

The server supports three modes via the `SERVER_MODE` environment variable:

| Mode | Behavior |
|---|---|
| `full` | Relay-only. Edge rooms cannot be created. |
| `edge` | Signaling-only. Only edge rooms are allowed. |
| `hybrid` | Both relay and edge rooms (default). |

```bash
# Run as signaling-only server
SERVER_MODE=edge bun run server/main.ts

# Run in hybrid mode (default)
SERVER_MODE=hybrid bun run server/main.ts
```

## Creating an Edge Room

Pass `mode: 'edge'` to the create-room API:

```bash
curl -X POST http://localhost:3801/create-room \
  -H 'content-type: application/json' \
  -d '{ "mode": "edge" }'
```

The response includes `hostToken` and `accessToken` as usual. The room's relay is disabled — only signaling messages (offer, answer, ICE) are forwarded.

## Client SDK

### EdgeSession — standalone P2P (recommended)

`EdgeSession` does not depend on `RaylayClient` and works with any signaling transport:

```ts
import { EdgeSession } from '@raylay-io/client/edge-session';

// Manual mode — exchange connection info over any channel
const host = new EdgeSession();
await host.prepare();
const info = host.getConnectionInfo(); // base64

// Live mode — with an adapter
const client = new EdgeSession({ transport: chatAdapter, peerId, targetPeerId });
client.publish(cameraStream);
client.on('track', ({ streams }) => { video.srcObject = streams[0]; });
```

For details — [Media Sessions](./media-sessions.md).

### Low-level: EdgeHost + EdgeClient

```ts
import { EdgeHost, EdgeClient } from '@raylay-io/client/edge';

// Host side
const host = new EdgeHost({
  url: 'ws://localhost:3802',
  token: hostToken,
});

host.on('peer:channel-open', ({ peerId }) => {
  host.send(peerId, { type: 'greeting', payload: { msg: 'welcome' } });
});

host.on('message', (msg) => {
  console.log(msg.from, msg.payload);
  // Broadcast to all other peers
  host.broadcast({ type: 'update', payload: msg.payload });
});

host.start();

// Client side
const client = new EdgeClient({
  url: 'ws://localhost:3802',
  token: accessToken,
});

client.on('channel:open', () => {
  client.send({ type: 'hello', payload: { name: 'participant-a' } });
});

client.on('message', (msg) => {
  console.log('From host:', msg.payload);
});

client.connect();
```

### High-level: useRoomConnection

The `useRoomConnection` hook provides a unified interface that works for both relay and edge modes. Apps can switch modes without changing their messaging logic:

```tsx
import { useRoomConnection } from '@raylay-io/client/connection';

function Room({ token, mode, isHost }) {
  const { bus, state, peers, relay, setRoomState, roomState } = useRoomConnection({
    url: 'ws://localhost:3802',
    token,
    mode,   // 'broadcast' | 'edge'
    isHost,
  });

  // Same relay API regardless of mode
  const sendData = () => relay('all', { action: 'move', x: 10, y: 20 });

  // Same event subscription
  useEffect(() => {
    const handler = (msg) => console.log(msg.from, msg.payload);
    bus.on('relay', handler);
    return () => bus.off('relay', handler);
  }, [bus]);

  // Host can set room state (persisted locally in edge mode)
  const save = () => setRoomState({ score: 42 });

  return <div>State: {state}, Peers: {peers.length}</div>;
}
```

## Room State in Edge Mode

In relay mode, room state is persisted on the server. In edge mode, the host manages state locally and broadcasts it to peers via data channels:

- `setRoomState(state)` — host stores locally + sends to all connected peers
- New peers receive the current state immediately when their data channel opens
- State is **not** persisted on the server in edge mode

## Limitations

| Feature | Relay Mode | Edge Mode |
|---|---|---|
| Message relay | ✅ Server | ✅ WebRTC data channel |
| Room state | ✅ Server-persisted | ✅ Host-managed (in-memory) |
| Clock sync | ✅ Server-based | ❌ Not available |
| Binary messages | ✅ Supported | ❌ JSON only |
| Presence | ✅ Supported | ❌ Not available |
| Max peers | Server limit | WebRTC practical limit (~20-50) |
| Persistence | ✅ Survives host disconnect | ❌ Lost if host disconnects |

## WebRTC Configuration

Pass custom ICE server configuration for NAT traversal:

```ts
const host = new EdgeHost({
  url: 'ws://localhost:3802',
  token: hostToken,
  rtcConfig: {
    iceServers: [
      { urls: 'turns:turn.example.com:5349', username, credential },
      { urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' },
    ],
  },
});
```

Without TURN servers, peers behind symmetric NATs may not be able to connect directly.

## Server Behavior

When a room is created with `mode: 'edge'`:

- The server tracks it as an edge room
- WebSocket relay messages (`relay`, `broadcast`, `set-room-state`) are rejected with `edge_mode_no_relay`
- Binary frames are rejected
- Only these message types are forwarded: `offer`, `answer`, `ice`, `get-peers`, `ping`
- The room still appears in the rooms list and management API
