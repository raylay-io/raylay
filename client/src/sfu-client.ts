/*
 * @raylay-io/client — SfuClient
 * Легковесный WebSocket-клиент для SFU-сигнализации.
 * Отвечает за связь с @raylay-io/sfu сервером: join/publish/subscribe.
 *
 * Модель:
 * - один publisher RTCPeerConnection на клиента (renegotiation при publish);
 * - один subscriber RTCPeerConnection на удалённого publisher-а;
 * - авто-подписка на треки, о которых сервер сообщает событиями;
 * - trickle ICE в обе стороны.
 */

import { TypedEmitter } from './emitter.js'

// ─── Типы ───────────────────────────────────────────────────────────────────

export type SfuClientState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'failed'

export interface SfuClientOptions {
  url: string;
  token?: string;
  roomId?: string;
  peerId?: string;
  iceServers?: RTCIceServer[];
}

export interface SfuTrackDescriptor {
  trackId: string;
  kind: 'audio' | 'video';
}

export interface SfuPeerDescriptor {
  peerId: string;
  tracks: SfuTrackDescriptor[];
}

export interface SfuClientEventMap {
  connected: { peerId: string; roomId: string; peers: SfuPeerDescriptor[] };
  disconnected: { reason: string };
  peerjoined: { peerId: string };
  peerleft: { peerId: string };
  trackpublished: { peerId: string; trackId: string; kind: 'audio' | 'video' };
  trackunpublished: { peerId: string; trackId: string };
  track: { peerId: string; track: MediaStreamTrack; streams: ReadonlyArray<MediaStream> };
  message: { from: string; payload: unknown };
  error: { reason: string };
  statechange: { from: SfuClientState; to: SfuClientState };
}

// ─── Defaults ───────────────────────────────────────────────────────────────

// ICE инфраструктуру выдаёт control plane через краткоживущие TURN credentials.
const DEFAULT_ICE_SERVERS: RTCIceServer[] = []

// Реконнект: экспоненциальный backoff с потолком и лимитом попыток.
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30000
const RECONNECT_MAX_ATTEMPTS = 5
const CONNECT_TIMEOUT_MS = 10000
// Ожидание answer на один subscribe: дольше — считаем попытку потерянной,
// чтобы цепочка пересборок не зависла навсегда.
const SUBSCRIBE_TIMEOUT_MS = 10000

/** Штатная отмена ожидания answer (leave/destroy/reconnect) — не ошибка. */
class SubscriptionAborted extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'SubscriptionAborted'
  }
}

/** SFU присылает строку, сторонний сигналинг может передать RTCIceCandidateInit. */
function parseIceCandidate(value: unknown): RTCIceCandidateInit | null {
  if (typeof value === 'string') {
    return { candidate: value }
  }
  if (!value || typeof value !== 'object' || !('candidate' in value) || typeof value.candidate !== 'string') {
    return null
  }

  const candidate: RTCIceCandidateInit = { candidate: value.candidate }
  if ('sdpMid' in value && typeof value.sdpMid === 'string') {
    candidate.sdpMid = value.sdpMid
  }
  if ('sdpMLineIndex' in value && typeof value.sdpMLineIndex === 'number') {
    candidate.sdpMLineIndex = value.sdpMLineIndex
  }
  if ('usernameFragment' in value && typeof value.usernameFragment === 'string') {
    candidate.usernameFragment = value.usernameFragment
  }

  return candidate
}

async function addRemoteCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit): Promise<void> {
  // Строка не содержит MID. После SDP answer берём первый активный MID BUNDLE.
  if (candidate.sdpMid == null && candidate.sdpMLineIndex == null) {
    const mid = pc.remoteDescription?.sdp.match(/^a=group:BUNDLE[ \t]+(\S+)/m)?.[1]
    candidate = mid ? { ...candidate, sdpMid: mid } : { ...candidate, sdpMLineIndex: 0 }
  }

  try {
    await pc.addIceCandidate(candidate)
  } catch { /* После пересборки транспорта кандидат может относиться к прошлому соединению. */ }
}

// ─── SfuClient ──────────────────────────────────────────────────────────────

/**
 * Клиент для соединения с @raylay-io/sfu сервером.
 * Управляет signalling-соединением и peer connections для публикации/подписки.
 */
export class SfuClient extends TypedEmitter<SfuClientEventMap> {
  private readonly _opts: Required<SfuClientOptions>
  private _ws: WebSocket | null = null
  private _state: SfuClientState = 'idle'
  private _peerId: string | null = null
  private _roomId: string | null = null
  private _destroyed = false
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private _reconnectAttempts = 0
  // Признак того, что сессия уже поднималась: нужен для восстановления
  // публикаций/подписок после реконнекта.
  private _hadSession = false
  // Отмена незавершённого handshake: снимает таймер и подписку на 'message'.
  private _abortHandshake: (() => void) | null = null

  private _publisherPc: RTCPeerConnection | null = null
  private _publisherSenders = new Map<string, RTCRtpSender>()
  private _localTracks: MediaStreamTrack[] = []
  private _subscriberPcs = new Map<string, RTCPeerConnection>()
  private _pendingIce = new WeakMap<RTCPeerConnection, RTCIceCandidateInit[]>()

  // Roster: peerId → (trackId → kind).
  private _peerTracks = new Map<string, Map<string, 'audio' | 'video'>>()
  // Сериализация negotiate-операций, чтобы publish/renegotiation не гонялись.
  private _publishChain: Promise<void> = Promise.resolve()
  private _subscriptionChains = new Map<string, Promise<void>>()
  private _subscriptionTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // Ответ на текущий subscribe: следующая пересборка subscriber стартует
  // только после answer, иначе ответ предыдущего набора треков применяется к
  // новому peer connection и браузер отклоняет SDP по порядку m-line'ов.
  private _pendingSubscriptions = new Map<string, {
    requestId: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>()
  // Монотонный id subscribe-запросов: ответ сопоставляется с актуальным
  // запросом, а не с тем, который мог устареть за время round-trip.
  private _subscriptionRequestSeq = 0
  private _generation = 0
  private _subscriptionGenerations = new Map<string, number>()
  private _producerIds = new Map<string, string>()
  // Desired new id → sender source id, пока replaceTrack ждёт предыдущие offers.
  private _pendingTrackReplacements = new Map<string, string>()
  private _pendingPublish: {
    requestId: string;
    pc: RTCPeerConnection;
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
    reject: (error: unknown) => void;
  } | null = null
  private _publishRequestSeq = 0

  constructor(options: SfuClientOptions) {
    super()
    this._opts = {
      url: options.url,
      token: options.token ?? '',
      roomId: options.roomId ?? '',
      peerId: options.peerId ?? '',
      iceServers: options.iceServers ?? DEFAULT_ICE_SERVERS,
    }
  }

  get state(): SfuClientState {
    return this._state
  }
  get peerId(): string | null {
    return this._peerId
  }
  get roomId(): string | null {
    return this._roomId
  }

  /** Текущий roster: участники и их опубликованные треки. */
  getPeers(): SfuPeerDescriptor[] {
    return Array.from(this._peerTracks.entries()).map(([peerId, tracks]) => ({
      peerId,
      tracks: Array.from(tracks.entries()).map(([trackId, kind]) => ({ trackId, kind })),
    }))
  }

  /**
   * Stats peer connections: `publisher` и (опционально) один/все subscriber-ы.
   */
  async getStats(peerId?: string): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {}
    if (this._publisherPc) {
      result.publisher = await this._publisherPc.getStats()
    }
    if (peerId) {
      const pc = this._subscriberPcs.get(peerId)
      if (pc) {
        result[peerId] = await pc.getStats()
      }
    } else {
      for (const [id, pc] of this._subscriberPcs) {
        result[id] = await pc.getStats()
      }
    }

    return result
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async connect(): Promise<void> {
    if (this._destroyed) {
      throw new Error('Client destroyed')
    }
    if (this._state === 'connecting' || this._state === 'connected') {
      return
    }

    this._setState('connecting')

    return new Promise((resolve, reject) => {
      let settled = false
      let wasConnected = false
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null

      const ws = new WebSocket(this._opts.url)
      this._ws = ws

      // Снимаем таймер и подписку handshake. Вызывается и при завершении
      // попытки, и из destroy() — чтобы после уничтожения ничего не срабатывало.
      const clearHandshake = () => {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer)
          handshakeTimer = null
        }
        ws.removeEventListener('message', onReady)
        if (this._abortHandshake === abortHandshake) {
          this._abortHandshake = null
        }
      }

      // destroy() во время handshake: не отклоняем промис, а разблокируем
      // awaiter — клиент уже в состоянии 'closed', поэтому connect() резолвится.
      const abortHandshake = () => {
        clearHandshake()
        if (!settled) {
          settled = true
          resolve()
        }
      }
      this._abortHandshake = abortHandshake

      const fail = (reason: string) => {
        if (settled) {
          return
        }
        // После destroy() состояние уже 'closed' и отклонять промис нельзя:
        // завершаем его resolve-ом, чтобы awaiter не завис.
        if (this._destroyed) {
          settled = true
          clearHandshake()
          resolve()

          return
        }
        settled = true
        clearHandshake()

        try {
          ws.close()
        } catch { /* ignore */ }

        if (this._ws === ws) {
          this._ws = null
        }
        this._setState('failed')
        reject(new Error(reason))
      }

      const onReady = (event: MessageEvent) => {
        try {
          const msg = JSON.parse(event.data)
          if (this._ws === ws && msg.type === 'sfu:ready') {
            this._peerId = msg.peerId || this._opts.peerId || null
            this._roomId = msg.roomId || null
            wasConnected = true
            this._reconnectAttempts = 0
            clearHandshake()
            this._setState('connected')
            if (!settled) {
              settled = true
              resolve()
            }
          }
        } catch {
          // ошибки парсинга на этапе handshake игнорируем
        }
      }

      ws.onopen = () => {
        if (this._ws !== ws || this._destroyed) {
          return
        }
        // Отправляем join
        ws.send(JSON.stringify({
          type: 'sfu:join',
          roomId: this._opts.roomId,
          token: this._opts.token,
          peerId: this._opts.peerId || undefined,
        }))
      }

      ws.onmessage = (event) => {
        if (this._ws !== ws || this._destroyed) {
          return
        }
        this._handleMessage(event.data).catch((err) => {
          this.emit('error', { reason: `msg: ${err}` })
        })
      }

      ws.onclose = (event) => {
        if (this._ws !== ws) {
          return
        }
        this._ws = null

        if (this._destroyed) {
          this._setState('closed')

          return
        }

        // Сокет, не дошедший до sfu:ready, — это провал попытки, а не потеря
        // установленной сессии: отклоняем и отдаём решение вызывающему.
        if (!wasConnected) {
          fail('WebSocket closed before ready')

          return
        }

        this._closePeerConnections(false)
        this._setState('reconnecting')
        this.emit('disconnected', { reason: event.reason || `code_${event.code}` })
        this._scheduleReconnect()
      }

      ws.onerror = () => {
        // _ws уже присвоен; fail() всё равно должен отклонить handshake.
        if (!wasConnected) {
          fail('WebSocket connection failed')
        }
      }

      ws.addEventListener('message', onReady)

      handshakeTimer = setTimeout(() => {
        fail('SFU connect timeout')
      }, CONNECT_TIMEOUT_MS)
    })
  }

  /** Запланировать ограниченный backoff-реконнект после обрыва установленной сессии. */
  private _scheduleReconnect(): void {
    if (this._destroyed || this._reconnectTimer) {
      return
    }

    if (this._reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
      this._setState('failed')
      this.emit('error', { reason: 'reconnect_attempts_exhausted' })

      return
    }

    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this._reconnectAttempts, RECONNECT_MAX_MS)
    this._reconnectAttempts += 1

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      if (this._destroyed) {
        return
      }
      this.connect().catch(() => {
        // connect() падает только для сокета, не дошедшего до ready;
        // поэтому продолжаем backoff.
        this._scheduleReconnect()
      })
    }, delay)
  }

  /**
   * Опубликовать media-трек или весь стрим.
   * Переиспользует publisher PC и выполняет renegotiation.
   */
  async publish(trackOrStream: MediaStreamTrack | MediaStream): Promise<void> {
    if (this._destroyed) {
      return
    }

    const tracks: MediaStreamTrack[] = trackOrStream instanceof MediaStreamTrack
      ? [trackOrStream]
      : trackOrStream.getTracks()

    for (const track of tracks) {
      if (track.readyState === 'ended') {
        continue
      }
      if (!this._localTracks.some((existing) => existing.id === track.id)) {
        this._localTracks.push(track)
      }
    }

    await this._negotiatePublish()
  }

  /** Следующий offer стартует только после answer предыдущего. */
  private _negotiatePublish(before?: () => void): Promise<void> {
    const generation = this._generation
    this._publishChain = this._publishChain.catch(() => undefined).then(async () => {
      if (this._destroyed || generation !== this._generation || this._state !== 'connected') {
        return
      }
      before?.()
      if (!this._publisherPc) {
        this._publisherPc = this._createPeerConnection()
        this._setupPublisherPc(this._publisherPc)
      }
      const pc = this._publisherPc
      this._localTracks = this._localTracks.filter(track => track.readyState !== 'ended')
      const attached = new Set(pc.getSenders().map(sender => sender.track?.id))

      for (const [newId, oldId] of this._pendingTrackReplacements) {
        let sourceId = oldId
        const visited = new Set<string>([newId])

        while (!visited.has(sourceId) && this._pendingTrackReplacements.has(sourceId)) {
          visited.add(sourceId)
          sourceId = this._pendingTrackReplacements.get(sourceId)!
        }

        if (this._publisherSenders.has(sourceId)) {
          attached.add(newId)
        }
      }

      for (const track of this._localTracks) {
        if (!attached.has(track.id)) {
          this._publisherSenders.set(track.id, pc.addTrack(track))
        }
      }

      const offer = await pc.createOffer()
      if (generation !== this._generation) {
        return
      }
      await pc.setLocalDescription(offer)
      if (generation !== this._generation) {
        return
      }
      const requestId = `publish-${++this._publishRequestSeq}`
      const answer = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => this._settlePublish(new Error('SFU publish timeout')), SUBSCRIBE_TIMEOUT_MS)
        this._pendingPublish = { requestId, pc, timer, resolve, reject }
      })
      this._send({ type: 'sfu:publish', requestId, sdp: pc.localDescription?.sdp ?? '' })

      try {
        await answer
      } catch (err) {
        // Потерянный/отклонённый answer не оставляет PC в have-local-offer.
        if (generation === this._generation && pc.signalingState === 'have-local-offer') {
          await pc.setLocalDescription({ type: 'rollback' })
        }
        throw err
      }
    }).catch((err) => {
      if (!(err instanceof SubscriptionAborted)) {
        this.emit('error', { reason: `sfu_publish: ${err}` })
      }
    })

    return this._publishChain
  }

  private _settlePublish(error?: unknown): void {
    const pending = this._pendingPublish
    if (!pending) {
      return
    }
    clearTimeout(pending.timer)
    this._pendingPublish = null
    if (error) {
      pending.reject(error)
    } else {
      pending.resolve()
    }
  }

  /** Сменить источник существующего RTP sender без новых MID и SDP renegotiation. */
  async replaceTrack(oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack): Promise<void> {
    if (this._destroyed) {
      throw new Error('Client destroyed')
    }
    if (oldTrack.kind !== newTrack.kind) {
      throw new Error('Replacement track kind must match')
    }
    if (newTrack.readyState === 'ended') {
      throw new Error('Replacement track has ended')
    }
    if (!this._localTracks.some(track => track.id === oldTrack.id)) {
      throw new Error('Track is not published')
    }

    // Pending offer мог уже содержать прежний sender; смена источника ждёт answer.
    // Desired tracks обновляем сразу: reconnect должен восстановить новый источник.
    this._localTracks = this._localTracks.map(track => track.id === oldTrack.id ? newTrack : track)
    this._pendingTrackReplacements.set(newTrack.id, oldTrack.id)
    const generation = this._generation
    const replacement = this._publishChain.catch(() => undefined).then(async () => {
      if (this._destroyed) {
        throw new Error('Client destroyed')
      }
      if (generation !== this._generation || this._state !== 'connected') {
        return
      }
      const sender = this._publisherSenders.get(oldTrack.id)
      // Если предыдущий offer ещё не начинался, он уже использовал desired newTrack.
      if (!sender && this._publisherSenders.has(newTrack.id)) {
        return
      }
      if (!sender) {
        throw new Error('Published sender unavailable')
      }
      await sender.replaceTrack(newTrack)
      if (generation !== this._generation || this._destroyed) {
        return
      }
      this._publisherSenders.delete(oldTrack.id)
      this._publisherSenders.set(newTrack.id, sender)
      const producerId = this._producerIds.get(oldTrack.id)
      this._producerIds.delete(oldTrack.id)
      if (producerId) {
        this._producerIds.set(newTrack.id, producerId)
      }
    }).catch(error => {
      // При отказе replaceTrack рабочая камера остаётся и в desired state.
      this._localTracks = this._localTracks.map(track => track.id === newTrack.id ? oldTrack : track)
      throw error
    }).finally(() => {
      this._pendingTrackReplacements.delete(newTrack.id)
    })
    this._publishChain = replacement.catch(() => undefined)
    await replacement
  }

  /** Снять producer по server id; sender.track после removeTrack уже равен null. */
  async unpublish(trackOrSender: MediaStreamTrack | RTCRtpSender): Promise<void> {
    if (this._destroyed) {
      return
    }
    const sender = trackOrSender instanceof RTCRtpSender
      ? trackOrSender
      : this._publisherSenders.get(trackOrSender.id)
    const trackId = trackOrSender instanceof RTCRtpSender
      ? [...this._publisherSenders].find(([, value]) => value === sender)?.[0] ?? sender?.track?.id
      : trackOrSender.id
    if (!trackId || !this._localTracks.some(track => track.id === trackId)) {
      return
    }
    this._localTracks = this._localTracks.filter(track => track.id !== trackId)
    await this._negotiatePublish(() => {
      const attachedSender = this._publisherSenders.get(trackId)
      if (attachedSender && this._publisherPc) {
        this._publisherPc.removeTrack(attachedSender)
      }
      this._publisherSenders.delete(trackId)
      const producerId = this._producerIds.get(trackId)
      if (producerId) {
        this._send({ type: 'sfu:unpublish', trackId: producerId })
      }
      this._producerIds.delete(trackId)
    })
  }

  /**
   * Подписаться на треки указанного peer.
   * Обычно вызывается автоматически при roster/track-событиях.
   */
  async subscribe(targetPeerId: string): Promise<void> {
    if (this._destroyed) {
      return
    }
    await this._ensureSubscription(targetPeerId)
  }

  /**
   * Отписаться от всех треков peer.
   */
  unsubscribe(targetPeerId: string): void {
    this._subscriptionGenerations.set(targetPeerId, (this._subscriptionGenerations.get(targetPeerId) ?? 0) + 1)
    this._settleSubscription(targetPeerId, new SubscriptionAborted('unsubscribed'))
    const pc = this._subscriberPcs.get(targetPeerId)
    if (pc) {
      try {
        pc.close()
      } catch { /* ignore */ }

      this._subscriberPcs.delete(targetPeerId)
    }
    this._subscriptionChains.delete(targetPeerId)
    this._send({ type: 'sfu:unsubscribe', targetPeerId })
  }

  /**
   * Отправить данные в data channel.
   */
  sendMessage(payload: unknown): void {
    this._send({ type: 'sfu:message', payload })
  }

  /**
   * Закрыть соединение и освободить ресурсы.
   */
  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true

    // Отменяем незавершённый handshake до закрытия сокета: таймер не должен
    // позже перевести уничтоженный клиент в 'failed' и отклонить connect().
    this._abortHandshake?.()
    this._abortHandshake = null

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    this._reconnectAttempts = 0

    this._closePeerConnections(true)

    // Закрываем WS
    if (this._ws) {
      try {
        this._ws.close()
      } catch { /* ignore */ }

      this._ws = null
    }

    this._setState('closed')
  }

  /**
   * Отключиться от SFU, сохранив локальные media-треки.
   * В отличие от destroy(), не останавливает камеру/микрофон.
   */
  disconnect(): void {
    if (this._destroyed) {
      return
    }
    this._abortHandshake?.()
    this._abortHandshake = null
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    this._closePeerConnections(false)
    if (this._ws) {
      try {
        this._ws.close()
      } catch { /* ignore */ }

      this._ws = null
    }
    this._peerTracks.clear()
    this._hadSession = false
    this._setState('closed')
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private _send(message: Record<string, unknown>): void {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(message))
    }
  }

  private _createPeerConnection(): RTCPeerConnection {
    // SFU согласует BUNDLE. Собираем ICE один раз для всех треков соединения,
    // чтобы при одновременном входе и подписке не перегружать сигналинг.
    return new RTCPeerConnection({ iceServers: this._opts.iceServers, bundlePolicy: 'max-bundle' })
  }

  private _setupPublisherPc(pc: RTCPeerConnection): void {
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this._send({
          type: 'sfu:ice',
          candidate: event.candidate.candidate,
          transport: 'publisher',
        })
      }
    }

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        this.emit('error', { reason: 'Publisher connection failed' })
      }
    }
  }

  private _setupSubscriberPc(pc: RTCPeerConnection, targetPeerId: string): void {
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this._send({
          type: 'sfu:ice',
          candidate: event.candidate.candidate,
          transport: 'subscriber',
          targetPeerId,
        })
      }
    }
  }

  /**
   * Убедиться, что есть актуальная подписка на треки target.
   * Пересоздаёт subscriber PC при каждом изменении набора треков и ждёт answer
   * текущего offer, прежде чем начинать следующую пересборку.
   */
  /** Схлопываем серию track-published (audio + video) в один subscribe offer. */
  private _scheduleSubscription(targetPeerId: string, delayMs = 60): void {
    if (targetPeerId === this._peerId || this._destroyed) {
      return
    }
    const existing = this._subscriptionTimers.get(targetPeerId)
    if (existing) {
      clearTimeout(existing)
    }
    const generation = this._generation
    const timer = setTimeout(() => {
      this._subscriptionTimers.delete(targetPeerId)
      if (!this._destroyed && generation === this._generation && this._state === 'connected') {
        void this._ensureSubscription(targetPeerId)
      }
    }, delayMs)
    this._subscriptionTimers.set(targetPeerId, timer)
  }

  private _ensureSubscription(targetPeerId: string): Promise<void> {
    // Не подписываемся на собственные треки (roster включает себя).
    if (targetPeerId === this._peerId) {
      return Promise.resolve()
    }

    const generation = this._generation
    const subscriptionGeneration = this._subscriptionGenerations.get(targetPeerId) ?? 0
    const previous = this._subscriptionChains.get(targetPeerId) ?? Promise.resolve()
    const next = previous
      // Ошибка одной попытки не должна блокировать следующую.
      .catch(() => undefined)
      .then(() => {
        if (generation !== this._generation || subscriptionGeneration !== (this._subscriptionGenerations.get(targetPeerId) ?? 0)) {
          return
        }

        return this._negotiateSubscription(targetPeerId, generation, subscriptionGeneration)
      })
      .catch((err) => {
        // Штатная отмена (leave/reconnect) не должна шуметь ошибкой.
        if (err instanceof SubscriptionAborted) {
          return
        }
        this.emit('error', { reason: `sfu_subscribe: ${err}` })
      })

    this._subscriptionChains.set(targetPeerId, next)

    return next
  }

  /** Собрать recvonly-offer на текущий набор треков и дождаться answer. */
  private async _negotiateSubscription(targetPeerId: string, generation: number, subscriptionGeneration: number): Promise<void> {
    const current = () => !this._destroyed && generation === this._generation
      && subscriptionGeneration === (this._subscriptionGenerations.get(targetPeerId) ?? 0)
      && this._state === 'connected'
    if (!current()) {
      return
    }
    const tracks = this._peerTracks.get(targetPeerId)
    if (!tracks || tracks.size === 0) {
      return
    }

    // Пересоздаём transport целиком: так проще согласовать новый набор
    // recvonly-transceiver'ов без ручного m-line matching.
    const existing = this._subscriberPcs.get(targetPeerId)
    if (existing) {
      try {
        existing.close()
      } catch { /* ignore */ }

      this._subscriberPcs.delete(targetPeerId)
    }

    const pc = this._createPeerConnection()
    this._subscriberPcs.set(targetPeerId, pc)
    this._setupSubscriberPc(pc, targetPeerId)

    pc.ontrack = (event) => {
      this.emit('track', { peerId: targetPeerId, track: event.track, streams: event.streams })
    }

    const trackIds: string[] = []

    for (const [trackId, kind] of tracks) {
      pc.addTransceiver(kind === 'audio' ? 'audio' : 'video', { direction: 'recvonly' })
      trackIds.push(trackId)
    }

    const offer = await pc.createOffer()
    if (!current()) {
      return
    }
    await pc.setLocalDescription(offer)
    if (!current()) {
      return
    }

    const requestId = `${++this._subscriptionRequestSeq}`
    const answer = new Promise<void>((resolve, reject) => {
      // Авто-таймер: без ответа цепочка не должна зависнуть навсегда.
      const timer = setTimeout(() => {
        this._pendingSubscriptions.delete(targetPeerId)
        reject(new Error('SFU subscribe timeout'))
      }, SUBSCRIBE_TIMEOUT_MS)
      this._pendingSubscriptions.set(targetPeerId, { requestId, timer, resolve, reject })
    })

    this._send({
      type: 'sfu:subscribe',
      targetPeerId,
      requestId,
      trackIds,
      sdp: pc.localDescription?.sdp ?? '',
    })

    await answer
  }

  /**
   * Завершить ожидание answer на subscribe.
   *
   * @param targetPeerId peer, чей subscribe снимаем
   * @param error если задан — отклонить ожидание; иначе разрешить
   */
  private _settleSubscription(targetPeerId: string, error?: unknown): void {
    const pending = this._pendingSubscriptions.get(targetPeerId)
    if (!pending) {
      return
    }
    clearTimeout(pending.timer)
    this._pendingSubscriptions.delete(targetPeerId)
    if (error) {
      pending.reject(error)
    } else {
      pending.resolve()
    }
  }

  /** Снять все ожидания answer (реконнект, destroy, disconnect). */
  private _settleAllSubscriptions(error?: unknown): void {
    for (const targetPeerId of [...this._pendingSubscriptions.keys()]) {
      this._settleSubscription(targetPeerId, error)
    }
  }

  private _addRemoteTrack(peerId: string, trackId: string, kind: 'audio' | 'video'): void {
    const tracks = this._peerTracks.get(peerId) ?? new Map<string, 'audio' | 'video'>()
    tracks.set(trackId, kind)
    this._peerTracks.set(peerId, tracks)
  }

  private _removeRemotePeer(peerId: string): void {
    const timer = this._subscriptionTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this._subscriptionTimers.delete(peerId)
    }
    this._subscriptionGenerations.set(peerId, (this._subscriptionGenerations.get(peerId) ?? 0) + 1)
    this._subscriptionChains.delete(peerId)
    this._peerTracks.delete(peerId)
    this._settleSubscription(peerId, new SubscriptionAborted('remote peer left'))
    const pc = this._subscriberPcs.get(peerId)
    if (pc) {
      try {
        pc.close()
      } catch { /* ignore */ }

      this._subscriberPcs.delete(peerId)
    }
  }

  private _closePeerConnections(stopTracks: boolean): void {
    this._generation += 1
    this._publishChain = Promise.resolve()

    for (const timer of this._subscriptionTimers.values()) {
      clearTimeout(timer)
    }

    this._subscriptionTimers.clear()
    this._subscriptionChains.clear()
    this._subscriptionGenerations.clear()
    this._producerIds.clear()
    this._settlePublish(new SubscriptionAborted('SFU connection closed'))
    if (stopTracks) {
      for (const track of this._localTracks) {
        track.stop()
      }

      this._localTracks = []
    }
    this._settleAllSubscriptions(new SubscriptionAborted('SFU connection closed'))
    if (this._publisherPc) {
      try {
        this._publisherPc.close()
      } catch { /* ignore */ }

      this._publisherPc = null
    }
    this._publisherSenders.clear()

    for (const pc of this._subscriberPcs.values()) {
      try {
        pc.close()
      } catch { /* ignore */ }
    }

    this._subscriberPcs.clear()
  }

  /** Восстановить публикацию и подписки после реконнекта. */
  private _restoreState(): void {
    // Сервер закрыл прежние транспорты при разрыве WS — пересоздаём локально.
    this._closePeerConnections(false)

    this._localTracks = this._localTracks.filter(track => track.readyState !== 'ended')
    if (this._localTracks.length > 0) {
      void this._negotiatePublish()
    }

    for (const peerId of this._peerTracks.keys()) {
      void this._ensureSubscription(peerId)
    }
  }

  private async _handleMessage(raw: string): Promise<void> {
    let msg: Record<string, unknown>

    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }

    switch (msg.type) {
      case 'sfu:ready': {
        this._peerId = (msg.peerId as string) || null
        this._roomId = (msg.roomId as string) || null

        // Roster приходит и при первом join, и при восстановлении после
        // реконнекта: синхронизируем подписки/публикации.
        const peers = Array.isArray(msg.peers) ? msg.peers as Array<{ peerId: string; tracks?: SfuTrackDescriptor[] }> : []
        this._peerTracks.clear()

        for (const peer of peers) {
          if (!peer?.peerId) {
            continue
          }
          const tracks = new Map<string, 'audio' | 'video'>()

          for (const track of peer.tracks ?? []) {
            if (track?.trackId) {
              tracks.set(track.trackId, track.kind === 'audio' ? 'audio' : 'video')
            }
          }

          this._peerTracks.set(peer.peerId, tracks)
        }

        this._setState('connected')
        this.emit('connected', {
          peerId: this._peerId ?? '',
          roomId: this._roomId ?? '',
          peers: this.getPeers(),
        })

        if (this._hadSession || this._localTracks.length > 0) {
          this._restoreState()
        } else {
          for (const peerId of this._peerTracks.keys()) {
            void this._ensureSubscription(peerId)
          }
        }
        this._hadSession = true
        break
      }

      case 'sfu:peer-joined': {
        const peerId = msg.peerId as string
        if (!peerId) {
          break
        }
        this._peerTracks.set(peerId, this._peerTracks.get(peerId) ?? new Map())
        this.emit('peerjoined', { peerId })
        break
      }

      case 'sfu:peer-left': {
        const peerId = msg.peerId as string
        if (!peerId) {
          break
        }
        this._removeRemotePeer(peerId)
        this.emit('peerleft', { peerId })
        break
      }

      case 'sfu:track-published': {
        const peerId = msg.peerId as string
        const trackId = msg.trackId as string
        const kind = (msg.kind as 'audio' | 'video') ?? 'video'
        if (!peerId || !trackId) {
          break
        }
        this._addRemoteTrack(peerId, trackId, kind === 'audio' ? 'audio' : 'video')
        this.emit('trackpublished', { peerId, trackId, kind: kind === 'audio' ? 'audio' : 'video' })
        this._scheduleSubscription(peerId)
        break
      }

      case 'sfu:track-unpublished': {
        const peerId = msg.peerId as string
        const trackId = msg.trackId as string
        if (!peerId || !trackId) {
          break
        }
        const tracks = this._peerTracks.get(peerId)
        if (tracks) {
          tracks.delete(trackId)
          if (tracks.size === 0) {
            this._removeRemotePeer(peerId)
          } else {
            void this._ensureSubscription(peerId)
          }
        }
        this.emit('trackunpublished', { peerId, trackId })
        break
      }

      case 'sfu:published': {
        const pending = this._pendingPublish
        if (!pending || pending.requestId !== msg.requestId || !msg.sdp) {
          break
        }

        try {
          await pending.pc.setRemoteDescription({
            type: 'answer',
            sdp: typeof msg.sdp === 'string' ? msg.sdp : (msg.sdp as RTCSessionDescriptionInit).sdp ?? '',
          })
          await this._flushPendingIce(pending.pc)
          if (this._pendingPublish !== pending) {
            break
          }
          const tracks = Array.isArray(msg.tracks) ? msg.tracks as Array<{ mid: string; trackId: string }> : []

          for (const transceiver of pending.pc.getTransceivers()) {
            const localTrackId = transceiver.sender.track?.id
            const producer = tracks.find(track => track.mid === transceiver.mid)
            if (localTrackId && producer?.trackId) {
              this._producerIds.set(localTrackId, producer.trackId)
            }
          }

          this._settlePublish()
        } catch (err) {
          if (this._pendingPublish === pending) {
            this._settlePublish(err)
          }
        }

        break
      }

      case 'sfu:error': {
        const error = new Error(String(msg.reason ?? 'SFU signalling failed'))
        if (this._pendingPublish && this._pendingPublish.requestId === msg.requestId) {
          this._settlePublish(error)
        } else if (typeof msg.targetPeerId === 'string' && this._pendingSubscriptions.get(msg.targetPeerId)?.requestId === msg.requestId) {
          this._settleSubscription(msg.targetPeerId, error)
        } else {
          this.emit('error', { reason: error.message })
        }
        break
      }

      case 'sfu:subscribed': {
        // SFU прислал SDP для subscriber
        const targetPeerId = msg.targetPeerId as string
        const sdp = msg.sdp
        const pc = this._subscriberPcs.get(targetPeerId)
        if (!pc || !sdp) {
          break
        }

        const pending = this._pendingSubscriptions.get(targetPeerId)
        // Ответ должен относиться к актуальному запросу: за время round-trip
        // набор треков мог измениться и subscriber уже пересобран.
        if (!pending || pending.requestId !== (msg.requestId as string | undefined)) {
          break
        }

        try {
          await pc.setRemoteDescription({
            type: 'answer',
            sdp: typeof sdp === 'string' ? sdp : (sdp as RTCSessionDescriptionInit).sdp ?? '',
          })
          await this._flushPendingIce(pc)
          if (this._pendingSubscriptions.get(targetPeerId) === pending) {
            this._settleSubscription(targetPeerId)
          }
        } catch (err) {
          // Ошибку отдаём через _settleSubscription: ожидание завершится, а
          // следующая (уже актуальная) пересборка продолжит цепочку.
          if (this._pendingSubscriptions.get(targetPeerId) === pending) {
            this._settleSubscription(targetPeerId, err)
          }
        }

        break
      }

      case 'sfu:message': {
        this.emit('message', {
          from: (msg.from as string) || '',
          payload: msg.payload,
        })
        break
      }

      case 'sfu:ice': {
        const candidate = parseIceCandidate(msg.candidate)
        let pc: RTCPeerConnection | null | undefined
        if (msg.transport === 'publisher') {
          pc = this._publisherPc
        } else if (msg.transport === 'subscriber' && typeof msg.targetPeerId === 'string') {
          pc = this._subscriberPcs.get(msg.targetPeerId)
        }
        if (pc && candidate) {
          if (!pc.remoteDescription) {
            const queue = this._pendingIce.get(pc) ?? []
            queue.push(candidate)
            this._pendingIce.set(pc, queue)
          } else {
            await addRemoteCandidate(pc, candidate)
          }
        }
        break
      }
    }
  }

  private async _flushPendingIce(pc: RTCPeerConnection): Promise<void> {
    const queue = this._pendingIce.get(pc)
    if (!queue || queue.length === 0) {
      return
    }
    this._pendingIce.delete(pc)

    for (const candidate of queue) {
      await addRemoteCandidate(pc, candidate)
    }
  }

  private _setState(next: SfuClientState): void {
    const prev = this._state
    if (prev === next) {
      return
    }
    this._state = next
    this.emit('statechange', { from: prev, to: next })
  }
}
