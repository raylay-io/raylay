import { Room } from '@/domain/entities/Room'
import { IRoomRepository, CleanupOptions } from '@/domain/interfaces/RoomRepository'
import { config } from '@/config'

export class InMemoryRoomRepository implements IRoomRepository {
  private rooms = new Map<string, Room>()
  private accessTokenIndex = new Map<string, string>() // accessToken → roomId
  private hostTokenIndex = new Map<string, string>()   // hostToken → roomId

  private readonly defaultMaxRoomAgeMs = config.room.maxAgeMs
  private readonly defaultEmptyRoomIdleMs = config.room.emptyIdleMs

  async create(room: Room): Promise<Room> {
    this.rooms.set(room.id, room)
    this.accessTokenIndex.set(room.accessToken, room.id)
    this.hostTokenIndex.set(room.hostToken, room.id)

    return room
  }

  async findById(id: string): Promise<Room | null> {
    return this.rooms.get(id) ?? null
  }

  findByAccessToken(token: string): Room | null {
    const roomId = this.accessTokenIndex.get(token)
    if (!roomId) {
      return null
    }

    return this.rooms.get(roomId) ?? null
  }

  findByHostToken(token: string): Room | null {
    const roomId = this.hostTokenIndex.get(token)
    if (!roomId) {
      return null
    }

    return this.rooms.get(roomId) ?? null
  }

  async deleteById(id: string): Promise<boolean> {
    const room = this.rooms.get(id)
    if (!room) {
      return false
    }
    this.accessTokenIndex.delete(room.accessToken)
    this.hostTokenIndex.delete(room.hostToken)

    return this.rooms.delete(id)
  }

  list() {
    return Array.from(this.rooms.values())
  }

  async sync(room: Room): Promise<void> {
    this.rooms.set(room.id, room)
  }

  // Run periodic cleanup (call from outside, e.g. a timer)
  cleanup(opts: CleanupOptions = {}) {
    const now = Date.now()
    const maxRoomAgeMs = opts.maxRoomAgeMs ?? this.defaultMaxRoomAgeMs
    const emptyRoomIdleMs = opts.emptyRoomIdleMs ?? this.defaultEmptyRoomIdleMs

    for (const [id, room] of this.rooms) {
      if (now - room.createdAt > maxRoomAgeMs) {
        this.rooms.delete(id)
        this.accessTokenIndex.delete(room.accessToken)
        this.hostTokenIndex.delete(room.hostToken)
        continue
      }

      if (room.isEmpty() && now - room.updatedAt > emptyRoomIdleMs) {
        this.rooms.delete(id)
        this.accessTokenIndex.delete(room.accessToken)
        this.hostTokenIndex.delete(room.hostToken)
      }
    }
  }
}
