# Webhooks

Receive HTTP POST notifications when events occur in Raylay — room creation, peer joins/leaves, alarm fires.

## Overview

Configure a webhook URL and Raylay will fire HTTP POST requests for key events. This allows your backend to react to room lifecycle changes without polling.

## Configuration

| Env Variable | Default | Description |
|---|---|---|
| `WEBHOOK_URL` | _(empty)_ | Target URL. Webhooks disabled if empty. |
| `WEBHOOK_SECRET` | _(empty)_ | HMAC-SHA256 secret for signing payloads |
| `WEBHOOK_TIMEOUT_MS` | `5000` | HTTP request timeout in milliseconds |

## Events

| Event | Trigger | Data |
|---|---|---|
| `room.created` | `POST /create-room` | `{ roomId, mode }` |
| `room.deleted` | `DELETE /rooms/:id` | `{ roomId }` |
| `peer.joined` | Peer authenticates via WebSocket | `{ roomId, peerId, role, isReconnect }` |
| `peer.left` | Peer disconnects | `{ roomId, peerId }` |
| `alarm.fired` | Scheduled alarm fires | `{ roomId }` |

## Payload Format

```json
{
  "event": "peer.joined",
  "timestamp": 1708790400000,
  "data": {
    "roomId": "550e8400-e29b-41d4-a716-446655440000",
    "peerId": "123e4567-e89b-12d3-a456-426614174000",
    "role": "client",
    "isReconnect": false
  }
}
```

## Security

When `WEBHOOK_SECRET` is set, every request includes an `X-Webhook-Signature` header containing the HMAC-SHA256 hex digest of the JSON body.

### Verifying Signatures (Node.js / Bun example)

Always compare digests in constant time (`timingSafeEqual`) against the raw request body:

```typescript
import { createHmac, timingSafeEqual } from 'crypto';

function verifyWebhook(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
```

## Headers

Every webhook request includes:

| Header | Description |
|---|---|
| `Content-Type` | `application/json` |
| `X-Webhook-Event` | Event name (e.g., `peer.joined`) |
| `X-Webhook-Signature` | HMAC-SHA256 hex (only if secret is set) |

## Error Handling

- Webhook calls are **fire-and-forget** — they never block the main flow
- Failed calls (network errors, non-2xx responses) are logged but not retried
- Timeouts default to 5 seconds (configurable via `WEBHOOK_TIMEOUT_MS`)

## Example: Docker Compose

```yaml
services:
  raylay:
    image: raylay:latest
    environment:
      WEBHOOK_URL: http://backend:8080/api/webhooks
      WEBHOOK_SECRET: my-secret-key-123
      WEBHOOK_TIMEOUT_MS: 3000
  
  backend:
    image: my-backend:latest
    ports:
      - "8080:8080"
```
