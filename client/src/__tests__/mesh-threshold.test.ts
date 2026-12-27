import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { joinCall } from '../join-call'
import { SfuClient } from '../sfu-client'
import type { SignalingMessage, TransportAdapter } from '../transport-adapter'

function createSignaling() {
  const handlers = new Set<(msg: SignalingMessage) => void>()
  const transport: TransportAdapter = {
    onMessage(handler) {
      handlers.add(handler)
    },
    send() {},
  }

  function join(from: string) {
    for (const handler of handlers) {
      handler({ type: 'join', from, payload: { peerId: from } })
    }
  }

  return { transport, join }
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
