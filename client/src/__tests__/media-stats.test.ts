import { describe, expect, test } from 'bun:test'
import { MediaStatsCollector, computeConnectionQuality } from '../media-stats'

function fakeReport(entries: Array<Record<string, unknown>>) {
  return new Map(entries.map((entry, idx) => [String(entry.id ?? idx), entry]))
}

describe('MediaStatsCollector', () => {
  test('computeConnectionQuality classifies excellent, good, fair, poor, and unknown', () => {
    expect(computeConnectionQuality({ lossPct: 0, jitterMs: 0, fps: null, hasVideo: false, packetsReceived: 0 })).toBe('unknown')
    expect(computeConnectionQuality({ lossPct: 0, jitterMs: 15, fps: 30, hasVideo: true, packetsReceived: 100 })).toBe('excellent')
    expect(computeConnectionQuality({ lossPct: 1, jitterMs: 20, fps: 25, hasVideo: true, packetsReceived: 100 })).toBe('good')
    expect(computeConnectionQuality({ lossPct: 0, jitterMs: 60, fps: 25, hasVideo: true, packetsReceived: 100 })).toBe('fair')
    expect(computeConnectionQuality({ lossPct: 0, jitterMs: 10, fps: 5, hasVideo: true, packetsReceived: 100 })).toBe('poor')
    expect(computeConnectionQuality({ lossPct: 6, jitterMs: 10, fps: 30, hasVideo: true, packetsReceived: 100 })).toBe('poor')
  })

  test('computes bitrate, loss percentage, candidateType, and worst-peer quality across intervals in SFU mode', () => {
    const collector = new MediaStatsCollector()

    const first = collector.collect({
      publisher: fakeReport([
        { id: 'out-v', type: 'outbound-rtp', kind: 'video', timestamp: 1000, bytesSent: 100_000, packetsSent: 100, framesPerSecond: 30, pliCount: 1, nackCount: 0 },
      ]),
      'peer-a': fakeReport([
        { id: 'in-v', type: 'inbound-rtp', kind: 'video', timestamp: 1000, bytesReceived: 100_000, packetsReceived: 100, packetsLost: 0, jitter: 0.015, framesPerSecond: 30, framesDropped: 0, keyFramesDecoded: 1 },
        { id: 'cand-1', type: 'local-candidate', candidateType: 'host' },
        { id: 'pair-1', type: 'candidate-pair', state: 'succeeded', localCandidateId: 'cand-1' },
      ]),
      'peer-b': fakeReport([
        { id: 'in-v', type: 'inbound-rtp', kind: 'video', timestamp: 1000, bytesReceived: 50_000, packetsReceived: 50, packetsLost: 0, jitter: 0.02, framesPerSecond: 25 },
      ]),
    }, { mode: 'sfu', peers: ['peer-a', 'peer-b'] })

    expect(first.mode).toBe('sfu')
    expect(first.candidateType).toBe('host')
    expect(first.quality).toBe('excellent')

    // Через 2 секунды: peer-a отличный (1000 kbps, 0% loss), peer-b с потерями 10% (poor).
    const second = collector.collect({
      publisher: fakeReport([
        { id: 'out-v', type: 'outbound-rtp', kind: 'video', timestamp: 3000, bytesSent: 350_000, packetsSent: 350, framesPerSecond: 30, pliCount: 1, nackCount: 0 },
      ]),
      'peer-a': fakeReport([
        { id: 'in-v', type: 'inbound-rtp', kind: 'video', timestamp: 3000, bytesReceived: 350_000, packetsReceived: 300, packetsLost: 0, jitter: 0.012, framesPerSecond: 30, framesDropped: 0, keyFramesDecoded: 2 },
      ]),
      'peer-b': fakeReport([
        { id: 'in-v', type: 'inbound-rtp', kind: 'video', timestamp: 3000, bytesReceived: 150_000, packetsReceived: 140, packetsLost: 10, jitter: 0.04, framesPerSecond: 18 },
      ]),
    }, { mode: 'sfu', peers: ['peer-a', 'peer-b'] })

    expect(second.txKbps).toBe(1000)
    expect(second.peers['peer-a'].rxKbps).toBe(1000)
    expect(second.peers['peer-a'].quality).toBe('excellent')
    expect(second.peers['peer-b'].rxKbps).toBe(400)
    expect(second.peers['peer-b'].lossPct).toBe(10)
    expect(second.peers['peer-b'].quality).toBe('poor')
    expect(second.rxKbps).toBe(1400)
    expect(second.quality).toBe('poor')
  })
})
