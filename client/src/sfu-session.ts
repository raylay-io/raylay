/*
 * @raylay-io/client — SfuSession
 * Единый high-level API для звонков: mesh (P2P) и SFU (серверный).
 *
 * Выбор режима:
 * - mode: 'sfu' → SFU (через SfuClient)
 * - mode: 'mesh' → Mesh (N × EdgeSession)
 * - mode: 'auto' → Mesh с переходом на SFU при достижении meshThreshold,
 *   если передан url. Если есть только url, сразу используется SFU.
 *
 * В P2P mesh ограничение по умолчанию — три участника (локальный и два
 * удалённых).
 *
 * @example
 * ```ts
 * // Unified mode: 2 участника — mesh, 3+ — SFU, один и тот же API
 * const call = await SfuSession.start({ transport: signalTransport, url: 'wss://sfu.example.com', token });
 * call.publish(cameraStream);
 * call.on('track', ({ peerId, stream }) => grid.add(stream));
 * call.on('modechange', ({ to }) => console.log('media mode', to));
 * ```
 */

import { EdgeSession } from './edge-session.js'
import { SfuClient } from './sfu-client.js'
import type { TransportAdapter, SignalingMessage } from './transport-adapter.js'
import type { EdgeSessionDebugInfo } from './edge-session.js'

// ─── Типы ───────────────────────────────────────────────────────────────────

export interface SfuSessionStartOptions {
  /** Option A: Raylay SFU server */
  url?: string;
  token?: string;
  /** Option B: custom transport (для edge/mesh) */
  transport?: TransportAdapter;
  /** Общие опции */
  roomId?: string;
  peerId?: string;
  iceServers?: RTCIceServer[];
  mode?: 'auto' | 'mesh' | 'sfu';
  /**
   * Число участников mesh, включая себя (минимум 2, по умолчанию 3).
   * В auto с URL SFU это порог перехода, в чистом mesh — максимум.
   */
  meshThreshold?: number;
  /** Произвольные метаданные о себе (пробрасываются в peerjoined другим участникам) */
  metadata?: Record<string, unknown>;
  /**
   * Закрывать signalling-транспорт вместе с сессией.
   * По умолчанию false: SfuSession не трогает переданный транспорт —
   * освобождать его должен владелец. true разрешает destroy() вызвать
   * transport.destroy() при завершении сессии. Собственный транспорт
   * SfuSession не создаёт.
   */
  destroyTransportOnClose?: boolean;
}

export interface SfuTrackEvent {
  peerId: string;
  track: MediaStreamTrack;
  streams: ReadonlyArray<MediaStream>;
}

export interface SfuPeerInfo {
  peerId: string;
  streams: MediaStream[];
  metadata?: Record<string, unknown>;
}

export type SfuSessionState = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'failed'

export interface ReconfiguringEvent {
  active: boolean;
  reason: 'escalating_to_sfu' | 'reconnecting';
  from?: 'mesh' | 'sfu';
  to?: 'mesh' | 'sfu';
}

export interface SfuSessionEventMap {
  track: SfuTrackEvent;
  /** Входящее сообщение (generic-данные от signalling-транспорта) */
  message: { from: string; data: unknown };
  peerjoined: SfuPeerInfo;
  peerleft: { peerId: string };
  /** Комната опустела — последний участник покинул звонок */
  roomempty: void;
  statechange: { from: SfuSessionState; to: SfuSessionState };
  error: { reason: string };
  /** Состояние видео-трека удалённого peer (enabled = mute/unmute) */
  video: { peerId: string; enabled: boolean };
  /** Состояние аудио-трека удалённого peer (enabled = mute/unmute) */
  audio: { peerId: string; enabled: boolean };
  /** Изменение состояния соединения с конкретным peer в mesh */
  peerconnectionstatechange: { peerId: string; state: RTCPeerConnectionState };
  /** Смена media-режима на лету: mesh → sfu при росте комнаты. */
  modechange: { from: 'mesh' | 'sfu'; to: 'mesh' | 'sfu' };
  /** Перестройка медиа-маршрута (эскалация mesh → SFU или переподключение). */
  reconfiguring: ReconfiguringEvent;
}

export interface SfuSessionDebugPeerInfo extends EdgeSessionDebugInfo {
  remoteTrackCount: number;
}

export interface SfuSessionDebugInfo {
  mode: 'mesh' | 'sfu';
  peerCount: number;
  peers: Record<string, SfuSessionDebugPeerInfo>;
}

// ─── Defaults ───────────────────────────────────────────────────────────────

const DEFAULT_MESH_THRESHOLD = 3
const MIN_MESH_PARTICIPANTS = 2

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ─── SfuSession ─────────────────────────────────────────────────────────────

export class SfuSession {
  private _peerId: string
  private _roomId: string
  private _state: SfuSessionState = 'idle'
  private _mode: 'mesh' | 'sfu'
  private _meshMaxParticipants: number
  private _transport: TransportAdapter | null = null
  private _onMeshSignal?: (msg: SignalingMessage) => void
  private _destroyTransportOnClose = false
  // В режиме mesh ненулевой клиент означает незавершённое подключение к SFU.
  private _sfuClient: SfuClient | null = null
  private _sfuUrl = ''
  private _sfuToken = ''
  private _iceServers: RTCIceServer[] = []
  private _sfuPeers = new Set<string>()
  private _edgeSessions = new Map<string, EdgeSession>()
  private _disconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private _localStreams: MediaStream[] = []
  private _remoteTracks = new Map<string, SfuTrackEvent[]>()
  private _handlers = new Map<string, Set<(...args: unknown[]) => void>>()
  private _destroyed = false

  private _localMetadata: Record<string, unknown> | null = null
  private _peerMetadata = new Map<string, Record<string, unknown> | null>()

  private constructor(
    peerId: string,
    roomId: string,
    mode: 'mesh' | 'sfu',
    transport: TransportAdapter | null,
    meshMaxParticipants: number,
    metadata?: Record<string, unknown> | null,
  ) {
    this._peerId = peerId
    this._roomId = roomId
    this._mode = mode
    this._transport = transport
    this._meshMaxParticipants = meshMaxParticipants
    this._localMetadata = metadata ?? null
  }

  get peerId(): string {
    return this._peerId
  }
  get roomId(): string {
    return this._roomId
  }
  get state(): SfuSessionState {
    return this._state
  }
  get mode(): 'mesh' | 'sfu' {
    return this._mode
  }
  get remoteTracks(): ReadonlyMap<string, SfuTrackEvent[]> {
    return this._remoteTracks
  }

  // ── Static factory ──────────────────────────────────────────────────────

  /**
   * Создать и запустить звонок.
   */
  static async start(options: SfuSessionStartOptions = {}): Promise<SfuSession> {
    const mode = options.mode ?? 'auto'
    const peerId = options.peerId ?? `peer_${Date.now()}`
    const roomId = options.roomId ?? `room_${Date.now()}`
    const threshold = options.meshThreshold ?? DEFAULT_MESH_THRESHOLD
    const meshMaxParticipants = Number.isFinite(threshold)
      ? Math.max(MIN_MESH_PARTICIPANTS, Math.floor(threshold))
      : DEFAULT_MESH_THRESHOLD

    const transport: TransportAdapter | null = options.transport ?? null
    const sfuUrl = options.url ?? ''

    // Определяем режим:
    // - явный sfu/mesh;
    // - auto: mesh (дёшево для 1:1), эскалация в SFU при росте комнаты, если
    //   задан sfuUrl; если transport-а нет, а url есть — сразу SFU.
    let resolvedMode: 'mesh' | 'sfu'
    if (mode === 'sfu') {
      resolvedMode = 'sfu'
    } else if (mode === 'mesh') {
      resolvedMode = 'mesh'
    } else {
      resolvedMode = sfuUrl && !transport ? 'sfu' : 'mesh'
    }

    const session = new SfuSession(
      peerId,
      roomId,
      resolvedMode,
      transport,
      meshMaxParticipants,
      options.metadata,
    )
    // Внедрённый transport по умолчанию не разрушаем: это ответственность
    // владельца (см. EdgeSession.destroyTransportOnClose).
    session._destroyTransportOnClose = options.destroyTransportOnClose ?? false
    session._sfuUrl = mode === 'auto' ? sfuUrl : ''
    session._sfuToken = options.token ?? ''
    session._iceServers = options.iceServers ?? []

    if (resolvedMode === 'sfu' && sfuUrl) {
      const client = new SfuClient({
        url: sfuUrl,
        token: session._sfuToken,
        roomId,
        peerId,
        iceServers: session._iceServers,
      })
      session._sfuClient = client
      // Подписываемся до connect(), чтобы поймать стартовый roster.
      session._setupSfuMessaging(client)
      await client.connect()
      if (session._destroyed) {
        client.destroy()

        return session
      }
    }

    session._setState('connected')

    // Если есть transport и mesh mode, подписываемся на signalling
    if (resolvedMode === 'mesh' && transport) {
      try {
        session._setupMeshSignalling(transport)
        const joinPayload: Record<string, unknown> = { peerId }
        if (session._localMetadata) {
          joinPayload.metadata = session._localMetadata
        }
        transport.send({ type: 'join', payload: joinPayload, from: peerId })
      } catch (error) {
        session.destroy()
        throw error
      }
    }

    return session
  }

  // ── Mode escalation ─────────────────────────────────────────────────────

  /**
   * Перейти из mesh в SFU, когда комната достигла порога.
   * Локальные стримы перепубликуются, удалённые треки придут из roster.
   */
  private async _escalateToSfu(): Promise<void> {
    if (this._state !== 'connected' || this._mode === 'sfu' || this._sfuClient || !this._sfuUrl) {
      return
    }

    // Пока SFU не подтвердил вход, все участники продолжают звонок в mesh.
    this._emit('reconfiguring', { active: true, reason: 'escalating_to_sfu', from: 'mesh', to: 'sfu' })
    const client = new SfuClient({
      url: this._sfuUrl,
      token: this._sfuToken,
      roomId: this._roomId,
      peerId: this._peerId,
      iceServers: this._iceServers,
    })
    this._sfuClient = client

    try {
      await client.connect()
    } catch (error) {
      if (this._sfuClient === client) {
        this._sfuClient = null
        client.destroy()
        this._emit('reconfiguring', { active: false, reason: 'escalating_to_sfu', from: 'mesh', to: 'sfu' })
        this._emit('error', { reason: `sfu_escalation: ${error}` })
      }

      return
    }

    // leave() отменяет handshake, при этом connect() может успешно завершиться.
    if (this._sfuClient !== client) {
      return
    }

    this._mode = 'sfu'
    const previousPeers = Array.from(this._edgeSessions.keys())
    this._closeMesh()
    this._setupSfuMessaging(client)

    for (const peerId of previousPeers) {
      if (this._state !== 'connected') {
        this._emit('reconfiguring', { active: false, reason: 'escalating_to_sfu', from: 'mesh', to: 'sfu' })

        return
      }

      this._announceSfu(peerId)
      this._emit('peerleft', { peerId })
    }

    // sfu:ready приходит до завершения connect(), поэтому читаем готовый состав.
    this._syncSfuPeers(client)
    if (this._state !== 'connected') {
      this._emit('reconfiguring', { active: false, reason: 'escalating_to_sfu', from: 'mesh', to: 'sfu' })

      return
    }

    for (const stream of this._localStreams) {
      client.publish(stream).catch((err) => {
        this._emit('error', { reason: `sfu_escalation_publish: ${err}` })
      })
    }

    this._emit('modechange', { from: 'mesh', to: 'sfu' })
    this._emit('reconfiguring', { active: false, reason: 'escalating_to_sfu', from: 'mesh', to: 'sfu' })
  }

  private _announceSfu(peerId: string): void {
    // Сбой доставки одному участнику не должен прерывать переход остальных.
    try {
      this._transport?.send({ type: 'mode', payload: { media: 'sfu' }, from: this._peerId, to: peerId })
    } catch (error) {
      this._emit('error', { reason: `sfu_escalation_signal: ${error}` })
    }
  }

  private _closeMesh(): void {
    for (const timer of this._disconnectTimers.values()) {
      clearTimeout(timer)
    }

    this._disconnectTimers.clear()

    for (const session of this._edgeSessions.values()) {
      session.close()
    }

    this._edgeSessions.clear()
    this._remoteTracks.clear()
    this._peerMetadata.clear()
  }

  // ── Public API ──────────────────────────────────────────────────────────

  /**
   * Опубликовать локальный media-трек или весь стрим.
   */
  publish(trackOrStream: MediaStreamTrack | MediaStream): void {
    if (this._destroyed) {
      return
    }

    const stream = trackOrStream instanceof MediaStream
      ? trackOrStream
      : new MediaStream([trackOrStream])

    this._localStreams.push(stream)

    if (this._mode === 'sfu' && this._sfuClient) {
      this._sfuClient.publish(trackOrStream).catch((err) => {
        this._emit('error', { reason: `sfu_publish: ${err}` })
      })
    } else if (this._mode === 'mesh') {
      for (const session of this._edgeSessions.values()) {
        session.publish(trackOrStream)
      }
    }
  }

  /** Заменить источник на действующих соединениях и для будущих участников. */
  async replaceTrack(oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack): Promise<void> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    if (oldTrack.kind !== newTrack.kind || newTrack.readyState === 'ended') {
      throw new Error('Invalid replacement track')
    }

    // Итератор Map видит и тех, кто присоединился во время замены. При
    // эскалации карта очищается, а новую публикацию подхватывает SFU.
    const changed: EdgeSession[] = []

    try {
      for (const session of this._edgeSessions.values()) {
        await session.replaceTrack(oldTrack, newTrack)
        changed.push(session)
      }

      if (this._mode === 'sfu' && this._sfuClient) {
        await this._sfuClient.replaceTrack(oldTrack, newTrack)
      }
    } catch (error) {
      // Ошибка у одного участника не должна лишить остальных рабочего трека.
      await Promise.allSettled(changed.map(session => session.replaceTrack(newTrack, oldTrack)))
      throw error
    }

    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    this._localStreams = this._localStreams.map(stream => {
      const tracks = stream.getTracks()

      return tracks.some(track => track.id === oldTrack.id)
        ? new MediaStream(tracks.map(track => track.id === oldTrack.id ? newTrack : track))
        : stream
    })
  }

  /**
   * Отменить публикацию трека. Удаляет трек из сессии и всех пиров.
   */
  unpublish(trackOrSender: MediaStreamTrack | RTCRtpSender): void {
    if (this._destroyed) {
      return
    }

    // Retained streams используются для новых mesh peers и эскалации; снятый
    // track не должен появиться снова. Не мутируем MediaStream вызывающей стороны.
    const trackId = trackOrSender instanceof RTCRtpSender ? trackOrSender.track?.id : trackOrSender.id
    if (trackId) {
      this._localStreams = this._localStreams.flatMap(stream => {
        const tracks = stream.getTracks()
        if (!tracks.some(track => track.id === trackId)) {
          return [stream]
        }
        const retained = tracks.filter(track => track.id !== trackId && track.readyState !== 'ended')

        return retained.length ? [new MediaStream(retained)] : []
      })
    }

    if (this._mode === 'sfu' && this._sfuClient) {
      this._sfuClient.unpublish(trackOrSender).catch((err) => {
        this._emit('error', { reason: `sfu_unpublish: ${err}` })
      })
    } else if (this._mode === 'mesh') {
      for (const session of this._edgeSessions.values()) {
        session.unpublish(trackOrSender)
      }
    }
  }

  /** Метаданные из join-сигнала участника текущей mesh-сессии. */
  getPeerMetadata(peerId: string): Record<string, unknown> | undefined {
    return this._peerMetadata.get(peerId) ?? undefined
  }

  /**
   * Получить список peerId текущих участников звонка.
   */
  getPeers(): string[] {
    if (this._mode === 'mesh') {
      return Array.from(this._edgeSessions.keys())
    }

    return Array.from(this._sfuPeers)
  }

  /**
   * Получить stats для peer либо сводку по всем.
   * В SFU-режиме — stats publisher/subscriber peer connections.
   */
  async getStats(peerId?: string): Promise<unknown> {
    if (this._mode !== 'mesh') {
      return this._sfuClient?.getStats(peerId) ?? null
    }

    if (peerId) {
      return this._edgeSessions.get(peerId)?.getStats() ?? null
    }

    const entries = await Promise.all(
      Array.from(this._edgeSessions.entries()).map(async ([id, session]) => [id, await session.getStats()] as const),
    )

    return Object.fromEntries(entries)
  }

  /**
   * Сводка по peer-сессиям для диагностики и debug UI.
   */
  getDebugInfo(): SfuSessionDebugInfo {
    if (this._mode === 'mesh') {
      const peers = Object.fromEntries(
        Array.from(this._edgeSessions.entries()).map(([peerId, session]) => [
          peerId,
          {
            ...session.getDebugInfo(),
            remoteTrackCount: this._remoteTracks.get(peerId)?.length ?? 0,
          },
        ]),
      )

      return {
        mode: 'mesh',
        peerCount: this._edgeSessions.size,
        peers,
      }
    }

    const peers = Object.fromEntries(
      Array.from(this._sfuPeers).map(peerId => [
        peerId,
        {
          connectionState: 'connected' as RTCPeerConnectionState,
          iceConnectionState: 'connected' as RTCIceConnectionState,
          signalingState: 'stable' as RTCSignalingState,
          dataChannelState: 'closed' as const,
          remoteTrackCount: this._remoteTracks.get(peerId)?.length ?? 0,
        },
      ]),
    )

    return {
      mode: 'sfu',
      peerCount: this._sfuPeers.size,
      peers,
    }
  }

  /**
   * Отправить произвольные данные всем участникам звонка.
   *
   * В mesh-режиме приоритет: WebRTC DataChannel (P2P, без транспорта).
   * Если DataChannel недоступен — fallback на signalling-транспорт.
   * В SFU-режиме — через SfuClient.
   *
   * Входящие данные приходят через событие `message`.
   */
  sendData(data: unknown): void {
    if (this._state !== 'connected') {
      return
    }
    if (this._mode === 'sfu') {
      this._sfuClient?.sendMessage(data)

      return
    }

    const fallback: string[] = []

    for (const [peerId, session] of this._edgeSessions) {
      if (!session.sendData(data)) {
        fallback.push(peerId)
      }
    }

    const message: SignalingMessage = { type: 'chat', payload: data, from: this._peerId }
    if (fallback.length === this._edgeSessions.size) {
      // Пока прямых каналов нет, сохраняем broadcast, в том числе до первого join.
      this._transport?.send(message)

      return
    }

    // Повторный broadcast продублировал бы данные у участников с открытым каналом.
    for (const to of fallback) {
      this._transport?.send({ ...message, to })
    }
  }

  /**
   * Подписаться на события звонка.
   */
  on<K extends keyof SfuSessionEventMap>(
    event: K,
    handler: (data: SfuSessionEventMap[K]) => void,
  ): void {
    if (!this._handlers.has(event as string)) {
      this._handlers.set(event as string, new Set())
    }
    this._handlers.get(event as string)!.add(handler as (...args: unknown[]) => void)
  }

  /**
   * Отписаться от события.
   */
  off<K extends keyof SfuSessionEventMap>(
    event: K,
    handler: (data: SfuSessionEventMap[K]) => void,
  ): void {
    this._handlers.get(event as string)?.delete(handler as (...args: unknown[]) => void)
  }

  /**
   * Покинуть звонок: закрыть все mesh-сессии (EdgeSession).
   * Локальные треки не останавливаются — это делает destroy().
   */
  leave(): void {
    if (this._destroyed) {
      return
    }

    this._stopMeshSignalling()
    if (this._mode === 'mesh') {
      this._closeMesh()
      this._sfuClient?.destroy()
      this._sfuClient = null
    } else if (this._sfuClient) {
      // Отключаемся, но не гасим локальные треки — это делает destroy().
      this._sfuClient.disconnect()
      this._remoteTracks.clear()
    }
    this._sfuPeers.clear()

    this._setState('disconnected')
  }

  /**
   * Полностью уничтожить сессию.
   */
  destroy(): void {
    if (this._destroyed) {
      return
    }
    this.leave()
    this._destroyed = true

    if (this._sfuClient) {
      this._sfuClient.destroy()
      this._sfuClient = null
    }

    // Транспорт освобождаем только если сессия объявлена его владельцем.
    if (this._destroyTransportOnClose) {
      this._transport?.destroy?.()
    }
    this._transport = null

    // Останавливаем локальные стримы
    for (const stream of this._localStreams) {
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch { /* ignore */ }
      }
    }

    this._localStreams = []

    this._handlers.clear()
    this._remoteTracks.clear()
    this._sfuPeers.clear()
  }

  // ── Private ─────────────────────────────────────────────────────────────

  private _setState(next: SfuSessionState): void {
    const prev = this._state
    if (prev === next) {
      return
    }
    this._state = next
    this._emit('statechange', { from: prev, to: next })
  }

  private _emit<K extends keyof SfuSessionEventMap>(event: K, data: SfuSessionEventMap[K]): void {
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

  /**
   * Настроить mesh-signalling через transport.
   */
  private _setupMeshSignalling(transport: TransportAdapter): void {
    // EdgeSession в live-режиме сам обрабатывает offer/answer/ice через transport.
    // Здесь мы только создаём EdgeSession при появлении нового peer
    // и пробрасываем входящие data-сообщения.
    this._onMeshSignal = (msg) => {
      if (this._destroyed || this._state !== 'connected' || msg.type === 'call') {
        return
      }

      const from = msg.from
      if (!from || from === this._peerId) {
        return
      }
      // WsAdapter сохраняет адреса групповой доставки relay-сообщений.
      const groupRelay = msg.type === 'chat' && (msg.to === 'all' || msg.to === 'host')
      if (msg.to && msg.to !== this._peerId && !groupRelay) {
        return
      }

      // После перехода на SFU комната может снова стать меньше порога.
      // Новый участник узнаёт текущий режим через исходный сигналинг.
      if (this._mode === 'sfu') {
        if (msg.type === 'join' && !this._sfuPeers.has(from)) {
          this._announceSfu(from)
        }

        return
      }

      if (msg.type === 'leave') {
        this._removeMeshPeer(from, isRecord(msg.payload) && msg.payload.reset === true)

        return
      }

      // Координированная эскалация: кто-то из участников переходит в SFU.
      if (msg.type === 'mode') {
        const payload = msg.payload as { media?: string } | undefined
        if (payload?.media === 'sfu') {
          void this._escalateToSfu()
        }

        return
      }

      if (msg.type === 'chat') {
        // Data-сообщение от другого участника
        this._emit('message', { from, data: msg.payload })

        return
      }

      // Создаём EdgeSession при получении первого signalling от нового peer
      if (!this._edgeSessions.has(from)) {
        if (this._edgeSessions.size >= this._meshMaxParticipants - 1) {
          // Порог достигнут: при наличии SFU переходим на него, иначе — ошибка.
          if (this._sfuUrl) {
            void this._escalateToSfu()

            return
          }
          this._emit('error', {
            reason: `mesh_capacity_exceeded: maximum ${this._meshMaxParticipants} participants; use an SFU for larger calls`,
          })

          return
        }
        const session = new EdgeSession({
          transport,
          peerId: this._peerId,
          targetPeerId: from,
          iceServers: this._iceServers,
          stopLocalTracksOnClose: false,
        })
        this._edgeSessions.set(from, session)
        this._setupEdgeSessionEvents(session, from)

        // Оповещаем о новом участнике с метаданными
        const payload = msg.type === 'join' ? msg.payload : null
        const metadata = isRecord(payload) && isRecord(payload.metadata) ? payload.metadata : undefined
        this._peerMetadata.set(from, metadata ?? null)
        this._emit('peerjoined', {
          peerId: from,
          streams: [],
          metadata,
        })

        // Публикуем локальные стримы на нового peer
        for (const stream of this._localStreams) {
          session.publish(stream)
        }

        // В лимит входит и локальный участник.
        if (this._sfuUrl && this._edgeSessions.size + 1 >= this._meshMaxParticipants) {
          void this._escalateToSfu()
        }
      }
    }
    transport.onMessage(this._onMeshSignal)
  }

  private _stopMeshSignalling(): void {
    if (this._onMeshSignal) {
      this._transport?.offMessage?.(this._onMeshSignal)
      this._onMeshSignal = undefined
    }
  }

  /** Выход по сигналингу и закрытие WebRTC могут прийти в любом порядке. */
  private _removeMeshPeer(peerId: string, reset = false): void {
    const timer = this._disconnectTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this._disconnectTimers.delete(peerId)
    }

    const session = this._edgeSessions.get(peerId)
    if (!session) {
      return
    }
    this._edgeSessions.delete(peerId)
    session.close()
    this._remoteTracks.delete(peerId)
    this._peerMetadata.delete(peerId)
    this._emit('peerleft', { peerId })

    if (!reset && this._edgeSessions.size === 0) {
      this._emit('roomempty', undefined as never)
    }
  }

  private _setupEdgeSessionEvents(session: EdgeSession, peerId: string): void {
    session.on('track', (event) => {
      const trackEvent: SfuTrackEvent = {
        peerId,
        track: event.track,
        streams: event.streams,
      }

      const existing = this._remoteTracks.get(peerId) || []
      existing.push(trackEvent)
      this._remoteTracks.set(peerId, existing)

      this._emit('track', trackEvent)
    })

    // Пробрасываем mute/unmute видео и аудио
    session.on('remotevideo', ({ enabled }) => {
      this._emit('video', { peerId, enabled })
    })
    session.on('remoteaudio', ({ enabled }) => {
      this._emit('audio', { peerId, enabled })
    })

    // Пробрасываем per-peer connection state
    session.on('connectionstatechange', (state) => {
      this._emit('peerconnectionstatechange', { peerId, state })

      if (state === 'connected') {
        const timer = this._disconnectTimers.get(peerId)
        if (timer) {
          clearTimeout(timer)
          this._disconnectTimers.delete(peerId)
        }

        return
      }

      if (state === 'disconnected' && this._edgeSessions.get(peerId) === session) {
        if (!this._disconnectTimers.has(peerId)) {
          const timer = setTimeout(() => {
            this._disconnectTimers.delete(peerId)
            if (this._edgeSessions.get(peerId) === session && session.connectionState === 'disconnected') {
              this._removeMeshPeer(peerId)
            }
          }, 5000)
          this._disconnectTimers.set(peerId, timer)
        }

        return
      }

      if ((state === 'failed' || state === 'closed') && this._edgeSessions.get(peerId) === session) {
        this._removeMeshPeer(peerId)
      }
    })

    // Пробрасываем P2P-данные через DataChannel (EdgeSession → SfuSession)
    session.on('data', (data) => {
      this._emit('message', { from: peerId, data })
    })
  }

  /**
   * Настроить приём данных и presence-событий от SfuClient (SFU mode).
   */
  private _setupSfuMessaging(sfuClient: SfuClient): void {
    sfuClient.on('message', (data) => {
      this._emit('message', { from: data.from || '', data: data.payload })
    })

    sfuClient.on('peerjoined', ({ peerId }) => this._registerSfuPeer(peerId))
    sfuClient.on('peerleft', ({ peerId }) => this._unregisterSfuPeer(peerId))

    sfuClient.on('connected', () => this._syncSfuPeers(sfuClient))

    sfuClient.on('track', (event) => {
      const trackEvent: SfuTrackEvent = {
        peerId: event.peerId,
        track: event.track,
        streams: event.streams,
      }
      const existing = this._remoteTracks.get(event.peerId) || []
      existing.push(trackEvent)
      this._remoteTracks.set(event.peerId, existing)
      this._emit('track', trackEvent)
    })

    sfuClient.on('error', ({ reason }) => this._emit('error', { reason }))
  }

  /** После переподключения в составе могут отсутствовать ушедшие за время обрыва. */
  private _syncSfuPeers(client: SfuClient): void {
    const peers = new Set(client.getPeers().map(peer => peer.peerId))
    if (client.peerId) {
      peers.delete(client.peerId)
    }

    for (const peerId of this._sfuPeers) {
      if (!peers.has(peerId)) {
        this._unregisterSfuPeer(peerId)
      }
    }

    for (const peerId of peers) {
      this._registerSfuPeer(peerId)
    }
  }

  /** Зарегистрировать SFU-peer и один раз сообщить о его появлении. */
  private _registerSfuPeer(peerId: string): void {
    if (this._state === 'disconnected' || !peerId || peerId === this._peerId || this._sfuPeers.has(peerId)) {
      return
    }
    this._sfuPeers.add(peerId)
    this._emit('peerjoined', { peerId, streams: [], metadata: undefined })
  }

  /** Снять SFU-peer и сообщить о его уходе. */
  private _unregisterSfuPeer(peerId: string): void {
    if (!this._sfuPeers.delete(peerId)) {
      return
    }
    this._remoteTracks.delete(peerId)
    this._emit('peerleft', { peerId })
  }
}
