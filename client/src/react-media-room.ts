/*
 * @raylay-io/client — React-биндинги медиа-комнаты и вызовов
 * Тонкая обёртка над Room, RoomStore, AudioSink, AudioLevelMonitor и
 * CallController: вся логика живёт в них, здесь только жизненный цикл React.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Room } from './room.js'
import type { RoomOptions } from './room.js'
import { createRoomStore } from './room-store.js'
import type { RoomSnapshot } from './room-store.js'
import { createAudioSink } from './audio-sink.js'
import type { AudioSink } from './audio-sink.js'
import { createAudioLevelMonitor } from './audio-level.js'
import { CallController } from './call-controller.js'
import type { CallControllerOptions, CallInfo, CallState, CallEndReason } from './call-controller.js'
import { MediaDeviceError, normalizeMediaError } from './media-errors.js'

export interface UseMediaRoomOptions extends RoomOptions {
  /** Включить комнату (по умолч. true). При false соединение не создаётся / закрывается. */
  enabled?: boolean;
  /** Присоединиться сразу при монтировании (по умолч. true). */
  autoJoin?: boolean;
  /** Воспроизводить входящий звук автоматически (по умолч. true). */
  playAudio?: boolean;
  /** Считать, кто говорит (по умолч. true). */
  detectSpeaking?: boolean;
}

export interface UseMediaRoomResult extends RoomSnapshot {
  room: Room | null;
  /** Локальный медиапоток (микрофон/камера) для отображения своего превью. */
  localStream: MediaStream | null;
  /** Кто из участников говорит прямо сейчас. */
  speaking: string[];
  /** Браузер заблокировал автовоспроизведение — нужен жест пользователя. */
  audioBlocked: boolean;
  /** Ошибка доступа к устройствам, если была. */
  deviceError: MediaDeviceError | null;
  join(): Promise<void>;
  leave(): void;
  enableMic(): Promise<void>;
  disableMic(): void;
  toggleMic(): void;
  enableCamera(): Promise<void>;
  disableCamera(): void;
  toggleCamera(): void;
  switchCamera(deviceId?: string): Promise<void>;
  switchMic(deviceId?: string): Promise<void>;
  listDevices(): Promise<MediaDeviceInfo[]>;
  sendData(data: unknown): void;
  /** Повторить воспроизведение после клика пользователя. */
  resumeAudio(): Promise<void>;
}

const EMPTY_SNAPSHOT: RoomSnapshot = {
  state: 'idle',
  peers: [],
  streams: {},
  mutedPeers: [],
  micEnabled: false,
  cameraEnabled: false,
  error: null,
}

/**
 * Подключить медиа-комнату к React-компоненту.
 *
 * @example
 * ```tsx
 * const call = useMediaRoom({ roomId, peerId, transport, iceServers });
 * <button onClick={call.toggleMic}>{call.micEnabled ? 'Выключить' : 'Включить'}</button>
 * ```
 */
export function useMediaRoom(options: UseMediaRoomOptions): UseMediaRoomResult {
  const {
    enabled = true,
    autoJoin = true,
    playAudio = true,
    detectSpeaking = true,
    ...roomOptions
  } = options

  const [room, setRoom] = useState<Room | null>(null)
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [speaking, setSpeaking] = useState<string[]>([])
  const [audioBlocked, setAudioBlocked] = useState(false)
  const [deviceError, setDeviceError] = useState<MediaDeviceError | null>(null)
  const sinkRef = useRef<AudioSink | null>(null)

  // Опции комнаты читаются при создании: смена roomId/peerId/enabled
  // пересоздаёт комнату, а смена ссылок на массивы/колбэки — нет.
  const optionsRef = useRef(roomOptions)
  optionsRef.current = roomOptions

  useEffect(() => {
    if (!enabled) {
      setRoom(null)
      setLocalStream(null)
      setSpeaking([])
      setAudioBlocked(false)

      return
    }

    const instance = new Room(optionsRef.current)
    setRoom(instance)

    const sink = playAudio ? createAudioSink() : null
    sinkRef.current = sink
    const unbindSink = sink?.bind(instance)
    sink?.on('blocked', () => setAudioBlocked(true))
    sink?.on('playing', () => setAudioBlocked(false))

    const monitor = detectSpeaking ? createAudioLevelMonitor() : null
    const onSpeaking = ({ peerId, speaking: isSpeaking }: { peerId: string; speaking: boolean }): void => {
      setSpeaking((current) => {
        if (!isSpeaking) {
          return current.filter((id) => id !== peerId)
        }

        return current.includes(peerId) ? current : [...current, peerId]
      })
    }
    monitor?.on('speaking', onSpeaking)

    const onTrack = ({ peerId, streams }: { peerId: string; streams: readonly MediaStream[] }): void => {
      if (streams[0]) {
        monitor?.add(peerId, streams[0])
      }
    }
    const onLeft = ({ peerId }: { peerId: string }): void => {
      monitor?.remove(peerId)
      setSpeaking((current) => current.filter((id) => id !== peerId))
    }
    const onMediaState = (): void => {
      setLocalStream(instance.localStream)
    }
    instance.on('track', onTrack)
    instance.on('peer.left', onLeft)
    instance.on('media:state', onMediaState)

    if (autoJoin) {
      instance.join().catch((error: unknown) => setDeviceError(normalizeMediaError(error)))
    }

    return () => {
      instance.off('track', onTrack)
      instance.off('peer.left', onLeft)
      instance.off('media:state', onMediaState)
      unbindSink?.()
      sink?.destroy()
      monitor?.destroy()
      instance.destroy()
      sinkRef.current = null
      setRoom(null)
      setLocalStream(null)
      setSpeaking([])
    }
  }, [enabled, autoJoin, playAudio, detectSpeaking, roomOptions.roomId, roomOptions.peerId])

  const store = useMemo(() => (room ? createRoomStore(room) : null), [room])
  useEffect(() => () => store?.destroy(), [store])

  const snapshot = useSyncExternalStore(
    useCallback((listener: () => void) => store?.subscribe(listener) ?? (() => {}), [store]),
    useCallback(() => store?.getSnapshot() ?? EMPTY_SNAPSHOT, [store]),
    useCallback(() => store?.getSnapshot() ?? EMPTY_SNAPSHOT, [store]),
  )

  const guard = useCallback(async (action: () => Promise<void>) => {
    try {
      setDeviceError(null)
      await action()
    } catch (error) {
      setDeviceError(normalizeMediaError(error))
    }
  }, [])

  return {
    ...snapshot,
    room,
    localStream,
    speaking,
    audioBlocked,
    deviceError,
    join: useCallback(() => guard(async () => {
      await room?.join()
    }), [room, guard]),
    leave: useCallback(() => room?.leave(), [room]),
    enableMic: useCallback(() => guard(async () => {
      await room?.enableMic()
    }), [room, guard]),
    disableMic: useCallback(() => room?.disableMic(), [room]),
    toggleMic: useCallback(() => {
      if (snapshot.micEnabled) {
        room?.disableMic()
      } else {
        void guard(async () => {
          await room?.enableMic()
        })
      }
    }, [room, snapshot.micEnabled, guard]),
    enableCamera: useCallback(() => guard(async () => {
      await room?.enableCamera()
    }), [room, guard]),
    disableCamera: useCallback(() => room?.disableCamera(), [room]),
    toggleCamera: useCallback(() => {
      if (snapshot.cameraEnabled) {
        room?.disableCamera()
      } else {
        void guard(async () => {
          await room?.enableCamera()
        })
      }
    }, [room, snapshot.cameraEnabled, guard]),
    switchCamera: useCallback((deviceId?: string) => guard(async () => {
      await room?.switchCamera(deviceId)
    }), [room, guard]),
    switchMic: useCallback((deviceId?: string) => guard(async () => {
      await room?.switchMic(deviceId)
    }), [room, guard]),
    listDevices: useCallback(async () => {
      let devices: MediaDeviceInfo[] = []
      await guard(async () => {
        devices = await room?.listDevices() ?? []
      })

      return devices
    }, [room, guard]),
    sendData: useCallback((data: unknown) => room?.sendData(data), [room]),
    resumeAudio: useCallback(async () => {
      await sinkRef.current?.resume()
    }, []),
  }
}

// ─── useCall ────────────────────────────────────────────────────────────────

export interface UseCallResult {
  state: CallState;
  /** Текущий вызов или null. */
  current: CallInfo | null;
  /** Причина завершения последнего вызова. */
  lastEndReason: CallEndReason | null;
  call(peerId: string, metadata?: unknown): void;
  accept(): void;
  decline(): void;
  hangup(): void;
  controller: CallController | null;
}

/**
 * Жизненный цикл вызова в React: звонок, входящий, приём, отбой.
 *
 * @example
 * ```tsx
 * const call = useCall({ selfId, transport });
 * if (call.state === 'incoming') return <IncomingCall onAccept={call.accept} onDecline={call.decline} />;
 * ```
 */
export function useCall(options: CallControllerOptions): UseCallResult {
  const [controller, setController] = useState<CallController | null>(null)
  const [state, setState] = useState<CallState>('idle')
  const [current, setCurrent] = useState<CallInfo | null>(null)
  const [lastEndReason, setLastEndReason] = useState<CallEndReason | null>(null)

  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    const instance = new CallController(optionsRef.current)
    setController(instance)

    instance.on('statechange', ({ to }) => {
      setState(to)
      setCurrent(instance.currentCall)
    })
    instance.on('incoming', () => setCurrent(instance.currentCall))
    instance.on('ended', ({ reason }) => setLastEndReason(reason))

    return () => {
      instance.destroy()
      setController(null)
      setState('idle')
      setCurrent(null)
    }
  }, [])

  return {
    state,
    current,
    lastEndReason,
    controller,
    call: useCallback((peerId: string, metadata?: unknown) => controller?.call(peerId, metadata), [controller]),
    accept: useCallback(() => controller?.accept(), [controller]),
    decline: useCallback(() => controller?.decline(), [controller]),
    hangup: useCallback(() => controller?.hangup(), [controller]),
  }
}
