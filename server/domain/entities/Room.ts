import { PeerInfo, createPeerInfo } from './Peer'
import crypto from 'crypto'
import { Role } from '@/domain/entities/Peer'
import { AppDescriptor, LEGACY_APP_DESCRIPTOR } from './AppDescriptor'

/**
 * Room operating mode.
 * - controller: clients send data only to the host; host does not send back
 * - broadcast: host can broadcast state to all clients
 * - edge: signaling-only — server relays WebRTC signaling, all data flows P2P
 */
export type RoomMode = 'controller' | 'broadcast' | 'edge'

/** Неизменяемая запись значимого действия в комнате. */
export interface RoomAuditEvent {
  at: number;
  action: 'role.changed' | 'peer.kicked';
  actor: string;
  targetPeerId: string;
  details?: Record<string, unknown>;
}

export class Room {
  id: string // unique room identifier
  accessToken: string // token for clients (join)
  hostToken: string // token for the host (special privileges)
  hostId?: string // peerId of the current host (optional)
  peers: Map<string, PeerInfo> // connected peers
  mode: RoomMode // room mode: controller or broadcast
  relayEnabled: boolean // whether to use server relay for remote clients
  state: Record<string, unknown> // room state for initialization
  app: AppDescriptor // which runtime app this room is wired for
  createdAt: number
  updatedAt: number
  /** Последние security-значимые действия; хранится вместе с комнатой. */
  auditTrail: RoomAuditEvent[]

  constructor(id: string, mode: RoomMode = 'broadcast', relayEnabled: boolean = true, app: AppDescriptor = LEGACY_APP_DESCRIPTOR) {
    this.id = id
    // Generate secure tokens for access
    this.accessToken = crypto.randomBytes(32).toString('hex')
    this.hostToken = crypto.randomBytes(32).toString('hex')
    this.peers = new Map()
    this.mode = mode
    this.relayEnabled = relayEnabled
    this.state = {} // initialize empty state
    this.app = app
    this.createdAt = Date.now()
    this.updatedAt = this.createdAt
    this.auditTrail = []
  }

  addPeer(id: string, role: Role) {
    const p = createPeerInfo(id, role)
    this.peers.set(id, p)
    if (role === 'host') {
      this.hostId = id
    }
    this.touch()

    return p
  }

  removePeer(id: string) {
    const existed = this.peers.delete(id)
    if (this.hostId === id) {
      this.hostId = undefined
    }
    this.touch()

    return existed
  }

  getPeer(id: string) {
    return this.peers.get(id) ?? null
  }

  /** Меняет роль существующего участника; host нельзя назначить через delegation. */
  setPeerRole(id: string, role: Exclude<Role, 'host'>): boolean {
    const peer = this.peers.get(id)
    if (!peer || peer.role === role) {
      return false
    }
    peer.role = role
    peer.lastSeen = Date.now()
    this.touch()

    return true
  }

  /** Добавляет audit event и ограничивает след во избежание исчерпания памяти. */
  recordAudit(event: RoomAuditEvent): void {
    this.auditTrail.push(event)
    if (this.auditTrail.length > 500) {
      this.auditTrail.splice(0, this.auditTrail.length - 500)
    }
    this.touch()
  }

  isEmpty() {
    return this.peers.size === 0
  }

  touch() {
    this.updatedAt = Date.now()
  }

  toJSON(): {
    id: string;
    accessToken: string;
    hostToken: string;
    hostId?: string;
    peers: PeerInfo[];
    mode: RoomMode;
    relayEnabled: boolean;
    state: Record<string, unknown>;
    app: AppDescriptor;
    createdAt: number;
    updatedAt: number;
  } {
    return {
      id: this.id,
      accessToken: this.accessToken,
      hostToken: this.hostToken,
      hostId: this.hostId,
      peers: Array.from(this.peers.values()),
      mode: this.mode,
      relayEnabled: this.relayEnabled,
      state: this.state,
      app: this.app,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    }
  }
}

// Factory function for creating a room with a unique ID
export function createRoom(mode: RoomMode = 'broadcast', relayEnabled: boolean = true, app: AppDescriptor = LEGACY_APP_DESCRIPTOR): Room {
  const id = crypto.randomBytes(16).toString('hex') // Generate a unique ID

  return new Room(id, mode, relayEnabled, app)
}
