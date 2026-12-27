/*
 * @raylay-io/client — Room
 * Высокоуровневая абстракция медиа-комнаты.
 *
 * Google Meet / Zoom — как SDK: создал комнату, включил камеру, всё.
 * Разницы между 1-on-1 звонком и конференцией нет — и то и другое комната с медиа.
 * Не завязана на конкретный формат данных — сообщения generic.
 * Поддерживает mesh (P2P) и SFU (серверный) режимы.
 *
 * @example
 * ```ts
 * const room = new Room({ roomId: 'call-1', transport });
 * room.on('peer.joined', ({ peerId }) => grid.addPeer(peerId));
 * room.on('peer.video', ({ peerId, enabled }) => grid.toggleVideo(peerId, enabled));
 * await room.join();
 * room.enableCamera();
 * ```
 */

import { SfuSession } from './sfu-session.js'
import type {
  SfuSessionStartOptions,
  SfuTrackEvent,
  SfuPeerInfo,
  SfuSessionState,
  SfuSessionDebugInfo,
} from './sfu-session.js'
import type { TransportAdapter } from './transport-adapter.js'
import { MediaDeviceError, isMediaCaptureSupported, normalizeMediaError } from './media-errors.js'
import { resolveIceServers, type IceServerSource } from './ice-servers.js'

// ─── Room Options ────────────────────────────────────────────────────────────

export interface RoomOptions {
  /** ID комнаты */
  roomId?: string;
  /** ID текущего участника */
  peerId?: string;
  /**
   * Transport для mesh-режима (signalling). Room его не создаёт —
   * вызывающая сторона передаёт готовый транспорт.
   * Внедрённым транспортом владеет вызывающая сторона: Room не разрушает
   * его при destroy(), пока явно не передан destroyTransportOnClose: true.
   */
  transport?: TransportAdapter;
  /** URL SFU-сервера (SFU-режим) */
  url?: string;
  /** Токен для SFU-сервера */
  token?: string;
  /** ICE-серверы: статический массив, IceServerProvider или async-функция */
  iceServers?: IceServerSource;
  /** Режим: auto | mesh | sfu */
  mode?: 'auto' | 'mesh' | 'sfu';
  /**
   * Число участников mesh, включая себя (минимум 2, по умолчанию 3).
   * С URL SFU переход начинается при достижении порога, без него это максимум.
   */
  meshThreshold?: number;
  /** Включить камеру при join (по умолч. false) */
  autoCamera?: boolean;
  /** Включить микрофон при join (по умолч. false) */
  autoMic?: boolean;
  /**
   * Разрушать signalling-транспорт вместе с комнатой.
   * По умолчанию false: внедрённый транспорт принадлежит тому, кто его передал.
   * true разрешает Room освободить переданный транспорт в destroy().
   * Room транспорт не создаёт — для mesh используется внедрённый transport.
   */
  destroyTransportOnClose?: boolean;
}

// ─── Room Events ─────────────────────────────────────────────────────────────

export interface RoomEventMap {
  'peer.joined': SfuPeerInfo;
  'peer.left': { peerId: string };
  'peer.video': { peerId: string; enabled: boolean };
  'peer.audio': { peerId: string; enabled: boolean };
  'peer.connectionstate': { peerId: string; state: RTCPeerConnectionState };
  'track': SfuTrackEvent;
  /** Входящие данные (generic, формат определяет приложение) */
  'data': { from: string; data: unknown };
  'statechange': { from: SfuSessionState; to: SfuSessionState };
  /** Смена media-режима mesh → sfu при росте комнаты. */
  'modechange': { from: 'mesh' | 'sfu'; to: 'mesh' | 'sfu' };
  'error': { reason: string };
  /** Комната опустела */
  'roomempty': void;
  'media:state': { camera: boolean; mic: boolean };
}

// ─── Room ────────────────────────────────────────────────────────────────────

export class Room {
  private _session: SfuSession | null = null
  private _opts: {
    roomId: string;
    peerId: string;
    transport: TransportAdapter | undefined;
    url: string;
    token: string;
    iceServers: IceServerSource | undefined;
    mode: 'auto' | 'mesh' | 'sfu';
    meshThreshold: number | undefined;
    autoCamera: boolean;
    autoMic: boolean;
    destroyTransportOnClose: boolean;
  }
  private _joined = false
  private _destroyed = false
  // Разрушать ли транспорт при destroy(): внедрённый транспорт принадлежит
  // вызывающей стороне — освобождаем только при destroyTransportOnClose;
  // без внедрённого транспорта освобождать нечего.
  private _ownsTransport = false
  // Номер поколения входа: растёт на каждом join() и при leave()/destroy().
  // Позволяет отменять устаревшие попытки, завершившиеся после выхода.
  private _joinGeneration = 0
  // Текущая попытка входа — схлопывает параллельные вызовы join().
  private _joining: Promise<void> | null = null

  private _cameraEnabled = false
  private _micEnabled = false
  private _localStream: MediaStream | null = null

  private _handlers = new Map<string, Set<(...args: unknown[]) => void>>()

  constructor(options: RoomOptions) {
    this._opts = {
      roomId: options.roomId ?? `room_${Date.now()}`,
      peerId: options.peerId ?? `peer_${Date.now()}`,
      transport: options.transport,
      url: options.url ?? '',
      token: options.token ?? '',
      iceServers: options.iceServers,
      mode: options.mode ?? ('auto' as const),
      meshThreshold: options.meshThreshold,
      autoCamera: options.autoCamera ?? false,
      autoMic: options.autoMic ?? false,
      destroyTransportOnClose: options.destroyTransportOnClose ?? false,
    } as typeof this._opts

    // Владелец транспорта — тот, кто его создал: внедрённый извне транспорт
    // не освобождаем, пока вызывающая сторона не разрешила это явно.
    this._ownsTransport = !options.transport || options.destroyTransportOnClose === true
  }

  // ── Getters ─────────────────────────────────────────────────────────────

  get state(): SfuSessionState {
    return this._session?.state ?? 'idle'
  }

  get peerId(): string {
    return this._opts.peerId
  }

  get roomId(): string {
    return this._opts.roomId
  }

  get cameraEnabled(): boolean {
    return this._cameraEnabled
  }

  get micEnabled(): boolean {
    return this._micEnabled
  }

  get session(): SfuSession | null {
    return this._session
  }

  get localStream(): MediaStream | null {
    return this._localStream
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Присоединиться к комнате.
   * Если autoMic или autoCamera — запускает медиа автоматически.
   * Параллельные вызовы схлопываются в одну попытку входа.
   */
  async join(): Promise<void> {
    if (this._destroyed) {
      throw new Error('Room destroyed')
    }
    if (this._joined) {
      return
    }
    if (this._joining) {
      return this._joining
    }

    const generation = ++this._joinGeneration
    const attempt = this._join(generation)
    this._joining = attempt

    try {
      await attempt
    } finally {
      // Сбрасываем флаг только для своей попытки: leave()/destroy() могли
      // уже сбросить его и запустить новую.
      if (this._joining === attempt) {
        this._joining = null
      }
    }
  }

  /**
   * Одна попытка входа: создаёт сессию и, при необходимости, авто-медиа.
   * Отделена от join(), чтобы отменять устаревшие попытки по поколению.
   *
   * @param generation номер поколения на момент старта попытки
   */
  private async _join(generation: number): Promise<void> {
    // Не оставляем сессию, пережившую предыдущий leave().
    if (this._session) {
      this._session.destroy()
      this._session = null
    }
    this._stopLocalMedia()

    let resolvedIceServers: RTCIceServer[]
    if (!this._opts.iceServers || Array.isArray(this._opts.iceServers)) {
      resolvedIceServers = this._opts.iceServers ?? []
    } else {
      resolvedIceServers = await resolveIceServers(this._opts.iceServers)
      if (!this._isJoinCurrent(generation)) {
        return
      }
    }

    const sfuOptions: SfuSessionStartOptions = {
      roomId: this._opts.roomId,
      peerId: this._opts.peerId,
      transport: this._opts.transport,
      iceServers: resolvedIceServers,
      mode: this._opts.mode,
      meshThreshold: this._opts.meshThreshold,
    }

    if (this._opts.url) {
      sfuOptions.url = this._opts.url
      sfuOptions.token = this._opts.token
    }

    const session = await SfuSession.start(sfuOptions)

    // За время старта комнату могли покинуть/уничтожить или начать новый вход.
    if (!this._isJoinCurrent(generation)) {
      session.destroy()

      return
    }

    this._session = session
    this._setupEventForwarding(session)
    if (!this._isJoinCurrent(generation)) {
      return
    }

    // Автоматически включаем медиа. _joined поднимаем только после успеха,
    // чтобы ошибка getUserMedia не превратила повторный join() в тихий no-op.
    if (this._opts.autoCamera || this._opts.autoMic) {
      try {
        await this._startLocalMedia(this._opts.autoCamera, this._opts.autoMic, generation)
      } catch (error) {
        session.destroy()
        if (this._session === session) {
          this._session = null
        }
        // Уборку медиа делаем только для актуальной попытки: устаревшая
        // ошибка не должна гасить треки, которые уже подняла новая попытка.
        if (this._isJoinCurrent(generation)) {
          this._stopLocalMedia()
        }
        throw error
      }

      // Комнату могли покинуть/уничтожить во время захвата устройств.
      if (!this._isJoinCurrent(generation)) {
        session.destroy()
        if (this._session === session) {
          this._session = null
          this._stopLocalMedia()
        }

        return
      }
    }

    this._joined = true
  }

  /**
   * Актуальна ли попытка входа: комнату не покинули/уничтожили и не начали
   * новую попытку.
   *
   * @param generation номер поколения проверяемой попытки
   * @returns true, если попытку ещё можно завершать
   */
  private _isJoinCurrent(generation: number): boolean {
    return !this._destroyed && generation === this._joinGeneration
  }

  /**
   * Покинуть комнату: закрыть сессию (WS/транспорт/PC) и освободить локальные треки.
   * Транспорт не освобождается — комната может войти повторно.
   */
  leave(): void {
    if (this._destroyed) {
      return
    }
    this._joinGeneration += 1
    this._joining = null
    this._joined = false
    this._session?.destroy()
    this._session = null
    this._stopLocalMedia()
  }

  /**
   * Полностью уничтожить комнату.
   * Освобождает signalling-транспорт только если Room владеет им: транспорт
   * не был внедрён извне либо явно включён destroyTransportOnClose.
   */
  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true
    this._joinGeneration += 1
    this._joining = null
    this._joined = false

    this._stopLocalMedia()
    this._session?.destroy()
    this._session = null
    this._handlers.clear()

    if (this._ownsTransport) {
      this._opts.transport?.destroy?.()
    }
  }

  // ── Media: camera ───────────────────────────────────────────────────────

  /**
   * Включить камеру и опубликовать видео-трек.
   */
  async enableCamera(): Promise<void> {
    if (this._cameraEnabled) {
      return
    }

    const existingTrack = this._localStream?.getVideoTracks()[0]
    if (existingTrack) {
      existingTrack.enabled = true
      this._cameraEnabled = true
      this._emit('media:state', { camera: true, mic: this._micEnabled })

      return
    }

    // Получаем доступ к камере; флаг поднимаем только после успеха и проверки жизненного цикла.
    const gen = this._joinGeneration
    const stream = await this._ensureLocalStream({ video: true })
    if (this._destroyed || gen !== this._joinGeneration) {
      return
    }
    this._cameraEnabled = true
    const videoTrack = stream.getVideoTracks()[0]
    if (videoTrack) {
      this._session?.publish(videoTrack)
    }

    this._emit('media:state', { camera: true, mic: this._micEnabled })
  }

  /**
   * Выключить камеру (останавливает трек, но не отписывает).
   */
  disableCamera(): void {
    if (!this._cameraEnabled) {
      return
    }
    this._cameraEnabled = false

    if (this._localStream) {
      for (const track of this._localStream.getVideoTracks()) {
        track.enabled = false
      }
    }

    this._emit('media:state', { camera: false, mic: this._micEnabled })
  }

  /**
   * Переключить камеру.
   */
  toggleCamera(): void {
    if (this._cameraEnabled) {
      this.disableCamera()
    } else {
      this.enableCamera().catch(() => {})
    }
  }

  // ── Media: mic ──────────────────────────────────────────────────────────

  /**
   * Включить микрофон и опубликовать аудио-трек.
   */
  async enableMic(): Promise<void> {
    if (this._micEnabled) {
      return
    }

    const existingTrack = this._localStream?.getAudioTracks()[0]
    if (existingTrack) {
      existingTrack.enabled = true
      this._micEnabled = true
      this._emit('media:state', { camera: this._cameraEnabled, mic: true })

      return
    }

    const gen = this._joinGeneration
    const stream = await this._ensureLocalStream({ audio: true })
    if (this._destroyed || gen !== this._joinGeneration) {
      return
    }
    this._micEnabled = true
    const audioTrack = stream.getAudioTracks()[0]
    if (audioTrack) {
      this._session?.publish(audioTrack)
    }

    this._emit('media:state', { camera: this._cameraEnabled, mic: true })
  }

  /**
   * Выключить микрофон.
   */
  disableMic(): void {
    if (!this._micEnabled) {
      return
    }
    this._micEnabled = false

    if (this._localStream) {
      for (const track of this._localStream.getAudioTracks()) {
        track.enabled = false
      }
    }

    this._emit('media:state', { camera: this._cameraEnabled, mic: false })
  }

  /**
   * Переключить микрофон.
   */
  toggleMic(): void {
    if (this._micEnabled) {
      this.disableMic()
    } else {
      this.enableMic().catch(() => {})
    }
  }

  // ── Media: devices ──────────────────────────────────────────────────────

  /**
   * Переключить камеру на другое устройство (если доступно).
   */
  async switchCamera(): Promise<void> {
    const devices = await navigator.mediaDevices.enumerateDevices()
    const videoDevices = devices.filter((d) => d.kind === 'videoinput')
    if (videoDevices.length < 2) {
      return
    }

    // Выбираем следующую камеру
    const currentLabel = this._localStream?.getVideoTracks()[0]?.label
    const currentIdx = videoDevices.findIndex((d) => d.label === currentLabel)
    const next = videoDevices[(currentIdx + 1) % videoDevices.length]

    // Захват может быть отклонён: рабочая камера остаётся до получения замены.
    const generation = this._joinGeneration
    const newStream = await this._getUserMedia({
      video: { deviceId: { exact: next.deviceId } },
    })
    if (this._destroyed || generation !== this._joinGeneration) {
      for (const track of newStream.getTracks()) {
        track.stop()
      }

      return
    }
    const newTrack = newStream.getVideoTracks()[0]
    if (!newTrack) {
      return
    }
    // Переключение устройства не меняет mute, в том числе при выключении во время запроса.
    newTrack.enabled = this._cameraEnabled
    const oldTracks = this._localStream?.getVideoTracks() ?? []

    try {
      if (oldTracks[0] && this._session) {
        await this._session.replaceTrack(oldTracks[0], newTrack)
      } else {
        this._session?.publish(newTrack)
      }
    } catch (error) {
      for (const track of newStream.getTracks()) {
        track.stop()
      }

      throw error
    }

    if (this._destroyed || generation !== this._joinGeneration) {
      for (const track of newStream.getTracks()) {
        track.stop()
      }

      return
    }
    // Mute мог измениться, пока SFU ждал предыдущий publisher answer.
    newTrack.enabled = this._cameraEnabled
    if (this._localStream) {
      for (const track of oldTracks) {
        if (track !== oldTracks[0]) {
          this._session?.unpublish(track)
        }
        this._localStream.removeTrack(track)
        track.stop()
      }

      this._localStream.addTrack(newTrack)
    } else {
      this._localStream = newStream
    }
  }

  /**
   * Получить список доступных устройств.
   */
  async listDevices(): Promise<MediaDeviceInfo[]> {
    return navigator.mediaDevices.enumerateDevices()
  }

  // ── Data ─────────────────────────────────────────────────────────────────

  /**
   * Отправить произвольные данные всем участникам комнаты.
   */
  sendData(data: unknown): void {
    this._session?.sendData(data)
  }

  // ── Presence ─────────────────────────────────────────────────────────────

  /**
   * Получить список peerId текущих участников.
   */
  getPeers(): string[] {
    return this._session?.getPeers() ?? []
  }

  /**
   * Получить статистику mesh-соединений или null, если stats недоступны.
   */
  getStats(peerId?: string): Promise<unknown> {
    return this._session?.getStats(peerId) ?? Promise.resolve(null)
  }

  /**
   * Отладочная сводка peer/media состояния.
   */
  getDebugInfo(): SfuSessionDebugInfo | null {
    return this._session?.getDebugInfo() ?? null
  }

  // ── Events ───────────────────────────────────────────────────────────────

  on<K extends keyof RoomEventMap>(
    event: K,
    handler: (data: RoomEventMap[K]) => void,
  ): void {
    if (!this._handlers.has(event as string)) {
      this._handlers.set(event as string, new Set())
    }
    this._handlers.get(event as string)!.add(handler as (...args: unknown[]) => void)
  }

  off<K extends keyof RoomEventMap>(
    event: K,
    handler: (data: RoomEventMap[K]) => void,
  ): void {
    this._handlers.get(event as string)?.delete(handler as (...args: unknown[]) => void)
  }

  // ── Private ─────────────────────────────────────────────────────────────

  private _emit<K extends keyof RoomEventMap>(event: K, data: RoomEventMap[K]): void {
    const handlers = this._handlers.get(event as string)
    if (!handlers) {
      return
    }

    for (const fn of handlers) {
      try {
        fn(data)
      } catch { /* ignore handler errors */ }
    }
  }

  /** Захват устройств с приведением ошибки к MediaDeviceError. */
  private async _getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    if (!isMediaCaptureSupported()) {
      const insecure = typeof globalThis.isSecureContext === 'boolean' && !globalThis.isSecureContext
      throw new MediaDeviceError(
        'unsupported',
        insecure
          ? 'Camera and microphone require HTTPS (or localhost). Open this room over HTTPS to publish audio/video.'
          : 'Media capture is not supported in this browser environment.',
      )
    }

    try {
      return await navigator.mediaDevices.getUserMedia(constraints)
    } catch (error) {
      throw normalizeMediaError(error)
    }
  }

  /**
   * Захватить авто-медиа для входа.
   *
   * @param video включать ли видео
   * @param audio включать ли аудио
   * @param generation поколение попытки входа для проверки актуальности
   */
  private async _startLocalMedia(video: boolean, audio: boolean, generation: number): Promise<void> {
    const constraints: MediaStreamConstraints = {}
    if (video) {
      constraints.video = true
    }
    if (audio) {
      constraints.audio = true
    }

    const stream = await this._getUserMedia(constraints)

    // За время захвата устройств комнату могли покинуть/уничтожить — тогда
    // не публикуем и сразу гасим полученные треки.
    if (!this._isJoinCurrent(generation)) {
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch { /* ignore */ }
      }

      return
    }

    this._localStream = stream
    this._cameraEnabled = stream.getVideoTracks().some((track) => track.enabled)
    this._micEnabled = stream.getAudioTracks().some((track) => track.enabled)
    this._session?.publish(stream)
    this._emit('media:state', { camera: this._cameraEnabled, mic: this._micEnabled })
  }

  private async _ensureLocalStream(constraints: MediaStreamConstraints): Promise<MediaStream> {
    const gen = this._joinGeneration
    if (this._localStream) {
      const needsVideo = Boolean(constraints.video) && this._localStream.getVideoTracks().length === 0
      const needsAudio = Boolean(constraints.audio) && this._localStream.getAudioTracks().length === 0
      if (!needsVideo && !needsAudio) {
        return this._localStream
      }

      const extraConstraints: MediaStreamConstraints = {}
      if (needsVideo) {
        extraConstraints.video = constraints.video
      }
      if (needsAudio) {
        extraConstraints.audio = constraints.audio
      }
      const extraStream = await this._getUserMedia(extraConstraints)

      if (this._destroyed || gen !== this._joinGeneration) {
        for (const track of extraStream.getTracks()) {
          track.stop()
        }

        return extraStream
      }
      if (!this._localStream) {
        this._localStream = extraStream

        return extraStream
      }

      for (const track of extraStream.getTracks()) {
        if (track.kind === 'video' && !this._localStream.getVideoTracks().some((existing) => existing.id === track.id)) {
          this._localStream.addTrack(track)
        }
        if (track.kind === 'audio' && !this._localStream.getAudioTracks().some((existing) => existing.id === track.id)) {
          this._localStream.addTrack(track)
        }
      }

      return this._localStream
    }

    const stream = await this._getUserMedia(constraints)
    if (this._destroyed || gen !== this._joinGeneration) {
      for (const track of stream.getTracks()) {
        track.stop()
      }

      return stream
    }
    this._localStream = stream

    return stream
  }

  private _stopLocalMedia(): void {
    if (this._localStream) {
      for (const track of this._localStream.getTracks()) {
        track.stop()
      }

      this._localStream = null
    }
    this._cameraEnabled = false
    this._micEnabled = false
  }

  private _setupEventForwarding(session: SfuSession): void {
    session.on('peerjoined', (data) => this._emit('peer.joined', data))
    session.on('peerleft', (data) => this._emit('peer.left', data))
    session.on('video', (data) => this._emit('peer.video', data))
    session.on('audio', (data) => this._emit('peer.audio', data))
    session.on('peerconnectionstatechange', (data) => this._emit('peer.connectionstate', data))
    session.on('track', (data) => this._emit('track', data))
    session.on('message', (data) => this._emit('data', data))
    session.on('statechange', (data) => this._emit('statechange', data))
    session.on('modechange', (data) => this._emit('modechange', data))
    session.on('error', (data) => this._emit('error', data))
    session.on('roomempty', () => this._emit('roomempty', undefined as never))

    // WsAdapter и SFU могут вернуть начальный состав до завершения start().
    for (const peerId of session.getPeers()) {
      if (this._session !== session) {
        break
      }
      this._emit('peer.joined', { peerId, streams: [], metadata: session.getPeerMetadata(peerId) })
    }
  }
}
