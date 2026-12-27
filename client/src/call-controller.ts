/*
 * @raylay-io/client — CallController
 * Жизненный цикл вызова поверх сигнального транспорта.
 *
 * Медиа-сессия отвечает на вопрос «как течёт звук», но не на вопросы
 * «кому звоним», «принял ли он», «занят ли», «сколько ждём ответа».
 * Эта семантика одинакова у всех приложений и богата краевыми случаями:
 * встречные вызовы, приём со второй вкладки, обрыв во время дозвона.
 * Контроллер держит её в одном месте и общается только сообщениями.
 */

import { TypedEmitter } from './emitter.js'
import type { SignalingMessage, TransportAdapter } from './transport-adapter.js'

/** Стадия вызова с точки зрения текущего участника. */
export type CallState = 'idle' | 'outgoing' | 'incoming' | 'active'

/** Почему вызов завершился. */
export type CallEndReason =
  /** Вызываемый отклонил. */
  | 'declined'
  /** Вызываемый уже в другом разговоре. */
  | 'busy'
  /** Звонивший отменил до ответа. */
  | 'cancelled'
  /** Никто не ответил за отведённое время. */
  | 'timeout'
  /** Разговор завершён одной из сторон. */
  | 'hangup'
  /** Вызов вытеснен встречным вызовом того же собеседника. */
  | 'superseded'

export interface CallInfo {
  callId: string;
  /** Собеседник. */
  peerId: string;
  direction: 'outgoing' | 'incoming';
  /** Произвольные данные вызова, заданные звонящим. */
  metadata?: unknown;
}

export interface CallControllerOptions {
  /** Идентификатор текущего участника. */
  selfId: string;
  /** Транспорт сигнальных сообщений. */
  transport: TransportAdapter;
  /** Сколько ждать ответа, мс (по умолч. 45000). */
  ringTimeoutMs?: number;
  /** Генератор идентификатора вызова. */
  generateCallId?: () => string;
  /** Планировщик таймеров, подменяется в тестах. */
  scheduler?: {
    setTimeout: (handler: () => void, timeout: number) => ReturnType<typeof setTimeout>;
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
  };
}

export interface CallControllerEventMap {
  /** Нам звонят. */
  incoming: { callId: string; from: string; metadata?: unknown };
  /** Мы начали звонить. */
  outgoing: { callId: string; to: string; metadata?: unknown };
  /** Вызов принят — можно поднимать медиа-сессию. */
  accepted: { callId: string; peerId: string; direction: 'outgoing' | 'incoming' };
  /** Вызов завершён — можно опускать медиа-сессию. */
  ended: { callId: string; peerId: string; reason: CallEndReason };
  statechange: { from: CallState; to: CallState };
}

type CallSignalKind = 'invite' | 'accept' | 'decline' | 'cancel' | 'hangup'

interface CallSignal {
  kind: CallSignalKind;
  callId: string;
  metadata?: unknown;
  reason?: CallEndReason;
}

const DEFAULT_RING_TIMEOUT_MS = 45_000

export class CallController extends TypedEmitter<CallControllerEventMap> {
  private readonly _selfId: string
  private readonly _transport: TransportAdapter
  private readonly _ringTimeoutMs: number
  private readonly _generateCallId: () => string
  private readonly _scheduler: NonNullable<CallControllerOptions['scheduler']>

  private _state: CallState = 'idle'
  private _call: CallInfo | null = null
  private _timer: ReturnType<typeof setTimeout> | null = null
  private _destroyed = false

  constructor(options: CallControllerOptions) {
    super()
    this._selfId = options.selfId
    this._transport = options.transport
    this._ringTimeoutMs = options.ringTimeoutMs ?? DEFAULT_RING_TIMEOUT_MS
    this._generateCallId = options.generateCallId ?? defaultCallId
    this._scheduler = options.scheduler ?? {
      setTimeout: (handler, timeout) => {
        const handle = setTimeout(handler, timeout);
        // Таймер дозвона не должен удерживать процесс.
        (handle as unknown as { unref?: () => void }).unref?.()

        return handle
      },
      clearTimeout: (handle) => clearTimeout(handle),
    }

    this._transport.onMessage(this._onMessage, false)
  }

  get state(): CallState {
    return this._state
  }

  get currentCall(): CallInfo | null {
    return this._call
  }

  /**
   * Позвонить участнику. Возвращает идентификатор вызова.
   * `metadata` доходит до вызываемого без изменений — заголовок, тема, роль.
   */
  call(peerId: string, metadata?: unknown): string {
    if (this._destroyed) {
      throw new Error('CallController destroyed')
    }
    if (this._state !== 'idle') {
      throw new Error(`Cannot start a call while ${this._state}`)
    }

    const callId = this._generateCallId()
    this._call = { callId, peerId, direction: 'outgoing', metadata }
    this._setState('outgoing')
    this._send(peerId, { kind: 'invite', callId, metadata })
    this._armTimer(() => this._timeout())
    this.emit('outgoing', { callId, to: peerId, metadata })

    return callId
  }

  /** Принять входящий вызов. */
  accept(): void {
    if (this._state !== 'incoming' || !this._call) {
      return
    }
    const call = this._call
    this._clearTimer()
    this._setState('active')
    this._send(call.peerId, { kind: 'accept', callId: call.callId })
    this.emit('accepted', { callId: call.callId, peerId: call.peerId, direction: 'incoming' })
  }

  /** Отклонить входящий вызов. */
  decline(reason: CallEndReason = 'declined'): void {
    if (this._state !== 'incoming' || !this._call) {
      return
    }
    const call = this._call
    this._send(call.peerId, { kind: 'decline', callId: call.callId, reason })
    this._end(reason)
  }

  /** Отменить свой исходящий вызов до ответа. */
  cancel(): void {
    if (this._state !== 'outgoing' || !this._call) {
      return
    }
    const call = this._call
    this._send(call.peerId, { kind: 'cancel', callId: call.callId })
    this._end('cancelled')
  }

  /** Завершить разговор; до ответа работает как отмена или отклонение. */
  hangup(): void {
    if (!this._call) {
      return
    }
    if (this._state === 'outgoing') {
      return this.cancel()
    }
    if (this._state === 'incoming') {
      return this.decline()
    }

    const call = this._call
    this._send(call.peerId, { kind: 'hangup', callId: call.callId })
    this._end('hangup')
  }

  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true
    this._transport.offMessage?.(this._onMessage)
    if (this._call && this._state !== 'idle') {
      this.hangup()
    }
    this._clearTimer()
    this.removeAllListeners()
  }

  // ── Приём сигналов ──────────────────────────────────────────────────────

  private readonly _onMessage = (message: SignalingMessage): void => {
    if (this._destroyed || message.type !== 'call' || message.from === this._selfId ||
      (message.to && message.to !== this._selfId)) {
      return
    }
    const signal = parseCallSignal(message.payload)
    if (!signal) {
      return
    }
    const from = message.from
    if (!from) {
      return
    }

    if (signal.kind === 'invite') {
      return this._onInvite(from, signal)
    }

    // Остальные сигналы относятся только к текущему вызову.
    if (!this._call || this._call.callId !== signal.callId || this._call.peerId !== from) {
      return
    }

    switch (signal.kind) {
      case 'accept':
        if (this._state !== 'outgoing') {
          return
        }
        this._clearTimer()
        this._setState('active')
        this.emit('accepted', { callId: signal.callId, peerId: from, direction: 'outgoing' })

        return
      case 'decline':
        return this._end(signal.reason ?? 'declined')
      case 'cancel':
        return this._end('cancelled')
      case 'hangup':
        return this._end('hangup')
    }
  }

  private _onInvite(from: string, signal: CallSignal): void {
    // Уже разговариваем или дозваниваемся другому — вежливо отвечаем «занято».
    if (this._state === 'active' || this._state === 'incoming'
      || (this._state === 'outgoing' && this._call?.peerId !== from)) {
      this._send(from, { kind: 'decline', callId: signal.callId, reason: 'busy' })

      return
    }

    // Встречный вызов того же собеседника: детерминированно решаем, кто звонящий.
    if (this._state === 'outgoing') {
      if (this._selfId < from) {
        return
      } // Наш исходящий вызов остаётся в силе.
      this._clearTimer()
      const superseded = this._call!
      this._call = null
      this._setState('idle')
      this.emit('ended', { callId: superseded.callId, peerId: superseded.peerId, reason: 'superseded' })
    }

    this._call = { callId: signal.callId, peerId: from, direction: 'incoming', metadata: signal.metadata }
    this._setState('incoming')
    this._armTimer(() => {
      this._send(from, { kind: 'decline', callId: signal.callId, reason: 'timeout' })
      this._end('timeout')
    })
    this.emit('incoming', { callId: signal.callId, from, metadata: signal.metadata })
  }

  // ── Внутреннее ──────────────────────────────────────────────────────────

  private _timeout(): void {
    if (!this._call) {
      return
    }
    this._send(this._call.peerId, { kind: 'cancel', callId: this._call.callId })
    this._end('timeout')
  }

  private _end(reason: CallEndReason): void {
    const call = this._call
    this._clearTimer()
    this._call = null
    this._setState('idle')
    if (call) {
      this.emit('ended', { callId: call.callId, peerId: call.peerId, reason })
    }
  }

  private _setState(next: CallState): void {
    if (this._state === next) {
      return
    }
    const from = this._state
    this._state = next
    this.emit('statechange', { from, to: next })
  }

  private _send(to: string, signal: CallSignal): void {
    this._transport.send({ type: 'call', payload: signal, from: this._selfId, to })
  }

  private _armTimer(handler: () => void): void {
    this._clearTimer()
    if (this._ringTimeoutMs <= 0) {
      return
    }
    this._timer = this._scheduler.setTimeout(handler, this._ringTimeoutMs)
  }

  private _clearTimer(): void {
    if (!this._timer) {
      return
    }
    this._scheduler.clearTimeout(this._timer)
    this._timer = null
  }
}

/** Создать контроллер вызовов поверх сигнального транспорта. */
export function createCallController(options: CallControllerOptions): CallController {
  return new CallController(options)
}

function parseCallSignal(payload: unknown): CallSignal | null {
  if (!payload || typeof payload !== 'object') {
    return null
  }
  const raw = payload as Partial<CallSignal>
  if (typeof raw.callId !== 'string') {
    return null
  }
  if (!['invite', 'accept', 'decline', 'cancel', 'hangup'].includes(raw.kind as string)) {
    return null
  }

  return raw as CallSignal
}

function defaultCallId(): string {
  const random = Math.random().toString(36).slice(2, 10)

  return `call_${Date.now().toString(36)}_${random}`
}
