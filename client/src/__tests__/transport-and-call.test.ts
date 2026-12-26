import { describe, expect, test } from 'bun:test'
import { CallController } from '../call-controller'
import type { CallEndReason } from '../call-controller'
import { createTransport } from '../create-transport'
import type { SignalingMessage, TransportAdapter } from '../transport-adapter'

interface FakeScheduler {
  setTimeout(handler: () => void, timeout: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  runAll(): void;
}

function createFakeScheduler(): FakeScheduler {
  let nextId = 1
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>()

  return {
    setTimeout(handler) {
      const handle = nextId as unknown as ReturnType<typeof setTimeout>
      nextId += 1
      timers.set(handle, handler)

      return handle
    },
    clearTimeout(handle) {
      timers.delete(handle)
    },
    runAll() {
      const pending = Array.from(timers.values())
      timers.clear()

      for (const handler of pending) {
        handler()
      }
    },
  }
}

interface LinkedTransports {
  a: TransportAdapter;
  b: TransportAdapter;
}

function createLinkedTransports(): LinkedTransports {
  const handlersA = new Set<(message: SignalingMessage) => void>()
  const handlersB = new Set<(message: SignalingMessage) => void>()

  const make = (
    selfId: string,
    own: Set<(message: SignalingMessage) => void>,
    other: Set<(message: SignalingMessage) => void>,
  ): TransportAdapter => ({
    onMessage(handler) {
      own.add(handler)
    },
    send(message) {
      const delivered: SignalingMessage = { ...message, from: selfId }

      for (const handler of other) {
        handler(delivered)
      }
    },
  })

  return {
    a: make('a', handlersA, handlersB),
    b: make('b', handlersB, handlersA),
  }
}

function createPair() {
  const transports = createLinkedTransports()
  const schedulerA = createFakeScheduler()
  const schedulerB = createFakeScheduler()
  const a = new CallController({ selfId: 'a', transport: transports.a, scheduler: schedulerA })
  const b = new CallController({ selfId: 'b', transport: transports.b, scheduler: schedulerB })

  return { a, b, schedulerA }
}

describe('createTransport', () => {
  test('delivers signaling messages and filters foreign traffic', () => {
    let deliver: (raw: unknown) => void = () => {}
    const transport = createTransport({
      send: () => {},
      subscribe(deliverRaw) {
        deliver = deliverRaw

        return () => {}
      },
    })
    const received: SignalingMessage[] = []
    transport.onMessage(message => received.push(message))

    deliver({ type: 'unknown' })
    deliver(null)
    deliver({ type: 'offer', from: 'a', to: 'b', payload: { sdp: 'x' } })

    expect(received).toEqual([
      { type: 'offer', payload: { sdp: 'x' }, from: 'a', to: 'b' },
    ])
    transport.destroy()
  })

  test('buffers outgoing messages until ready and evicts oldest', () => {
    let ready = false
    const sent: SignalingMessage[] = []
    const transport = createTransport({
      send: message => sent.push(message),
      subscribe: () => undefined,
      isReady: () => ready,
      maxBufferSize: 2,
    })
    const first: SignalingMessage = { type: 'offer', payload: 'first' }
    const second: SignalingMessage = { type: 'offer', payload: 'second' }
    const third: SignalingMessage = { type: 'offer', payload: 'third' }
    transport.send(first)
    transport.send(second)
    transport.send(third)

    expect(transport.pendingCount).toBe(2)

    ready = true
    transport.flush()

    expect(sent).toEqual([second, third])
    expect(transport.pendingCount).toBe(0)
    transport.destroy()
  })

  test('destroy unsubscribes and stops delivering messages', () => {
    let deliver: (raw: unknown) => void = () => {}
    let unsubscribed = 0
    const transport = createTransport({
      send: () => {},
      subscribe(deliverRaw) {
        deliver = deliverRaw

        return () => {
          unsubscribed += 1
        }
      },
    })
    const received: SignalingMessage[] = []
    transport.onMessage(message => received.push(message))
    deliver({ type: 'offer', from: 'a', to: 'b', payload: {} })
    transport.destroy()

    expect(unsubscribed).toBe(1)

    deliver({ type: 'offer', from: 'a', to: 'b', payload: {} })

    expect(received).toHaveLength(1)
  })
})

describe('CallController', () => {
  test('runs invite, accept, and hangup lifecycle', () => {
    const { a, b } = createPair()

    try {
      const incoming: Array<{ callId: string; from: string; metadata?: unknown }> = []
      const acceptedA: string[] = []
      const acceptedB: string[] = []
      const ended: CallEndReason[] = []
      a.on('accepted', payload => acceptedA.push(payload.direction))
      b.on('accepted', payload => acceptedB.push(payload.direction))
      a.on('ended', payload => ended.push(payload.reason))
      b.on('ended', payload => ended.push(payload.reason))
      b.on('incoming', payload => incoming.push(payload))

      a.call('b', { video: false })

      expect(a.state).toBe('outgoing')
      expect(b.state).toBe('incoming')
      expect(incoming).toHaveLength(1)
      expect(incoming[0].from).toBe('a')
      expect(incoming[0].metadata).toEqual({ video: false })

      b.accept()

      expect(a.state).toBe('active')
      expect(b.state).toBe('active')
      expect(acceptedA).toEqual(['outgoing'])
      expect(acceptedB).toEqual(['incoming'])

      a.hangup()

      expect(a.state).toBe('idle')
      expect(b.state).toBe('idle')
      expect(ended).toEqual(['hangup', 'hangup'])
    } finally {
      a.destroy()
      b.destroy()
    }
  })

  test('decline ends both sides with declined reason', () => {
    const { a, b } = createPair()

    try {
      const endedOnA: CallEndReason[] = []
      a.on('ended', payload => endedOnA.push(payload.reason))
      a.call('b')

      expect(b.state).toBe('incoming')

      b.decline()

      expect(a.state).toBe('idle')
      expect(b.state).toBe('idle')
      expect(endedOnA).toEqual(['declined'])
    } finally {
      a.destroy()
      b.destroy()
    }
  })

  test('cancel ends both sides with cancelled reason', () => {
    const { a, b } = createPair()

    try {
      const endedOnB: CallEndReason[] = []
      b.on('ended', payload => endedOnB.push(payload.reason))
      a.call('b')

      expect(b.state).toBe('incoming')

      a.cancel()

      expect(a.state).toBe('idle')
      expect(b.state).toBe('idle')
      expect(endedOnB).toEqual(['cancelled'])
    } finally {
      a.destroy()
      b.destroy()
    }
  })

  test('timeout timer ends outgoing call with timeout reason', () => {
    const { a, b, schedulerA } = createPair()

    try {
      const endedOnA: CallEndReason[] = []
      a.on('ended', payload => endedOnA.push(payload.reason))
      a.call('b')

      expect(a.state).toBe('outgoing')

      schedulerA.runAll()

      expect(a.state).toBe('idle')
      expect(endedOnA).toEqual(['timeout'])
    } finally {
      a.destroy()
      b.destroy()
    }
  })
})
