/*
 * @raylay-io/client — joinCall
 * Подключение аудио/видеозвонка в пару строк — поверх собственного
 * TransportAdapter либо поверх сервера Raylay.
 *
 * Автоматически связывает Room, воспроизведение входящего звука (AudioSink),
 * детектор говорящего (AudioLevelMonitor) и, при работе с сервером Raylay,
 * жизненный цикл RaylayClient, WsAdapter и TURN-креденшелов.
 */

import { TypedEmitter } from './emitter.js'
import { RaylayClient } from './client.js'
import { WsAdapter, type TransportAdapter } from './transport-adapter.js'
import { Room, type RoomEventMap } from './room.js'
import type { MediaStatsSnapshot } from './media-stats.js'
import { createAudioSink, type AudioSink } from './audio-sink.js'
import { createAudioLevelMonitor, type AudioLevelMonitor } from './audio-level.js'
import {
  createRoomIceServerProvider,
  resolveIceServers,
  type IceServerProvider,
  type IceServerSource,
} from './ice-servers.js'
import type { SfuPeerInfo, SfuSessionState } from './sfu-session.js'

export interface JoinCallOptions {
  /**
   * Свой signalling-транспорт (если не используется сервер Raylay).
   * В этом режиме передаются также `roomId` и `peerId`.
   */
  transport?: TransportAdapter;
  /** ID комнаты (для режима со своим транспортом). */
  roomId?: string;
  /** ID текущего участника (для режима со своим транспортом). */
  peerId?: string;

  /** Токен комнаты Raylay (для режима с сервером Raylay). */
  token?: string;
  /**
   * Базовый URL сервера Raylay (`http://localhost:3801`, `https://...` или `ws://...`).
   * Из HTTP URL автоматически выводятся WS (`:3802` или `/ws`) и SFU (`:3803` или `/sfu`).
   */
  url?: string;
  /** Явный HTTP URL control plane (для получения TURN-креденшелов). */
  httpUrl?: string;
  /** Явный WebSocket URL сигналинга Raylay. */
  wsUrl?: string;
  /** Явный WebSocket URL SFU-сервера Raylay. */
  sfuUrl?: string;

  /** Включить микрофон сразу при входе (по умолч. true). */
  mic?: boolean;
  /** Включить камеру сразу при входе (по умолч. false). */
  camera?: boolean;
  /** Воспроизводить входящее аудио автоматически в браузере (по умолч. true). */
  playAudio?: boolean;
  /** Отслеживать активных говорящих (по умолч. true при наличии AudioContext). */
  detectSpeaking?: boolean;
  /** Режим медиа: auto | mesh | sfu (по умолч. auto). */
  mode?: 'auto' | 'mesh' | 'sfu';
  /**
   * Число участников mesh, включая себя (минимум 2, по умолчанию 3).
   * В auto с URL SFU это порог перехода, в чистом mesh — максимум.
   */
  meshThreshold?: number;
  /** ICE-серверы: статический массив, IceServerProvider или async-функция. */
  iceServers?: IceServerSource;
  /** Таймаут подключения и аутентификации RaylayClient в мс (по умолч. 10000). */
  connectTimeoutMs?: number;
  /** Запрашивать TURN-креденшелы у control plane при наличии `httpUrl` (по умолч. true). */
  fetchTurnCredentials?: boolean;
}

export interface CallSessionEventMap extends RoomEventMap {
  /** Участник начал или перестал говорить. */
  speaking: { peerId: string; speaking: boolean };
  /** Автовоспроизведение аудио заблокировано браузером — нужен вызов `resumeAudio()`. */
  'audio:blocked': { peerId: string; reason: string };
  /** Входящее аудио начало воспроизводиться. */
  'audio:playing': { peerId: string };
}

interface DerivedEndpoints {
  httpUrl?: string;
  wsUrl?: string;
  sfuUrl?: string;
}

/** Вывести HTTP, WS и SFU адреса из базового URL сервера Raylay. */
export function deriveRaylayEndpoints(options: {
  url?: string;
  httpUrl?: string;
  wsUrl?: string;
  sfuUrl?: string;
}): DerivedEndpoints {
  let httpUrl = options.httpUrl
  let wsUrl = options.wsUrl
  let sfuUrl = options.sfuUrl

  if (options.url) {
    const parsed = new URL(options.url)
    const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:'
    const wsProto = isSecure ? 'wss:' : 'ws:'
    const httpProto = isSecure ? 'https:' : 'http:'
    const cleanPath = parsed.pathname.replace(/\/$/, '')

    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      httpUrl ??= parsed.toString().replace(/\/$/, '')
      if (!wsUrl) {
        const ws = new URL(parsed.toString())
        ws.protocol = wsProto
        if (parsed.port === '3801') {
          ws.port = '3802'
          ws.pathname = ''
        } else if (cleanPath.endsWith('/api')) {
          ws.pathname = cleanPath.slice(0, -4) + '/ws'
        }
        wsUrl = ws.toString().replace(/\/$/, '')
      }
      if (!sfuUrl) {
        const sfu = new URL(parsed.toString())
        sfu.protocol = wsProto
        if (parsed.port === '3801') {
          sfu.port = '3803'
          sfu.pathname = ''
        } else if (cleanPath.endsWith('/api')) {
          sfu.pathname = cleanPath.slice(0, -4) + '/sfu'
        }
        sfuUrl = sfu.toString().replace(/\/$/, '')
      }
    } else if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      wsUrl ??= parsed.toString().replace(/\/$/, '')
      if (!httpUrl && parsed.port === '3802') {
        const http = new URL(parsed.toString())
        http.protocol = httpProto
        http.port = '3801'
        http.pathname = ''
        httpUrl = http.toString().replace(/\/$/, '')
      }
      if (!sfuUrl && parsed.port === '3802') {
        const sfu = new URL(parsed.toString())
        sfu.port = '3803'
        sfu.pathname = ''
        sfuUrl = sfu.toString().replace(/\/$/, '')
      }
    }
  }

  return { httpUrl, wsUrl, sfuUrl }
}

function canUseAudioSink(): boolean {
  return typeof document !== 'undefined' && typeof document.createElement === 'function'
}

function canUseAudioLevelMonitor(): boolean {
  const g = globalThis as { AudioContext?: unknown; webkitAudioContext?: unknown }

  return typeof g.AudioContext === 'function' || typeof g.webkitAudioContext === 'function'
}

/**
 * Активная сессия звонка с простым императивным API.
 * Создаётся через `await joinCall(...)`.
 */
export class CallSession extends TypedEmitter<CallSessionEventMap> {
  readonly room: Room
  readonly client: RaylayClient | null

  private readonly _sink: AudioSink | null
  private readonly _unbindSink: (() => void) | null
  private readonly _monitor: AudioLevelMonitor | null
  private readonly _iceProvider: IceServerProvider | null
  private readonly _peers = new Map<string, SfuPeerInfo>()
  private readonly _streams = new Map<string, MediaStream>()
  private readonly _speaking = new Set<string>()
  private _audioBlocked = false
  private _destroyed = false
  private readonly _unsubscribers: Array<() => void> = []

  constructor(deps: {
    room: Room;
    client: RaylayClient | null;
    sink: AudioSink | null;
    monitor: AudioLevelMonitor | null;
    iceProvider: IceServerProvider | null;
  }) {
    super()
    this.room = deps.room
    this.client = deps.client
    this._sink = deps.sink
    this._monitor = deps.monitor
    this._iceProvider = deps.iceProvider
    this._unbindSink = this._sink ? this._sink.bind(this.room) : null

    if (this._sink) {
      this._sink.on('blocked', (payload) => {
        this._audioBlocked = true
        this.emit('audio:blocked', payload)
      })
      this._sink.on('playing', (payload) => {
        this._audioBlocked = false
        this.emit('audio:playing', payload)
      })
    }

    if (this._monitor) {
      this._monitor.on('speaking', ({ peerId, speaking }) => {
        if (speaking) {
          this._speaking.add(peerId)
        } else {
          this._speaking.delete(peerId)
        }
        this.emit('speaking', { peerId, speaking })
      })
    }

    const forward = <K extends keyof RoomEventMap>(
      event: K,
      extra?: (payload: RoomEventMap[K]) => void,
    ): void => {
      const handler = (payload: RoomEventMap[K]): void => {
        extra?.(payload)
        this.emit(event, payload as CallSessionEventMap[K])
      }
      this.room.on(event, handler)
      this._unsubscribers.push(() => this.room.off(event, handler))
    }

    forward('peer.joined', (peer) => {
      this._peers.set(peer.peerId, peer)
    })
    forward('peer.left', ({ peerId }) => {
      this._peers.delete(peerId)
      this._streams.delete(peerId)
      this._speaking.delete(peerId)
      this._monitor?.remove(peerId)
    })
    forward('track', ({ peerId, streams }) => {
      const stream = streams[0]
      if (stream) {
        this._streams.set(peerId, stream)
        this._monitor?.add(peerId, stream)
      }
    })
    forward('peer.video')
    forward('peer.audio')
    forward('peer.connectionstate')
    forward('data')
    forward('statechange')
    forward('modechange')
    forward('reconfiguring')
    forward('error')
    forward('roomempty')
    forward('media:state')
    forward('devicechange')
  }

  get roomId(): string {
    return this.room.roomId
  }
  get peerId(): string {
    return this.room.peerId
  }
  get state(): SfuSessionState {
    return this.room.state
  }
  get localStream(): MediaStream | null {
    return this.room.localStream
  }
  get micEnabled(): boolean {
    return this.room.micEnabled
  }
  get cameraEnabled(): boolean {
    return this.room.cameraEnabled
  }
  get audioBlocked(): boolean {
    return this._audioBlocked
  }
  get peers(): SfuPeerInfo[] {
    return Array.from(this._peers.values())
  }
  get streams(): ReadonlyMap<string, MediaStream> {
    return this._streams
  }
  get speaking(): string[] {
    return Array.from(this._speaking)
  }

  enableMic(): Promise<void> {
    return this.room.enableMic()
  }
  disableMic(): void {
    this.room.disableMic()
  }
  toggleMic(): Promise<void> {
    return this.room.micEnabled ? Promise.resolve(this.room.disableMic()) : this.room.enableMic()
  }

  enableCamera(): Promise<void> {
    return this.room.enableCamera()
  }
  disableCamera(): void {
    this.room.disableCamera()
  }
  toggleCamera(): Promise<void> {
    return this.room.cameraEnabled ? Promise.resolve(this.room.disableCamera()) : this.room.enableCamera()
  }

  switchCamera(deviceId?: string): Promise<void> {
    return this.room.switchCamera(deviceId)
  }
  switchMic(deviceId?: string): Promise<void> {
    return this.room.switchMic(deviceId)
  }
  listDevices(): Promise<MediaDeviceInfo[]> {
    return this.room.listDevices()
  }
  sendData(data: unknown): void {
    this.room.sendData(data)
  }

  async resumeAudio(): Promise<void> {
    if (this._sink) {
      await this._sink.resume()
    }
  }

  /** Готовый срез телеметрии и качества звонка (битрейт, FPS, потери, jitter, quality). */
  getMediaStats(): Promise<MediaStatsSnapshot> {
    return this.room.getMediaStats()
  }

  /** Покинуть звонок и освободить все созданные ресурсы. */
  leave(): void {
    this.destroy()
  }

  /** Освободить комнату, медиапотоки, аудио-синк, монитор и собственный клиент. */
  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true

    for (const unsub of this._unsubscribers) {
      unsub()
    }

    this._unsubscribers.length = 0
    this._unbindSink?.()
    this._sink?.destroy()
    this._monitor?.destroy()
    this._iceProvider?.destroy()
    this.room.destroy()
    this.client?.disconnect()
    this._peers.clear()
    this._streams.clear()
    this._speaking.clear()
    this.removeAllListeners()
  }
}

function connectRaylayClient(
  wsUrl: string,
  token: string,
  timeoutMs: number,
): Promise<{ client: RaylayClient; roomId: string; peerId: string }> {
  return new Promise((resolve, reject) => {
    const client = new RaylayClient({ url: wsUrl, token })
    let settled = false

    const cleanup = (): void => {
      clearTimeout(timer)
      client.off('connected', onConnected)
      client.off('error', onError)
    }

    const fail = (err: Error): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      client.disconnect()
      reject(err)
    }

    const onConnected = (info: { roomId: string; peerId: string }): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve({ client, roomId: info.roomId, peerId: info.peerId })
    }

    const onError = (err: { reason: string }): void => {
      fail(new Error(err.reason || 'Raylay connection failed'))
    }

    const timer = setTimeout(() => {
      fail(new Error(`Raylay connection timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    client.on('connected', onConnected)
    client.on('error', onError)
    client.connect()
  })
}

/**
 * Подключиться к аудио/видеозвонку в пару строк.
 *
 * @example
 * ```ts
 * // С собственным WebSocket/бэкендом (без сервера Raylay):
 * const call = await joinCall({ roomId: 'standup', peerId: 'alice', transport, mic: true });
 *
 * // С сервером Raylay:
 * const call = await joinCall({ url: 'http://localhost:3801', token, mic: true, camera: true });
 * ```
 */
export async function joinCall(options: JoinCallOptions): Promise<CallSession> {
  const autoMic = options.mic ?? true
  const autoCamera = options.camera ?? false
  const playAudio = options.playAudio ?? canUseAudioSink()
  const detectSpeaking = options.detectSpeaking ?? canUseAudioLevelMonitor()

  let transport = options.transport
  let roomId = options.roomId
  let peerId = options.peerId
  let client: RaylayClient | null = null
  let sfuUrl = options.sfuUrl
  let iceSource: IceServerSource | undefined = options.iceServers
  let ownedIceProvider: IceServerProvider | null = null

  if (!transport) {
    if (!options.token) {
      throw new Error('joinCall requires either `transport` or `token`')
    }
    const endpoints = deriveRaylayEndpoints({
      url: options.url,
      httpUrl: options.httpUrl,
      wsUrl: options.wsUrl,
      sfuUrl: options.sfuUrl,
    })
    if (!endpoints.wsUrl) {
      throw new Error('joinCall requires `url` or `wsUrl` when connecting with a Raylay `token`')
    }
    sfuUrl = endpoints.sfuUrl

    // Если явный iceServers не задан, мягко запрашиваем TURN у control plane.
    if (!iceSource && endpoints.httpUrl && options.fetchTurnCredentials !== false) {
      const provider = createRoomIceServerProvider({
        httpUrl: endpoints.httpUrl,
        token: options.token,
      })
      ownedIceProvider = provider
      iceSource = async () => {
        try {
          return await provider.get()
        } catch {
          // Сервер может работать без настроенного TURN (например, в LAN/локально).
          return []
        }
      }
    }

    // После авторизации сервер сразу объявляет участника. Пока ожидаем ICE,
    // можем пропустить первое предложение WebRTC или сообщение о переходе на SFU.
    try {
      iceSource = await resolveIceServers(iceSource)
      const connected = await connectRaylayClient(
        endpoints.wsUrl,
        options.token,
        options.connectTimeoutMs ?? 10_000,
      )
      client = connected.client
      roomId = roomId ?? connected.roomId
      peerId = peerId ?? connected.peerId
      transport = new WsAdapter(client)
    } catch (error) {
      ownedIceProvider?.destroy()
      throw error
    }
  }

  const room = new Room({
    roomId,
    peerId,
    transport,
    url: sfuUrl,
    token: options.token,
    iceServers: iceSource,
    mode: options.mode ?? 'auto',
    meshThreshold: options.meshThreshold,
    autoMic,
    autoCamera,
    destroyTransportOnClose: Boolean(client),
  })

  const sink = playAudio ? createAudioSink() : null
  const monitor = detectSpeaking ? createAudioLevelMonitor() : null
  const session = new CallSession({
    room,
    client,
    sink,
    monitor,
    iceProvider: ownedIceProvider,
  })

  try {
    await room.join()

    return session
  } catch (error) {
    session.destroy()
    throw error
  }
}
