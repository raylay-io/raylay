// Peer role: host, cohost, client, or viewer
export type Role = 'host' | 'cohost' | 'client' | 'viewer'

// Peer connection type
export type ConnectionType = 'webrtc' | 'relay'

// Peer's network location relative to the host
export type NetworkLocation = 'local' | 'remote' | 'unknown'

// Peer info, stored in Room.peers
export interface PeerInfo {
  id: string; // unique peerId
  role: Role; // role in the room
  lastSeen: number; // timestamp of last activity
  connectionType?: ConnectionType; // connection type (WebRTC P2P or relay)
  networkLocation?: NetworkLocation; // network location (local or remote)
  lastPing?: number; // last ping latency (for measuring RTT)
}

// Helper for creating a PeerInfo object
export function createPeerInfo(id: string, role: Role): PeerInfo {
  return {
    id,
    role,
    lastSeen: Date.now(),
    connectionType: undefined,
    networkLocation: 'unknown',
    lastPing: undefined,
  }
}

/**
 * Update peer connection info.
 */
export function updatePeerConnection(
  peer: PeerInfo,
  connectionType: ConnectionType,
  networkLocation: NetworkLocation,
): void {
  peer.connectionType = connectionType
  peer.networkLocation = networkLocation
  peer.lastSeen = Date.now()
}

/**
 * Update peer ping time.
 */
export function updatePeerPing(peer: PeerInfo, latencyMs: number): void {
  peer.lastPing = latencyMs
  peer.lastSeen = Date.now()
}

