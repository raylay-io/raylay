# Quickstart

Run a room with two participants on your machine. The host changes a slide and the guest confirms which slide it received. Both participants run in one script, so you can see the round trip in a terminal.

Already have a backend? [Embed a call](#path-2-embed-calls-over-your-existing-backend). For two nearby devices, [exchange an invitation and answer](#path-3-pair-two-devices-no-server).

## Path 1: Run a server and connect two participants

### Start the server

From the root of the Raylay repository, install the workspace with Bun. This also builds the local client package.

```sh
bun install
HOST=127.0.0.1 bun run dev
```

### Run the example

In a second terminal at the repository root, run the script. It creates its own room on the default local server.

```sh
bun examples/quickstart.js
```

The host prints the guest’s reply and the script exits.

```text
participant-b saw slide 3
```

Change `slide: 3` to `slide: 4` in `examples/quickstart.js` and run it again. The output should follow the new value. Press Ctrl+C in the first terminal when you finish.

### How the round trip works

One [`POST /create-room`](./http-api.md) returns a `hostToken` and a guest `accessToken`. The script uses both to simulate two devices. In an app, give each participant only their own token.

```js
import { RaylayClient } from '@raylay-io/client';

const url = 'ws://127.0.0.1:3802';
const host = new RaylayClient({ url, token: hostToken, peerId: 'participant-a' });
const guest = new RaylayClient({ url, token: accessToken, peerId: 'participant-b' });

host.on('connected', () => host.setRoomState({ slide: 3 }));
guest.on('room:state', ({ state }) => {
  if (state.slide !== undefined) guest.relay('host', { slide: state.slide });
});
host.on('relay', ({ from, payload }) => {
  console.log(`${from} saw slide ${payload.slide}`);
  guest.destroy();
  host.destroy();
});

host.connect();
guest.connect();
```

**State survives a late join.** The server sends the latest slide even if the guest connects after the host sets it. The reply is a one-time message. The guest sends it only after receiving the slide. Register listeners before `connect()` and use `destroy()` for permanent cleanup.

If the script cannot connect, check `http://127.0.0.1:3801/healthz` and the WebSocket port `3802`. The example assumes the default local setup with room creation open on loopback. For Docker or a protected deployment, see [Deployment](./deployment.md) and [Security](./security.md).

---

## Path 2: Embed calls over your existing backend

You can skip the local server for this path. The example assumes an open WebSocket named `mySocket`. Your [backend](./calls.md#what-the-backend-must-provide) routes signaling messages and supplies the authenticated sender ID.

```ts
import { createTransport, joinCall } from '@raylay-io/client';

const transport = createTransport({
  send: (message) => mySocket.send(JSON.stringify({ kind: 'rtc-signal', message })),
  subscribe: (deliver) => {
    const onMsg = (e: MessageEvent) => {
      const frame = JSON.parse(e.data);
      if (frame.kind === 'rtc-signal') deliver({ ...frame.message, from: frame.senderId });
    };
    mySocket.addEventListener('message', onMsg);
    return () => mySocket.removeEventListener('message', onMsg);
  },
});

const call = await joinCall({ roomId: 'standup', peerId: 'participant-a', transport, mic: true });
call.on('speaking', ({ peerId, speaking }) => console.log(peerId, speaking));
```

Continue with the full [Embed calls in your app](./calls.md) guide for `CallController`, TURN credentials, and React's `useMediaRoom`.

---

## Path 3: Pair two devices (no server)

Use [`EdgeSession`](./media-sessions.md#manual-mode-no-signaling-server) in two browsers. Device A creates a compact offer string, Device B joins it and returns an answer, and Device A accepts that answer. Once the WebRTC DataChannel opens, messages flow directly peer-to-peer with no room server required.

```ts
import { EdgeSession } from '@raylay-io/client';

// Device A: create an invitation
const host = new EdgeSession();
host.on('data', (payload) => console.log('Device A received:', payload));
await host.prepare();
const offer = host.getConnectionInfo(); // pass via QR code or copy-paste

// Device B: accept the invitation and produce an answer
const guest = new EdgeSession();
guest.on('data', (payload) => console.log('Device B received:', payload));
const answer = await guest.join(offer);

// Device A: accept Device B's answer to complete the handshake
await host.acceptAnswer(answer);

// Once connected, exchange messages directly over DataChannel
guest.sendData({ type: 'hello', slide: 3 });
```

For multi-device zero-server groups and compact QR encoding, continue with [Edge & zero-server QR](./edge.md).

---

## Next steps

- Understand the full mental model in [Core concepts](./concepts.md).
- Dive into roles, state, presence, and reconnects in [Collaborative rooms & state](./rooms-and-state.md).
- Deploying to production? Read [Deployment](./deployment.md), [Security](./security.md), and [TURN / STUN](./turn.md).
- Hit a snag? Check [Troubleshooting](./troubleshooting.md).
