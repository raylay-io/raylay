import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SignalingMessage, TransportAdapter } from '../transport-adapter'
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
  let devices: EventTarget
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
    devices = new EventTarget()
    replace('navigator', { mediaDevices: Object.assign(devices, {
      enumerateDevices: async () => ['a', 'b', 'mic', 'usb'].map((deviceId, i) => ({
        deviceId, kind: i < 2 ? 'videoinput' : 'audioinput', label: 'Same model',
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
          const mic = typeof audio === 'object' ? (audio.deviceId as ConstrainDOMStringParameters)?.exact : null
          stream.addTrack(new Track('audio', String(mic ?? 'mic')))
        }
        tracks.push(...stream.getTracks())

        return stream
      },
    }) })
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

  test('lists inputs without capture and forwards device changes only during a call', async () => {
    call = await joinCall(options)
    const changed: string[] = []
    call.on('devicechange', () => changed.push('changed'))
    expect((await call.listDevices()).map(d => d.deviceId)).toEqual(['a', 'b', 'mic', 'usb'])
    devices.dispatchEvent(new Event('devicechange'))
    expect(tracks).toHaveLength(0)
    call.leave()
    devices.dispatchEvent(new Event('devicechange'))
    expect(changed).toEqual(['changed'])
  })

  test('explicit selection, cycling and independent muting of identical inputs', async () => {
    call = await joinCall({ ...options, mic: true, camera: true })
    call.disableMic()
    await Promise.all([call.switchMic('usb'), call.switchCamera('b')])
    expect(call.localStream?.getAudioTracks()[0].getSettings().deviceId).toBe('usb')
    expect(call.localStream?.getVideoTracks()[0].getSettings().deviceId).toBe('b')
    expect(call.localStream?.getAudioTracks()[0].enabled).toBe(false)
    expect(call.cameraEnabled).toBe(true)
    await call.switchMic('usb')
    expect(tracks).toHaveLength(4)
    await call.switchMic()
    expect(call.localStream?.getAudioTracks()[0].getSettings().deviceId).toBe('mic')
    expect(call.micEnabled).toBe(false)
    expect(tracks.filter(t => t.readyState === 'live')).toHaveLength(2)
  })

  test('invalid and missing inputs preserve the old source without fallback', async () => {
    call = await joinCall({ ...options, mic: true })
    await expect(call.switchMic('')).rejects.toMatchObject({ code: 'invalid_constraints' })
    rejected = 'OverconstrainedError'
    await expect(call.switchMic('gone')).rejects.toMatchObject({ code: 'device_not_found' })
    rejected = 'NotAllowedError'
    await expect(call.switchMic('usb')).rejects.toMatchObject({ code: 'permission_denied' })
    expect(call.localStream?.getAudioTracks()[0].id).toBe(tracks[0].id)
    expect(tracks[0].readyState).toBe('live')
    expect(call.micEnabled).toBe(true)
  })

  test('multiple selections finish in order and respect a mute during capture', async () => {
    call = await joinCall({ ...options, mic: true })
    requested = Promise.withResolvers<void>()
    const prompt = Promise.withResolvers<void>()
    gate = prompt.promise
    const first = call.switchMic('usb')
    await requested.promise
    const second = call.switchMic('mic')
    call.disableMic()
    prompt.resolve()
    await Promise.all([first, second])
    expect(tracks.map(t => t.deviceId)).toEqual(['mic', 'usb', 'mic'])
    expect(tracks.map(t => t.readyState)).toEqual(['ended', 'ended', 'live'])
    expect(tracks[2].enabled).toBe(false)
  })

  test('enable while selecting a first device shares capture and honors disable', async () => {
    call = await joinCall(options)
    const mic = call.switchMic('usb')
    const camera = call.switchCamera('b')
    const enable = Promise.all([call.enableMic(), call.enableCamera()])
    call.disableCamera()
    await Promise.all([mic, camera, enable])
    expect(tracks).toHaveLength(2)
    expect(call.micEnabled).toBe(true)
    expect(call.cameraEnabled).toBe(false)
    expect(call.localStream?.getAudioTracks()[0].getSettings().deviceId).toBe('usb')
  })

  test('leave cancels a replacement and discards queued selections', async () => {
    call = await joinCall({ ...options, mic: true })
    requested = Promise.withResolvers<void>()
    const prompt = Promise.withResolvers<void>()
    gate = prompt.promise
    const first = call.switchMic('usb')
    await requested.promise
    const second = call.switchMic('mic')
    call.leave()
    prompt.resolve()
    await Promise.all([first, second])
    expect(tracks.map(t => t.readyState)).toEqual(['ended', 'ended'])
    expect(call.localStream).toBeNull()
  })

  test('a failed mesh sender rolls back other peers and keeps the original microphone', async () => {
    const senders: Array<{ track: Track }> = []
    let rejectSecond = true
    replace('MediaStreamTrack', Track)
    replace('RTCPeerConnection', class {
      addTrack(track: Track) {
        const index = senders.length
        const sender = {
          track,
          async replaceTrack(next: Track) {
            if (index === 1 && rejectSecond) {
              throw new Error('cannot replace')
            }
            sender.track = next
          },
        }
        senders.push(sender)

        return sender
      }
      close() {}
    })
    const handlers = new Set<(msg: SignalingMessage) => void>()
    const transport: TransportAdapter = {
      onMessage(fn) {
        handlers.add(fn)
      },
      offMessage(fn) {
        handlers.delete(fn)
      },
      send() {},
    }
    const join = (from: string) => {
      for (const handler of handlers) {
        handler({ type: 'join', from, payload: {} })
      }
    }
    call = await joinCall({ ...options, transport, mode: 'mesh', mic: true, meshThreshold: 4 })
    join('a')
    join('b')
    await expect(call.switchMic('usb')).rejects.toThrow('cannot replace')
    expect(senders.map(s => s.track.id)).toEqual([tracks[0].id, tracks[0].id])
    expect(tracks[0].readyState).toBe('live')
    expect(tracks[1].readyState).toBe('ended')
    rejectSecond = false
    await call.switchMic('usb')
    join('late')
    expect(senders.map(s => s.track.id)).toEqual([tracks[2].id, tracks[2].id, tracks[2].id])
    expect(tracks[0].readyState).toBe('ended')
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

  test('mobile single-camera release-and-retry jumps front to back across multiple lenses', async () => {
    const mobileDevices = [
      { deviceId: 'f1', kind: 'videoinput', label: 'camera2 1, facing front' },
      { deviceId: 'f2', kind: 'videoinput', label: 'camera2 3, facing front' },
      { deviceId: 'b1', kind: 'videoinput', label: 'camera2 0, facing back' },
      { deviceId: 'b2', kind: 'videoinput', label: 'camera2 2, facing back' },
    ]
    const liveCameras = new Set<Track>()
    replace('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      mediaDevices: Object.assign(devices, {
        enumerateDevices: async () => mobileDevices,
        getUserMedia: async ({ video }: MediaStreamConstraints) => {
          if (liveCameras.size > 0) {
            throw new DOMException('Hardware camera busy', 'NotReadableError')
          }
          const id = typeof video === 'object' ? String((video.deviceId as ConstrainDOMStringParameters)?.exact ?? 'f1') : 'f1'
          const info = mobileDevices.find(d => d.deviceId === id) ?? mobileDevices[0]
          const track = new Track('video', info.deviceId)
          track.label = info.label
          track.getSettings = () => ({
            deviceId: info.deviceId,
            facingMode: info.label.includes('back') ? 'environment' : 'user',
          }) as MediaTrackSettings
          const baseStop = track.stop.bind(track)
          track.stop = () => {
            liveCameras.delete(track)
            baseStop()
          }
          liveCameras.add(track)
          tracks.push(track)

          return new Stream([track])
        },
      }),
    })

    call = await joinCall({ ...options, camera: true })
    expect(call.localStream?.getVideoTracks()[0]?.getSettings().deviceId).toBe('f1')

    // Одно переключение переходит сразу на заднюю камеру (освободив фронтальную).
    await call.switchCamera()
    expect(call.localStream?.getVideoTracks()[0]?.getSettings().deviceId).toBe('b1')
    expect(tracks[0].readyState).toBe('ended')

    // Повторное переключение возвращает на фронтальную.
    await call.switchCamera()
    expect(call.localStream?.getVideoTracks()[0]?.getSettings().deviceId).toBe('f1')
  })

  test('mobile camera falls back to facingMode when exact deviceId fails after release', async () => {
    const mobileDevices = [
      { deviceId: 'f1', kind: 'videoinput', label: 'camera2 1, facing front' },
      { deviceId: 'b1', kind: 'videoinput', label: 'camera2 0, facing back' },
    ]
    const liveCameras = new Set<Track>()
    replace('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36',
      mediaDevices: Object.assign(devices, {
        enumerateDevices: async () => mobileDevices,
        getUserMedia: async ({ video }: MediaStreamConstraints) => {
          if (liveCameras.size > 0) {
            throw new DOMException('Hardware camera busy', 'NotReadableError')
          }
          const constraints = typeof video === 'object' ? video : {}
          const exactId = (constraints.deviceId as ConstrainDOMStringParameters | undefined)?.exact
          const exactFacing = (constraints.facingMode as ConstrainDOMStringParameters | undefined)?.exact
          if (exactId === 'b1') {
            throw new DOMException('Could not start video source', 'NotReadableError')
          }
          const isBack = exactFacing === 'environment'
          const info = isBack ? mobileDevices[1] : mobileDevices[0]
          const track = new Track('video', info.deviceId)
          track.label = info.label
          track.getSettings = () => ({
            deviceId: info.deviceId,
            facingMode: isBack ? 'environment' : 'user',
          }) as MediaTrackSettings
          const baseStop = track.stop.bind(track)
          track.stop = () => {
            liveCameras.delete(track)
            baseStop()
          }
          liveCameras.add(track)
          tracks.push(track)

          return new Stream([track])
        },
      }),
    })

    call = await joinCall({ ...options, camera: true })
    expect(call.localStream?.getVideoTracks()[0]?.getSettings().deviceId).toBe('f1')
    await call.switchCamera()
    expect(call.localStream?.getVideoTracks()[0]?.getSettings().deviceId).toBe('b1')
  })
})
