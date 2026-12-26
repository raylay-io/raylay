import { Database } from 'bun:sqlite'
import { Room, type RoomMode } from '@/domain/entities/Room'
import { LEGACY_APP_DESCRIPTOR, type AppDescriptor } from '@/domain/entities/AppDescriptor'
import { IRoomRepository, type CleanupOptions } from '@/domain/interfaces/RoomRepository'
import { config } from '@/config'
import type { PeerInfo, Role } from '@/domain/entities/Peer'
import { createPeerInfo } from '@/domain/entities/Peer'

interface RoomRow {
  id: string
  access_token: string
  host_token: string
  host_id: string | null
  mode: RoomMode
  relay_enabled: number
  app: string | null
  state: string | null
  audit: string | null
  created_at: number
  updated_at: number
}

/**
 * SQLite-backed room repository.
 * Uses Bun's built-in SQLite driver for zero-dependency persistent storage.
 */
export class SqliteRoomRepository implements IRoomRepository {
  private db: Database
  private readonly defaultMaxRoomAgeMs = config.room.maxAgeMs
  private readonly defaultEmptyRoomIdleMs = config.room.emptyIdleMs

  // Cache for fast token lookups (mirrors DB)
  private tokenCache = new Map<string, string>() // token → roomId

  constructor(dbPath: string = ':memory:') {
    this.db = new Database(dbPath, { create: true })
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this._initSchema()
    this._loadTokenCache()
  }

  private _initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        access_token TEXT NOT NULL UNIQUE,
        host_token TEXT NOT NULL UNIQUE,
        host_id TEXT,
        mode TEXT NOT NULL DEFAULT 'broadcast',
        relay_enabled INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_rooms_access_token ON rooms(access_token);
      CREATE INDEX IF NOT EXISTS idx_rooms_host_token ON rooms(host_token);
      CREATE INDEX IF NOT EXISTS idx_rooms_created_at ON rooms(created_at);

      CREATE TABLE IF NOT EXISTS peers (
        id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        role TEXT NOT NULL,
        last_seen INTEGER NOT NULL,
        connection_type TEXT,
        network_location TEXT DEFAULT 'unknown',
        last_ping INTEGER,
        PRIMARY KEY (id, room_id),
        FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );
    `)

    // Migration: add `app` column (Edge Runtime P0) if missing.
    const cols = this.db.query('PRAGMA table_info(rooms)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'app')) {
      this.db.exec('ALTER TABLE rooms ADD COLUMN app TEXT NOT NULL DEFAULT \'{"appId":"legacy","runtimeApiVersion":"0.0.0"}\'')
    }
    if (!cols.some((c) => c.name === 'audit')) {
      this.db.exec('ALTER TABLE rooms ADD COLUMN audit TEXT NOT NULL DEFAULT \'[]\'')
    }
  }

  private _loadTokenCache(): void {
    const rows = this.db.query('SELECT id, access_token, host_token FROM rooms').all() as Array<{
      id: string;
      access_token: string;
      host_token: string;
    }>

    for (const row of rows) {
      this.tokenCache.set(row.access_token, row.id)
      this.tokenCache.set(row.host_token, row.id)
    }
  }

  private _rowToRoom(row: RoomRow): Room {
    let app: AppDescriptor

    try {
      app = row.app ? (JSON.parse(row.app) as AppDescriptor) : LEGACY_APP_DESCRIPTOR
    } catch {
      app = LEGACY_APP_DESCRIPTOR
    }

    const room = new Room(row.id, row.mode, !!row.relay_enabled, app)
    // Override generated tokens with stored ones
    room.accessToken = row.access_token
    room.hostToken = row.host_token
    room.hostId = row.host_id || undefined
    room.createdAt = row.created_at
    room.updatedAt = row.updated_at

    try {
      room.state = JSON.parse(row.state || '{}')
    } catch {
      room.state = {}
    }

    try {
      room.auditTrail = JSON.parse(row.audit || '[]')
    } catch {
      room.auditTrail = []
    }

    // Load peers
    const peers = this.db.query('SELECT * FROM peers WHERE room_id = ?').all(row.id) as Array<{
      id: string;
      role: string;
      last_seen: number;
      connection_type: PeerInfo['connectionType'] | null;
      network_location: PeerInfo['networkLocation'] | null;
      last_ping: number | null;
    }>

    for (const p of peers) {
      const peer = createPeerInfo(p.id, p.role as Role)
      peer.lastSeen = p.last_seen
      peer.connectionType = p.connection_type || undefined
      peer.networkLocation = p.network_location || 'unknown'
      peer.lastPing = p.last_ping ?? undefined
      room.peers.set(p.id, peer)
    }

    return room
  }

  async create(room: Room): Promise<Room> {
    this.db.query(
      `INSERT INTO rooms (id, access_token, host_token, host_id, mode, relay_enabled, state, app, audit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      room.id,
      room.accessToken,
      room.hostToken,
      room.hostId || null,
      room.mode,
      room.relayEnabled ? 1 : 0,
      JSON.stringify(room.state),
      JSON.stringify(room.app),
      JSON.stringify(room.auditTrail),
      room.createdAt,
      room.updatedAt,
    )

    this.tokenCache.set(room.accessToken, room.id)
    this.tokenCache.set(room.hostToken, room.id)

    // Save peers if any
    for (const peer of room.peers.values()) {
      this._upsertPeer(room.id, peer)
    }

    return room
  }

  async findById(id: string): Promise<Room | null> {
    const row = this.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id = ?').get(id)
    if (!row) {
      return null
    }

    return this._rowToRoom(row)
  }

  findByAccessToken(token: string): Room | null {
    const roomId = this.tokenCache.get(token)
    if (!roomId) {
      // Fallback to DB
      const row = this.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE access_token = ?').get(token)
      if (!row) {
        return null
      }

      return this._rowToRoom(row)
    }
    const row = this.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id = ?').get(roomId)
    if (!row) {
      return null
    }
    const room = this._rowToRoom(row)
    // Verify it's actually the access token
    if (room.accessToken !== token) {
      return null
    }

    return room
  }

  findByHostToken(token: string): Room | null {
    const roomId = this.tokenCache.get(token)
    if (!roomId) {
      const row = this.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE host_token = ?').get(token)
      if (!row) {
        return null
      }

      return this._rowToRoom(row)
    }
    const row = this.db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id = ?').get(roomId)
    if (!row) {
      return null
    }
    const room = this._rowToRoom(row)
    if (room.hostToken !== token) {
      return null
    }

    return room
  }

  async deleteById(id: string): Promise<boolean> {
    // Remove from cache
    const row = this.db.query('SELECT access_token, host_token FROM rooms WHERE id = ?').get(id) as
      | { access_token: string; host_token: string }
      | null
    if (row) {
      this.tokenCache.delete(row.access_token)
      this.tokenCache.delete(row.host_token)
    }
    const result = this.db.query('DELETE FROM rooms WHERE id = ?').run(id)

    return result.changes > 0
  }

  list(): Room[] {
    const rows = this.db.query<RoomRow, []>('SELECT * FROM rooms ORDER BY created_at DESC').all()

    return rows.map((row) => this._rowToRoom(row))
  }

  cleanup(opts: CleanupOptions = {}): void {
    const now = Date.now()
    const maxRoomAgeMs = opts.maxRoomAgeMs ?? this.defaultMaxRoomAgeMs
    const emptyRoomIdleMs = opts.emptyRoomIdleMs ?? this.defaultEmptyRoomIdleMs

    // Delete rooms older than max age
    const oldCutoff = now - maxRoomAgeMs
    const oldRooms = this.db.query('SELECT id, access_token, host_token FROM rooms WHERE created_at < ?').all(oldCutoff) as Array<{
      id: string;
      access_token: string;
      host_token: string;
    }>

    for (const r of oldRooms) {
      this.tokenCache.delete(r.access_token)
      this.tokenCache.delete(r.host_token)
    }

    this.db.query('DELETE FROM rooms WHERE created_at < ?').run(oldCutoff)

    // Delete empty rooms idle longer than threshold
    const idleCutoff = now - emptyRoomIdleMs
    const emptyRooms = this.db.query(`
      SELECT r.id, r.access_token, r.host_token
      FROM rooms r
      LEFT JOIN peers p ON r.id = p.room_id
      WHERE p.id IS NULL AND r.updated_at < ?
    `).all(idleCutoff) as Array<{ id: string; access_token: string; host_token: string }>

    for (const r of emptyRooms) {
      this.tokenCache.delete(r.access_token)
      this.tokenCache.delete(r.host_token)
      this.db.query('DELETE FROM rooms WHERE id = ?').run(r.id)
    }
  }

  /**
   * Sync a Room entity's current state back to the database.
   * Call this after modifying room.state, peers, etc.
   */
  async sync(room: Room): Promise<void> {
    const runSync = this.db.transaction(() => {
      this.db.query(
        'UPDATE rooms SET host_id = ?, state = ?, audit = ?, updated_at = ? WHERE id = ?',
      ).run(room.hostId || null, JSON.stringify(room.state), JSON.stringify(room.auditTrail), room.updatedAt, room.id)

      // Re-sync peers atomically inside the same transaction
      this.db.query('DELETE FROM peers WHERE room_id = ?').run(room.id)

      for (const peer of room.peers.values()) {
        this._upsertPeer(room.id, peer)
      }
    })
    runSync.immediate()
  }

  private _upsertPeer(roomId: string, peer: PeerInfo): void {
    this.db.query(
      `INSERT OR REPLACE INTO peers (id, room_id, role, last_seen, connection_type, network_location, last_ping)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      peer.id,
      roomId,
      peer.role,
      peer.lastSeen,
      peer.connectionType || null,
      peer.networkLocation || 'unknown',
      peer.lastPing ?? null,
    )
  }

  /**
   * Close the database connection.
   */
  close(): void {
    this.db.close()
  }
}
