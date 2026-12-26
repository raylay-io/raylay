# Observability

Raylay exposes bounded in-process metrics, structured logs, snapshots, and an
administrative event stream.

## Metrics

`GET /metrics` requires the configured administrative credential.

```bash
curl --fail-with-body http://localhost:3801/metrics \
  --header "authorization: Bearer ${SUPERADMIN_TOKEN}"
```

The response contains `counters`, `gauges`, process `uptime`, Node/Bun memory
usage, and a timestamp. Counter keys currently emitted by the runtime include:

| Counter | Meaning |
|---|---|
| `peers.connected` | Authenticated peer connections |
| `peers.disconnected` | Peer disconnections |
| `messages.broadcast` | Accepted broadcast messages |
| `ws.connections` | Authenticated WebSocket connections |

The metrics store is process memory: values reset on restart and are not a
durable monitoring backend. Scrape or export them externally if history matters.

## Administrative event stream

`GET /admin/events` is a Server-Sent Events stream with a connected event and
periodic heartbeats. It stays open for at most 30 minutes. Filter it by room ID
when diagnosing a single session:

```bash
curl --no-buffer --max-time 60 \
  "http://localhost:3801/admin/events?room=shared-room" \
  --header "authorization: Bearer ${SUPERADMIN_TOKEN}"
```

The explicit client deadline prevents a diagnostic command from running forever.

## Room snapshots

Snapshots expose room identity, transport mode, descriptor metadata, current
state, peers, and timestamps. They may contain sensitive application data. Limit
access, retention, and log capture accordingly.

```bash
curl --fail-with-body \
  http://localhost:3801/rooms/shared-room/snapshot \
  --header "authorization: Bearer ${SUPERADMIN_TOKEN}"
```

`POST` to the same path records a snapshot through the room snapshot workflow.
Neither endpoint is a replacement for durable application persistence.

## Server information

`GET /info` reports the server version, supported spec/runtime API versions,
deployment mode, and the currently enabled preview, snapshot, and SSE features.
It intentionally does not advertise executable extensions.

## Structured logs

Logs use a stable event name plus contextual fields such as `roomId`, `peerId`,
role, and mode. Important runtime events include `http_listening`, `ws_listening`,
`peer_authenticated`, `peer_disconnected`, `set_room_state`, `webhook_failed`, and
`peer_kicked`.

Do not log authorization headers, room tokens, publisher keys, TURN credentials,
or unredacted shared state. Use opaque operation IDs to correlate application
events without copying payloads into logs.

## Practical triage

1. Check the SDK `state:change`, `error`, and `disconnected` events.
2. Inspect the browser console and WebSocket frames.
3. Filter the event stream by room or peer.
4. Read a bounded slice of server logs around the same timestamp.
5. Capture metrics or a protected snapshot only when the lower-sensitivity data
   is insufficient.
