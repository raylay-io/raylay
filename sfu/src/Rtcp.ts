/**
 * RTCP payloads, которых werift не экспортирует из public API.
 */

/** Один FIR request entry (RFC 5104, section 4.3.1). */
export interface FullIntraRequestEntry {
  ssrc: number;
  sequenceNumber: number;
}

/**
 * Full Intra Request (PSFB/FMT=4).
 *
 * В werift 0.20.1 этот payload умеет десериализоваться, но его класс не
 * re-exported из пакета. Реализуем только стабильный wire-format, чтобы SFU
 * мог прозрачно передать запрос keyframe upstream.
 */
export class FullIntraRequest {
  static readonly count = 4
  readonly count = FullIntraRequest.count
  senderSsrc: number
  mediaSsrc: number
  fir: FullIntraRequestEntry[]

  constructor({
    senderSsrc,
    mediaSsrc,
    fir,
  }: {
    senderSsrc: number;
    mediaSsrc: number;
    fir: FullIntraRequestEntry[];
  }) {
    this.senderSsrc = senderSsrc
    this.mediaSsrc = mediaSsrc
    this.fir = fir
  }

  get length(): number {
    return 2 + this.fir.length * 2
  }

  serialize(): Buffer {
    const payload = Buffer.alloc(8 + this.fir.length * 8)
    payload.writeUInt32BE(this.senderSsrc, 0)
    payload.writeUInt32BE(this.mediaSsrc, 4)
    this.fir.forEach(({ ssrc, sequenceNumber }, index) => {
      const offset = 8 + index * 8
      payload.writeUInt32BE(ssrc, offset)
      payload[offset + 4] = sequenceNumber
    })

    return payload
  }
}

/** Структурная проверка для FIR, deserialized внутренним классом werift. */
export function isFullIntraRequest(value: unknown): value is FullIntraRequest {
  if (!value || typeof value !== 'object') {
    return false
  }
  const feedback = value as Partial<FullIntraRequest>

  return feedback.count === FullIntraRequest.count && Array.isArray(feedback.fir)
}
