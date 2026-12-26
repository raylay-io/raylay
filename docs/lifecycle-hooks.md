# Lifecycle Hooks

Lifecycle hooks let you run custom server-side logic at every stage of the room lifecycle.

## Available Hooks

| Hook | Trigger | Can Block? |
|---|---|---|
| `onStart` | First peer connects to room | No |
| `onConnect` | Peer authenticates | Yes |
| `onMessage` | Incoming message after auth | Yes (+ mutate) |
| `onClose` | Peer disconnects | No (broadcast) |
| `onError` | WebSocket error | No |
| `onAlarm` | Scheduled alarm fires | No |
| `onRequest` | HTTP request to `/rooms/:id/request/*` | Returns response |

## Creating a Room Handler

Extend `RoomHandler` and override the hooks you need. Each hook receives a context object and the room entity. Return a `HookResult` to block, reply, broadcast, or mutate messages:

```typescript
import { RoomHandler, ConnectionContext, MessageContext, CloseContext, HookResult } from '@/application/hooks/RoomHandler';
import type { Room } from '@/domain/entities/Room';

class GameRoom extends RoomHandler {
  onConnect(ctx: ConnectionContext, room: Room): HookResult | void {
    console.log(`${ctx.peerId} connected to ${room.id}`);

    // Block connections when room is full
    if (room.peers.size >= 10) {
      return { block: true };
    }

    // Send a welcome message to the new peer
    return {
      reply: { type: 'welcome', message: 'Hello!' },
      broadcast: { type: 'player_joined', peerId: ctx.peerId, role: ctx.role },
    };
  }

  onMessage(ctx: MessageContext, room: Room): HookResult | void {
    // Block certain message types
    if (ctx.type === 'relay' && ctx.connection.role !== 'host') {
      return { block: true };
    }

    // Mutate a message before forwarding
    if (ctx.type === 'broadcast') {
      return {
        mutatedMessage: {
          ...ctx.raw,
          payload: { ...ctx.raw.payload as object, serverTimestamp: Date.now() },
        },
      };
    }
  }

  onClose(ctx: CloseContext, room: Room): HookResult | void {
    console.log(`${ctx.connection.peerId} disconnected (code ${ctx.code})`);
    return {
      broadcast: { type: 'player_left', peerId: ctx.connection.peerId },
    };
  }

  onError(error: Error, ctx: ConnectionContext | null): void {
    console.error(`Error for ${ctx?.peerId}:`, error);
  }
}
```

## Registering Handlers

Create a `RoomHandlerRegistry` and associate patterns with handler instances. Then pass the registry to the WebSocket server:

```typescript
import { RoomHandlerRegistry } from '@/application/hooks/RoomHandler';

const registry = new RoomHandlerRegistry();

// Register handler for all rooms
registry.register('*', new GameRoom());

// Register handler for specific room patterns
registry.register('game-*', new GameRoom());
registry.register('chat-*', new ChatRoom());

// Pass to WS server
startWsServer(repo, port, hostname, registry);
```

## Handler Resolution

When a room event occurs, the registry picks the handler by checking exact match first, then prefix match (pattern ending with `*`), then the default `'*'` handler.

## HookResult

All hooks can return a `HookResult` to control what happens next:

```typescript
interface HookResult {
  /** Block the action (reject connection / drop message) */
  block?: boolean;
  /** Send a response to the triggering peer */
  reply?: Record<string, unknown>;
  /** Broadcast to all peers in the room (except sender) */
  broadcast?: Record<string, unknown>;
  /** Replace the original message (onMessage only) */
  mutatedMessage?: Record<string, unknown>;
}
```

## Contexts

Hooks receive typed context objects describing the event.

### ConnectionContext

Passed to `onConnect`. Contains the peer's identity, role, per-connection state, and optional IP.

```typescript
interface ConnectionContext {
  peerId: string;
  roomId: string;
  role: 'host' | 'cohost' | 'client' | 'viewer';
  state: Record<string, unknown>; // per-connection state
  ip?: string;
}
```

### MessageContext

Passed to `onMessage`. Wraps the raw parsed message with its type and the connection context of the sender.

```typescript
interface MessageContext {
  type: string;                    // message type (e.g., 'relay', 'broadcast')
  raw: Record<string, unknown>;   // raw parsed message
  connection: ConnectionContext;
}
```

### CloseContext

Passed to `onClose`. Contains the connection context plus the WebSocket close code and reason.

```typescript
interface CloseContext {
  connection: ConnectionContext;
  code: number;   // WebSocket close code
  reason: string; // WebSocket close reason
}
```

## Lifecycle Flow

On WebSocket connect, the server validates the auth token, runs the `onConnect` hook, and registers the peer. If `onConnect` returns `{ block: true }`, the connection is closed. Otherwise the peer receives `authenticated` and optionally room state.

On each message, the server runs `onMessage`. Returning `{ block: true }` drops the message; returning `{ mutatedMessage }` replaces the original before routing.

An exception thrown inside `onMessage` is fail-closed: the server logs the error and treats the message as blocked, so a misbehaving hook never lets an unvalidated message through.

On disconnect, `onClose` runs. It can broadcast a notification (e.g. `player_left`) to the room.

All hooks support returning `reply` (send to the triggering peer) and `broadcast` (send to all other peers in the room).

## Async Hooks

All hooks can be `async`. Use this when you need to check a database, call an external service, or perform any I/O before deciding:

```typescript
class AsyncRoom extends RoomHandler {
  async onConnect(ctx: ConnectionContext, room: Room): Promise<HookResult | void> {
    const allowed = await checkDatabase(ctx.peerId);
    if (!allowed) return { block: true };
  }
}
```

## onAlarm

The host can schedule a one-shot alarm via a WebSocket message. When the timer fires, the server calls `onAlarm` on the room handler. Useful for timed game rounds, cleanup tasks, or deferred state updates:

```typescript
class TimedRoom extends RoomHandler {
  async onAlarm(room: Room): Promise<void> {
    // Process game round, clean up state, etc.
    console.log(`Alarm fired for room ${room.id}`);
  }
}
```

**Scheduling from client (host only):**
```json
{ "type": "set-alarm", "delayMs": 30000 }
```

The server responds with `{ "type": "alarm-set", "delayMs": 30000 }` and broadcasts `{ "type": "alarm-fired", "roomId": "..." }` to all peers when it fires.

## onStart

Called once when the room is first activated (first peer about to connect). Use to load initial state:

```typescript
class PersistentRoom extends RoomHandler {
  async onStart(room: Room): Promise<void> {
    // Load saved state from database
    const saved = await db.get(`room:${room.id}`);
    if (saved) {
      room.state = saved;
    }
    console.log(`Room ${room.id} initialized`);
  }
}
```

## onRequest

Handle HTTP requests per room via `/rooms/:id/request/*`:

```typescript
class ApiRoom extends RoomHandler {
  async onRequest(request: RoomRequest, room: Room) {
    if (request.method === 'GET' && request.path === '/state') {
      return { body: room.state };
    }
    if (request.method === 'POST' && request.path === '/action') {
      const action = request.body as { type: string };
      // Process action...
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not_found' } };
  }
}
```

**HTTP request:**
```bash
curl http://localhost:3801/rooms/ROOM_ID/request/state
curl -X POST http://localhost:3801/rooms/ROOM_ID/request/action \
  -H 'Content-Type: application/json' \
  -d '{"type": "start_game"}'
```
