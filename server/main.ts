import { InMemoryRoomRepository } from '@/infrastructure/repositories/InMemoryRoomRepository'
import { SqliteRoomRepository } from '@/infrastructure/repositories/SqliteRoomRepository'
import { startHttpServer } from '@/presentation/http/server'
import { startWsServer } from '@/presentation/ws/server'
import { config } from '@/config'
import createLogger from './utils/logger'
import type { IRoomRepository } from '@/domain/interfaces/RoomRepository'
import { mkdirSync } from 'fs'
import { dirname } from 'path'

const logger = createLogger()

function createRepository(): IRoomRepository {
  if (config.storage.backend === 'sqlite') {
    // Ensure directory exists
    const dir = dirname(config.storage.sqlitePath)

    try {
      mkdirSync(dir, { recursive: true })
    } catch { /* exists */ }

    logger.info('storage_sqlite', { path: config.storage.sqlitePath })

    return new SqliteRoomRepository(config.storage.sqlitePath)
  }
  logger.info('storage_memory')

  return new InMemoryRoomRepository()
}

const repo = createRepository()

let httpServer: Awaited<ReturnType<typeof startHttpServer>> | null = null
let wsServer: ReturnType<typeof startWsServer> | null = null
let cleanupTimer: ReturnType<typeof setInterval> | null = null

async function start() {
  // Security warnings
  if (!config.apiKey) {
    logger.warn('security_open_mode', { message: 'API_KEY is not set — room creation is open to all. Set API_KEY for production.' })
  }
  if (!config.superadminToken) {
    logger.warn('security_no_admin_token', { message: 'SUPERADMIN_TOKEN is not set — admin endpoints are unprotected. Set SUPERADMIN_TOKEN for production.' })
  }
  if (!config.turn.urls) {
    logger.warn('turn_not_configured', {
      message: 'TURN_URLS is not set — WebRTC will only discover host candidates. Configure STUN/TURN before production.',
    })
  }
  if (config.turn.urls && !config.turn.sharedSecret) {
    logger.warn('turn_credentials_disabled', {
      message: 'TURN_SHARED_SECRET is not set — /turn-credentials is unavailable. Configure coturn use-auth-secret before production.',
    })
  }

  wsServer = startWsServer(repo, config.ws.port, config.ws.host)
  httpServer = await startHttpServer(repo, config.http.port, config.http.host, undefined, wsServer.sessions)

  logger.info('servers_started', {
    mode: config.mode,
    host: config.http.host,
    httpPort: config.http.port,
    wsPort: config.ws.port,
  })

  cleanupTimer = setInterval(() => repo.cleanup(), config.room.cleanupIntervalMs)
}

start().catch((err) => {
  logger.error('startup_failed', { error: String(err) })
  process.exit(1)
})

const shutdown = async () => {
  logger.info('graceful_shutdown')
  if (cleanupTimer) {
    clearInterval(cleanupTimer)
  }

  try {
    await httpServer?.stop?.()
  } catch { /* ignore */ }

  try {
    wsServer?.close()
  } catch { /* ignore */ }

  try {
    (repo as { close?: () => void }).close?.()
  } catch { /* ignore */ }

  process.exit(0)
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
