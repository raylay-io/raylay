# Calls in an existing app

This page describes how to add audio (or video) calls to an application that
already has its own backend and its own real-time channel — a WebSocket, a
message bus, a long-poll loop, anything that can deliver a payload from one
connected user to another.

Raylay does not require you to run its server for this. The media layer talks
through a transport you supply, so your backend stays a dumb relay and never
learns anything about WebRTC.

## Quickest start: `joinCall()`

When you just want a working call with audio playback, speaking detection, and
clean teardown, call `joinCall()`:

```typescript
import { joinCall } from '@raylay-io/client';

// Over your existing transport (no Raylay server):
const call = await joinCall({ roomId: callId, peerId: myUserId, transport, mic: true });

// Or directly against a Raylay server (auto-connects WS + fetches TURN):
// const call = await joinCall({ url: 'http://localhost:3801', token, mic: true });

call.on('peer.joined', ({ peerId }) => console.log('Joined:', peerId));
call.on('speaking', ({ peerId, speaking }) => console.log(peerId, speaking));
call.toggleMic();
call.leave();
```

Below is the step-by-step breakdown of the underlying primitives when you need
custom control.

## What the backend must provide

One new message kind. Its rules:

1. **Opaque payload.** The backend does not parse, validate, or interpret the
   body — it forwards it. The wire format belongs to the SDK and may change.
2. **Two addressing modes:** to a specific participant (offer/answer/ICE are
   always point-to-point) and to everyone in the room (join announcements and
   call invites). Without the second one, a joining participant is invisible.
3. **Server-assigned sender.** Fill `from` from the authenticated session, never
   from the request body. Otherwise identity in a call is trivially spoofable.
4. **Join/leave notifications** for the room, delivered on the same channel.
   Forward a confirmed departure as `{ type: 'leave', from: peerId, payload: {} }`
   to free the slot even when the peer never published media. `WsAdapter`
   does this automatically. The backend supplies the departing peer's ID.
5. **Authorization** — who may start a call at all is your domain logic.
6. **Short-lived TURN credentials.** See [TURN/STUN](./turn.md). This is the only
   real infrastructure work; without it, calls fail behind NAT in ways that are
   hard to reproduce.

No database, no call state on the server, no media processing.

## Wiring the transport

`createTransport` turns your channel into a `TransportAdapter`. Give it a way to
send and a way to subscribe; it filters foreign traffic, buffers while the
channel is down, and cleans up after itself.

```typescript
import { createTransport } from '@raylay-io/client';

const transport = createTransport({
  send: (message) => socket.send(JSON.stringify({ kind: 'rtc-signal', message })),
  subscribe: (deliver) => {
    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(event.data);
      if (frame.kind === 'rtc-signal') deliver({ ...frame.message, from: frame.senderId });
    };
    socket.addEventListener('message', onMessage);
    return () => socket.removeEventListener('message', onMessage);
  },
  isReady: () => socket.readyState === WebSocket.OPEN,
});

// After the socket reconnects:
transport.flush();
```

Anything that is not a signalling message is dropped, so it is safe to hand
`deliver` your whole inbound stream.

## Call lifecycle

`CallController` owns invite/accept/decline/busy/cancel/timeout over the same
transport. It never touches media — it tells you *when* to raise and drop a
media session.

```typescript
import { CallController } from '@raylay-io/client';

const calls = new CallController({ selfId: myUserId, transport, ringTimeoutMs: 45_000 });

calls.on('incoming', ({ from, metadata }) => ui.showIncoming(from, metadata));
calls.on('accepted', () => startRoom());
calls.on('ended', ({ reason }) => stopRoom(reason)); // declined | busy | cancelled | timeout | hangup

calls.call(peerUserId, { subject: 'Standup' }); // from a "call" button
calls.accept();                                  // from the incoming dialog
calls.decline();
calls.hangup();
```

Behaviour worth knowing:

- an invite arriving while you are busy is answered with `busy` automatically and
  does not disturb the current call;
- an unanswered call ends by timeout on both sides;
- two people calling each other at the same moment resolve deterministically —
  the lower participant id keeps its outgoing call, the other becomes the callee.

## Media

```typescript
import { Room, createIceServerProvider } from '@raylay-io/client';

const ice = createIceServerProvider({
  fetch: async () => {
    const response = await fetch('/api/turn-credentials', { method: 'POST' });
    return response.json(); // { iceServers, ttlSeconds }
  },
});

const room = new Room({
  roomId: callId,
  peerId: myUserId,
  transport,
  iceServers: await ice.get(),
  autoMic: true,
  autoCamera: false,
});

await room.join();
```

`createIceServerProvider` caches credentials, refreshes them ahead of expiry and
emits `refresh` so a long session never runs on stale TURN passwords.

::: warning Browser gesture
`join()` with `autoMic` asks for the microphone, which browsers only grant from a
user gesture. Start a call from a click, not on page load.
:::

## Playing the audio

`AudioSink` keeps one hidden element per participant, applies volume, survives
autoplay blocking and cleans up when someone leaves.

```typescript
import { createAudioSink } from '@raylay-io/client';

const sink = createAudioSink();
const unbind = sink.bind(room);          // subscribes to track / peer.left

sink.on('blocked', () => ui.showUnmuteButton());
unmuteButton.onclick = () => sink.resume();

sink.setVolume(0.8);
sink.setPeerVolume(peerId, 0.5);
```

## Who is speaking

```typescript
import { createAudioLevelMonitor } from '@raylay-io/client';

const levels = createAudioLevelMonitor({ threshold: 0.05, silenceMs: 600 });
room.on('track', ({ peerId, streams }) => levels.add(peerId, streams[0]));
room.on('peer.left', ({ peerId }) => levels.remove(peerId));

levels.on('speaking', ({ peerId, speaking }) => ui.highlight(peerId, speaking));
levels.on('level', ({ peerId, level }) => ui.meter(peerId, level));
```

## Choosing a microphone or camera

`joinCall()` returns a session with the same input controls as `Room`. Enumerate
devices without starting capture. A browser may hide labels or identifiers
until the user grants access.

```ts
async function inputs() {
  const devices = await call.listDevices();
  return {
    microphones: devices.filter(d => d.kind === 'audioinput' && d.deviceId),
    cameras: devices.filter(d => d.kind === 'videoinput' && d.deviceId),
  };
}

// Call these from the corresponding device picker or button.
const selectMic = (id: string) => call.switchMic(id);
const selectCamera = (id: string) => call.switchCamera(id);
const nextMic = () => call.switchMic();
const nextCamera = () => call.switchCamera();

const refresh = () => void inputs().then(renderPickers).catch(showDeviceError);
call.on('devicechange', refresh);
refresh();
// When the picker closes, detach its listener.
call.off('devicechange', refresh);
```

An explicit selection requests that exact browser device ID. Choosing the
current input again does nothing. Without an ID the SDK cycles through the
visible inputs of that kind. If fewer than two have usable IDs, it keeps the
current input. Concurrent identical selections share one request. Different
selections for the same input run in order.

Switching preserves mute. Selecting an input before first use can request
permission and acquire a disabled track. Call `enableMic()` or `enableCamera()`
when the user wants to transmit. If the browser denies the replacement,
the working track stays active. When a device disappears and the browser ends
its track, the SDK clears its enabled flag and emits `media:state`. Let the user
pick or enable a replacement. The SDK forwards the browser's `devicechange`
event while joined. Call `listDevices()` again to retrieve the current list.

React's `useMediaRoom` exposes the same three methods. Read failures from
`deviceError` and subscribe to `devicechange` on the returned `room`.

On mobile devices with single-camera hardware and multiple lenses, calling
`switchCamera()` without an ID jumps directly between front and back cameras,
releasing the active camera first when required by the platform.

## Connection quality & media stats

Call `await call.getMediaStats()` (or `await room.getMediaStats()`) on an
interval to render signal bars, FPS, bitrate, packet loss, or jitter without
parsing raw `RTCStatsReport` objects. It works identically in mesh and SFU
modes and computes bitrate and loss deltas between calls automatically.

```ts
const stats = await call.getMediaStats();
// stats.quality: 'excellent' | 'good' | 'fair' | 'poor' | 'unknown'
// stats.txKbps, stats.rxKbps, stats.lossPct, stats.jitterMs, stats.candidateType
for (const [peerId, peer] of Object.entries(stats.peers)) {
  ui.renderQualityBadge(peerId, peer.quality, peer.fps, peer.rxKbps);
}
```

When a call in `auto` mode switches from mesh to SFU, subscribe to
`reconfiguring` to keep the UI calm while media routes rebuild:

```ts
call.on('reconfiguring', ({ active, from, to }) => {
  ui.setBanner(active ? `Reconfiguring media (${from} → ${to})…` : null);
});
```

## Device errors

Browsers throw differently named `DOMException`s for the same situation. Every
capture path in `Room` rejects with a `MediaDeviceError` carrying a stable code,
so the UI can branch on cause instead of on a string.

```typescript
import { MediaDeviceError, normalizeMediaError } from '@raylay-io/client';

try {
  await room.enableMic();
} catch (error) {
  const failure = normalizeMediaError(error);
  // permission_denied | device_not_found | device_in_use |
  // aborted | invalid_constraints | unsupported | unknown
  ui.showDeviceProblem(failure.code);
}
```

A failed capture leaves `room.micEnabled` false — the flag reflects what actually
happened, not what was attempted.

## React

`useMediaRoom` composes the room, the audio sink, the speaking monitor and a
snapshot store; `useCall` wraps the call lifecycle. Both live in a separate entry
point so the core bundle stays framework-agnostic.

```tsx
import { useMediaRoom, useCall } from '@raylay-io/client/react-media';

function CallScreen({ transport, myUserId, peerUserId }) {
  const calls = useCall({ selfId: myUserId, transport });
  const room = useMediaRoom({ roomId: calls.current?.callId, peerId: myUserId, transport, autoJoin: false });

  if (calls.state === 'idle') return <button onClick={() => calls.call(peerUserId)}>Call</button>;
  if (calls.state === 'incoming') return <IncomingDialog onAccept={calls.accept} onDecline={calls.decline} />;

  return (
    <>
      {room.peers.map((peerId) => (
        <Participant key={peerId} id={peerId} speaking={room.speaking.includes(peerId)} muted={room.mutedPeers.includes(peerId)} />
      ))}
      {room.audioBlocked && <button onClick={room.resumeAudio}>Enable sound</button>}
      <button onClick={room.toggleMic}>{room.micEnabled ? 'Mute' : 'Unmute'}</button>
      {room.deviceError && <DeviceProblem code={room.deviceError.code} />}
      <button onClick={calls.hangup}>Hang up</button>
    </>
  );
}
```

For other frameworks, `createRoomStore(room)` gives the same snapshot with a
plain `subscribe` / `getSnapshot` pair.

## Choosing a mesh limit

`meshThreshold` counts everyone in the call, including you. It defaults to
**3**. Set the same value for every participant when joining a call.
For example, to allow six participants over your own transport:

```typescript
const call = await joinCall({
  roomId: callId,
  peerId: myUserId,
  transport,
  meshThreshold: 6,
});
```

- In `mesh` mode or without an SFU URL, six participants can use mesh. When a seventh tries
  to connect, a full client emits an `error` with reason
  `mesh_capacity_exceeded` and keeps its existing connections.
- With a transport and an SFU URL, `auto` starts the switch to the SFU
  **when the sixth participant joins**. If the connection fails, the client
  reports `sfu_escalation` and keeps the existing mesh connections.

The SDK applies the limit locally. Enforce room capacity on your signaling
backend as well to prevent different clients from accepting different peers.

Each participant sends a copy of their media to every other participant.
Going from three to six people increases each sender's outgoing streams
from two to five. Test upload bandwidth and CPU on your target devices
with cameras enabled before raising the limit for video calls.
See [Media sessions](./media-sessions.md) for SFU configuration.
