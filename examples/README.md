# Examples

Minimal runnable examples for the core Raylay SDK and Server.

## Two-participant room (`quickstart.js`)

Starts two clients (`participant-a` as host and `participant-b` as guest) in one process against a local Raylay Server:

1. Creates a room via `POST /create-room` and receives `hostToken` and `accessToken`.
2. Connects both clients to `ws://127.0.0.1:3802`.
3. The host sets shared room state `{ slide: 3 }`.
4. The guest receives `room:state` and replies to the host via `relay`.
5. The host prints `participant-b saw slide 3` and both clients disconnect cleanly.

### Run locally

From the repository root:

```sh
# Terminal 1 — start the local server
HOST=127.0.0.1 bun run dev

# Terminal 2 — run the example
bun examples/quickstart.js
```

Expected output:

```text
participant-b saw slide 3
```

## More guides

- [Embed calls in your app](../docs/calls.md) — WebRTC audio/video calls over your own signaling backend.
- [Edge & zero-server QR](../docs/edge.md) — direct browser-to-browser pairing without a server.
