import type { Room } from '@/domain/entities/Room'
import type { Role } from '@/domain/entities/Peer'
import { normalizeIp } from '@/utils/ip'

/**
 * Middleware context — available at each stage.
 */
export interface MiddlewareContext {
  /** Type of event */
  event: 'connect' | 'message' | 'close';
  /** Peer info */
  peerId: string;
  roomId: string;
  role: Role;
  /** Parsed message (for 'message' event) */
  message?: Record<string, unknown>;
  /** Room entity (if available) */
  room?: Room;
  /** Request metadata */
  meta: Record<string, unknown>;
}

/**
 * Next function — call it to proceed to the next middleware.
 */
export type NextFunction = () => Promise<void> | void

/**
 * Middleware function signature.
 * Call `next()` to proceed, or don't call it to block.
 */
export type MiddlewareFunction = (ctx: MiddlewareContext, next: NextFunction) => Promise<void> | void

/**
 * Middleware pipeline — runs middleware functions in order.
 * If any middleware doesn't call `next()`, the pipeline stops.
 *
 * @example
 * ```ts
 * const pipeline = new MiddlewarePipeline();
 *
 * // Rate limit middleware
 * pipeline.use(async (ctx, next) => {
 *   if (isRateLimited(ctx.peerId)) {
 *     return; // don't call next() — blocks the message
 *   }
 *   await next();
 * });
 *
 * // Logging middleware
 * pipeline.use(async (ctx, next) => {
 *   console.log(`[${ctx.event}] ${ctx.peerId}`);
 *   await next();
 * });
 *
 * // Run the pipeline
 * await pipeline.execute(context);
 * ```
 */
export class MiddlewarePipeline {
  private middlewares: MiddlewareFunction[] = []

  /**
   * Add middleware to the pipeline.
   * Middlewares run in the order they were added.
   */
  use(fn: MiddlewareFunction): this {
    this.middlewares.push(fn)

    return this
  }

  /**
   * Execute the pipeline for a given context.
   * Returns true if all middleware called `next()` (pipeline completed),
   * or false if any middleware blocked (didn't call next).
   */
  async execute(ctx: MiddlewareContext): Promise<boolean> {
    let index = 0
    let completed = false

    const next = async (): Promise<void> => {
      if (index < this.middlewares.length) {
        const fn = this.middlewares[index++]
        await fn(ctx, next)
      } else {
        completed = true
      }
    }

    await next()

    return completed
  }

  /**
   * Number of registered middleware functions.
   */
  get length(): number {
    return this.middlewares.length
  }
}

// ── Built-in middleware factories ─────────────────────────────────────────────

/** Parse a strict dotted-quad IPv4 address into a 32-bit integer, or null. */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) {
    return null
  }
  let value = 0

  for (const part of parts) {
    // Only decimal octets: reject hex (`0x1`), exponent (`1e2`) and empty parts.
    if (!/^\d{1,3}$/.test(part)) {
      return null
    }
    const n = Number(part)
    if (n > 255) {
      return null
    }
    value = ((value << 8) | n) >>> 0
  }

  return value
}

/** True when `ip` falls inside the IPv4 `cidr` (e.g. 192.168.1.0/24). */
export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/')
  const bits = Number(bitsRaw)
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) {
    return false
  }
  const ipInt = ipv4ToInt(normalizeIp(ip))
  const baseInt = ipv4ToInt(normalizeIp(base))
  if (ipInt === null || baseInt === null) {
    return false
  }
  if (bits === 0) {
    return true
  }
  const mask = (0xffffffff << (32 - bits)) >>> 0

  return (ipInt & mask) === (baseInt & mask)
}

/**
 * IP allowlist middleware — blocks connections from IPs not in the list.
 * Supports exact addresses and IPv4 CIDR ranges. Fails closed: a context
 * without a client IP is denied, so a missing `meta.ip` cannot bypass it.
 *
 * The address must be the real socket peer (WS upgrade `remoteAddress`).
 * Behind a reverse proxy that terminates TCP, that is the proxy's address,
 * so a deployment must either run the proxy on the same host or map the
 * client IP itself — forwarded headers are never consulted here.
 */
export function ipAllowlist(allowedIps: string[]): MiddlewareFunction {
  return async (ctx, next) => {
    const ip = typeof ctx.meta.ip === 'string' ? normalizeIp(ctx.meta.ip) : undefined
    if (!ip) {
      return
    } // no trustworthy IP → deny
    const allowed = allowedIps.some((entry) =>
      entry.includes('/') ? ipMatchesCidr(ip, entry) : entry === ip,
    )
    if (!allowed) {
      return
    } // block
    await next()
  }
}

/**
 * Message filter middleware — blocks messages of certain types.
 */
export function blockMessageTypes(blockedTypes: string[]): MiddlewareFunction {
  const set = new Set(blockedTypes)

  return async (ctx, next) => {
    if (ctx.event === 'message' && ctx.message?.type && set.has(ctx.message.type as string)) {
      return // block
    }
    await next()
  }
}

/**
 * Max peers per room middleware.
 *
 * The `connect` event runs *after* the candidate has been added to
 * `room.peers`, so `peers.size` already includes the peer being checked.
 * Comparing with `>=` would therefore reject the N-th peer and make a
 * `max = 1` room permanently empty; capacity is N, so only sizes strictly
 * above `max` are blocked.
 */
export function maxPeersPerRoom(max: number): MiddlewareFunction {
  return async (ctx, next) => {
    if (ctx.event === 'connect' && ctx.room && ctx.room.peers.size > max) {
      return // block — room is full
    }
    await next()
  }
}

/**
 * Logging middleware.
 */
export function loggingMiddleware(
  logFn: (msg: string, meta?: Record<string, unknown>) => void,
): MiddlewareFunction {
  return async (ctx, next) => {
    logFn(`[${ctx.event}]`, { peerId: ctx.peerId, roomId: ctx.roomId })
    await next()
  }
}
