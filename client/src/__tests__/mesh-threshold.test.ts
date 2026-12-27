import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { CallController } from '../call-controller'
import { joinCall } from '../join-call'
import { SfuClient } from '../sfu-client'
import { SfuSession } from '../sfu-session'
import type { SignalingMessage, TransportAdapter } from '../transport-adapter'

function createSignaling() {
  const handlers = new Set<(msg: SignalingMessage) => void>()
  const transport: TransportAdapter = {
    onMessage(handler) {
      handlers.add(handler)
    },
    offMessage(handler) {
      handlers.delete(handler)
    },
    send() {},
  }

  function emit(message: SignalingMessage) {
    for (const handler of handlers) {
      handler(message)
    }
  }

  function join(from: string) {
    emit({ type: 'join', from, payload: { peerId: from } })
  }

  return { transport, join, emit, handlers }
}

describe('meshThreshold', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection')
  const options = { peerId: 'local', mic: false, playAudio: false, detectSpeaking: false }

  beforeEach(() => {
    class PeerConnection {
      close() {}
    }

    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: PeerConnection })
  })

  afterEach(() => {
    if (original) {
      Object.defineProperty(globalThis, 'RTCPeerConnection', original)
    } else {
      Reflect.deleteProperty(globalThis, 'RTCPeerConnection')
    }
  })

  test.each([
    [undefined, 3],
    [2, 2],
    [6, 6],
    [1, 2],
    [4.9, 4],
    [NaN, 3],
    [Infinity, 3],
  ] as const)('mesh without SFU counts the local participant (threshold %s)', async (meshThreshold, limit) => {
    const { transport, join } = createSignaling()
    const call = await joinCall({ ...options, transport, meshThreshold, mode: 'mesh' })
    const errors: string[] = []
    call.on('error', ({ reason }) => errors.push(reason))

    try {
      for (let i = 1; i < limit; i++) {
        join('peer-' + i)
      }

      join('peer-1')
      expect(call.peers).toHaveLength(limit - 1)
      expect(errors).toEqual([])
      join('extra')
      expect(errors).toEqual([expect.stringContaining('mesh_capacity_exceeded: maximum ' + limit)])
      expect(call.peers).toHaveLength(limit - 1)
    } finally {
      call.leave()
    }
  })

  test('shared signaling keeps invitations and unrelated messages out of mesh', async () => {
    const { transport, join, emit, handlers } = createSignaling()
    const controller = new CallController({ selfId: 'local', transport })
    const session = await SfuSession.start({ transport, peerId: 'local' })
    const invite = { type: 'call', from: 'caller', payload: { kind: 'invite', callId: 'ring' } } as const

    try {
      join('local')
      emit({ type: 'ice', from: 'other', to: 'elsewhere', payload: {} })
      emit({ ...invite, to: 'elsewhere' })
      expect(controller.state).toBe('idle')
      emit({ ...invite, to: 'local' })
      expect(controller.state).toBe('incoming')
      expect(session.getPeers()).toEqual([])
      join('guest')
      expect(session.getPeers()).toEqual(['guest'])
      session.leave()
      join('late')
      expect(session.getPeers()).toEqual([])
      expect(handlers.size).toBe(1)
    } finally {
      session.destroy()
      controller.destroy()
    }

    expect(handlers.size).toBe(0)
  })

  test('leave ignores late signals from adapters without offMessage', async () => {
    const { transport, join } = createSignaling()
    const session = await SfuSession.start({ transport: { ...transport, offMessage: undefined } })

    try {
      session.leave()
      join('late')
      expect(session.getPeers()).toEqual([])
    } finally {
      session.destroy()
    }
  })

  test('joinCall includes the initial roster and metadata from synchronous signaling', async () => {
    const { transport, emit } = createSignaling()
    transport.send = () => emit({ type: 'join', from: 'early', payload: { metadata: { name: 'guest' } } })
    const call = await joinCall({ ...options, transport })

    try {
      expect(call.peers).toEqual([{ peerId: 'early', streams: [], metadata: { name: 'guest' } }])
    } finally {
      call.leave()
    }
  })

  test('failed join releases the partially created session', async () => {
    const { transport, join, handlers } = createSignaling()
    transport.send = () => {
      join('early')
      throw new Error('send failed')
    }
    await expect(joinCall({ ...options, transport })).rejects.toThrow('send failed')
    expect(handlers.size).toBe(0)
  })

  test('auto starts SFU on reaching the configured threshold', async () => {
    const { transport, join } = createSignaling()
    const connect = spyOn(SfuClient.prototype, 'connect').mockResolvedValue(undefined)
    const call = await joinCall({ ...options, transport, meshThreshold: 4, sfuUrl: 'wss://example.com/media' })

    try {
      join('a')
      join('b')
      expect(connect).not.toHaveBeenCalled()
      expect(call.peers).toHaveLength(2)
      join('c')
      await Promise.resolve()
      expect(connect).toHaveBeenCalledTimes(1)
      expect(call.room.session?.mode).toBe('sfu')
    } finally {
      call.leave()
      connect.mockRestore()
    }
  })
})
