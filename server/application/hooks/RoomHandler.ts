import type { Room } from '@/domain/entities/Room'
import type { Role } from '@/domain/entities/Peer'

/**
 * Connection context — info about the connected peer.
 */
export interface ConnectionContext {
  peerId: string;
  roomId: string;
  role: Role;
  /** Per-connection state (see Phase 2.3) */
  state: Record<string, unknown>;
  /** IP address of the client (if available) */
  ip?: string;
}

/**
 * Message context — incoming WebSocket message data.
 */
export interface MessageContext {
  type: string;
  raw: Record<string, unknown>;
  connection: ConnectionContext;
}

/**
 * Disconnect context.
 */
export interface CloseContext {
  connection: ConnectionContext;
  code: number;
  reason: string;
}

/**
 * Result returned by a hook. Allows:
 * - block: reject/block the action
 * - reply: send a response to the caller
 * - broadcast: send a message to everyone in the room
 * - mutate: modify the original message
 */
export interface HookResult {
  block?: boolean;
  reply?: Record<string, unknown>;
  broadcast?: Record<string, unknown>;
  /** Mutated message — if provided, forwarded instead of the original */
  mutatedMessage?: Record<string, unknown>;
}

/**
 * HTTP request context for onRequest hook.
 */
export interface RoomRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body?: unknown;
}

/**
 * Result from onRequest hook.
 */
export type RoomRequestResult = {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

/**
 * Abstract Room Handler — lifecycle hooks for a room.
 * Users extend this class and override the methods they need.
 *
 * @example
 * ```ts
 * class GameRoom extends RoomHandler {
 *   onConnect(ctx: ConnectionContext, room: Room) {
 *     console.log(`${ctx.peerId} joined ${room.id}`);
 *     return { broadcast: { type: 'player_joined', peerId: ctx.peerId } };
 *   }
 *
 *   onMessage(ctx: MessageContext, room: Room) {
 *     if (ctx.type === 'move') {
 *       room.state.positions = { ...room.state.positions, [ctx.connection.peerId]: ctx.raw.position };
 *       return { broadcast: { type: 'state_update', state: room.state } };
 *     }
 *   }
 *
 *   onClose(ctx: CloseContext, room: Room) {
 *     return { broadcast: { type: 'player_left', peerId: ctx.connection.peerId } };
 *   }
 * }
 * ```
 */
export abstract class RoomHandler {
  /**
   * Called once when the room is first activated (first peer about to connect).
   * Use this to load initial state from storage, set up timers, etc.
   * Similar to PartyKit's `onStart`.
   */
  onStart?(room: Room): void | Promise<void>

  /**
   * Called for incoming HTTP requests to this room (via /rooms/:id/request).
   * Return a Response or plain object. Similar to PartyKit's `onRequest`.
   */
  onRequest?(request: RoomRequest, room: Room): RoomRequestResult | Promise<RoomRequestResult>

  /**
   * Called when a new peer connects and authenticates.
   * Return `{ block: true }` to reject the connection.
   */
  onConnect?(ctx: ConnectionContext, room: Room): HookResult | Promise<HookResult | void> | void

  /**
   * Called for every incoming message after authentication.
   * Return `{ block: true }` to prevent message processing.
   * Return `{ mutatedMessage }` to modify the message before forwarding.
   * Throwing is fail-closed: the message is dropped, exactly as if
   * `{ block: true }` had been returned.
   */
  onMessage?(ctx: MessageContext, room: Room): HookResult | Promise<HookResult | void> | void

  /**
   * Called when a peer disconnects.
   */
  onClose?(ctx: CloseContext, room: Room): HookResult | Promise<HookResult | void> | void

  /**
   * Called when a WebSocket error occurs.
   */
  onError?(error: Error, ctx: ConnectionContext | null, room: Room | null): void

  /**
   * Called periodically (if alarm is configured). Similar to PartyKit's onAlarm.
   */
  onAlarm?(room: Room): void | Promise<void>
}

/**
 * Registry for room handlers. Maps a handler name (or pattern) to a handler class.
 */
export class RoomHandlerRegistry {
  private handlers = new Map<string, RoomHandler>()
  private defaultHandler: RoomHandler | null = null

  /**
   * Register a handler for a specific room ID pattern.
   * Use '*' for the default handler.
   */
  register(pattern: string, handler: RoomHandler): void {
    if (pattern === '*') {
      this.defaultHandler = handler
    } else {
      this.handlers.set(pattern, handler)
    }
  }

  /**
   * Find the handler for a given room ID.
   * Falls back to the default '*' handler.
   */
  resolve(roomId: string): RoomHandler | null {
    // Exact match
    const exact = this.handlers.get(roomId)
    if (exact) {
      return exact
    }

    // Prefix match (e.g. 'game-*' matches 'game-123')
    for (const [pattern, handler] of this.handlers) {
      if (pattern.endsWith('*') && roomId.startsWith(pattern.slice(0, -1))) {
        return handler
      }
    }

    return this.defaultHandler
  }
}
