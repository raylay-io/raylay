# TURN/STUN (coturn)

Raylay does not use a public STUN server by default. For production deployments, configure your own `coturn` instance serving STUN/TURN on `3478/udp`, `3478/tcp`, and TLS TURN on `5349/tcp`. The default relay port range is `49160-49200/udp`.

## Running coturn

Prepare a TLS certificate for your public TURN hostname and set the environment variables (the shared secret must match between Raylay and `coturn`):

```bash
export TURN_REALM=turn.example.com
export TURN_SHARED_SECRET="$(openssl rand -base64 48)"
export TURN_TLS_CERTS_DIR=/absolute/path/to/certificates
export TURN_TLS_CERT_FILE=fullchain.pem
export TURN_TLS_KEY_FILE=privkey.pem
export TURN_URLS='stun:turn.example.com:3478,turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp'
docker compose up -d coturn raylay
```

If the `coturn` host sits behind NAT, add `--external-ip=<public/private>` to the `coturn` service command. Open TCP/UDP `3478`, TCP `5349`, and the configured UDP relay range.

## Short-lived credentials

`POST /turn-credentials` accepts a room token (`accessToken` or `hostToken`) and returns `iceServers` with ephemeral `username`/`credential` values and a TTL. The credential is an HMAC-SHA1 signature compatible with `coturn`'s `use-auth-secret`; `TURN_SHARED_SECRET` is never exposed to clients.

```bash
curl -sS http://localhost:3801/turn-credentials \
  -H 'content-type: application/json' \
  --data '{"token":"<room accessToken or hostToken>"}'
```

Pass the returned `iceServers` into `EdgeSession`, `Room`, or `SfuSession` (or use `createRoomIceServerProvider` from `@raylay-io/client`). When `TURN_URLS` is unset, Raylay logs a startup warning and returns `503` so production deployments do not silently fall back to host-only candidates.
