/*
 * @raylay-io/client — Core types
 * All shared types for Raylay client SDK.
 */

// ─── Connection ──────────────────────────────────────────────────────────────

export type ConnectionState = 'connecting' | 'connected' | 'authenticated' | 'disconnected' | 'reconnecting'

export type PeerRole = 'host' | 'cohost' | 'client' | 'viewer'

export interface PeerInfo {
  peerId: string;
  role: PeerRole;
  connectionType?: string;
  networkLocation?: string;
}

// ─── Options ─────────────────────────────────────────────────────────────────

export interface RaylayClientOptions {
  /** WebSocket server URL, e.g. ws://localhost:3802 */
  url: string;
  /** Room access token or host token */
  token: string;
  /** Optional hidden observer mode for admin/inspection connections */
  hidden?: boolean;
  /** Optional admin token used for hidden observer auth */
  adminToken?: string;
  /** Optional stable peerId override (otherwise server generates one on first auth) */
  peerId?: string;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean;
  /** Max reconnect attempts (default: Infinity) */
  maxReconnectAttempts?: number;
  /** Base delay for exponential backoff in ms (default: 500) */
  reconnectBaseDelay?: number;
  /** Max delay between reconnects in ms (default: 30000) */
  reconnectMaxDelay?: number;
  /** Buffer messages while disconnected (default: true) */
  bufferWhileDisconnected?: boolean;
  /** Max buffered messages (default: 100) */
  maxBufferSize?: number;
  /** Connection timeout in ms (default: 10000) */
  connectTimeout?: number;
}

// ─── Server Messages ─────────────────────────────────────────────────────────

export interface AuthenticatedMessage {
  type: 'authenticated';
  peerId: string;
  role: PeerRole;
  roomId: string;
  isReconnect: boolean;
  hidden?: boolean;
  mode?: 'controller' | 'broadcast' | 'edge';
}

export interface ErrorMessage {
  type: 'error';
  reason: string;
}

export interface PeerConnectedMessage {
  type: 'peer_connected' | 'peer_reconnected';
  peerId: string;
  role: PeerRole;
}

export interface PeerDisconnectedMessage {
  type: 'peer_disconnected';
  peerId: string;
}

export interface RoomStateMessage {
  type: 'room-state';
  state: Record<string, unknown>;
}

export interface PeersListMessage {
  type: 'peers-list';
  peers: PeerInfo[];
}

export interface BroadcastReceivedMessage {
  type: 'broadcast';
  from: string;
  /** Server-stamped role of the sender; use it instead of trusting the payload. */
  role?: PeerRole;
  payload: Record<string, unknown>;
}

export interface DataReceivedMessage {
  type: 'message';
  from: string;
  /** Server-stamped role of the sender; use it instead of trusting the payload. */
  role?: PeerRole;
  payload: Record<string, unknown>;
}

export interface RelayReceivedMessage {
  type: 'relay';
  from: string;
  /** Server-stamped role of the sender; use it instead of trusting the payload. */
  role?: PeerRole;
  target: string;
  payload: Record<string, unknown>;
}

export interface PongMessage {
  type: 'pong';
  latency: number;
  serverTime: number;
  clientTimestamp?: number;
  requestId?: string;
}

export interface ClockSyncState {
  offsetMs: number;
  rttMs: number;
  sampleCount: number;
  syncedAt: number | null;
}

export type ServerMessage =
  | AuthenticatedMessage
  | ErrorMessage
  | PeerConnectedMessage
  | PeerDisconnectedMessage
  | RoomStateMessage
  | PeersListMessage
  | BroadcastReceivedMessage
  | DataReceivedMessage
  | RelayReceivedMessage
  | PongMessage

// ─── Client Messages ─────────────────────────────────────────────────────────

export interface AuthRequest {
  type: 'auth';
  token: string;
  peerId?: string;
  hidden?: boolean;
  adminToken?: string;
}

export interface RelayRequest {
  type: 'relay';
  target: string;
  payload: Record<string, unknown>;
  reliable?: boolean;
}

export interface BroadcastRequest {
  type: 'broadcast';
  payload: Record<string, unknown>;
}

export interface SignalingRequest {
  type: 'offer' | 'answer' | 'ice' | 'reconnect';
  to: string;
  payload?: unknown;
}

export interface SetRoomStateRequest {
  type: 'set-room-state';
  state: Record<string, unknown>;
}

export interface DataRequest {
  type: 'message';
  to: string;
  payload: Record<string, unknown>;
}

export interface GetPeersRequest {
  type: 'get-peers';
}

export interface PingRequest {
  type: 'ping';
  timestamp: number;
  requestId?: string;
}

export type ClientMessage =
  | AuthRequest
  | RelayRequest
  | BroadcastRequest
  | SignalingRequest
  | SetRoomStateRequest
  | DataRequest
  | GetPeersRequest
  | PingRequest

// ─── Events ──────────────────────────────────────────────────────────────────

export interface RaylayEventMap {
  connected: AuthenticatedMessage;
  disconnected: { reason: string; willReconnect: boolean };
  reconnecting: { attempt: number; delay: number };
  reconnected: AuthenticatedMessage;
  'clock:sync': ClockSyncState;
  error: { reason: string };
  'peer:join': PeerConnectedMessage;
  'peer:leave': PeerDisconnectedMessage;
  'room:state': RoomStateMessage;
  message: DataReceivedMessage;
  broadcast: BroadcastReceivedMessage;
  relay: RelayReceivedMessage;
  signaling: Record<string, unknown>;
  pong: PongMessage;
  'state:change': { from: ConnectionState; to: ConnectionState };
}

// ─── Edge Mode ───────────────────────────────────────────────────────────────

export type RoomMode = 'controller' | 'broadcast' | 'edge'

export interface EdgeHostOptions {
  /** Signaling server WebSocket URL, e.g. ws://localhost:3802 */
  url: string;
  /** Host token obtained from POST /create-room with mode=edge */
  token: string;
  /** Optional RTCConfiguration (ICE servers, etc.) */
  rtcConfig?: RTCConfiguration;
  /** Data channel label (default: 'raylay') */
  channelLabel?: string;
  /** Ordered data channel (default: true) */
  ordered?: boolean;
}

export interface EdgeClientOptions {
  /** Signaling server WebSocket URL, e.g. ws://localhost:3802 */
  url: string;
  /** Access token for joining the edge room */
  token: string;
  /** Optional RTCConfiguration (ICE servers, etc.) */
  rtcConfig?: RTCConfiguration;
  /** Data channel label (default: 'raylay') — must match host */
  channelLabel?: string;
}

/** Message sent over the WebRTC data channel in edge mode */
export interface EdgeDataMessage {
  type: string;
  from?: string;
  to?: string;
  payload?: unknown;
  [key: string]: unknown;
}

export interface EdgePeerState {
  peerId: string;
  role: PeerRole;
  connection: RTCPeerConnection;
  channel: RTCDataChannel | null;
  channelOpen: boolean;
}

export interface EdgeHostEventMap {
  ready: { peerId: string; roomId: string };
  'peer:join': { peerId: string; role: PeerRole };
  'peer:leave': { peerId: string };
  'peer:channel-open': { peerId: string };
  'peer:channel-close': { peerId: string };
  message: EdgeDataMessage;
  error: { reason: string };
  closed: { reason: string };
}

export interface EdgeClientEventMap {
  ready: { peerId: string; roomId: string; hostId: string };
  'channel:open': void;
  'channel:close': void;
  message: EdgeDataMessage;
  error: { reason: string };
  closed: { reason: string };
}
