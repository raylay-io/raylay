# Troubleshooting

Start with the client `state:change`, `error`, and `disconnected` events, then check the server log and browser network panel.

## The socket opens but the client never becomes authenticated

- Wait for `authenticated`, not the intermediate `connected` state.
- Confirm the token came from the same server instance and has not expired with the room.
- Confirm the host uses `hostToken` and non-host participants use the access token (`accessToken`).
- If `API_KEY` protects room creation, send it to the HTTP endpoint; it is not the room token.
- An authentication error is fatal for that credential, so automatic reconnect intentionally stops.

## Reconnect loops or duplicate events

- Create one client per logical participant.
- Register each listener once and remove it on teardown.
- Call `destroy()` when a component or page permanently disposes the client.
- Use a stable `peerId` if identity must survive a fresh client instance.
- Inspect `disconnected.willReconnect` and `reconnecting.attempt` before starting your own retry loop.

The SDK buffer is bounded and memory-only. It does not acknowledge application operations. Add operation IDs if replaying a command twice would be harmful.

## A participant cannot update room state

- `setRoomState` is restricted by role.
- It replaces the whole JSON object; spread the previous value when an intentional merge is needed.
- Check the serialized size against `ROOM_MAX_STATE_SIZE`.
- In Edge mode, state is owned in the host process and is not stored by the server.

## Peers are missing

`RaylayClient.peers` is populated by peer events and the explicit peers response. Call `getPeers()` after authentication when you need a current list. Hidden observer connections do not appear in normal presence.

Presence has its own `get-presence` request and `presence-list` response. It is not exposed as typed `RaylayClient` methods, so use the raw protocol or an application adapter.

## Camera or microphone permission fails

- Call media methods from a user gesture where the browser requires one.
- Use HTTPS outside localhost.
- Check `navigator.mediaDevices` and the browser permission settings.
- `Room.leave()` and `Room.destroy()` both stop local tracks. `destroy()` additionally removes the registered handlers and permanently disposes the room.
- `toggleCamera()` and `toggleMic()` do not return the underlying permission error; call and await `enableCamera()` or `enableMic()` when the UI needs to display failure.

## Mesh participants cannot reach each other

- Supply a working `TransportAdapter`; room and peer IDs alone do not perform signaling.
- Configure STUN/TURN. Direct ICE paths often fail across restrictive or symmetric NAT.
- Check [`meshThreshold`](./calls.md#choosing-a-mesh-limit) on all clients. The default is three participants including yourself.
- With an SFU URL configured, `auto` mode escalates an active mesh to the SFU when the room reaches the threshold. In explicit mesh mode or without an SFU URL, a full client rejects additional peers with `mesh_capacity_exceeded`.

## Edge data channel never opens

- Create the server room with `mode: 'edge'`.
- Mark exactly one connection as host and use its host token.
- Confirm both sides use matching data-channel settings.
- Inspect ICE states and TURN credentials.
- Host loss ends the data plane and its in-memory shared state.
