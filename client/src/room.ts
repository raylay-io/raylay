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
  ReconfiguringEvent,
} from './sfu-session.js'
import type { TransportAdapter } from './transport-adapter.js'
import { MediaDeviceError, isMediaCaptureSupported, normalizeMediaError } from './media-errors.js'
import { MediaStatsCollector, type MediaStatsSnapshot } from './media-stats.js'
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
   * В auto с URL SFU это порог перехода, в чистом mesh — максимум.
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

type InputKind = 'audio' | 'video'

export interface RoomEventMap {
  /** Изменился список устройств браузера. Обновите его через listDevices(). */
  'devicechange': void;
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
  /** Перестройка медиа-маршрута (эскалация mesh → SFU или переподключение). */
  'reconfiguring': ReconfiguringEvent;
  'error': { reason: string };
  /** Комната опустела */
  'roomempty': void;
  'media:state': { camera: boolean; mic: boolean };
}

// ─── Room ────────────────────────────────────────────────────────────────────

export class Room {
  private _session: SfuSession | null = null
  private _statsCollector = new MediaStatsCollector()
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
  private _captures = new Map<InputKind, Promise<void>>()
  private _switching = new Map<InputKind, { deviceId?: string; done: Promise<void> }>()
  private _devices?: MediaDevices
  private readonly _onDeviceChange = () => this._emit('devicechange', undefined)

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
        await this._capture({ video: this._opts.autoCamera, audio: this._opts.autoMic })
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
    if (typeof navigator !== 'undefined') {
      this._devices = navigator.mediaDevices
      this._devices?.addEventListener?.('devicechange', this._onDeviceChange)
    }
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
    this._statsCollector.reset()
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
    this._statsCollector.reset()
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
  enableCamera(): Promise<void> {
    return this._enable('video')
  }

  /**
   * Выключить камеру, сохранив трек для повторного включения.
   */
  disableCamera(): void {
    this._captures.delete('video')
    if (!this._cameraEnabled) {
      return
    }
    if (this._localStream) {
      for (const track of this._localStream.getVideoTracks()) {
        track.enabled = false
      }
    }

    this._syncMediaState()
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
  enableMic(): Promise<void> {
    return this._enable('audio')
  }

  /**
   * Выключить микрофон.
   */
  disableMic(): void {
    this._captures.delete('audio')
    if (!this._micEnabled) {
      return
    }
    if (this._localStream) {
      for (const track of this._localStream.getAudioTracks()) {
        track.enabled = false
      }
    }

    this._syncMediaState()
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

  /** Выбрать камеру по deviceId или перейти к следующей, сохранив mute. */
  switchCamera(deviceId?: string): Promise<void> {
    return this._switchInput('video', deviceId)
  }

  /** Выбрать микрофон по deviceId или перейти к следующему, сохранив mute. */
  switchMic(deviceId?: string): Promise<void> {
    return this._switchInput('audio', deviceId)
  }

  private async _switchInput(kind: InputKind, deviceId?: string): Promise<void> {
    if (this._destroyed) {
      return
    }
    if (deviceId !== undefined && !deviceId) {
      throw new MediaDeviceError('invalid_constraints')
    }
    const previous = this._switching.get(kind)
    if (previous && previous.deviceId === deviceId) {
      return previous.done
    }

    // Повторный клик объединяем, разные явные запросы выполняем по порядку.
    // Аудио и видео не блокируют друг друга.
    const generation = this._joinGeneration
    const ready = previous ? previous.done.catch(() => {}) : this._captures.get(kind)
    const done = Promise.resolve(ready).then(() => this._replaceInput(kind, deviceId, generation))
    this._switching.set(kind, { deviceId, done })

    try {
      await done
    } finally {
      if (this._switching.get(kind)?.done === done) {
        this._switching.delete(kind)
      }
    }
  }

  private _inferCameraFacing(label?: string, facingMode?: string): 'user' | 'environment' | null {
    if (facingMode === 'user' || facingMode === 'environment') {
      return facingMode
    }
    if (!label) {
      return null
    }
    const lower = label.toLowerCase()
    if (/\b(front|user|facetime|selfie)\b/.test(lower)) {
      return 'user'
    }
    if (/\b(back|rear|environment)\b/.test(lower)) {
      return 'environment'
    }

    return null
  }

  private _isSingleCameraDevice(current?: MediaStreamTrack): boolean {
    const facing = current?.getSettings?.().facingMode
    if (facing === 'user' || facing === 'environment') {
      return true
    }
    if (typeof navigator !== 'undefined' && /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')) {
      return true
    }

    return false
  }

  private async _captureAfterRelease(
    constraints: MediaStreamConstraints,
    generation: number,
    fallbackConstraints?: MediaStreamConstraints,
  ): Promise<MediaStream> {
    // На Android Camera2 аппаратная камера освобождается асинхронно после track.stop().
    const delays = [150, 350]
    let lastError: unknown

    for (const delayMs of delays) {
      await new Promise(resolve => setTimeout(resolve, delayMs))
      if (!this._isJoinCurrent(generation)) {
        throw new MediaDeviceError('aborted')
      }

      try {
        return await this._getUserMedia(constraints)
      } catch (error) {
        lastError = error
        const code = normalizeMediaError(error).code
        if (code !== 'device_in_use' && code !== 'aborted') {
          break
        }
      }
    }

    if (fallbackConstraints && this._isJoinCurrent(generation)) {
      try {
        return await this._getUserMedia(fallbackConstraints)
      } catch (error) {
        lastError = error
      }
    }

    throw lastError
  }

  private _pickOppositeCamera(
    devices: MediaDeviceInfo[],
    currentId: string | undefined,
    targetFacing: 'user' | 'environment',
  ): MediaDeviceInfo | undefined {
    const candidates = devices.filter(
      d => d.deviceId !== currentId && this._inferCameraFacing(d.label) === targetFacing,
    )
    if (candidates.length <= 1) {
      return candidates[0]
    }
    // На Android основные линзы обычно имеют минимальный индекс (camera2 0 back, camera2 1 front).
    const cameraIndex = (label: string): number => {
      const match = label.match(/\bcamera2?\s+(\d+)\b/i)

      return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
    }

    return [...candidates].sort((a, b) => cameraIndex(a.label) - cameraIndex(b.label))[0]
  }

  private async _replaceInput(kind: InputKind, deviceId: string | undefined, generation: number): Promise<void> {
    if (!this._isJoinCurrent(generation)) {
      return
    }
    const current = this._localStream?.getTracks().find(track => track.kind === kind)
    const currentId = current?.getSettings?.().deviceId
    let targetFacing: 'user' | 'environment' | null = null
    const explicitDevice = deviceId !== undefined
    if (deviceId === undefined) {
      const devices = (await this.listDevices()).filter(d => d.kind === kind + 'input' && d.deviceId)
      if (devices.length < 2 || !this._isJoinCurrent(generation)) {
        return
      }
      const byId = devices.findIndex(d => d.deviceId === currentId)
      const index = byId >= 0 ? byId : devices.findIndex(d => d.label === current?.label)

      if (kind === 'video') {
        const currentFacing = this._inferCameraFacing(current?.label, current?.getSettings?.().facingMode)
        if (currentFacing) {
          targetFacing = currentFacing === 'user' ? 'environment' : 'user'
          const opposite = this._pickOppositeCamera(devices, currentId, targetFacing)
          if (opposite) {
            deviceId = opposite.deviceId
          }
        }
      }

      if (deviceId === undefined) {
        deviceId = devices[(index + 1) % devices.length].deviceId
      }
    }

    if (currentId === deviceId && current?.readyState !== 'ended') {
      return
    }

    // Явный ID может быть известен приложению до первого разрешения, когда
    // enumerateDevices ещё скрывает список. Никогда не подменяем его default.
    let stream: MediaStream
    let releasedOld: MediaStreamTrack | null = null

    try {
      stream = await this._getUserMedia({ [kind]: { deviceId: { exact: deviceId } } })
    } catch (error) {
      const normalized = normalizeMediaError(error)
      // На смартфонах Camera HAL не позволяет держать открытыми две камеры одновременно.
      // Если захват новой камеры упал из-за занятости, освобождаем текущую, ждём
      // освобождения сенсора и повторяем.
      if (
        kind === 'video' &&
        current &&
        current.readyState !== 'ended' &&
        (normalized.code === 'device_in_use' || normalized.code === 'aborted') &&
        this._isSingleCameraDevice(current)
      ) {
        current.removeEventListener('ended', this._onLocalEnded)
        this._localStream?.removeTrack(current)
        current.stop()
        releasedOld = current

        const primaryConstraints: MediaStreamConstraints = { video: { deviceId: { exact: deviceId } } }
        const fallbackConstraints: MediaStreamConstraints | undefined = !explicitDevice && targetFacing
          ? { video: { facingMode: { exact: targetFacing } } }
          : undefined

        try {
          stream = await this._captureAfterRelease(primaryConstraints, generation, fallbackConstraints)
        } catch (retryError) {
          // Если целевая камера не открылась — пытаемся вернуть прежнюю.
          if (currentId && this._isJoinCurrent(generation)) {
            let fallback: MediaStream | null = null
            let restored: MediaStreamTrack | undefined
            let restoredInstalled = false

            try {
              fallback = await this._captureAfterRelease({ video: { deviceId: { exact: currentId } } }, generation)
              restored = fallback.getTracks().find(t => t.kind === 'video' && t.readyState !== 'ended')
              if (restored && this._isJoinCurrent(generation)) {
                if (this._session) {
                  await this._session.replaceTrack(current, restored).catch(() => {})
                }
                if (this._isJoinCurrent(generation)) {
                  this._localStream ??= new MediaStream()
                  restored.enabled = this._cameraEnabled
                  this._localStream.addTrack(restored)
                  restored.addEventListener('ended', this._onLocalEnded)
                  restoredInstalled = true
                  this._syncMediaState()
                }
              }
            } catch { /* ignore fallback capture failure */ } finally {
              if (fallback) {
                for (const track of fallback.getTracks()) {
                  if (!restoredInstalled || track !== restored) {
                    track.stop()
                  }
                }
              }
            }
          }
          throw retryError
        }
      } else {
        throw error
      }
    }

    const replacement = stream.getTracks().find(t => t.kind === kind && t.readyState !== 'ended')
    let installed = false

    try {
      if (!this._isJoinCurrent(generation)) {
        return
      }
      if (!replacement) {
        throw new MediaDeviceError('device_not_found')
      }

      // До завершения замены не передаём данные нового устройства. Пользователь
      // мог нажать mute во время запроса или ожидания ответа от SFU.
      replacement.enabled = false
      const old = releasedOld ?? this._localStream?.getTracks().find(track => track.kind === kind)
      if (old && this._session) {
        await this._session.replaceTrack(old, replacement)
      } else {
        this._session?.publish(replacement)
      }
      if (!this._isJoinCurrent(generation)) {
        return
      }

      this._localStream ??= new MediaStream()
      if (old && old !== releasedOld) {
        old.removeEventListener('ended', this._onLocalEnded)
        this._localStream.removeTrack(old)
        old.stop()
      }
      replacement.enabled = kind === 'video' ? this._cameraEnabled : this._micEnabled
      this._localStream.addTrack(replacement)
      replacement.addEventListener('ended', this._onLocalEnded)
      installed = true
      this._syncMediaState()
    } finally {
      for (const track of stream.getTracks()) {
        if (!installed || track !== replacement) {
          track.stop()
        }
      }
    }
  }

  /**
   * Получить список доступных устройств.
   */
  async listDevices(): Promise<MediaDeviceInfo[]> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      throw new MediaDeviceError('unsupported')
    }

    try {
      return await navigator.mediaDevices.enumerateDevices()
    } catch (error) {
      throw normalizeMediaError(error)
    }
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
   * Получить статистику mesh/SFU-соединений (сырой RTCStatsReport) или null.
   */
  getStats(peerId?: string): Promise<unknown> {
    return this._session?.getStats(peerId) ?? Promise.resolve(null)
  }

  /**
   * Получить готовый срез телеметрии и качества звонка (битрейт, FPS, потери, jitter, quality).
   */
  async getMediaStats(): Promise<MediaStatsSnapshot> {
    const raw = await this.getStats()

    return this._statsCollector.collect(raw, {
      mode: this._session?.mode ?? null,
      peers: this.getPeers(),
    })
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

  // Автовход и ручное включение разделяют запросы к устройствам. Удаление
  // из _captures отменяет публикацию конкретного трека при disable или leave.
  private async _capture(constraints: { video?: boolean; audio?: boolean }): Promise<void> {
    const kinds = (['audio', 'video'] as const).filter(kind => constraints[kind])
    const request = this._getUserMedia(constraints).then(stream => {
      const active = kinds.filter(kind => this._captures.get(kind) === request)

      for (const track of stream.getTracks()) {
        if (!active.some(kind => track.kind === kind) || track.readyState === 'ended') {
          stream.removeTrack(track)
          track.stop()
        }
      }

      if (!active.length) {
        return
      }

      const tracks = stream.getTracks()
      if (!tracks.length) {
        throw new MediaDeviceError('device_not_found')
      }
      // Изменения локального превью не должны добавлять треки в предыдущие
      // публикации при подключении новых участников.
      this._localStream ??= new MediaStream()

      for (const track of tracks) {
        this._localStream.addTrack(track)
        track.addEventListener('ended', this._onLocalEnded)
      }

      this._session?.publish(stream)
      this._syncMediaState()
    })

    for (const kind of kinds) {
      this._captures.set(kind, request)
    }

    try {
      await request
    } finally {
      for (const kind of kinds) {
        if (this._captures.get(kind) === request) {
          this._captures.delete(kind)
        }
      }
    }
  }

  private readonly _onLocalEnded = (event: Event): void => {
    this._dropLocalTrack(event.target as MediaStreamTrack)
  }

  private _dropLocalTrack(track: MediaStreamTrack): void {
    if (!this._localStream?.getTracks().includes(track)) {
      return
    }
    track.removeEventListener('ended', this._onLocalEnded)
    this._localStream.removeTrack(track)
    this._session?.unpublish(track)
    this._syncMediaState()
  }

  private _syncMediaState(): void {
    this._cameraEnabled = this._localStream?.getVideoTracks().some(t => t.enabled && t.readyState !== 'ended') ?? false
    this._micEnabled = this._localStream?.getAudioTracks().some(t => t.enabled && t.readyState !== 'ended') ?? false
    this._emit('media:state', { camera: this._cameraEnabled, mic: this._micEnabled })
  }

  private async _enable(kind: InputKind): Promise<void> {
    if (this._destroyed) {
      return
    }
    const pending = this._captures.get(kind)
    if (pending) {
      return pending
    }
    const existing = this._localStream?.getTracks().find(t => t.kind === kind)
    if (existing?.readyState === 'ended') {
      // Явный track.stop() не порождает событие ended.
      this._dropLocalTrack(existing)
    } else if (existing) {
      if (!existing.enabled) {
        existing.enabled = true
        this._syncMediaState()
      }

      return
    }

    const switching = this._switching.get(kind)
    if (switching) {
      // Если выбор начался до первого включения, дождаться выбранного трека.
      const enable = switching.done.then(() => {
        if (this._captures.get(kind) !== enable) {
          return
        }
        this._captures.delete(kind)

        return this._enable(kind)
      })
      this._captures.set(kind, enable)

      try {
        await enable
      } finally {
        if (this._captures.get(kind) === enable) {
          this._captures.delete(kind)
        }
      }

      return
    }

    return this._capture({ [kind]: true })
  }

  private _stopLocalMedia(): void {
    this._captures.clear()
    this._switching.clear()
    this._devices?.removeEventListener?.('devicechange', this._onDeviceChange)
    this._devices = undefined
    if (this._localStream) {
      for (const track of this._localStream.getTracks()) {
        track.removeEventListener('ended', this._onLocalEnded)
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
    session.on('reconfiguring', (data) => this._emit('reconfiguring', data))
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
