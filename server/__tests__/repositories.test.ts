import { describe, expect, test } from 'bun:test'
import { CreateRoomUseCase } from '@/application/use-cases/CreateRoomUseCase'
import { InMemoryRoomRepository } from '@/infrastructure/repositories/InMemoryRoomRepository'
import { SqliteRoomRepository } from '@/infrastructure/repositories/SqliteRoomRepository'
import { Room } from '@/domain/entities/Room'

describe('CreateRoomUseCase with InMemoryRoomRepository', () => {
  test('execute saves room and indexes tokens', async () => {
    const repo = new InMemoryRoomRepository()
    const useCase = new CreateRoomUseCase(repo)
    const { room } = await useCase.execute({ mode: 'broadcast', relayEnabled: true })

    expect(await repo.findById(room.id)).toBe(room)
    expect(repo.findByAccessToken(room.accessToken)).toBe(room)
    expect(repo.findByHostToken(room.hostToken)).toBe(room)
    expect(repo.list()).toContain(room)
  })

  test('deleteById removes room and token indexes', async () => {
    const repo = new InMemoryRoomRepository()
    const useCase = new CreateRoomUseCase(repo)
    const { room } = await useCase.execute({ mode: 'broadcast' })

    expect(await repo.deleteById(room.id)).toBe(true)
    expect(await repo.findById(room.id)).toBeNull()
    expect(repo.findByAccessToken(room.accessToken)).toBeNull()
    expect(repo.findByHostToken(room.hostToken)).toBeNull()
  })

  test('cleanup removes room older than maxRoomAgeMs', async () => {
    const repo = new InMemoryRoomRepository()
    const useCase = new CreateRoomUseCase(repo)
    const { room } = await useCase.execute({ mode: 'broadcast' })
    room.createdAt = Date.now() - 2000

    repo.cleanup({ maxRoomAgeMs: 1000 })

    expect(await repo.findById(room.id)).toBeNull()
  })
})

describe('SqliteRoomRepository', () => {
  test('create and find by id and tokens', async () => {
    const repo = new SqliteRoomRepository(':memory:')

    try {
      const room = new Room('room-1')
      await repo.create(room)

      const byId = await repo.findById(room.id)
      expect(byId?.id).toBe(room.id)
      expect(byId?.accessToken).toBe(room.accessToken)
      expect(byId?.hostToken).toBe(room.hostToken)
      expect(repo.findByAccessToken(room.accessToken)?.id).toBe(room.id)
      expect(repo.findByHostToken(room.hostToken)?.id).toBe(room.id)
    } finally {
      repo.close()
    }
  })

  test('sync persists state and peers', async () => {
    const repo = new SqliteRoomRepository(':memory:')

    try {
      const room = new Room('room-1')
      await repo.create(room)
      room.state = { slide: 3 }
      room.addPeer('p1', 'host')
      await repo.sync(room)

      const loaded = await repo.findById(room.id)
      expect(loaded?.state).toEqual({ slide: 3 })
      expect(loaded?.getPeer('p1')?.role).toBe('host')
    } finally {
      repo.close()
    }
  })

  test('deleteById removes room', async () => {
    const repo = new SqliteRoomRepository(':memory:')

    try {
      const room = new Room('room-1')
      await repo.create(room)

      expect(await repo.deleteById(room.id)).toBe(true)
      expect(await repo.findById(room.id)).toBeNull()
    } finally {
      repo.close()
    }
  })
})
