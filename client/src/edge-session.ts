/*
 * @raylay-io/client — EdgeSession
 * Standalone P2P WebRTC-сессия без зависимости от RaylayClient или WebSocket.
 *
 * Поддерживает half-trickle ICE (все кандидаты в offer/answer),
 * публикацию media-треков, ICE restart, perfect negotiation с transport.
 *
 * @example
 * ```ts
 * // Host side — подготовка
 * const host = new EdgeSession({ iceServers: [{ urls: 'turns:turn.example.com:5349', username, credential }] });
 * await host.prepare();
 * const info = host.getConnectionInfo(); // base64, можно отправить через любой канал
 *
 * // Сторона клиента — подключение
 * const client = new EdgeSession();
 * await client.join(info);
 *
 * // Публикация медиа
 * client.publish(cameraStream);
 *
 * // Получение удалённого трека
 * host.on('track', ({ streams }) => { video.srcObject = streams[0]; });
 * ```
 */

import type { IceServerProvider } from './ice-servers.js'
import { TypedEmitter } from './emitter.js'
import type { SignalingMessage, TransportAdapter } from './transport-adapter.js'
import { decodeConnectionInfo, encodeCompactConnectionInfo } from './connection-info.js'

// ─── Типы ───────────────────────────────────────────────────────────────────

export interface EdgeSessionOptions {
  /** ICE-серверы (STUN/TURN) */
  iceServers?: RTCIceServer[];
  /** Общий поставщик краткоживущих ICE credentials; жизненным циклом владеет вызывающая сторона. */
  iceServerProvider?: IceServerProvider;
  /** Политика ICE-транспорта */
  iceTransportPolicy?: RTCIceTransportPolicy;
  /** Политика BUNDLE */
  bundlePolicy?: RTCBundlePolicy;
  /** Политика RTCP-MUX */
  rtcpMuxPolicy?: RTCRtcpMuxPolicy;
  /** Таймаут half-trickle ICE-сбора (мс, по умолч. 3000) */
  halfTrickleTimeoutMs?: number;
  /** Автоматический ICE restart при failed (по умолч. true) */
  autoRestartIce?: boolean;
  /** Произвольные метаданные */
  metadata?: Record<string, unknown>;
  /** Опциональный transport для live-signalling */
  transport?: TransportAdapter;
  /** ID текущего peer */
  peerId?: string;
  /** ID целевого peer */
  targetPeerId?: string;
  /** Роль perfect negotiation (по умолч. определяется по peerId) */
  polite?: boolean;
  /** Интервал батчинга ICE-кандидатов (мс).
   *  Если задан, кандидаты собираются и отправляются одной пачкой.
   *  По умолч. 0 — отправлять по одному. */
  iceBatchMs?: number;
  /** Закрывать signalling transport вместе с сессией (по умолчанию нет: mesh делит его между peer). */
  destroyTransportOnClose?: boolean;
  /** Надёжный упорядоченный DataChannel для сигналинга соседей; прежний default — false. */
  dataChannelOrdered?: boolean;
  /** Выключить для mesh: один локальный track может принадлежать нескольким сессиям. */
  stopLocalTracksOnClose?: boolean;
  /** Выключить, когда offer/answer управляет внешний менеджер ручного знакомства. */
  autoNegotiate?: boolean;
}

/** Внутренний формат connection info после prepare/join */
export interface EdgeConnectionInfoPayload {
  version: 1;
  type: 'offer' | 'answer';
  sdp: RTCSessionDescriptionInit;
  iceCandidates: RTCIceCandidateInit[];
  metadata?: Record<string, unknown>;
}

export interface EdgeSessionEventMap {
  /** Входящий медиа-трек от удалённого peer */
  track: RTCTrackEvent;
  /** Изменение состояния соединения */
  connectionstatechange: RTCPeerConnectionState;
  /** Изменение ICE-соединения */
  iceconnectionstatechange: RTCIceConnectionState;
  /** Изменение signalling-состояния */
  signalingstatechange: RTCSignalingState;
  /** Новый ICE-кандидат (при live-signalling) */
  icecandidate: RTCIceCandidate;
  /** Ошибка */
  error: { reason: string };
  /** Сессия закрыта */
  close: void;
  /** Состояние видео-трека удалённой стороны (mute/unmute) */
  remotevideo: { enabled: boolean };
  /** Состояние аудио-трека удалённой стороны (mute/unmute) */
  remoteaudio: { enabled: boolean };
  /** Входящие данные через WebRTC DataChannel (P2P, без транспорта) */
  data: unknown;
}

export interface EdgeSessionDebugInfo {
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  signalingState: RTCSignalingState;
  dataChannelState: RTCDataChannelState | 'closed';
}

// ─── Defaults ───────────────────────────────────────────────────────────────

// Явная конфигурация обязательна: SDK не направляет production-трафик в чужой STUN.
const DEFAULT_ICE_SERVERS: RTCIceServer[] = []

const HALF_TRICKLE_TIMEOUT = 3000

// ─── EdgeSession ────────────────────────────────────────────────────────────

/**
 * Standalone P2P WebRTC-сессия.
 *
 * Работает в двух режимах:
 * - **manual** (без transport): обмен connection info через внешний канал
 * - **live** (с transport): автоматический обмен offer/answer/ice через адаптер
 *
 * Не зависит от RaylayClient, React, Vue или WebSocket.
 */
export class EdgeSession extends TypedEmitter<EdgeSessionEventMap> {
  private _pc: RTCPeerConnection
  private _senders: Map<string, RTCRtpSender> = new Map()
  private _collectedCandidates: RTCIceCandidateInit[] = []
  private _connectionInfo: EdgeConnectionInfoPayload | null = null
  private _remoteDescriptionSet = false
  private _destroyed = false

  // Perfect negotiation state
  private _polite: boolean
  private _ignoreOffer = false
  private _pendingIce: RTCIceCandidateInit[] = []
  private _messageChain: Promise<void> = Promise.resolve()

  // ICE batching
  private _iceBatchTimer: ReturnType<typeof setTimeout> | null = null
  private _batchedCandidates: RTCIceCandidateInit[] = []

  // DataChannel для P2P-данных (чат, метаданные — без signalling-транспорта)
  private _dataChannel: RTCDataChannel | null = null

  private readonly _opts: Required<Omit<EdgeSessionOptions, 'iceServerProvider' | 'transport' | 'peerId' | 'targetPeerId' | 'polite'>>
  private readonly _transport: TransportAdapter | null
  private readonly _iceServerProvider: IceServerProvider | null
  private _iceConfiguration: Promise<void> | null = null
  private readonly _onIceRefresh = ({ iceServers }: { iceServers: RTCIceServer[] }) => {
    if (this._destroyed) {
      return
    }

    try {
      this._applyIceServers(iceServers)
    } catch {
      this.emit('error', { reason: 'ICE server configuration update failed' })
    }
  }
  private readonly _onIceProviderError = () => {
    if (!this._destroyed) {
      this.emit('error', { reason: 'ICE server credentials refresh failed' })
    }
  }
  readonly peerId: string | null
  readonly targetPeerId: string | null

  constructor(options: EdgeSessionOptions = {}) {
    super()

    this._opts = {
      iceServers: options.iceServers ?? DEFAULT_ICE_SERVERS,
      iceTransportPolicy: options.iceTransportPolicy ?? 'all',
      bundlePolicy: options.bundlePolicy ?? 'balanced',
      rtcpMuxPolicy: options.rtcpMuxPolicy ?? 'require',
      halfTrickleTimeoutMs: options.halfTrickleTimeoutMs ?? HALF_TRICKLE_TIMEOUT,
      autoRestartIce: options.autoRestartIce ?? true,
      iceBatchMs: options.iceBatchMs ?? 0,
      metadata: options.metadata ?? {},
      destroyTransportOnClose: options.destroyTransportOnClose ?? false,
      dataChannelOrdered: options.dataChannelOrdered ?? false,
      stopLocalTracksOnClose: options.stopLocalTracksOnClose ?? true,
      autoNegotiate: options.autoNegotiate ?? true,
    }

    this._iceServerProvider = options.iceServerProvider ?? null
    this._transport = options.transport ?? null
    this.peerId = options.peerId ?? null
    this.targetPeerId = options.targetPeerId ?? null

    // Deterministic politeness: меньший peerId — polite
    if (options.polite !== undefined) {
      this._polite = options.polite
    } else if (this.peerId && this.targetPeerId) {
      this._polite = this.peerId < this.targetPeerId
    } else {
      this._polite = true
    }

    this._pc = this._createPeerConnection()
    this._iceServerProvider?.on('refresh', this._onIceRefresh)
    this._iceServerProvider?.on('error', this._onIceProviderError)

    this._transport?.onMessage(this._onSignal, false)
  }

  private readonly _onSignal = (msg: SignalingMessage): void => {
    if (this._destroyed || (msg.to && this.peerId && msg.to !== this.peerId) ||
      (msg.from && this.targetPeerId && msg.from !== this.targetPeerId)) {
      return
    }
    this._messageChain = this._messageChain.then(() => this._handleTransportMessage(msg)).catch((err) => {
      this.emit('error', { reason: `transport_msg: ${err}` })
    })
  }

  get connectionState(): RTCPeerConnectionState {
    return this._pc.connectionState
  }

  get iceConnectionState(): RTCIceConnectionState {
    return this._pc.iceConnectionState
  }

  get signalingState(): RTCSignalingState {
    return this._pc.signalingState
  }

  get dataChannelState(): RTCDataChannelState | 'closed' {
    return this._dataChannel?.readyState ?? 'closed'
  }

  getDebugInfo(): EdgeSessionDebugInfo {
    return {
      connectionState: this.connectionState,
      iceConnectionState: this.iceConnectionState,
      signalingState: this.signalingState,
      dataChannelState: this.dataChannelState,
    }
  }

  // ── Manual mode ──────────────────────────────────────────────────────────

  /**
   * Создать offer, собрать half-trickle ICE и перевести сессию в готовность.
   */
  async prepare(): Promise<void> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }

    await this._ensureIceConfiguration()
    this._ensureDataChannel()

    const offer = await this._pc.createOffer()
    await this._pc.setLocalDescription(offer)

    await this._waitForIceGathering()

    this._connectionInfo = this._buildConnectionInfo('offer')
  }

  /**
   * Получить connection info для передачи удалённому peer.
   * Должен быть вызван после prepare() (manual mode) или join().
   */
  getConnectionInfo(): string {
    if (!this._connectionInfo) {
      throw new Error('No connection info available')
    }

    return this._encodeConnectionInfo(this._connectionInfo)
  }

  /** Компактный UTF-8 формат для QR; размер проверяется до показа пользователю. */
  async getCompactConnectionInfo(maxBytes = 2500): Promise<string> {
    if (!this._connectionInfo) {
      throw new Error('No connection info available')
    }

    return encodeCompactConnectionInfo(this._connectionInfo, maxBytes)
  }

  /** Завершить ручной обмен offer/answer с включёнными ICE-кандидатами. */
  async acceptAnswer(encoded: string): Promise<void> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    const info = await decodeConnectionInfo(encoded)
    if (info.type !== 'answer') {
      throw new Error('Expected answer connection info')
    }
    await this.setRemoteDescription(info.sdp)

    for (const candidate of info.iceCandidates) {
      await this._pc.addIceCandidate(candidate)
    }
  }

  /**
   * Принять входящее соединение: декодировать connection info,
   * установить remote description, создать answer, собрать ICE.
   *
   * Возвращает connection info для ответа обратно.
   */
  async join(encoded: string): Promise<string> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }

    const info = await decodeConnectionInfo(encoded)
    if (info.type !== 'offer') {
      throw new Error('Expected offer connection info')
    }
    await this._ensureIceConfiguration()
    const description = new RTCSessionDescription(info.sdp)

    await this._pc.setRemoteDescription(description)
    this._remoteDescriptionSet = true

    // Добавляем ICE-кандидаты из offer
    for (const candidate of info.iceCandidates) {
      try {
        await this._pc.addIceCandidate(candidate)
      } catch {
        // ignore — кандидат может быть уже неактуален
      }
    }

    const answer = await this._pc.createAnswer()
    await this._pc.setLocalDescription(answer)

    await this._waitForIceGathering()

    this._connectionInfo = this._buildConnectionInfo('answer')

    return this._encodeConnectionInfo(this._connectionInfo)
  }

  /**
   * Применить удалённый SDP (offer или answer) без создания нового offer.
   * Полезно при manual mode, когда offer уже отправлен, а answer пришёл отдельно.
   */
  async setRemoteDescription(sdp: RTCSessionDescriptionInit): Promise<void> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    await this._pc.setRemoteDescription(new RTCSessionDescription(sdp))
    this._remoteDescriptionSet = true
  }

  /**
   * Создать SDP offer для in-band renegotiation (например, поверх уже открытого DataChannel
   * при включении микрофона/камеры после первоначального обмена).
   */
  async createRenegotiationOffer(): Promise<RTCSessionDescriptionInit> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    const offer = await this._pc.createOffer()
    await this._pc.setLocalDescription(offer)

    return { type: offer.type, sdp: offer.sdp }
  }

  /**
   * Принять in-band renegotiation offer и вернуть SDP answer.
   */
  async acceptRenegotiationOffer(offer: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    await this._pc.setRemoteDescription(new RTCSessionDescription(offer))
    this._remoteDescriptionSet = true
    const answer = await this._pc.createAnswer()
    await this._pc.setLocalDescription(answer)

    return { type: answer.type, sdp: answer.sdp }
  }

  /**
   * Получить статистику соединения (RTCStatsReport).
   * Пробрасывает pc.getStats() для оценки качества: RTT, packet loss, bitrate.
   */
  async getStats(): Promise<RTCStatsReport> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }

    return this._pc.getStats()
  }

  // ── Media ────────────────────────────────────────────────────────────────

  /**
   * Опубликовать media-трек или все треки из MediaStream.
   * Возвращает массив RTCRtpSender.
   */
  publish(trackOrStream: MediaStreamTrack | MediaStream): RTCRtpSender[] {
    if (this._destroyed) {
      return []
    }

    const tracks: MediaStreamTrack[] = trackOrStream instanceof MediaStreamTrack
      ? [trackOrStream]
      : trackOrStream.getTracks()

    const senders: RTCRtpSender[] = []

    for (const track of tracks) {
      const sender = this._pc.addTrack(track, trackOrStream instanceof MediaStream
        ? trackOrStream
        : new MediaStream([track]))
      this._senders.set(track.id, sender)
      senders.push(sender)
    }

    return senders
  }

  /** Сменить источник существующего sender без повторного согласования SDP. */
  async replaceTrack(oldTrack: MediaStreamTrack, newTrack: MediaStreamTrack): Promise<void> {
    const sender = this._senders.get(oldTrack.id)
    if (!sender || this._destroyed) {
      throw new Error('Published sender unavailable')
    }

    await sender.replaceTrack(newTrack)
    if (!this._destroyed && this._senders.get(oldTrack.id) === sender) {
      this._senders.delete(oldTrack.id)
      this._senders.set(newTrack.id, sender)
    }
  }

  /**
   * Отписаться от публикации трека по sender или track.
   */
  unpublish(senderOrTrack: RTCRtpSender | MediaStreamTrack): void {
    if (this._destroyed) {
      return
    }

    const sender = senderOrTrack instanceof RTCRtpSender
      ? senderOrTrack
      : this._senders.get(senderOrTrack.id)

    if (!sender) {
      return
    }

    try {
      this._pc.removeTrack(sender)
    } catch {
      // ignore — возможно, уже удалён
    }

    // Удаляем из карты senders
    for (const [id, s] of this._senders) {
      if (s === sender) {
        this._senders.delete(id)
        break
      }
    }
  }

  // ── DataChannel ─────────────────────────────────────────────────────────

  /**
   * Отправить произвольные данные через WebRTC DataChannel (P2P).
   * Данные идут напрямую между peer'ами, минуя signalling-транспорт.
   * Работает только после установки DataChannel (readyState === 'open').
   * Возвращает true если данные ушли через DataChannel, false если канал не готов.
   */
  sendData(data: unknown): boolean {
    if (this._destroyed || !this._dataChannel || this._dataChannel.readyState !== 'open') {
      return false
    }

    try {
      this._dataChannel.send(JSON.stringify(data))

      return true
    } catch {
      return false
    }
  }

  // ── ICE restart ──────────────────────────────────────────────────────────

  /**
   * Перезапустить ICE (renegotiation).
   * При manual mode возвращает обновлённую connection info.
   */
  async restartIce(): Promise<string | null> {
    if (this._destroyed) {
      return null
    }

    await this._ensureIceConfiguration()
    this._pc.restartIce()
    const offer = await this._pc.createOffer()
    await this._pc.setLocalDescription(offer)
    await this._waitForIceGathering()

    this._connectionInfo = this._buildConnectionInfo('offer')

    return this._encodeConnectionInfo(this._connectionInfo)
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Закрыть сессию: остановить все треки, закрыть соединение.
   */
  close(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true
    this._transport?.offMessage?.(this._onSignal)
    this._iceServerProvider?.off('refresh', this._onIceRefresh)
    this._iceServerProvider?.off('error', this._onIceProviderError)

    // Останавливаем локальные треки
    for (const sender of this._opts.stopLocalTracksOnClose ? this._pc.getSenders() : []) {
      try {
        sender.track?.stop()
      } catch {
        // ignore
      }
    }

    try {
      this._pc.close()
    } catch {
      // ignore
    }

    if (this._iceBatchTimer) {
      clearTimeout(this._iceBatchTimer)
      this._iceBatchTimer = null
    }

    if (this._dataChannel) {
      try {
        this._dataChannel.close()
      } catch { /* ignore */ }

      this._dataChannel = null
    }

    // Transport обычно общий для всех EdgeSession одной mesh-комнаты; его
    // жизненным циклом владеет вызывающая сторона, а не отдельный peer.
    if (this._opts.destroyTransportOnClose) {
      this._transport?.destroy?.()
    }
    // Эмитим до снятия слушателей, иначе подписчики не получат 'close'.
    this.emit('close', undefined as never)
    this.removeAllListeners()
  }

  // ── Private ──────────────────────────────────────────────────────────────

  private _applyIceServers(iceServers: RTCIceServer[]): void {
    this._opts.iceServers = iceServers
    this._pc.setConfiguration({
      iceServers,
      iceTransportPolicy: this._opts.iceTransportPolicy,
      bundlePolicy: this._opts.bundlePolicy,
      rtcpMuxPolicy: this._opts.rtcpMuxPolicy,
    })
  }

  private async _ensureIceConfiguration(): Promise<void> {
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
    if (!this._iceServerProvider) {
      return
    }
    if (!this._iceConfiguration) {
      this._iceConfiguration = this._iceServerProvider.get().then(iceServers => {
        if (this._destroyed) {
          throw new Error('Session destroyed')
        }
        this._applyIceServers(iceServers)
      }).finally(() => {
        this._iceConfiguration = null
      })
    }
    await this._iceConfiguration
    if (this._destroyed) {
      throw new Error('Session destroyed')
    }
  }

  private _createPeerConnection(): RTCPeerConnection {
    const pc = new RTCPeerConnection({
      iceServers: this._opts.iceServers,
      iceTransportPolicy: this._opts.iceTransportPolicy,
      bundlePolicy: this._opts.bundlePolicy,
      rtcpMuxPolicy: this._opts.rtcpMuxPolicy,
    })

    // Пробрасываем медиа-треки и отслеживаем mute/unmute удалённых треков
    pc.ontrack = (event) => {
      this.emit('track', event)

      for (const stream of event.streams) {
        for (const track of stream.getTracks()) {
          if (track.kind === 'video') {
            this.emit('remotevideo', { enabled: !track.muted })
            track.onmute = () => this.emit('remotevideo', { enabled: false })
            track.onunmute = () => this.emit('remotevideo', { enabled: true })
          } else if (track.kind === 'audio') {
            this.emit('remoteaudio', { enabled: !track.muted })
            track.onmute = () => this.emit('remoteaudio', { enabled: false })
            track.onunmute = () => this.emit('remoteaudio', { enabled: true })
          }
        }
      }
    }

    // ICE-кандидаты: с батчингом (если iceBatchMs > 0) или сразу
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        const candidate = event.candidate.toJSON()
        this._collectedCandidates.push(candidate)

        if (this._transport) {
          if (this._opts.iceBatchMs && this._opts.iceBatchMs > 0) {
            this._batchedCandidates.push(candidate)
            if (!this._iceBatchTimer) {
              this._iceBatchTimer = setTimeout(() => {
                this._iceBatchTimer = null
                const batch = this._batchedCandidates.splice(0)
                if (batch.length > 0 && this._transport) {
                  this._transport.send({
                    type: 'ice',
                    payload: batch,
                    from: this.peerId ?? undefined,
                    to: this.targetPeerId ?? undefined,
                  })
                }
              }, this._opts.iceBatchMs)
            }
          } else {
            this._transport.send({
              type: 'ice',
              payload: candidate,
              from: this.peerId ?? undefined,
              to: this.targetPeerId ?? undefined,
            })
          }
        }
      }
    }

    // Perfect negotiation: create offer when new tracks are added
    pc.onnegotiationneeded = () => {
      // SLD и входящие offer/answer не должны обгонять друг друга, особенно
      // при одновременной повторной публикации после восстановления сигналинга.
      this._messageChain = this._messageChain.then(async () => {
        if (this._destroyed || !this._transport || !this._opts.autoNegotiate || pc.signalingState !== 'stable') {
          return
        }

        await this._ensureIceConfiguration()
        this._ensureDataChannel()
        await pc.setLocalDescription()
        if (!this._destroyed && pc.localDescription?.type === 'offer') {
          this._transport.send({
            type: 'offer',
            payload: { sdp: pc.localDescription.sdp, type: pc.localDescription.type },
            from: this.peerId ?? undefined,
            to: this.targetPeerId ?? undefined,
          })
        }
      }).catch((err) => {
        this.emit('error', { reason: `negotiationneeded: ${err}` })
      })
    }

    // State change отслеживание
    pc.onconnectionstatechange = () => {
      this.emit('connectionstatechange', pc.connectionState)

      if (pc.connectionState === 'failed' && this._opts.autoRestartIce && !this._destroyed) {
        this.restartIce().catch((err) => {
          this.emit('error', { reason: `ice_restart: ${err}` })
        })
      }
    }

    pc.oniceconnectionstatechange = () => {
      this.emit('iceconnectionstatechange', pc.iceConnectionState)
    }

    pc.onsignalingstatechange = () => {
      this.emit('signalingstatechange', pc.signalingState)
    }

    // DataChannel — принимаем канал от удалённой стороны
    pc.ondatachannel = (event) => {
      this._setupDataChannel(event.channel)
    }

    return pc
  }

  /**
   * Дождаться завершения сбора ICE-кандидатов (half-trickle).
   */
  private _waitForIceGathering(): Promise<void> {
    if (this._pc.iceGatheringState === 'complete') {
      return Promise.resolve()
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        resolve()
      }, this._opts.halfTrickleTimeoutMs)

      this._pc.onicegatheringstatechange = () => {
        if (this._pc.iceGatheringState === 'complete') {
          clearTimeout(timeout)
          resolve()
        }
      }
    })
  }

  private _buildConnectionInfo(type: 'offer' | 'answer'): EdgeConnectionInfoPayload {
    return {
      version: 1,
      type,
      sdp: {
        sdp: this._pc.localDescription!.sdp,
        type: this._pc.localDescription!.type,
      },
      iceCandidates: [...this._collectedCandidates],
      metadata: this._opts.metadata,
    }
  }

  private _encodeConnectionInfo(info: EdgeConnectionInfoPayload): string {
    const json = JSON.stringify(info)

    return btoa(json)
  }

  /**
   * Обработка входящего signalling-сообщения (live mode).
   */
  private async _handleTransportMessage(msg: SignalingMessage): Promise<void> {
    // close() мог произойти, пока сообщение ждало в очереди.
    if (this._destroyed) {
      return
    }

    switch (msg.type) {
      case 'offer': {
        await this._ensureIceConfiguration()
        // Perfect negotiation — glare handling
        const offerCollision = this._pc.signalingState !== 'stable'
        this._ignoreOffer = offerCollision && !this._polite
        if (this._ignoreOffer) {
          // Impolite peer игнорирует offer при коллизии
          return
        }

        const description = msg.payload as RTCSessionDescriptionInit

        // Современный WebRTC атомарно откатывает собственный offer при glare.
        try {
          await this._pc.setRemoteDescription(description)
        } catch (error) {
          // Старые реализации WebRTC требуют явного rollback при конфликте.
          if (!offerCollision || this._pc.signalingState !== 'have-local-offer' ||
            (error as Error)?.name !== 'InvalidStateError') {
            throw error
          }
          await this._pc.setLocalDescription({ type: 'rollback' })
          await this._pc.setRemoteDescription(description)
        }

        this._remoteDescriptionSet = true
        await this._flushPendingIce()
        await this._pc.setLocalDescription()

        if (this._transport) {
          this._transport.send({
            type: 'answer',
            payload: this._pc.localDescription!,
            from: this.peerId ?? undefined,
            to: msg.from,
          })
        }
        break
      }

      case 'answer': {
        const description = msg.payload as RTCSessionDescriptionInit
        await this._pc.setRemoteDescription(description)
        this._remoteDescriptionSet = true
        await this._flushPendingIce()

        break
      }

      case 'ice': {
        if (this._ignoreOffer) {
          return
        }
        const payload = msg.payload
        const single = payload ? [payload] : []
        const candidates = (Array.isArray(payload) ? payload : single) as RTCIceCandidateInit[]

        for (const candidate of candidates) {
          if (!this._pc.remoteDescription) {
            if (this._pendingIce.length < 128) {
              this._pendingIce.push(candidate)
            }
            continue
          }

          try {
            await this._pc.addIceCandidate(candidate)
          } catch {
            // ignore — может быть уже неактуален
          }
        }

        break
      }

      case 'reconnect': {
        if (this._opts.autoRestartIce) {
          await this.restartIce()
        }
        break
      }
    }
  }

  private async _flushPendingIce(): Promise<void> {
    for (const candidate of this._pendingIce.splice(0)) {
      try {
        await this._pc.addIceCandidate(candidate)
      } catch { /* Устаревшее поколение ICE. */ }
    }
  }

  /**
   * Подключить DataChannel к EdgeSession: обработка сообщений и закрытия.
   */
  private _setupDataChannel(channel: RTCDataChannel): void {
    this._dataChannel = channel

    channel.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data)
        this.emit('data', data)
      } catch {
        this.emit('data', event.data)
      }
    }

    channel.onclose = () => {
      this._dataChannel = null
    }

    channel.onerror = () => {
      this._dataChannel = null
    }
  }

  /**
   * Создать DataChannel если ещё не создан и сессия может отправлять данные.
   */
  private _ensureDataChannel(): void {
    if (this._dataChannel || this._destroyed) {
      return
    }

    try {
      const channel = this._pc.createDataChannel('raylay-data', {
        ordered: this._opts.dataChannelOrdered,
        ...(this._opts.dataChannelOrdered ? {} : { maxRetransmits: 0 }),
      })
      this._setupDataChannel(channel)
    } catch {
      // ignore — PC может быть не в подходящем состоянии
    }
  }
}
