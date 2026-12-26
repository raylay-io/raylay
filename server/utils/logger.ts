type Level = 'debug' | 'info' | 'warn' | 'error'

const LEVEL_PRI: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 }

function getConfiguredLevel(): Level {
  const env = process.env.LOG_LEVEL ?? (process.env.DEBUG === 'true' ? 'debug' : undefined)
  if (!env) {
    return 'info'
  }
  const e = env.toLowerCase()
  if (e === 'debug' || e === 'info' || e === 'warn' || e === 'error') {
    return e
  }

  return 'info'
}

const CURRENT_LEVEL = getConfiguredLevel()

function formatEntry(level: Level, message: string, meta?: Record<string, unknown>) {
  const entry: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    message,
  }
  if (meta) {
    entry.meta = meta
  }

  return JSON.stringify(entry)
}

export function createLogger() {
  return {
    debug: (message: string, meta?: Record<string, unknown>) => {
      if (LEVEL_PRI[CURRENT_LEVEL] <= LEVEL_PRI.debug) {
        console.debug(formatEntry('debug', message, meta))
      }
    },
    info: (message: string, meta?: Record<string, unknown>) => {
      if (LEVEL_PRI[CURRENT_LEVEL] <= LEVEL_PRI.info) {
        console.info(formatEntry('info', message, meta))
      }
    },
    warn: (message: string, meta?: Record<string, unknown>) => {
      if (LEVEL_PRI[CURRENT_LEVEL] <= LEVEL_PRI.warn) {
        console.warn(formatEntry('warn', message, meta))
      }
    },
    error: (message: string, meta?: Record<string, unknown>) => {
      console.error(formatEntry('error', message, meta))
    },
  }
}

export default createLogger
