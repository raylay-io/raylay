/*
 * @raylay-io/client — RoomEventBus
 * Framework-agnostic event bus for room connection events.
 */

import { TypedEmitter } from './emitter.js'
import type { PeerRole } from './types.js'

export interface RoomConnectionEventMap {
  /** `role` is server-stamped and trustworthy; `payload` is not. */
  relay: { from: string; role?: PeerRole; target: string; payload: Record<string, unknown> };
  broadcast: { from: string; role?: PeerRole; payload: Record<string, unknown> };
  message: { from: string; role?: PeerRole; payload: Record<string, unknown> };
}

export class RoomEventBus extends TypedEmitter<RoomConnectionEventMap> {
  push<K extends keyof RoomConnectionEventMap>(event: K, data: RoomConnectionEventMap[K]): void {
    this.emit(event, data)
  }
}
