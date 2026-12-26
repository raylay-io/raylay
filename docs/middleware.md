# Middleware Pipeline

Middleware intercepts messages before they reach the routing layer. Use it for cross-cutting concerns: authentication, rate limiting, IP filtering, logging.

## How It Works

Middleware functions run in the order they were registered via `use()`. Each receives a context object and a `next()` callback. Calling `next()` passes control to the next middleware in the chain. If all middleware calls `next()`, the message proceeds to normal routing. If any middleware skips `next()`, the message is blocked and never reaches the handlers.

## Creating Middleware

Create a `MiddlewarePipeline`, add functions with `use()`, and pass it to the WebSocket server:

```typescript
import { MiddlewarePipeline, type MiddlewareFunction, type MiddlewareContext } from '@/application/middleware/Middleware';

const pipeline = new MiddlewarePipeline();

// Logging middleware
pipeline.use(async (ctx, next) => {
  const start = Date.now();
  console.log(`→ [${ctx.event}] ${ctx.peerId}`);
  await next();
  console.log(`← [${ctx.event}] ${ctx.peerId} (${Date.now() - start}ms)`);
});

// Pass to WS server
startWsServer(repo, port, hostname, hooks, pipeline);
```

## MiddlewareContext

Each middleware receives a `MiddlewareContext` that describes the current event, the peer that triggered it, and the parsed message (if applicable). The `meta` field can be used to pass data between middleware functions.

```typescript
interface MiddlewareContext {
  event: 'connect' | 'message' | 'close';
  peerId: string;
  roomId: string;
  role: 'host' | 'cohost' | 'client' | 'viewer';
  message?: Record<string, unknown>;  // parsed message (for 'message' events)
  room?: Room;                        // room entity (if available)
  meta: Record<string, unknown>;      // arbitrary metadata
}
```

## Built-in Middleware

Raylay ships with several ready-to-use middleware functions.

### IP Allowlist

Only allow connections from specific IP ranges:

```typescript
import { ipAllowlist } from '@/application/middleware/Middleware';

pipeline.use(ipAllowlist(['192.168.1.0/24', '10.0.0.1']));
```

### Block Message Types

Drop specific message types (e.g. prevent clients from broadcasting):

```typescript
import { blockMessageTypes } from '@/application/middleware/Middleware';

pipeline.use(blockMessageTypes(['broadcast', 'set-room-state']));
```

### Max Peers Per Room

Reject connections once a room reaches the peer limit:

```typescript
import { maxPeersPerRoom } from '@/application/middleware/Middleware';

pipeline.use(maxPeersPerRoom(20));
```

### Logging

Log every event that passes through the pipeline:

```typescript
import { loggingMiddleware } from '@/application/middleware/Middleware';

pipeline.use(loggingMiddleware(console.log));
```

## Custom Middleware Examples

You can write any async function matching the `(ctx, next) => Promise<void>` signature.

### Profanity Filter

Block messages that contain forbidden words:

```typescript
pipeline.use(async (ctx, next) => {
  if (ctx.event === 'message' && ctx.message) {
    const payload = ctx.message.payload as Record<string, unknown>;
    if (typeof payload?.text === 'string' && containsProfanity(payload.text)) {
      return; // block — don't call next()
    }
  }
  await next();
});
```

### Authentication Middleware

Verify an external token on connect:

```typescript
pipeline.use(async (ctx, next) => {
  if (ctx.event === 'connect') {
    const isValid = await verifyExternalToken(ctx.meta.externalToken as string);
    if (!isValid) return; // block connection
  }
  await next();
});
```

### Metrics Collector

Count processed messages:

```typescript
const metrics = { totalMessages: 0, blockedMessages: 0 };

pipeline.use(async (ctx, next) => {
  metrics.totalMessages++;
  await next();
  // If we get here, message was allowed
});
```

## Order Matters

Place blocking middleware (auth, IP checks) early, and observability (logging, metrics) last. Middleware at the top of the chain can prevent messages from ever reaching later stages:

```typescript
pipeline
  .use(authMiddleware)       // 1. Check external auth
  .use(ipAllowlist([...]))   // 2. Check IP
  .use(maxPeersPerRoom(20))  // 3. Check room capacity
  .use(profanityFilter)      // 4. Check content
  .use(loggingMiddleware()); // 5. Log everything that passed
```

## Comparison with Lifecycle Hooks

| Feature | Middleware | Lifecycle Hooks |
|---|---|---|
| Purpose | Cross-cutting concerns (auth, logging) | Room-specific business logic |
| Scope | All rooms | Per-room (pattern matching) |
| Can block | Yes (don't call `next()`) | Yes (return `{ block: true }`) |
| Can modify message | Via context mutation | Return `{ mutatedMessage }` |
| Can reply/broadcast | No (blocks only) | Yes (`reply`, `broadcast`) |
| Execution order | Before hooks | After middleware |
| Pattern | Koa-style `use(fn)` | Override methods on `RoomHandler` |
