import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Room } from '../room'
import { joinCall, type CallSession } from '../join-call'

class Track extends EventTarget {
  enabled = true
  readyState = 'live'
  label = 'Same model'
  id = crypto.randomUUID()
  constructor(readonly kind: 'video' | 'audio', readonly deviceId: string) {
    super()
  }
  getSettings() {
    return { deviceId: this.deviceId }
  }
  stop() {
    this.readyState = 'ended'
  }
  unplug() {
    this.stop()
    this.dispatchEvent(new Event('ended'))
  }
}

class Stream {
  constructor(private tracks: Track[] = []) {}
  getTracks() {
    return [...this.tracks]
  }
  getAudioTracks() {
    return this.tracks.filter(t => t.kind === 'audio')
  }
  getVideoTracks() {
    return this.tracks.filter(t => t.kind === 'video')
  }
  addTrack(track: Track) {
    this.tracks.push(track)
  }
  removeTrack(track: Track) {
    this.tracks = this.tracks.filter(t => t !== track)
  }
}

describe('local capture', () => {
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const replace = (key: string, value: unknown) => {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true })
  }
  const options = {
    mic: false, camera: false, playAudio: false, detectSpeaking: false,
    transport: { onMessage() {}, send() {} },
  }
  let call: CallSession | undefined
  let tracks: Track[]
  let rejected: string | undefined
  let gate: Promise<void> | undefined
  let requested: ReturnType<typeof Promise.withResolvers<void>>

  beforeEach(() => {
    tracks = []
    rejected = undefined
    gate = undefined
    requested = Promise.withResolvers<void>()
    replace('MediaStream', Stream)
    replace('RTCRtpSender', class {})
    replace('navigator', { mediaDevices: {
      enumerateDevices: async () => ['a', 'b'].map(deviceId => ({
        deviceId, kind: 'videoinput', label: 'Same model',
      })),
      getUserMedia: async ({ audio, video }: MediaStreamConstraints) => {
        requested.resolve()
        await gate
        if (rejected) {
          throw new DOMException('capture failed', rejected)
        }
        const id = typeof video === 'object' ? (video.deviceId as ConstrainDOMStringParameters)?.exact : null
        const stream = new Stream()
        if (video) {
          stream.addTrack(new Track('video', String(id ?? 'a')))
        }
        if (audio) {
          stream.addTrack(new Track('audio', 'mic'))
        }
        tracks.push(...stream.getTracks())

        return stream
      },
    } })
  })

  afterEach(() => {
    call?.leave()
    call = undefined

    for (const [key, descriptor] of originals) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }

    originals.clear()
  })

  test.each(['audio', 'video'] as const)('loss and recovery of %s leaves the other source live', async kind => {
    const video = kind === 'video'
    const session = call = await joinCall({ ...options, mic: !video, camera: video })
    const enable = () => video ? session.enableCamera() : session.enableMic()
    const other = () => video ? session.enableMic() : session.enableCamera()
    const state = () => [session.cameraEnabled, session.micEnabled]
    rejected = 'NotAllowedError'
    await expect(other()).rejects.toMatchObject({ code: 'permission_denied' })
    expect(state()).toEqual([video, !video])
    rejected = undefined
    await other()
    const changes: unknown[] = []
    session.on('media:state', event => changes.push(event))
    tracks[0].unplug()
    expect(changes).toEqual([{ camera: !video, mic: video }])
    expect(session.localStream?.getTracks().map(t => t.id)).toEqual([tracks[1].id])
    rejected = 'NotFoundError'
    await expect(enable()).rejects.toMatchObject({ code: 'device_not_found' })
    expect(state()).toEqual([!video, video])
    rejected = undefined
    await enable()
    expect(state()).toEqual([true, true])
    expect(session.localStream?.getTracks().map(t => t.id)).toContain(tracks[2].id)
  })

  test('switches identical cameras by ID and preserves the working camera on capture failure', async () => {
    call = await joinCall({ ...options, camera: true })
    rejected = 'NotReadableError'
    await expect(call.switchCamera()).rejects.toMatchObject({ code: 'device_in_use' })
    expect(tracks[0].readyState).toBe('live')
    rejected = undefined
    await Promise.all([call.switchCamera(), call.switchCamera()])
    call.disableCamera()
    await call.switchCamera()
    expect(tracks.map(t => t.deviceId)).toEqual(['a', 'b', 'a'])
    expect(tracks.map(t => t.readyState)).toEqual(['ended', 'ended', 'live'])
    expect(tracks[2].enabled).toBe(false)
    tracks[2].unplug()
    expect(call.localStream?.getVideoTracks()).toHaveLength(0)
  })

  test('falls back to the camera label when the reported device ID is absent', async () => {
    call = await joinCall({ ...options, camera: true })
    tracks[0].getSettings = () => ({ deviceId: 'unknown' })
    await call.switchCamera()
    expect(tracks[1].deviceId).toBe('b')
  })

  test('concurrent requests share a capture per device and retain both tracks', async () => {
    call = await joinCall(options)
    await Promise.all([call.enableMic(), call.enableCamera(), call.enableMic(), call.enableCamera()])
    expect(tracks).toHaveLength(2)
    expect(call.localStream?.getAudioTracks()).toHaveLength(1)
    expect(call.localStream?.getVideoTracks()).toHaveLength(1)
    call.leave()
    expect(tracks.every(t => t.readyState === 'ended')).toBe(true)
  })

  test('cancel only the microphone while the initial combined prompt is pending', async () => {
    const room = new Room({ transport: options.transport, autoMic: true, autoCamera: true })
    const prompt = Promise.withResolvers<void>()
    gate = prompt.promise

    try {
      const joining = room.join()
      await requested.promise
      room.disableMic()
      prompt.resolve()
      await joining
      expect(room.cameraEnabled).toBe(true)
      expect(room.micEnabled).toBe(false)
      expect(room.localStream?.getAudioTracks()).toHaveLength(0)
      expect(tracks.find(t => t.kind === 'audio')?.readyState).toBe('ended')
    } finally {
      room.destroy()
    }
  })

  test('mute or leave during a prompt discards late tracks without opening another prompt', async () => {
    call = await joinCall(options)
    const prompt = Promise.withResolvers<void>()
    gate = prompt.promise
    const mic = call.enableMic()
    call.disableMic()
    prompt.resolve()
    await mic
    expect(call.micEnabled).toBe(false)
    expect(tracks[0].readyState).toBe('ended')
    const camera = call.enableCamera()
    call.leave()
    await camera
    await call.enableMic()
    await call.switchCamera()
    expect(tracks).toHaveLength(2)
    expect(tracks[1].readyState).toBe('ended')
  })
})
