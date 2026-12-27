/*
 * @raylay-io/client — MediaStatsCollector
 * Единая сводка телеметрии и качества медиасоединения поверх RTCStatsReport.
 * Работает одинаково в mesh и SFU: считает битрейт, FPS, потери, jitter и
 * общую оценку качества канала (excellent / good / fair / poor / unknown).
 */

/** Оценка качества медиаканала для UI-индикаторов. */
export type ConnectionQuality = 'excellent' | 'good' | 'fair' | 'poor' | 'unknown'

/** Входящие метрики медиа от одного удалённого участника. */
export interface PeerMediaStats {
  /** Входящий битрейт (аудио + видео), кбит/с. */
  rxKbps: number;
  /** Частота кадров входящего видео, если есть видеотрек. */
  fps: number | null;
  /** Суммарно получено RTP-пакетов. */
  packetsReceived: number;
  /** Суммарно потеряно RTP-пакетов. */
  packetsLost: number;
  /** Процент потерь за последний интервал измерения (0..100). */
  lossPct: number;
  /** Максимальный jitter среди аудио/видео потоков участника, мс. */
  jitterMs: number;
  /** Суммарно отброшено декодером кадров. */
  framesDropped: number;
  /** Декодировано ключевых кадров. */
  keyFrames: number;
  /** Запрошено PLI. */
  pli: number;
  /** Запрошено NACK. */
  nack: number;
  /** Итоговая оценка качества приёма от этого участника. */
  quality: ConnectionQuality;
}

/** Исходящие метрики локального участника. */
export interface OutboundMediaStats {
  /** Исходящий битрейт (аудио + видео), кбит/с. */
  txKbps: number;
  /** Частота кадров исходящего видео, если публикуется видео. */
  fps: number | null;
  /** Суммарно отправлено RTP-пакетов. */
  packetsSent: number;
  /** Получено запросов PLI. */
  pli: number;
  /** Получено запросов NACK. */
  nack: number;
}

/** Единый срез телеметрии и качества звонка. */
export interface MediaStatsSnapshot {
  /** Время формирования среза (Date.now()). */
  timestamp: number;
  /** Текущий медиа-маршрут. */
  mode: 'mesh' | 'sfu' | null;
  /** Суммарный исходящий битрейт, кбит/с. */
  txKbps: number;
  /** Суммарный входящий битрейт по всем участникам, кбит/с. */
  rxKbps: number;
  /** Суммарное число потерянных входящих пакетов. */
  packetsLost: number;
  /** Максимальный процент потерь за интервал среди участников. */
  lossPct: number;
  /** Максимальный jitter среди участников, мс. */
  jitterMs: number;
  /** Тип выбранного локального ICE-кандидата (host / srflx / relay). */
  candidateType: string | null;
  /** Общая оценка качества звонка (худшая среди активных участников). */
  quality: ConnectionQuality;
  /** Исходящие метрики. */
  outbound: OutboundMediaStats;
  /** Метрики по каждому peerId. */
  peers: Record<string, PeerMediaStats>;
}

interface RawStatEntry {
  id?: string;
  type?: string;
  kind?: string;
  timestamp?: number;
  bytesReceived?: number;
  bytesSent?: number;
  packetsReceived?: number;
  packetsSent?: number;
  packetsLost?: number;
  jitter?: number;
  framesPerSecond?: number;
  framesDropped?: number;
  keyFramesDecoded?: number;
  pliCount?: number;
  nackCount?: number;
  state?: string;
  nominated?: boolean;
  localCandidateId?: string;
  candidateType?: string;
}

interface CounterSample {
  bytes: number;
  packets: number;
  lost: number;
  ts: number;
}

const QUALITY_RANK: Record<ConnectionQuality, number> = {
  unknown: 0,
  excellent: 1,
  good: 2,
  fair: 3,
  poor: 4,
}

/** Рассчитать уровень качества канала по потерям, jitter и FPS. */
export function computeConnectionQuality(params: {
  lossPct: number;
  jitterMs: number;
  fps: number | null;
  hasVideo: boolean;
  packetsReceived: number;
}): ConnectionQuality {
  if (params.packetsReceived <= 0 && params.fps === null) {
    return 'unknown'
  }
  if (
    params.lossPct >= 5 ||
    params.jitterMs >= 100 ||
    (params.hasVideo && params.fps !== null && params.fps < 8)
  ) {
    return 'poor'
  }
  if (
    params.lossPct >= 2 ||
    params.jitterMs >= 50 ||
    (params.hasVideo && params.fps !== null && params.fps < 15)
  ) {
    return 'fair'
  }
  if (params.lossPct >= 0.5 || params.jitterMs >= 25) {
    return 'good'
  }

  return 'excellent'
}

function flattenStats(report: unknown, out: RawStatEntry[] = []): RawStatEntry[] {
  if (!report || typeof report !== 'object') {
    return out
  }
  if ('forEach' in report && typeof (report as { forEach: unknown }).forEach === 'function') {
    (report as { forEach: (cb: (value: RawStatEntry) => void) => void }).forEach((value) => {
      if (value && typeof value === 'object') {
        out.push(value)
      }
    })

    return out
  }

  for (const value of Object.values(report)) {
    flattenStats(value, out)
  }

  return out
}

function extractCandidateType(rawStats: unknown): string | null {
  const stats = flattenStats(rawStats)
  const byId = new Map<string, RawStatEntry>()

  for (const entry of stats) {
    if (entry.id) {
      byId.set(entry.id, entry)
    }
  }

  const pair = stats.find(
    (entry) => entry.type === 'candidate-pair' && (entry.state === 'succeeded' || entry.nominated),
  )
  if (!pair?.localCandidateId) {
    return null
  }

  return byId.get(pair.localCandidateId)?.candidateType ?? null
}

/**
 * Сборщик телеметрии с расчётом дельт битрейта и потерь между вызовами.
 */
export class MediaStatsCollector {
  private _samples = new Map<string, CounterSample>()

  /** Очистить накопленные сэмплы (при выходе из комнаты). */
  reset(): void {
    this._samples.clear()
  }

  /** Собрать типизированный срез из сырого ответа `getStats()`. */
  collect(
    rawStats: unknown,
    options: { mode: 'mesh' | 'sfu' | null; peers: string[] },
  ): MediaStatsSnapshot {
    const timestamp = Date.now()
    const statsRecord = rawStats && typeof rawStats === 'object'
      ? rawStats as Record<string, unknown>
      : {}

    const outbound: OutboundMediaStats = {
      txKbps: 0,
      fps: null,
      packetsSent: 0,
      pli: 0,
      nack: 0,
    }
    const peers: Record<string, PeerMediaStats> = {}

    let sumRx = 0
    let sumLost = 0
    let maxLossPct = 0
    let maxJitterMs = 0
    let overallQuality: ConnectionQuality = 'unknown'

    const hasSfuPublisher = Boolean(statsRecord.publisher)
    if (hasSfuPublisher) {
      this._collectOutbound('pub', statsRecord.publisher, outbound, timestamp)
    }

    for (const peerId of options.peers) {
      const report = statsRecord[peerId]
      if (!report) {
        continue
      }
      if (!hasSfuPublisher) {
        this._collectOutbound(peerId, report, outbound, timestamp)
      }
      const peerStats = this._collectInbound(peerId, report, timestamp)
      peers[peerId] = peerStats
      sumRx += peerStats.rxKbps
      sumLost += peerStats.packetsLost
      maxLossPct = Math.max(maxLossPct, peerStats.lossPct)
      maxJitterMs = Math.max(maxJitterMs, peerStats.jitterMs)
      if (QUALITY_RANK[peerStats.quality] > QUALITY_RANK[overallQuality]) {
        overallQuality = peerStats.quality
      }
    }

    return {
      timestamp,
      mode: options.mode,
      txKbps: outbound.txKbps,
      rxKbps: sumRx,
      packetsLost: sumLost,
      lossPct: maxLossPct,
      jitterMs: maxJitterMs,
      candidateType: extractCandidateType(rawStats),
      quality: overallQuality,
      outbound,
      peers,
    }
  }

  private _sampleDelta(
    key: string,
    bytes: number,
    packets: number,
    lost: number,
    ts: number,
  ): { kbps: number; deltaPackets: number; deltaLost: number } {
    const prev = this._samples.get(key)
    this._samples.set(key, { bytes, packets, lost, ts })
    if (!prev || ts <= prev.ts) {
      return { kbps: 0, deltaPackets: 0, deltaLost: 0 }
    }
    const dtSec = (ts - prev.ts) / 1000
    const deltaBytes = Math.max(0, bytes - prev.bytes)
    const deltaPackets = Math.max(0, packets - prev.packets)
    const deltaLost = Math.max(0, lost - prev.lost)

    return {
      kbps: Math.round((deltaBytes * 8) / dtSec / 1000),
      deltaPackets,
      deltaLost,
    }
  }

  private _collectOutbound(
    keyPrefix: string,
    report: unknown,
    target: OutboundMediaStats,
    fallbackTs: number,
  ): void {
    for (const entry of flattenStats(report)) {
      if (entry.type !== 'outbound-rtp' || (entry.kind !== 'video' && entry.kind !== 'audio')) {
        continue
      }
      const ts = entry.timestamp ?? fallbackTs
      const bytes = entry.bytesSent ?? 0
      const packets = entry.packetsSent ?? 0
      const delta = this._sampleDelta(`${keyPrefix}:out:${entry.id ?? entry.kind}`, bytes, packets, 0, ts)
      target.txKbps += delta.kbps
      target.packetsSent += packets
      target.nack += entry.nackCount ?? 0
      if (entry.kind === 'video') {
        target.pli += entry.pliCount ?? 0
        if (typeof entry.framesPerSecond === 'number') {
          target.fps = Math.round(entry.framesPerSecond)
        }
      }
    }
  }

  private _collectInbound(peerId: string, report: unknown, fallbackTs: number): PeerMediaStats {
    let rxKbps = 0
    let fps: number | null = null
    let hasVideo = false
    let packetsReceived = 0
    let packetsLost = 0
    let jitterMs = 0
    let framesDropped = 0
    let keyFrames = 0
    let pli = 0
    let nack = 0
    let deltaPackets = 0
    let deltaLost = 0

    for (const entry of flattenStats(report)) {
      if (entry.type !== 'inbound-rtp' || (entry.kind !== 'video' && entry.kind !== 'audio')) {
        continue
      }
      const ts = entry.timestamp ?? fallbackTs
      const bytes = entry.bytesReceived ?? 0
      const packets = entry.packetsReceived ?? 0
      const lost = Math.max(0, entry.packetsLost ?? 0)
      const delta = this._sampleDelta(`${peerId}:in:${entry.id ?? entry.kind}`, bytes, packets, lost, ts)
      rxKbps += delta.kbps
      packetsReceived += packets
      packetsLost += lost
      deltaPackets += delta.deltaPackets
      deltaLost += delta.deltaLost

      if (typeof entry.jitter === 'number') {
        jitterMs = Math.max(jitterMs, Math.round(entry.jitter * 1000))
      }
      if (entry.kind === 'video') {
        hasVideo = true
        if (typeof entry.framesPerSecond === 'number') {
          fps = Math.round(entry.framesPerSecond)
        }
        framesDropped += entry.framesDropped ?? 0
        keyFrames += entry.keyFramesDecoded ?? 0
        pli += entry.pliCount ?? 0
        nack += entry.nackCount ?? 0
      }
    }

    const intervalTotal = deltaPackets + deltaLost
    const lossPct = intervalTotal > 0 ? Math.round((deltaLost / intervalTotal) * 1000) / 10 : 0
    const quality = computeConnectionQuality({ lossPct, jitterMs, fps, hasVideo, packetsReceived })

    return {
      rxKbps,
      fps,
      packetsReceived,
      packetsLost,
      lossPct,
      jitterMs,
      framesDropped,
      keyFrames,
      pli,
      nack,
      quality,
    }
  }
}
