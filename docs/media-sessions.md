# Media Sessions

Raylay provides signalling, mesh P2P media and a server-side SFU for group
calls. `Room` exposes one API for both 1-on-1 and conferences: **auto** mode
starts on mesh when a transport is available and switches to a configured SFU
when the room reaches `meshThreshold`.
The SFU routes RTP/RTCP, auto-subscribes participants to published tracks and
uses trickle ICE with TURN. The remaining gate before calling it
production-grade is browser end-to-end verification across NAT; see
[TURN/STUN](./turn.md).

## Architecture

<RaylayDiagram name="media" caption="Media sessions start on direct P2P mesh (via N × EdgeSession) and escalate to @raylay-io/sfu in auto mode when configured." />

## Room — high-level abstraction

`Room` is the recommended entry point. It wraps SfuSession, presence, and media
in a single API — no difference between 1-on-1 calls and conferences.

```typescript
import { Room } from '@raylay-io/client';

const room = new Room({
  roomId: 'shared-room',
  peerId: 'participant-a',
  transport: myTransport,
  autoMic: true,
});

room.on('peer.joined', ({ peerId }) => grid.add(peerId));
room.on('peer.video', ({ peerId, enabled }) => grid.toggleVideo(peerId, enabled));
room.on('peer.audio', ({ peerId, enabled }) => grid.toggleAudio(peerId, enabled));
room.on('data', ({ from, data }) => chat.push(data));
room.on('track', ({ peerId, track, streams }) => grid.addTrack(peerId, streams[0]));

await room.join();
room.enableCamera();
room.sendData({ type: 'chat', text: 'hello' });
room.getPeers();
room.leave();
room.destroy();
```

### Room API

| Method/Event | Description |
|---|---|
| `new Room(options)` | Create room (roomId, transport, peerId, iceServers, autoMic, autoCamera, destroyTransportOnClose) |
| `join()` | Join room, start media session |
| `leave()` | Leave room: closes the session and stops local tracks. The transport is kept for a possible rejoin |
| `destroy()` | Full cleanup. Releases the transport only when Room owns it — nothing was injected, or `destroyTransportOnClose: true` |
| `publish(track\|stream)` | Publish media |
| `unpublish(track\|sender)` | Unpublish media |
| `enableCamera()` / `disableCamera()` / `toggleCamera()` | Camera management |
| `enableMic()` / `disableMic()` / `toggleMic()` | Microphone management |
| `switchCamera(deviceId?)` | Pick a camera or cycle to the next one |
| `switchMic(deviceId?)` | Pick a microphone or cycle to the next one |
| `on('devicechange', cb)` | The browser reported a device list change. Refresh with `listDevices()` |
| `listDevices()` | Enumerate media devices |
| `sendData(data)` | Send arbitrary data to all participants |
| `getPeers()` | List peer IDs |
| `getStats(peerId?)` | Raw WebRTC `RTCStatsReport` (or per-peer map in SFU mode) |
| `getMediaStats()` | Structured telemetry snapshot (`quality`, `txKbps`, `rxKbps`, `lossPct`, `jitterMs`, per-peer `fps` and `quality`) |
| `cameraEnabled` / `micEnabled` | Getters for local device state |
| `on('peer.joined', cb)` | Peer joined (now includes `metadata`) |
| `on('peer.left', cb)` | Peer left |
| `on('peer.video', cb)` | Remote peer video toggle (mute/unmute) |
| `on('peer.audio', cb)` | Remote peer audio toggle (mute/unmute) |
| `on('peer.connectionstate', cb)` | Per-peer connection state change |
| `on('track', cb)` | Incoming media track |
| `on('data', cb)` | Incoming data (generic) |
| `on('media:state', cb)` | Local camera/mic state change |
| `on('modechange', cb)` | Media path switched (`mesh` → `sfu`) |
| `on('reconfiguring', cb)` | Media route transition started/finished (`{ active, reason, from, to }`) |
| `on('roomempty', cb)` | Last participant left — room is empty |
| `on('statechange', cb)` | Room state change |
| `on('error', cb)` | Error event |

**Transport ownership.** `Room` never creates a transport itself — mesh
signalling runs on the `transport` you inject. `destroy()` releases that
transport only when the room is its owner: no `transport` was passed, or
`destroyTransportOnClose: true` was set explicitly. An injected transport is
left to its caller by default. `leave()` never releases the transport, so the
same room can rejoin over the same connection. `SfuSession` applies the same
rule independently: it disposes a transport on `destroy()` only when
`destroyTransportOnClose: true` is passed; by default the lifecycle stays with
the caller.

## SfuSession — unified media API

SfuSession is the lower-level media session. Prefer `Room` for new code.
Automatically selects the mode:
- **Mesh** (transport, `mode: 'mesh'` ignores the SFU URL) — P2P via EdgeSession. Past the threshold
  it emits `mesh_capacity_exceeded` and requires an SFU.
- **SFU** (server URL) — roster, auto-subscribe to published tracks, RTP/RTCP
  forwarding and trickle ICE; TURN is handed out as short-lived credentials.
- **auto** (default) — mesh while small, then escalates to SFU once participants
  reach `meshThreshold` and a URL is available. Listen to `modechange` to update
  the UI.

`joinCall`, `Room` and `SfuSession.start` accept the same `meshThreshold`
option. It includes the local participant and defaults to **3**. Finite values
are rounded down with a minimum of **2**. Non-finite values use the default.
There is no fixed upper limit in the SDK. See [Choosing a mesh limit](./calls.md#choosing-a-mesh-limit)
for an example and guidance on sizing.

### Mesh mode (P2P, no server)

On start, SfuSession broadcasts a `join` signal — existing participants create
EdgeSessions for the new peer and ICE negotiation begins automatically.

```typescript
import { SfuSession } from '@raylay-io/client';

const session = await SfuSession.start({ transport: signalTransport });
session.publish(cameraStream);
session.on('track', ({ peerId, track, streams }) => grid.add(stream));
session.on('message', ({ from, data }) => chat.push(data));
session.on('video', ({ peerId, enabled }) => ui.toggleVideo(peerId, enabled));
session.on('peerconnectionstatechange', ({ peerId, state }) => {
  if (state === 'failed') ui.showReconnect(peerId);
});
```

### SFU mode (with server)

For an explicit server session, pass the SFU URL and token:

```typescript
const session = await SfuSession.start({
  url: 'wss://example.com/media',
  token: roomToken,
});
```

For the unified "1:1 is mesh, conference is SFU" behaviour, pass both the mesh
transport and the SFU URL; `auto` starts on mesh and escalates on growth:

```typescript
const session = await SfuSession.start({
  mode: 'auto',                 // default
  transport: signalTransport,   // mesh signalling
  url: 'wss://example.com/media',
  token: roomToken,
  meshThreshold: 3,             // 2 participants mesh, 3rd → SFU
});

session.on('modechange', ({ from, to }) => console.log(`media ${from} → ${to}`));
session.on('peerjoined', ({ peerId }) => grid.addPeer(peerId));   // fires in both modes
session.on('track', ({ peerId, track }) => grid.attach(peerId, track));
```

The server pushes its roster on join and announces `track-published` /
`track-unpublished`, so the client subscribes automatically — no manual
`subscribe(targetPeerId)` for the common case.

### Sending and receiving data

Data is **generic** — Raylay does not prescribe a format. The app decides:

```typescript
// Sending (mesh: DataChannel preferred, fallback → transport. SFU: via WS)
session.sendData({ type: 'chat', text: 'hello', avatar: url });
session.sendData({ type: 'cursor', x: 100, y: 200 });

// Receiving
session.on('message', ({ from, data }) => {
  console.log(`from ${from}:`, data);
});
```

When only some mesh data channels are open, `sendData` uses directed signaling
for the remaining peers. When no direct channel is available, it sends one
broadcast through the transport.

### SfuSession API

| Method/Event | Description |
|---|---|
| `start(options)` | Create and start session |
| `publish(track\|stream)` | Publish media |
| `unpublish(track\|sender)` | Unpublish media |
| `sendData(data)` | Send data (DataChannel → transport fallback) |
| `getPeers()` | List peer IDs |
| `getPeerMetadata(peerId)` | Read metadata supplied in a mesh join signal, if available |
| `leave()` | Leave session |
| `destroy()` | Full cleanup |
| `on('track', cb)` | Incoming media track |
| `on('message', cb)` | `{ from: string, data: unknown }` |
| `on('peerjoined', cb)` | Peer joined (SfuPeerInfo with `metadata`) |
| `on('peerleft', cb)` | Peer left |
| `on('roomempty', cb)` | Last participant left |
| `on('video', cb)` | `{ peerId, enabled }` — remote video mute/unmute |
| `on('audio', cb)` | `{ peerId, enabled }` — remote audio mute/unmute |
| `on('peerconnectionstatechange', cb)` | `{ peerId, state }` — per-peer connection |
| `on('statechange', cb)` | Session state change |
| `on('error', cb)` | Error event |

## EdgeSession — standalone P2P media

`EdgeSession` is a standalone WebRTC session with zero dependency on
`RaylayClient` or WebSocket. Works with any transport channel (chat, QR, email).

### Manual mode (no signaling server)

```typescript
import { EdgeSession } from '@raylay-io/client';

// Side A — prepare
const host = new EdgeSession({
  iceServers: [{ urls: 'turns:turn.example.com:5349', username, credential }],
});
host.on('data', (payload) => console.log('Received on side A:', payload));
await host.prepare();
const info = host.getConnectionInfo(); // base64, send via any channel

// Side B — join
const client = new EdgeSession();
client.on('data', (payload) => console.log('Received on side B:', payload));
const answer = await client.join(info);

// Return the answer to side A via the same out-of-band channel.
await host.acceptAnswer(answer);

// Once the DataChannel opens, exchange messages directly P2P
client.sendData({ type: 'hello', from: 'side-b' });

// Publish media when needed
client.publish(cameraStream);

// Receive remote track
host.on('track', ({ streams }) => {
  video.srcObject = streams[0];
});
```

### Live mode (with signaling adapter)

```typescript
import { EdgeSession, WsAdapter } from '@raylay-io/client';
import { RaylayClient } from '@raylay-io/client';

const client = new RaylayClient({ url, token });
const transport = new WsAdapter(client);

const session = new EdgeSession({
  transport,
  peerId: 'participant-a',
  targetPeerId: 'participant-b',
});
session.publish(cameraStream);
session.on('track', ({ streams }) => { video.srcObject = streams[0]; });
```

### DataChannel — P2P data without transport

Once the WebRTC connection is established, `EdgeSession` creates a DataChannel
for P2P data. Use `sendData()` to send, `on('data', cb)` to receive.
If the DataChannel is not open, `sendData()` returns `false` — caller can
fall back to the signaling transport.

```typescript
session.on('data', (payload) => {
  console.log('P2P data:', payload);
});

if (!session.sendData({ type: 'chat', text: 'hello' })) {
  transport.send({ type: 'chat', payload: msg, from: peerId });
}
```

### EdgeSession API

| Method | Description |
|---|---|
| `prepare()` | Create offer + gather ICE (half-trickle) |
| `setRemoteDescription(sdp)` | Apply remote SDP (offer or answer) |
| `getConnectionInfo()` | Get base64-encoded connection info |
| `join(connectionInfo)` | Accept incoming connection, create answer |
| `getStats()` | Get RTCStatsReport (RTT, packet loss, bitrate) |
| `publish(track\|stream)` | Publish media track(s) |
| `unpublish(sender\|track)` | Unpublish |
| `sendData(data)` | Send via DataChannel. Returns `false` if channel not open |
| `restartIce()` | Restart ICE negotiation |
| `close()` | Close session |
| `on('track', cb)` | Incoming track |
| `on('connectionstatechange', cb)` | Connection state |
| `on('remotevideo', cb)` | `{ enabled }` — remote video mute/unmute |
| `on('remoteaudio', cb)` | `{ enabled }` — remote audio mute/unmute |
| `on('data', cb)` | Incoming DataChannel data |
| `on('error', cb)` | Error |

### ICE batching

Reduce signaling messages by batching ICE candidates:

```typescript
const session = new EdgeSession({
  transport: chatTransport,
  iceBatchMs: 600,  // batch candidates within 600ms window
});
```

## TransportAdapter — universal signaling

Allows `EdgeSession` and `SfuSession` to work with any transport:

```typescript
interface TransportAdapter {
  onMessage(handler: (msg: SignalingMessage) => void, replayPeers?: boolean): void;
  offMessage?(handler: (msg: SignalingMessage) => void): void;
  send(msg: SignalingMessage): void;
  destroy?(): void;
}
```

Implement `offMessage` to release individual listeners when a call ends on a
shared transport. If the adapter keeps a roster, it can replay current peers as
`join` events on subscription. Skip that replay when `replayPeers` is false.

### SignalingMessage types

`'offer' | 'answer' | 'ice' | 'reconnect' | 'chat' | 'join' | 'leave' | 'call' | 'mode'`

- `offer` / `answer` / `ice` — WebRTC signaling
- `reconnect` — ICE restart request
- `chat` — data messages (generic fallback when DataChannel is unavailable)
- `join` — mesh room presence announcement
- `leave` — incoming departure confirmed by the backend. `WsAdapter` derives it from `peer:leave`.
- `call` — `CallController` invite/accept/decline/busy/hangup frames
- `mode` — mesh/SFU escalation coordination

### Built-in WsAdapter

Wraps the existing `RaylayClient`:

```typescript
import { WsAdapter } from '@raylay-io/client/transport';

const transport = new WsAdapter(client);
```

### Custom adapter example

```typescript
const chatAdapter: TransportAdapter = {
  onMessage: (handler) => socket.on('media:signal', handler),
  offMessage: (handler) => socket.off('media:signal', handler),
  send: (msg) => socket.emit('media:signal', msg),
};
```

Available as `import { TransportAdapter } from '@raylay-io/client'`.

## Vue composable

```vue
<script setup lang="ts">
import { useSfuRoom } from '@raylay-io/client/vue';

const { tracks, dataMessages, state, publish, sendData, leave } = useSfuRoom({
  transport: chatAdapter,
});
</script>
```

## @raylay-io/sfu — server-side SFU

Selective Forwarding Unit built on werift for group media (5+ participants).

Enable via server config:

```bash
SFU_ENABLED=true SFU_PORT=3803 bun run server/main.ts
```

### Package structure

```
sfu/
  SfuServer.ts   — room manager
  SfuRoom.ts     — single room (publisher/subscriber transports, producers, consumers)
  RtpRouter.ts   — subscription registry for selective forwarding
  WebRtc.ts      — werift wrapper (RTP forwarding, RTCP feedback, trickle ICE)
  Emitter.ts     — typed room events
  types.ts       — types
```

### Signalling

The SFU signalling server (`src/presentation/sfu/server.ts`) authenticates the
room token, then routes messages through `SfuBridge`:

| Client → server | Server → client |
|---|---|
| `sfu:join` | `sfu:ready` (roster), `sfu:peer-joined`, `sfu:peer-left` |
| `sfu:publish` | `sfu:published` (answer) |
| `sfu:subscribe` (`trackIds`) | `sfu:subscribed` (answer), `sfu:track-published`, `sfu:track-unpublished` |
| `sfu:unpublish`, `sfu:unsubscribe` | `sfu:ice` (trickle, both transports) |
| `sfu:ice`, `sfu:message` | `sfu:message` |

### Integration with Raylay

The SFU runs on a separate port (3803, `SFU_PORT`) with a dedicated WS
endpoint. Create a normal room, then point `SfuSession` at the SFU port with the
same room token:

```typescript
const session = await SfuSession.start({
  mode: 'auto',
  transport: signalTransport,
  url: 'ws://localhost:3803',
  token: roomToken,
});
```

`/create-room` accepts `mode` = `broadcast` | `controller` | `edge`; the media
mode (`mesh`/`sfu`) is decided by the SDK, not the room entity.

Configure ICE for real networks: set `TURN_URLS` plus
`TURN_SHARED_SECRET` (coturn `use-auth-secret`); the SFU issues short-lived
credentials per session. Behind 1:1 NAT, also set
`SFU_ICE_HOST_ADDRESSES` to the public IP(s).

## Sub-path exports

See the complete 13-subpath export table in [Client SDK overview](./client-sdk.md#package-entry-points).

## Key principles

1. **All new types are additive** — existing broadcast/edge modes keep working
2. **Framework-agnostic** — no React in core, Vue composables only in `./vue`
3. **Transport abstraction** — EdgeSession does not know about WS/chat/QR
4. **One pipe** — single `TransportAdapter`, no separate signal/data transports
5. **DataChannel** — P2P data optimization, transparent to user
6. **Generic data** — `sendData(data: unknown)`, no prescribed format
7. **SFU is optional** — mesh works without it
8. **Minimal deps** — only werift for server-side SFU
