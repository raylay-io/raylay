/*
 * @raylay-io/sfu — SfuServer
 * Менеджер SFU-комнат: создание, получение, удаление.
 */

import { SfuRoom } from './SfuRoom.js'
import type { SfuConfig, SfuServerEvents, SfuRoomOptions } from './types.js'
import { SfuEmitter } from './Emitter.js'

/**
 * Сервер SFU — управляет жизненным циклом комнат.
 */
export class SfuServer extends SfuEmitter<SfuServerEvents> {
  private readonly _config: Required<Pick<SfuConfig,
    'maxRooms' | 'maxPeersPerRoom' | 'maxTracksPerPeer' | 'maxTracksPerRoom'
    | 'maxEgressBitrateBps' | 'iceServers' | 'codecs'>>
  private readonly _rooms = new Map<string, SfuRoom>()

  constructor(config: SfuConfig = {}) {
    super()

    assertPositiveInteger('maxRooms', config.maxRooms, 100)
    assertPositiveInteger('maxPeersPerRoom', config.maxPeersPerRoom, 10)
    assertPositiveInteger('maxTracksPerPeer', config.maxTracksPerPeer, 2)
    assertPositiveInteger('maxTracksPerRoom', config.maxTracksPerRoom, 20)
    assertPositiveInteger('maxEgressBitrateBps', config.maxEgressBitrateBps, 25_000_000)

    this._config = {
      maxRooms: config.maxRooms ?? 100,
      maxPeersPerRoom: config.maxPeersPerRoom ?? 10,
      maxTracksPerPeer: config.maxTracksPerPeer ?? 2,
      maxTracksPerRoom: config.maxTracksPerRoom ?? 20,
      maxEgressBitrateBps: config.maxEgressBitrateBps ?? 25_000_000,
      // Внешний STUN не является безопасным production default. Конфигурация
      // должна прийти из единого TURN_URLS control plane.
      iceServers: config.iceServers ?? [],
      codecs: config.codecs ?? [],
    }
  }

  get roomCount(): number {
    return this._rooms.size
  }
  get config(): Readonly<SfuConfig> {
    return { ...this._config, enabled: true }
  }

  /**
   * Получить или создать комнату.
   */
  getOrCreateRoom(roomId: string, options?: SfuRoomOptions): SfuRoom {
    const existing = this._rooms.get(roomId)
    if (existing) {
      return existing
    }

    if (this._rooms.size >= this._config.maxRooms) {
      throw new Error(`Max rooms limit reached (${this._config.maxRooms})`)
    }

    const room = new SfuRoom(roomId, {
      ...options,
      maxPeers: options?.maxPeers ?? this._config.maxPeersPerRoom,
      maxTracksPerPeer: options?.maxTracksPerPeer ?? this._config.maxTracksPerPeer,
      maxTracksPerRoom: options?.maxTracksPerRoom ?? this._config.maxTracksPerRoom,
      maxEgressBitrateBps: options?.maxEgressBitrateBps ?? this._config.maxEgressBitrateBps,
      iceServers: options?.iceServers ?? this._config.iceServers,
    })

    this._rooms.set(roomId, room)
    this.emit('roomcreated', { roomId })

    return room
  }

  /**
   * Получить комнату (null если не найдена).
   */
  getRoom(roomId: string): SfuRoom | null {
    return this._rooms.get(roomId) ?? null
  }

  /**
   * Закрыть и удалить комнату.
   */
  closeRoom(roomId: string): void {
    const room = this._rooms.get(roomId)
    if (!room) {
      return
    }

    room.close()
    this._rooms.delete(roomId)
    this.emit('roomclosed', { roomId })
  }

  /**
   * Закрыть все комнаты и остановить сервер.
   */
  close(): void {
    for (const [roomId] of this._rooms) {
      this.closeRoom(roomId)
    }
  }
}

/** Проверяет лимиты до открытия WebRTC-транспортов. */
function assertPositiveInteger(name: string, value: number | undefined, fallback: number): void {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(`${name} must be a positive safe integer`)
  }
}
