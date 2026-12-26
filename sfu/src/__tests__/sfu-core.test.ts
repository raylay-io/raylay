import { describe, expect, test } from 'bun:test'
import { SfuServer } from '../SfuServer'
import { SfuRoom } from '../SfuRoom'
import { RtpRouter } from '../RtpRouter'
import type { MediaProducer } from '../types'

describe('SfuServer', () => {
  test('validates positive integer config limits', () => {
    expect(() => new SfuServer({ maxRooms: 0 })).toThrow()
    expect(() => new SfuServer({ maxPeersPerRoom: -1 })).toThrow()
  })

  test('getOrCreateRoom creates room, emits roomcreated once and reuses existing room', () => {
    const server = new SfuServer()
    const events: string[] = []

    server.on('roomcreated', (data) => {
      events.push(data.roomId)
    })

    const first = server.getOrCreateRoom('r1')
    const second = server.getOrCreateRoom('r1')

    expect(first.roomId).toBe('r1')
    expect(second).toBe(first)
    expect(server.roomCount).toBe(1)
    expect(events).toEqual(['r1'])
  })

  test('throws Max rooms limit reached when maxRooms is exceeded', () => {
    const server = new SfuServer({ maxRooms: 1 })

    server.getOrCreateRoom('r1')

    expect(() => server.getOrCreateRoom('r2')).toThrow('Max rooms limit reached')
    expect(server.roomCount).toBe(1)
  })

  test('getRoom returns room and closeRoom removes it', () => {
    const server = new SfuServer()
    const room = server.getOrCreateRoom('r1')

    expect(server.getRoom('r1')).toBe(room)
    expect(server.roomCount).toBe(1)

    server.closeRoom('r1')

    expect(server.getRoom('r1')).toBeNull()
    expect(server.roomCount).toBe(0)
  })
})

describe('SfuRoom', () => {
  test('join adds peer and repeated join is idempotent', () => {
    const room = new SfuRoom('r1')

    const first = room.join('p1')
    const second = room.join('p1')

    expect(room.peerCount).toBe(1)
    expect(second).toEqual(first)
  })

  test('join throws Room peer limit reached when maxPeers is exceeded', () => {
    const room = new SfuRoom('r1', { maxPeers: 2 })

    room.join('p1')
    room.join('p2')

    expect(() => room.join('p3')).toThrow('Room peer limit reached')
    expect(room.peerCount).toBe(2)
  })

  test('removePeer removes peer and decreases peerCount', () => {
    const room = new SfuRoom('r1')

    room.join('p1')
    room.join('p2')
    room.removePeer('p1')

    expect(room.peerCount).toBe(1)
    expect(room.peers.has('p1')).toBe(false)
  })
})

describe('RtpRouter', () => {
  const producer = (id: string, peerId: string, trackId: string): MediaProducer => ({
    id,
    peerId,
    kind: 'audio',
    trackId,
  })

  test('registerProducer registers producer and subscribe without list subscribes to all', () => {
    const router = new RtpRouter()
    const prod1 = producer('prod-1', 'peer-a', 'track-1')
    const prod2 = producer('prod-2', 'peer-b', 'track-2')

    router.registerProducer(prod1)
    router.registerProducer(prod2)
    router.subscribe('consumer-1')

    const subscribed = router.getProducersForConsumer('consumer-1')

    expect(router.getAllProducers()).toHaveLength(2)
    expect(subscribed.map((item) => item.id).sort()).toEqual(['prod-1', 'prod-2'])
  })

  test('subscribe with list subscribes only to specified producers', () => {
    const router = new RtpRouter()
    const prod1 = producer('prod-1', 'peer-a', 'track-1')
    const prod2 = producer('prod-2', 'peer-b', 'track-2')

    router.registerProducer(prod1)
    router.registerProducer(prod2)
    router.subscribe('consumer-2', ['prod-1'])

    expect(router.getProducersForConsumer('consumer-2')).toEqual([prod1])
  })

  test('unsubscribe with list removes specified subscription', () => {
    const router = new RtpRouter()
    const prod1 = producer('prod-1', 'peer-a', 'track-1')

    router.registerProducer(prod1)
    router.subscribe('consumer-2', ['prod-1'])
    router.unsubscribe('consumer-2', ['prod-1'])

    expect(router.getProducersForConsumer('consumer-2')).toEqual([])
  })

  test('unregisterProducer removes producer and clears it from all subscriptions', () => {
    const router = new RtpRouter()
    const prod1 = producer('prod-1', 'peer-a', 'track-1')
    const prod2 = producer('prod-2', 'peer-b', 'track-2')

    router.registerProducer(prod1)
    router.registerProducer(prod2)
    router.subscribe('consumer-1')
    router.unregisterProducer('prod-1')

    expect(router.getAllProducers()).toEqual([prod2])
    expect(router.getProducersForConsumer('consumer-1')).toEqual([prod2])
  })

  test('unregisterPeer removes peer producers and peer subscriptions', () => {
    const router = new RtpRouter()
    const prod1 = producer('prod-1', 'peer-a', 'track-1')
    const prod2 = producer('prod-2', 'peer-b', 'track-2')

    router.registerProducer(prod1)
    router.registerProducer(prod2)
    router.subscribe('peer-a')
    router.subscribe('consumer-1')

    router.unregisterPeer('peer-a')

    expect(router.getAllProducers()).toEqual([prod2])
    expect(router.getProducersForConsumer('peer-a')).toEqual([])
    expect(router.getProducersForConsumer('consumer-1')).toEqual([prod2])
  })

  test('clear removes all producers and subscriptions', () => {
    const router = new RtpRouter()

    router.registerProducer(producer('prod-1', 'peer-a', 'track-1'))
    router.subscribe('consumer-1')
    router.clear()

    expect(router.getAllProducers()).toEqual([])
    expect(router.getProducersForConsumer('consumer-1')).toEqual([])
  })
})
