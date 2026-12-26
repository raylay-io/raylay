# Security

Raylay uses separate credentials for room creation, operational administration
and room participation. Do not reuse them.

## HTTP management credentials

`API_KEY` protects room creation and management when configured. Send it as a
Bearer token or with the supported API-key header. When it is unset, creation is
open; that is suitable only for isolated local development.

```bash
RAYLAY_API_KEY="$(openssl rand -hex 32)"
curl --fail-with-body \
  --request POST https://example.com/create-room \
  --header "authorization: Bearer ${RAYLAY_API_KEY}" \
  --header 'content-type: application/json' \
  --data '{"mode":"broadcast","relayEnabled":true}'
```

Do not enable shell tracing around secret-bearing commands and do not print the
JSON response in shared logs: room creation returns participant credentials.

## Administrative credentials

`SUPERADMIN_TOKEN` protects server-wide inspection such as metrics, room lists,
room deletion, snapshots, moderation, the admin event stream, and hidden observer
connections. When configured, it is distinct from `API_KEY`.

Room-scoped management may accept the host token where the endpoint permits it.
A host token is not a server administrator credential.

## Room credentials

Room creation returns a `hostToken` and an `accessToken`.

- `hostToken` authenticates the host role.
- `accessToken` authenticates a normal participant.
- The WebSocket client sends the selected token in its authentication message.

Keep room tokens out of URL query strings, analytics, logs, issue reports, and
shared documents. If a browser link must carry a token, prefer the URL fragment
and remove it from the address after parsing.

## Roles and authorization

The transport roles are `host`, `cohost`, `client`, and `viewer`. Server-side
authorization must protect state changes, moderation, and management actions.
Enforce permissions independently of the controls shown in the UI.

## Webhook signatures

When `WEBHOOK_SECRET` is set, webhook requests include an HMAC-SHA256 signature.
Verify the exact raw request body and compare equal-length buffers in constant
time before parsing or acting on the event.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyWebhook(rawBody: string, signature: string, secret: string) {
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const actualBytes = Buffer.from(signature, 'hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}
```

## Network and resource limits

- Terminate TLS at a reverse proxy and use HTTPS/WSS outside localhost.
- Set `CORS_ORIGINS` to the actual `https://example.com` origins.
- Tune `RATE_LIMIT_PER_SEC`, `HTTP_RATE_LIMIT_CREATE_ROOM`, and
  `HTTP_RATE_LIMIT_RESOLVE_TOKEN`.
- Bound room state with `ROOM_MAX_STATE_SIZE` and presence with
  `PRESENCE_MAX_SIZE`.
- Configure authenticated TURN for WebRTC; never expose the TURN shared secret to
  browsers.

## Production checklist

1. Generate independent values for `API_KEY`, `SUPERADMIN_TOKEN`,
   and `WEBHOOK_SECRET`.
2. Store secrets outside source control and redact request headers and room-create
   responses from logs.
3. Use HTTPS/WSS and explicit CORS origins.
4. Configure rate and payload limits for the deployment.
5. Use short-lived TURN REST credentials and a durable room repository where
   required.
6. Restrict network access to administrative endpoints in addition to application auth.
