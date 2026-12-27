import { expect, test } from 'bun:test'
import { SfuClient } from '../sfu-client'

test('SFU trickle ICE resolves the BUNDLE mid after the answer and preserves explicit routing', async () => {
  const received: RTCIceCandidateInit[] = []
  const done = Promise.withResolvers<void>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection')

  let bundlePolicy: RTCBundlePolicy | undefined

  class Subscriber {
    constructor(config: RTCConfiguration) {
      bundlePolicy = config.bundlePolicy
    }
    remoteDescription: RTCSessionDescriptionInit | null = null
    addTransceiver() {}
    createOffer() {
      return { type: 'offer', sdp: 'offer' }
    }
    setLocalDescription() {}
    setRemoteDescription(answer: RTCSessionDescriptionInit) {
      this.remoteDescription = answer
    }
    addIceCandidate(candidate: RTCIceCandidateInit) {
      received.push(candidate)
      if (received.length === 3) {
        done.resolve()
      }
    }
    close() {}
  }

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
        const { type, requestId, targetPeerId } = JSON.parse(String(raw))
        if (type === 'sfu:join') {
          const peer = { peerId: 'guest', tracks: [{ trackId: 'a', kind: 'audio' }] }
          socket.send(JSON.stringify({ type: 'sfu:ready', peerId: 'local', peers: [peer] }))
        } else if (type === 'sfu:subscribe') {
          const ice = { type: 'sfu:ice', transport: 'subscriber', targetPeerId }
          socket.send(JSON.stringify({ ...ice, candidate: 'early' }))
          socket.send(JSON.stringify({
            type: 'sfu:subscribed', targetPeerId, requestId, sdp: 'v=0\r\na=group:BUNDLE 2 3\r\n',
          }))
          socket.send(JSON.stringify({ ...ice, candidate: 'late' }))
          socket.send(JSON.stringify({ ...ice, candidate: { candidate: 'explicit', sdpMLineIndex: 0 } }))
        }
      },
    },
  })
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: Subscriber })
  const client = new SfuClient({ url: 'ws://127.0.0.1:' + server.port })
  client.on('error', ({ reason }) => done.reject(new Error(reason)))

  try {
    await client.connect()
    await done.promise
    expect(bundlePolicy).toBe('max-bundle')
    expect(received).toEqual([
      { candidate: 'early', sdpMid: '2' },
      { candidate: 'late', sdpMid: '2' },
      { candidate: 'explicit', sdpMLineIndex: 0 },
    ])
  } finally {
    client.destroy()
    server.stop(true)
    if (original) {
      Object.defineProperty(globalThis, 'RTCPeerConnection', original)
    } else {
      Reflect.deleteProperty(globalThis, 'RTCPeerConnection')
    }
  }
})

test('SfuClient coalesces back-to-back audio and video track-published into a single subscribe', async () => {
  const subscribes: Array<{ targetPeerId: string; trackIds: string[] }> = []
  const done = Promise.withResolvers<void>()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection')

  class Subscriber {
    addTransceiver() {}
    createOffer() {
      return { type: 'offer', sdp: 'offer' }
    }
    setLocalDescription() {}
    setRemoteDescription() {}
    addIceCandidate() {}
    close() {}
  }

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
        const { type, requestId, targetPeerId, trackIds } = JSON.parse(String(raw))
        if (type === 'sfu:join') {
          socket.send(JSON.stringify({ type: 'sfu:ready', peerId: 'local', peers: [] }))
          socket.send(JSON.stringify({ type: 'sfu:peer-joined', peerId: 'remote' }))
          socket.send(JSON.stringify({ type: 'sfu:track-published', peerId: 'remote', trackId: 't-audio', kind: 'audio' }))
          setTimeout(() => {
            socket.send(JSON.stringify({ type: 'sfu:track-published', peerId: 'remote', trackId: 't-video', kind: 'video' }))
          }, 10)
        } else if (type === 'sfu:subscribe') {
          subscribes.push({ targetPeerId, trackIds })
          socket.send(JSON.stringify({ type: 'sfu:subscribed', targetPeerId, requestId, sdp: 'v=0\r\n' }))
          setTimeout(() => done.resolve(), 100)
        }
      },
    },
  })
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: Subscriber })
  const client = new SfuClient({ url: 'ws://127.0.0.1:' + server.port })

  try {
    await client.connect()
    await done.promise
    expect(subscribes).toEqual([
      { targetPeerId: 'remote', trackIds: ['t-audio', 't-video'] },
    ])
  } finally {
    client.destroy()
    server.stop(true)
    if (original) {
      Object.defineProperty(globalThis, 'RTCPeerConnection', original)
    } else {
      Reflect.deleteProperty(globalThis, 'RTCPeerConnection')
    }
  }
})
