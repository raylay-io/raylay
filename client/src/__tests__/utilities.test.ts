import { describe, expect, test } from 'bun:test'
import { decodeConnectionInfo, encodeCompactConnectionInfo } from '../connection-info'
import type { EdgeConnectionInfoPayload } from '../edge-session'
import { TypedEmitter } from '../emitter'
import { deriveRaylayEndpoints } from '../join-call'
import { MediaDeviceError, normalizeMediaError } from '../media-errors'

interface PingEvents {
  ping: { value: number };
}

class TestEmitter extends TypedEmitter<PingEvents> {
  fire(value: number): boolean {
    return this.emit('ping', { value })
  }
}

describe('connection info codec', () => {
  test('encodeCompactConnectionInfo round-trips an offer', async () => {
    const info: EdgeConnectionInfoPayload = {
      version: 1,
      type: 'offer',
      sdp: {
        type: 'offer',
        sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
      },
      iceCandidates: [
        {
          candidate: 'candidate:1 1 UDP 1 127.0.0.1 9 typ host',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      ],
      metadata: { room: 'demo' },
    }
    const encoded = await encodeCompactConnectionInfo(info)
    const decoded = await decodeConnectionInfo(encoded)

    expect(decoded).toEqual(info)
  })

  test('rejects invalid connection info', async () => {
    const invalid = {
      version: 99,
      type: 'offer',
      sdp: { type: 'offer', sdp: 'v=0' },
      iceCandidates: [],
    } as unknown as EdgeConnectionInfoPayload

    await expect(encodeCompactConnectionInfo(invalid)).rejects.toThrow()
    await expect(decodeConnectionInfo('not-valid')).rejects.toThrow()
  })
})

describe('TypedEmitter', () => {
  test('on delivers events and off unsubscribes', () => {
    const emitter = new TestEmitter()
    const received: number[] = []
    const handler = (payload: { value: number }): void => {
      received.push(payload.value)
    }
    emitter.on('ping', handler)
    emitter.fire(1)
    emitter.off('ping', handler)
    emitter.fire(2)

    expect(received).toEqual([1])
  })

  test('once fires exactly once', () => {
    const emitter = new TestEmitter()
    let calls = 0
    emitter.once('ping', () => {
      calls += 1
    })
    emitter.fire(1)
    emitter.fire(2)

    expect(calls).toBe(1)
  })

  test('removeAllListeners clears every subscription', () => {
    const emitter = new TestEmitter()
    let calls = 0
    emitter.on('ping', () => {
      calls += 1
    })
    emitter.on('ping', () => {
      calls += 1
    })
    emitter.removeAllListeners()
    emitter.fire(1)

    expect(calls).toBe(0)
    expect(emitter.listenerCount('ping')).toBe(0)
  })
})

describe('media errors', () => {
  test('normalizeMediaError maps DOM names to stable codes', () => {
    expect(normalizeMediaError({ name: 'NotAllowedError', message: 'denied' }).code).toBe('permission_denied')
    expect(normalizeMediaError({ name: 'NotFoundError' }).code).toBe('device_not_found')
    expect(normalizeMediaError({ name: 'NotReadableError' }).code).toBe('device_in_use')
    expect(normalizeMediaError(new Error('boom')).code).toBe('unknown')
  })

  test('normalizeMediaError returns an existing MediaDeviceError unchanged', () => {
    const existing = new MediaDeviceError('device_in_use')

    expect(normalizeMediaError(existing)).toBe(existing)
  })
})

describe('deriveRaylayEndpoints', () => {
  test('derives HTTP and WS endpoints from a local server URL', () => {
    const endpoints = deriveRaylayEndpoints({ url: 'http://127.0.0.1:3801' })

    expect(endpoints.httpUrl).toBe('http://127.0.0.1:3801')
    expect(endpoints.wsUrl).toBe('ws://127.0.0.1:3802')
  })

  test('uses wss for HTTPS URLs', () => {
    const endpoints = deriveRaylayEndpoints({ url: 'https://example.com' })

    expect(endpoints.httpUrl).toBe('https://example.com')
    expect(endpoints.wsUrl).toBe('wss://example.com')
  })
})
