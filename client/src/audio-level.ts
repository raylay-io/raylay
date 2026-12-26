/*
 * @raylay-io/client — Уровень звука и индикация говорящего
 * Без этого в разговоре нескольких человек непонятно, кто источник звука.
 * Считает RMS по временной форме сигнала и переводит его в состояние
 * «говорит / молчит» с порогом и удержанием, чтобы индикатор не мигал.
 */

import { TypedEmitter } from './emitter.js'

export interface AudioLevelMonitorOptions {
  /** Фабрика аудиоконтекста; по умолчанию — системный `AudioContext`. */
  audioContextFactory?: () => AudioContext;
  /** Порог срабатывания по RMS 0..1 (по умолч. 0.05). */
  threshold?: number;
  /** Сколько держать состояние «говорит» после падения ниже порога, мс (по умолч. 600). */
  silenceMs?: number;
  /** Период опроса, мс (по умолч. 200). */
  intervalMs?: number;
  /** Запускать опрос по таймеру (по умолч. true). */
  autoStart?: boolean;
  /** Источник времени, подменяется в тестах. */
  now?: () => number;
}

export interface AudioLevelEventMap {
  /** Текущий уровень участника, 0..1. */
  level: { peerId: string; level: number };
  /** Смена состояния «говорит / молчит». */
  speaking: { peerId: string; speaking: boolean };
}

interface LevelEntry {
  analyser: AnalyserNode;
  source: MediaStreamAudioSourceNode;
  buffer: Uint8Array<ArrayBuffer>;
  speaking: boolean;
  lastAboveAt: number;
}

export class AudioLevelMonitor extends TypedEmitter<AudioLevelEventMap> {
  private readonly _entries = new Map<string, LevelEntry>()
  private readonly _opts: Required<AudioLevelMonitorOptions>
  private _context: AudioContext | null = null
  private _timer: ReturnType<typeof setInterval> | null = null
  private _destroyed = false

  constructor(options: AudioLevelMonitorOptions = {}) {
    super()
    this._opts = {
      audioContextFactory: options.audioContextFactory ?? (() => new AudioContext()),
      threshold: options.threshold ?? 0.05,
      silenceMs: options.silenceMs ?? 600,
      intervalMs: options.intervalMs ?? 200,
      autoStart: options.autoStart ?? true,
      now: options.now ?? (() => Date.now()),
    }
  }

  /** Наблюдать за потоком участника (локальный поток тоже уместен). */
  add(peerId: string, stream: MediaStream): void {
    if (this._destroyed || this._entries.has(peerId)) {
      return
    }

    const context = this._ensureContext()
    const analyser = context.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.4

    const source = context.createMediaStreamSource(stream)
    source.connect(analyser)

    this._entries.set(peerId, {
      analyser,
      source,
      buffer: new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)),
      speaking: false,
      lastAboveAt: 0,
    })

    if (this._opts.autoStart) {
      this.start()
    }
  }

  /** Перестать наблюдать за участником. */
  remove(peerId: string): void {
    const entry = this._entries.get(peerId)
    if (!entry) {
      return
    }
    this._entries.delete(peerId)

    try {
      entry.source.disconnect()
      entry.analyser.disconnect()
    } catch { /* узлы уже отключены */ }

    if (this._entries.size === 0) {
      this.stop()
    }
  }

  /** Говорит ли участник прямо сейчас. */
  isSpeaking(peerId: string): boolean {
    return this._entries.get(peerId)?.speaking ?? false
  }

  /** Запустить периодический опрос. */
  start(): void {
    if (this._timer || this._destroyed) {
      return
    }
    this._timer = setInterval(() => this.sample(), this._opts.intervalMs);
    (this._timer as unknown as { unref?: () => void }).unref?.()
  }

  /** Остановить опрос, не теряя подписки. */
  stop(): void {
    if (!this._timer) {
      return
    }
    clearInterval(this._timer)
    this._timer = null
  }

  /** Снять один замер по всем участникам. Обычно вызывается таймером. */
  sample(): void {
    if (this._destroyed) {
      return
    }
    const now = this._opts.now()

    for (const [peerId, entry] of this._entries) {
      entry.analyser.getByteTimeDomainData(entry.buffer)
      const level = rms(entry.buffer)
      this.emit('level', { peerId, level })

      if (level >= this._opts.threshold) {
        entry.lastAboveAt = now
        if (!entry.speaking) {
          entry.speaking = true
          this.emit('speaking', { peerId, speaking: true })
        }
      } else if (entry.speaking && now - entry.lastAboveAt >= this._opts.silenceMs) {
        entry.speaking = false
        this.emit('speaking', { peerId, speaking: false })
      }
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true
    this.stop()

    for (const peerId of [...this._entries.keys()]) {
      this.remove(peerId)
    }

    void this._context?.close?.().catch?.(() => {})
    this._context = null
    this.removeAllListeners()
  }

  private _ensureContext(): AudioContext {
    if (!this._context) {
      this._context = this._opts.audioContextFactory()
    }

    return this._context
  }
}

/** Создать монитор уровня звука и индикации говорящего. */
export function createAudioLevelMonitor(options: AudioLevelMonitorOptions = {}): AudioLevelMonitor {
  return new AudioLevelMonitor(options)
}

/** Среднеквадратичное отклонение от центра PCM (128) в диапазоне 0..1. */
function rms(buffer: Uint8Array<ArrayBuffer>): number {
  let sum = 0

  for (let i = 0; i < buffer.length; i += 1) {
    const deviation = (buffer[i] - 128) / 128
    sum += deviation * deviation
  }

  return Math.sqrt(sum / buffer.length)
}
