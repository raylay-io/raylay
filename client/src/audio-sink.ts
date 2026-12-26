/*
 * @raylay-io/client — AudioSink
 * Воспроизведение входящих аудиопотоков.
 *
 * Каждому участнику нужен собственный скрытый аудиоэлемент, его надо
 * переиспользовать, чистить при выходе участника и переживать блокировку
 * автовоспроизведения браузером. Это одинаковый для всех приложений код,
 * который здесь собран в один объект.
 */

import { TypedEmitter } from './emitter.js'

/** Минимальный контракт комнаты, которого достаточно приёмнику звука. */
export interface AudioSinkRoomLike {
  on(event: 'track', handler: (data: { peerId: string; track?: MediaStreamTrack; streams: readonly MediaStream[] }) => void): unknown;
  on(event: 'peer.left', handler: (data: { peerId: string }) => void): unknown;
}

export interface AudioSinkOptions {
  /** Фабрика элемента воспроизведения; по умолчанию — скрытый `<audio>`. */
  createElement?: () => HTMLAudioElement;
  /** Общая громкость 0..1 (по умолч. 1). */
  volume?: number;
}

export interface AudioSinkEventMap {
  /** Браузер отказал в автовоспроизведении — нужен жест пользователя. */
  blocked: { peerId: string; reason: string };
  /** Поток участника зазвучал. */
  playing: { peerId: string };
}

interface SinkEntry {
  element: HTMLAudioElement;
  volume: number;
  blocked: boolean;
}

export class AudioSink extends TypedEmitter<AudioSinkEventMap> {
  private readonly _entries = new Map<string, SinkEntry>()
  private readonly _createElement: () => HTMLAudioElement
  private _masterVolume: number
  private _destroyed = false

  constructor(options: AudioSinkOptions = {}) {
    super()
    this._createElement = options.createElement ?? defaultElementFactory
    this._masterVolume = clampVolume(options.volume ?? 1)
  }

  /** Есть ли участник, чей звук заблокирован политикой автовоспроизведения. */
  get blocked(): boolean {
    for (const entry of this._entries.values()) {
      if (entry.blocked) {
        return true
      }
    }

    return false
  }

  /** Идентификаторы участников, звук которых сейчас подключён. */
  get peers(): string[] {
    return [...this._entries.keys()]
  }

  /** Подключить поток участника к воспроизведению (повторный вызов заменяет поток). */
  attach(peerId: string, stream: MediaStream): void {
    if (this._destroyed) {
      return
    }

    let entry = this._entries.get(peerId)
    if (!entry) {
      entry = { element: this._createElement(), volume: 1, blocked: false }
      this._entries.set(peerId, entry)
    }

    entry.element.autoplay = true
    entry.element.srcObject = stream
    this._applyVolume(entry)
    void this._play(peerId, entry)
  }

  /** Отключить участника и освободить его элемент. */
  remove(peerId: string): void {
    const entry = this._entries.get(peerId)
    if (!entry) {
      return
    }
    this._entries.delete(peerId)
    detach(entry.element)
  }

  /** Общая громкость всех участников, 0..1. */
  setVolume(volume: number): void {
    this._masterVolume = clampVolume(volume)

    for (const entry of this._entries.values()) {
      this._applyVolume(entry)
    }
  }

  /** Громкость конкретного участника, 0..1 (умножается на общую). */
  setPeerVolume(peerId: string, volume: number): void {
    const entry = this._entries.get(peerId)
    if (!entry) {
      return
    }
    entry.volume = clampVolume(volume)
    this._applyVolume(entry)
  }

  /**
   * Повторить воспроизведение после жеста пользователя.
   * Вызывать из обработчика клика — иначе браузер снова откажет.
   */
  async resume(): Promise<void> {
    await Promise.all([...this._entries].map(([peerId, entry]) => this._play(peerId, entry)))
  }

  /**
   * Подписаться на комнату: входящие треки подключаются автоматически,
   * ушедшие участники отключаются. Возвращает функцию отписки.
   */
  bind(room: AudioSinkRoomLike): () => void {
    const onTrack = (data: { peerId: string; track?: MediaStreamTrack; streams: readonly MediaStream[] }): void => {
      // Видео-трек не должен перезаписывать активный аудиопоток участника.
      if (data.track && data.track.kind !== 'audio') {
        return
      }
      const stream = data.streams[0]
      if (data.track?.kind === 'audio') {
        const hasAudioInStream = typeof stream?.getAudioTracks === 'function' && stream.getAudioTracks().length > 0
        if (hasAudioInStream && stream) {
          this.attach(data.peerId, stream)
        } else if (typeof MediaStream !== 'undefined') {
          this.attach(data.peerId, new MediaStream([data.track]))
        } else if (stream) {
          this.attach(data.peerId, stream)
        }

        return
      }
      if (stream) {
        this.attach(data.peerId, stream)
      }
    }
    const onLeft = (data: { peerId: string }): void => this.remove(data.peerId)

    room.on('track', onTrack)
    room.on('peer.left', onLeft)

    return () => {
      const off = (room as { off?: (event: string, handler: unknown) => void }).off
      off?.call(room, 'track', onTrack)
      off?.call(room, 'peer.left', onLeft)
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return
    }
    this._destroyed = true

    for (const entry of this._entries.values()) {
      detach(entry.element)
    }

    this._entries.clear()
    this.removeAllListeners()
  }

  private _applyVolume(entry: SinkEntry): void {
    entry.element.volume = this._masterVolume * entry.volume
  }

  private async _play(peerId: string, entry: SinkEntry): Promise<void> {
    try {
      await entry.element.play()
      entry.blocked = false
      this.emit('playing', { peerId })
    } catch (error) {
      entry.blocked = true
      this.emit('blocked', {
        peerId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/** Создать приёмник звука для входящих аудиопотоков. */
export function createAudioSink(options: AudioSinkOptions = {}): AudioSink {
  return new AudioSink(options)
}

function defaultElementFactory(): HTMLAudioElement {
  const element = document.createElement('audio')
  element.autoplay = true
  element.setAttribute?.('playsinline', '')
  element.style.display = 'none'
  document.body.appendChild(element)

  return element
}

function detach(element: HTMLAudioElement): void {
  try {
    element.pause?.()
  } catch { /* элемент мог быть уже удалён */ }

  element.srcObject = null
  element.remove?.()
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) {
    return 1
  }

  return Math.min(1, Math.max(0, value))
}
