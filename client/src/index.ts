/*
 * @raylay-io/client — Main entry point
 */

export { RaylayClient } from './client.js'
export { EdgeHost, EdgeClient } from './edge.js'
export { EdgeSession } from './edge-session.js'
export { encodeCompactConnectionInfo, decodeConnectionInfo } from './connection-info.js'
export { EdgeMesh } from './edge-mesh.js'
export type { EdgeMeshOptions, EdgeMeshDebugInfo, EdgeMeshEventMap, EdgeMeshDataPolicy } from './edge-mesh.js'
export { EdgeMeshRoom } from './edge-mesh-room.js'
export type { EdgeMeshRoomOptions, EdgeMeshRoomMessage, EdgeMeshRoomEventMap } from './edge-mesh-room.js'
export { acquireScreenWakeLock } from './wake-lock.js'
export type { WakeLockController } from './wake-lock.js'
export { NeighborTransport } from './neighbor-transport.js'
export * from './data-channels.js'
export type { EdgeSessionOptions, EdgeSessionEventMap, EdgeConnectionInfoPayload, EdgeSessionDebugInfo } from './edge-session.js'
export { WsAdapter, SIGNALING_TYPES, isSignalingMessage } from './transport-adapter.js'
export type { TransportAdapter, SignalingMessage } from './transport-adapter.js'
export { createTransport } from './create-transport.js'
export type { CreateTransportOptions, CustomTransport } from './create-transport.js'
export { MediaDeviceError, normalizeMediaError, isMediaCaptureSupported } from './media-errors.js'
export type { MediaErrorCode } from './media-errors.js'
export { IceServerProvider, createIceServerProvider, createRoomIceServerProvider, resolveIceServers } from './ice-servers.js'
export type { IceCredentials, IceServerProviderOptions, IceServerProviderEventMap, RoomIceServerProviderOptions, IceServerSource } from './ice-servers.js'
export { joinCall, CallSession, deriveRaylayEndpoints } from './join-call.js'
export type { JoinCallOptions, CallSessionEventMap } from './join-call.js'
export { AudioSink, createAudioSink } from './audio-sink.js'
export type { AudioSinkOptions, AudioSinkEventMap, AudioSinkRoomLike } from './audio-sink.js'
export { AudioLevelMonitor, createAudioLevelMonitor } from './audio-level.js'
export type { AudioLevelMonitorOptions, AudioLevelEventMap } from './audio-level.js'
export { CallController, createCallController } from './call-controller.js'
export type {
  CallControllerOptions,
  CallControllerEventMap,
  CallState,
  CallInfo,
  CallEndReason,
} from './call-controller.js'
export { createRoomStore } from './room-store.js'
export type { RoomStore, RoomSnapshot, RoomStoreRoomLike } from './room-store.js'
export { SfuSession } from './sfu-session.js'
export { SfuClient } from './sfu-client.js'
export type { SfuClientOptions, SfuClientState, SfuClientEventMap } from './sfu-client.js'
export type {
  SfuSessionStartOptions,
  SfuTrackEvent,
  SfuPeerInfo,
  SfuSessionState,
  SfuSessionEventMap,
  SfuSessionDebugInfo,
  ReconfiguringEvent,
  SfuSessionDebugPeerInfo,
} from './sfu-session.js'
export { TypedEmitter } from './emitter.js'
export { RoomEventBus } from './room-event-bus.js'
export type { RoomConnectionEventMap } from './room-event-bus.js'
export { Room } from './room.js'
export type { RoomOptions, RoomEventMap } from './room.js'
export { MediaStatsCollector, computeConnectionQuality } from './media-stats.js'
export type {
  ConnectionQuality,
  PeerMediaStats,
  OutboundMediaStats,
  MediaStatsSnapshot,
} from './media-stats.js'
export type { RoomConnection, UseRoomConnectionOptions } from './use-room-connection.js'
export type {
  RaylayClientOptions,
  RaylayEventMap,
  ConnectionState,
  PeerRole,
  PeerInfo,
  ServerMessage,
  ClientMessage,
  AuthenticatedMessage,
  ErrorMessage,
  PeerConnectedMessage,
  PeerDisconnectedMessage,
  RoomStateMessage,
  PeersListMessage,
  BroadcastReceivedMessage,
  DataReceivedMessage,
  RelayReceivedMessage,
  PongMessage,
  ClockSyncState,
  RoomMode,
  EdgeHostOptions,
  EdgeClientOptions,
  EdgeDataMessage,
  EdgePeerState,
  EdgeHostEventMap,
  EdgeClientEventMap,
} from './types.js'
