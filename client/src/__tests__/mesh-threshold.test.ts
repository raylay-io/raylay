import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { CallController } from '../call-controller'
import { EdgeSession } from '../edge-session'
import { joinCall } from '../join-call'
import { Room } from '../room'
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

  test('signaling waits for ICE and restores mesh peers after reauthentication', async () => {
    let iceReady = false
    let authenticatedTooEarly = false
    let attempts = 0
    const restored = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, server) {
        if (!server.upgrade(request)) {
          return new Response(null, { status: 400 })
        }
      },
      websocket: {
        message(socket, raw) {
          if (JSON.parse(String(raw)).type !== 'auth') {
            return
          }
          authenticatedTooEarly ||= !iceReady
          attempts++
          socket.send(JSON.stringify({
            type: 'authenticated', peerId: 'local', role: 'host', roomId: 'test', isReconnect: attempts > 1,
          }))
          socket.send(JSON.stringify({ type: 'peer_connected', peerId: 'remote', role: 'client' }))
          if (attempts === 1) {
            socket.close(4001, 'interrupted')
          }
        },
      },
    })
    const closed = spyOn(RTCPeerConnection.prototype, 'close')
    let empty = 0
    let call

    try {
      call = await joinCall({
        ...options,
        wsUrl: 'ws://127.0.0.1:' + server.port,
        token: 'test',
        mode: 'mesh',
        iceServers: async () => {
          await Bun.sleep(20)
          iceReady = true

          return []
        },
      })
      call.on('roomempty', () => empty++)
      call.on('peer.joined', () => {
        if (attempts === 2) {
          restored.resolve()
        }
      })
      await restored.promise
      expect(authenticatedTooEarly).toBe(false)
      expect(closed).toHaveBeenCalledTimes(1)
      expect(empty).toBe(0)
      expect(call.peers.map(p => p.peerId)).toEqual(['remote'])
    } finally {
      call?.leave()
      closed.mockRestore()
      server.stop(true)
    }
  })

  test('a polite peer retries a colliding offer if WebRTC needs explicit rollback', async () => {
    const operations: string[] = []

    class PeerConnection {
      signalingState = 'have-local-offer'
      localDescription = { type: 'answer', sdp: 'answer' }

      async setRemoteDescription() {
        operations.push('offer')
        if (this.signalingState === 'have-local-offer') {
          throw new DOMException('collision', 'InvalidStateError')
        }
        this.signalingState = 'have-remote-offer'
      }

      async setLocalDescription(description?: RTCSessionDescriptionInit) {
        operations.push(description?.type ?? 'answer')
        this.signalingState = 'stable'
      }

      close() {}
    }

    Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: PeerConnection })
    const { transport, emit } = createSignaling()
    const response = Promise.withResolvers<SignalingMessage>()
    transport.send = message => response.resolve(message)
    const session = new EdgeSession({
      transport, peerId: 'a', targetPeerId: 'b', stopLocalTracksOnClose: false,
    })
    session.on('error', ({ reason }) => response.reject(new Error(reason)))

    try {
      emit({ type: 'offer', from: 'b', payload: { type: 'offer', sdp: 'offer' } })
      expect((await response.promise).type).toBe('answer')
      expect(operations).toEqual(['offer', 'rollback', 'offer', 'answer'])
    } finally {
      session.close()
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

  test('reconfiguring event wraps SFU escalation on success and resets on failure', async () => {
    const { transport, join, emit } = createSignaling()
    const reconfig: Array<{ active: boolean; reason: string }> = []
    const session = await SfuSession.start({ peerId: 'local', transport, url: sfuUrl })
    session.on('reconfiguring', event => reconfig.push({ active: event.active, reason: event.reason }))
    const connect = spyOn(SfuClient.prototype, 'connect')
      .mockRejectedValueOnce(new Error('sfu offline'))
      .mockResolvedValueOnce(undefined)

    try {
      join('a')
      join('b')
      await Promise.resolve()
      expect(reconfig).toEqual([
        { active: true, reason: 'escalating_to_sfu' },
        { active: false, reason: 'escalating_to_sfu' },
      ])

      reconfig.length = 0
      emit({ type: 'mode', from: 'a', payload: { media: 'sfu' } })
      await Promise.resolve()
      expect(reconfig).toEqual([
        { active: true, reason: 'escalating_to_sfu' },
        { active: false, reason: 'escalating_to_sfu' },
      ])
    } finally {
      connect.mockRestore()
      session.destroy()
    }
  })

  test('Room.join replays initial mesh peers from synchronous signaling', async () => {
    const joined: string[] = []
    const transport: TransportAdapter = {
      onMessage(handler, replayPeers = true) {
        if (replayPeers) {
          handler({ type: 'join', from: 'host-peer', payload: { peerId: 'host-peer' } })
        }
      },
      send() {},
    }
    const room = new Room({ peerId: 'guest', transport, mode: 'mesh' })
    room.on('peer.joined', ({ peerId }) => joined.push(peerId))

    try {
      await room.join()
      expect(joined).toEqual(['host-peer'])
    } finally {
      room.destroy()
    }
  })
})
