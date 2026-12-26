import type { Role } from '@/domain/entities/Peer'

// Auth message sent by the client on connection
export type AuthMessage = {
  type: 'auth'; // fixed message type for authentication
  roomId?: string; // optional room id (determined from token if omitted)
  peerId?: string; // optional peerId (server generates deterministic peerId from token if omitted)
  token: string; // access or host token for authentication (required)
  hidden?: boolean; // true = do not appear in room peer presence
  adminToken?: string; // required when hidden auth is protected by server admin secret
}

// Signaling message types
export type SignalingType = 'offer' | 'answer' | 'ice' | 'reconnect'

export type SignalingMessage = {
  type: SignalingType; // signaling message type
  from?: string; // optional sender field (may be added by server)
  to: string; // target peerId
  payload?: unknown; // payload (SDP, ICE, etc.)
}

// Relay message (A001) — for sending data through the server
export type RelayMessage = {
  type: 'relay';
  target: string | 'all' | 'host'; // 'all' = everyone, 'host' = host only, or specific peerId
  payload: Record<string, unknown>; // arbitrary application data
  reliable?: boolean; // request reliable delivery (with retries)
}

// Broadcast message (A001) — for host to broadcast state
export type BroadcastMessage = {
  type: 'broadcast';
  payload: Record<string, unknown>; // state to broadcast to all
}

// Network info message (A001)
export type NetworkInfoMessage = {
  type: 'network-info';
  localIp?: string; // optional local IP for network detection
  iceInfo?: Record<string, unknown>; // optional ICE candidate info
}

// Ping/Pong for latency measurement
export type PingMessage = {
  type: 'ping';
  timestamp?: number;
  requestId?: string;
}

export type PongMessage = {
  type: 'pong';
  latency: number; // latency in milliseconds
  serverTime: number;
  clientTimestamp?: number;
  requestId?: string;
}

// Room state message (sent by server when a client connects)
export type RoomStateMessage = {
  type: 'room-state';
  state: Record<string, unknown>; // shared room state
}

// Message for updating room state (sent by host, authorized via auth context)
export type SetRoomStateMessage = {
  type: 'set-room-state';
  state: Record<string, unknown>; // new room state
}

// Generic peer-to-peer message (arbitrary data)
export type DataMessage = {
  type: 'message';
  to: string; // target peerId
  payload: Record<string, unknown>; // arbitrary data
}

// Request list of connected peers (for host)
export type GetPeersMessage = {
  type: 'get-peers';
}

// Set per-connection state
export type SetConnectionStateMessage = {
  type: 'set-connection-state';
  state: Record<string, unknown>;
  /** If true, merge with existing state. If false (default), replace. */
  merge?: boolean;
}

// Get per-connection state
export type GetConnectionStateMessage = {
  type: 'get-connection-state';
  /** Optional peerId to query. If omitted, returns own state. */
  peerId?: string;
}

// Peers list response
export type PeersListMessage = {
  type: 'peers-list';
  peers: Array<{
    peerId: string;
    role: Role;
    connectionType?: string;
    networkLocation?: string;
  }>;
}

function isMessageObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Simple auth message format validation
export function isAuthMessage(msg: unknown): msg is AuthMessage {
  if (!isMessageObject(msg) || msg.type !== 'auth') {
    return false
  }
  if (msg.roomId !== undefined && typeof msg.roomId !== 'string') {
    return false
  }
  if (msg.peerId !== undefined && typeof msg.peerId !== 'string') {
    return false
  }
  if (typeof msg.token !== 'string') {
    return false
  } // Validate token presence
  if (msg.hidden !== undefined && typeof msg.hidden !== 'boolean') {
    return false
  }
  if (msg.adminToken !== undefined && typeof msg.adminToken !== 'string') {
    return false
  }

  return true
}

// Validate signaling message format
export function isSignalingMessage(msg: unknown): msg is SignalingMessage {
  if (!isMessageObject(msg) || typeof msg.type !== 'string') {
    return false
  }
  if (!['offer', 'answer', 'ice', 'reconnect'].includes(msg.type)) {
    return false
  }
  if (typeof msg.to !== 'string' || msg.to.length === 0) {
    return false
  }

  return true
}

// Validate SFU signaling message
export function isSfuMessage(msg: unknown): boolean {
  if (!isMessageObject(msg) || typeof msg.type !== 'string') {
    return false
  }

  return ['sfu:join', 'sfu:publish', 'sfu:subscribe', 'sfu:ice', 'sfu:message', 'sfu:unpublish'].includes(msg.type)
}

// Validate relay message (A001)
export function isRelayMessage(msg: unknown): msg is RelayMessage {
  if (!isMessageObject(msg) || msg.type !== 'relay') {
    return false
  }
  if (!msg.target || (typeof msg.target !== 'string')) {
    return false
  }
  if (!msg.payload || typeof msg.payload !== 'object') {
    return false
  }

  return true
}

// Validate broadcast message (A001)
export function isBroadcastMessage(msg: unknown): msg is BroadcastMessage {
  if (!isMessageObject(msg) || msg.type !== 'broadcast') {
    return false
  }
  if (!msg.payload || typeof msg.payload !== 'object') {
    return false
  }

  return true
}

// Validate network-info message (A001)
export function isNetworkInfoMessage(msg: unknown): msg is NetworkInfoMessage {
  if (!isMessageObject(msg) || msg.type !== 'network-info') {
    return false
  }
  if (msg.localIp !== undefined && typeof msg.localIp !== 'string') {
    return false
  }
  if (msg.iceInfo !== undefined && typeof msg.iceInfo !== 'object') {
    return false
  }

  return true
}

// Validate ping message
export function isPingMessage(msg: unknown): msg is PingMessage {
  if (!isMessageObject(msg) || msg.type !== 'ping') {
    return false
  }
  if (msg.timestamp !== undefined && typeof msg.timestamp !== 'number') {
    return false
  }
  if (msg.requestId !== undefined && typeof msg.requestId !== 'string') {
    return false
  }

  return true
}

// Validate pong message
export function isPongMessage(msg: unknown): msg is PongMessage {
  if (!isMessageObject(msg) || msg.type !== 'pong') {
    return false
  }
  if (typeof msg.latency !== 'number') {
    return false
  }
  if (typeof msg.serverTime !== 'number') {
    return false
  }
  if (msg.clientTimestamp !== undefined && typeof msg.clientTimestamp !== 'number') {
    return false
  }
  if (msg.requestId !== undefined && typeof msg.requestId !== 'string') {
    return false
  }

  return true
}

// Validate room-state message (sent by server)
export function isRoomStateMessage(msg: unknown): msg is RoomStateMessage {
  if (!isMessageObject(msg) || msg.type !== 'room-state') {
    return false
  }
  if (!msg.state || typeof msg.state !== 'object') {
    return false
  }

  return true
}

// Validate set-room-state message (sent by host, authorized via auth context)
export function isSetRoomStateMessage(msg: unknown): msg is SetRoomStateMessage {
  if (!isMessageObject(msg) || msg.type !== 'set-room-state') {
    return false
  }
  if (!msg.state || typeof msg.state !== 'object') {
    return false
  }

  return true
}

// Validate data message (arbitrary peer-to-peer message)
export function isDataMessage(msg: unknown): msg is DataMessage {
  if (!isMessageObject(msg) || msg.type !== 'message') {
    return false
  }
  if (typeof msg.to !== 'string' || msg.to.length === 0) {
    return false
  }
  if (!msg.payload || typeof msg.payload !== 'object') {
    return false
  }

  return true
}

// Validate get-peers message
export function isGetPeersMessage(msg: unknown): msg is GetPeersMessage {
  if (!isMessageObject(msg) || msg.type !== 'get-peers') {
    return false
  }

  return true
}

// Validate set-connection-state message
export function isSetConnectionStateMessage(msg: unknown): msg is SetConnectionStateMessage {
  if (!isMessageObject(msg) || msg.type !== 'set-connection-state') {
    return false
  }
  if (!msg.state || typeof msg.state !== 'object') {
    return false
  }

  return true
}

// Validate get-connection-state message
export function isGetConnectionStateMessage(msg: unknown): msg is GetConnectionStateMessage {
  if (!isMessageObject(msg) || msg.type !== 'get-connection-state') {
    return false
  }
  if (msg.peerId !== undefined && typeof msg.peerId !== 'string') {
    return false
  }

  return true
}

// ── Connection tags ─────────────────────────────────────────────────────────

// Set tags on own connection
export type SetTagsMessage = {
  type: 'set-tags';
  tags: string[];
}

// Send message to peers matching specific tags
export type TaggedRelayMessage = {
  type: 'tagged-relay';
  tags: string[];
  /** Match mode: 'any' = at least one tag matches, 'all' = all tags must match */
  match?: 'any' | 'all';
  payload: Record<string, unknown>;
}

export function isSetTagsMessage(msg: unknown): msg is SetTagsMessage {
  if (!isMessageObject(msg) || msg.type !== 'set-tags') {
    return false
  }
  if (!Array.isArray(msg.tags)) {
    return false
  }
  if (!msg.tags.every((t: unknown) => typeof t === 'string')) {
    return false
  }

  return true
}

export function isTaggedRelayMessage(msg: unknown): msg is TaggedRelayMessage {
  if (!isMessageObject(msg) || msg.type !== 'tagged-relay') {
    return false
  }
  if (!Array.isArray(msg.tags) || msg.tags.length === 0) {
    return false
  }
  if (!msg.payload || typeof msg.payload !== 'object') {
    return false
  }

  return true
}

// ── Presence ────────────────────────────────────────────────────────────────

/**
 * Update own presence data (cursor position, status, custom fields).
 * Automatically broadcast to all peers in the room.
 */
export type UpdatePresenceMessage = {
  type: 'update-presence';
  /** Partial presence — merged with existing presence */
  data: Record<string, unknown>;
}

/**
 * Request presence data for all peers in the room.
 */
export type GetPresenceMessage = {
  type: 'get-presence';
}

export function isUpdatePresenceMessage(msg: unknown): msg is UpdatePresenceMessage {
  if (!isMessageObject(msg) || msg.type !== 'update-presence') {
    return false
  }
  if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) {
    return false
  }

  return true
}

export function isGetPresenceMessage(msg: unknown): msg is GetPresenceMessage {
  return isMessageObject(msg) && msg.type === 'get-presence'
}

// ── Cron / Alarm scheduling ─────────────────────────────────────────────────

/**
 * Schedule an alarm (host only). Server will invoke onAlarm handler after delay.
 */
export type SetAlarmMessage = {
  type: 'set-alarm';
  /** Delay in milliseconds until alarm fires */
  delayMs: number;
}

export function isSetAlarmMessage(msg: unknown): msg is SetAlarmMessage {
  if (!isMessageObject(msg) || msg.type !== 'set-alarm') {
    return false
  }
  if (typeof msg.delayMs !== 'number' || msg.delayMs < 0) {
    return false
  }

  return true
}
