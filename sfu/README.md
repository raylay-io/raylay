# @raylay-io/sfu

Experimental single-node WebRTC Selective Forwarding Unit (SFU) for **Raylay**, built on [`werift`](https://github.com/shinyoshiaki/werift-webrtc).

Routes RTP/RTCP media tracks between participants for group calls that outgrow direct P2P mesh.

## Install

```bash
npm install @raylay-io/sfu
# or
bun add @raylay-io/sfu
```

## Usage

`@raylay-io/sfu` is designed to run alongside Raylay Server (enable via `SFU_ENABLED=true`) or programmatically via `SfuServer`:

```ts
import { SfuServer } from '@raylay-io/sfu';

const sfu = new SfuServer({
  maxRooms: 100,
  maxPeersPerRoom: 10,
  iceServers: [{ urls: 'stun:turn.example.com:3478' }],
});

const room = sfu.getOrCreateRoom('shared-room');
```

## Documentation

See the [Media sessions & SFU guide](https://github.com/raylay-io/raylay/blob/main/docs/media-sessions.md) and [TURN/STUN setup](https://github.com/raylay-io/raylay/blob/main/docs/turn.md) in the [Raylay repository](https://github.com/raylay-io/raylay).

## License

MIT
