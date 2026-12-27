import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { CallController } from '../call-controller'
import { EdgeSession } from '../edge-session'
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

  test('a departure frees one slot before media starts, duplicate leave is harmless', async () => {
    const { transport, join, emit } = createSignaling()
    const call = await joinCall({ ...options, transport, meshThreshold: 4 })
    const left: string[] = []
    call.on('peer.left', ({ peerId }) => left.push(peerId))

    try {
      join('a')
      join('b')
      join('c')
      emit({ type: 'leave', from: 'b', payload: {} })
      emit({ type: 'leave', from: 'b', payload: {} })
      join('d')
      expect(call.peers.map(peer => peer.peerId)).toEqual(['a', 'c', 'd'])
      expect(left).toEqual(['b'])
    } finally {
      call.leave()
    }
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

  test('mixed data channels use targeted fallback without duplicating direct delivery', async () => {
    const { transport, join } = createSignaling()
    const sent: SignalingMessage[] = []
    transport.send = message => sent.push(message)
    const call = await joinCall({ ...options, transport, meshThreshold: 4 })
    const direct = spyOn(EdgeSession.prototype, 'sendData').mockReturnValueOnce(true).mockReturnValue(false)

    try {
      join('a')
      join('b')
      join('c')
      call.sendData('first')
      call.sendData('second')
      expect(sent.filter(message => message.type === 'chat')).toEqual([
        { type: 'chat', from: 'local', to: 'b', payload: 'first' },
        { type: 'chat', from: 'local', to: 'c', payload: 'first' },
        { type: 'chat', from: 'local', payload: 'second' },
      ])
    } finally {
      direct.mockRestore()
      call.leave()
    }
  })

  const sfuUrl = 'wss://example.com/media'

  test('explicit mesh stays direct even if an SFU endpoint is available', async () => {
    const { transport, join, emit } = createSignaling()
    const call = await joinCall({ ...options, transport, mode: 'mesh', sfuUrl })
    const connect = spyOn(SfuClient.prototype, 'connect').mockResolvedValue(undefined)

    try {
      join('a')
      join('b')
      emit({ type: 'mode', from: 'a', payload: { media: 'sfu' } })
      join('c')
      expect(connect).not.toHaveBeenCalled()
      expect(call.peers.map(peer => peer.peerId)).toEqual(['a', 'b'])
    } finally {
      connect.mockRestore()
      call.leave()
    }
  })

  test('auto keeps mesh on failure and accepts the SFU roster on retry', async () => {
    const { transport, join, emit } = createSignaling()
    const call = await joinCall({ ...options, transport, meshThreshold: 4, sfuUrl })
    const connect = spyOn(SfuClient.prototype, 'connect')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(undefined)
    const roster = spyOn(SfuClient.prototype, 'getPeers').mockReturnValue([{ peerId: 'a', tracks: [] }])
    const errors: string[] = []
    call.on('error', ({ reason }) => errors.push(reason))

    try {
      join('a')
      join('b')
      expect(connect).not.toHaveBeenCalled()
      join('c')
      await Promise.resolve()
      expect(errors).toEqual([expect.stringContaining('offline')])
      expect(call.room.session?.mode).toBe('mesh')
      expect(call.peers.map(peer => peer.peerId)).toEqual(['a', 'b', 'c'])

      emit({ type: 'mode', from: 'a', payload: { media: 'sfu' } })
      await Promise.resolve()
      expect(connect).toHaveBeenCalledTimes(2)
      expect(call.room.session?.mode).toBe('sfu')
      expect(call.peers.map(peer => peer.peerId)).toEqual(['a'])
      expect(call.room.session?.getDebugInfo().peerCount).toBe(1)
    } finally {
      connect.mockRestore()
      roster.mockRestore()
      call.leave()
    }
  })

  test('a late joiner learns that a smaller room is still on SFU', async () => {
    const { transport, join, handlers } = createSignaling()
    const sent: SignalingMessage[] = []
    transport.send = message => sent.push(message)
    const session = await SfuSession.start({ peerId: 'local', transport, url: sfuUrl })
    const connect = spyOn(SfuClient.prototype, 'connect').mockResolvedValue(undefined)

    try {
      join('a')
      join('b')
      await Promise.resolve()
      expect(session.mode).toBe('sfu')
      expect(session.getPeers()).toEqual([])
      sent.length = 0
      join('late')
      expect(sent).toEqual([{ type: 'mode', from: 'local', to: 'late', payload: { media: 'sfu' } }])
      expect(session.getPeers()).toEqual([])
      session.leave()
      expect(handlers.size).toBe(0)
    } finally {
      connect.mockRestore()
      session.destroy()
    }
  })

  test('leave cancels the pending SFU transition without notifying other peers', async () => {
    const { transport, join } = createSignaling()
    const sent: SignalingMessage[] = []
    transport.send = message => sent.push(message)
    const session = await SfuSession.start({ transport, url: sfuUrl })
    const connect = spyOn(SfuClient.prototype, 'connect').mockResolvedValue(undefined)

    try {
      join('a')
      join('b')
      expect(connect).toHaveBeenCalledTimes(1)
      session.leave()
      await Promise.resolve()
      expect(session.state).toBe('disconnected')
      expect(session.mode).toBe('mesh')
      expect(sent.map(message => message.type)).toEqual(['join'])
    } finally {
      connect.mockRestore()
      session.destroy()
    }
  })
})
