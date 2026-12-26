/**
 * Server observability: metrics, counters, and event tracking.
 * Used by the admin endpoints and SSE stream.
 */

interface MetricSample {
  timestamp: number
  value: number
}

class Metrics {
  private counters = new Map<string, number>()
  private gauges = new Map<string, number>()
  private histograms = new Map<string, MetricSample[]>()
  private events: Array<{ timestamp: number; type: string; data: Record<string, unknown> }> = []
  private maxEvents = 1000
  private maxSamples = 300

  /* ── Counters ────────────────────────────────────────────── */

  increment(name: string, delta = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + delta)
  }

  getCounter(name: string): number {
    return this.counters.get(name) ?? 0
  }

  /* ── Gauges ──────────────────────────────────────────────── */

  setGauge(name: string, value: number) {
    this.gauges.set(name, value)
  }

  getGauge(name: string): number {
    return this.gauges.get(name) ?? 0
  }

  /* ── Histograms ──────────────────────────────────────────── */

  recordSample(name: string, value: number) {
    if (!this.histograms.has(name)) {
      this.histograms.set(name, [])
    }
    const samples = this.histograms.get(name)!
    samples.push({ timestamp: Date.now(), value })
    if (samples.length > this.maxSamples) {
      samples.splice(0, samples.length - this.maxSamples)
    }
  }

  getSamples(name: string, limit = 60): MetricSample[] {
    const samples = this.histograms.get(name) ?? []

    return samples.slice(-limit)
  }

  /* ── Events ──────────────────────────────────────────────── */

  trackEvent(type: string, data: Record<string, unknown> = {}) {
    this.events.push({ timestamp: Date.now(), type, data })
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents)
    }
  }

  getRecentEvents(limit = 100): typeof this.events {
    return this.events.slice(-limit)
  }

  /* ── Snapshot ─────────────────────────────────────────────── */

  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      timestamp: Date.now(),
    }
  }
}

export const metrics = new Metrics()

// Pre-defined metric names
export const METRIC = {
  ROOMS_CREATED: 'rooms.created',
  ROOMS_DESTROYED: 'rooms.destroyed',
  PEERS_CONNECTED: 'peers.connected',
  PEERS_DISCONNECTED: 'peers.disconnected',
  MESSAGES_RELAYED: 'messages.relayed',
  MESSAGES_BROADCAST: 'messages.broadcast',
  HTTP_REQUESTS: 'http.requests',
  WS_CONNECTIONS: 'ws.connections',
  SPEC_VALIDATIONS: 'spec.validations',
  ERRORS: 'errors.total',
} as const
