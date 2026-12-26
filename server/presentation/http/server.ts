import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { Elysia } from 'elysia'
import cors from '@elysiajs/cors'
import { IRoomRepository } from '@/domain/interfaces/RoomRepository'
import { CreateRoomUseCase } from '@/application/use-cases/CreateRoomUseCase'
import { getOpenApiSpec } from './openapi'
import { createRoomSchema, resolveTokenSchema } from '@/presentation/http/schemas'
import { validateAppDescriptor, LEGACY_APP_DESCRIPTOR } from '@/domain/entities/AppDescriptor'
import { RoomHandlerRegistry, type RoomRequest } from '@/application/hooks/RoomHandler'
import { fireWebhook } from '@/application/services/WebhookService'
import { createTurnCredentials } from '@/application/services/TurnCredentialService'
import { constantTimeEqual, extractRequestSecret, getAdminAuthMode, isAdminEventStreamRequestAuthorized, isAdminRequestAuthorized, isCreateRoomRequestAuthorized } from '@/presentation/auth'
import type { Role } from '@/domain/entities/Peer'
import type { RoomSessionController } from '@/presentation/ws/server'
import { getRoomPermissions } from '@/domain/services/RoomAuthorization'
import { config } from '@/config'
import createLogger from '@/utils/logger'
import { normalizeIp } from '@/utils/ip'
import { metrics } from '@/utils/metrics'

interface HttpRateBucket {
  count: number;
  resetAt: number;
}

function isPrivateLanIpv4(address: string): boolean {
  if (address.startsWith('192.168.') || address.startsWith('10.')) {
    return true
  }
  if (address.startsWith('172.')) {
    const second = Number(address.split('.')[1])

    return second >= 16 && second <= 31
  }

  return false
}

/** Локальные IPv4-адреса машины, по которым её может открыть телефон в той же Wi-Fi сети. */
function getLanIpv4Addresses(): string[] {
  const interfaces = networkInterfaces()
  const candidates: Array<{ name: string; address: string; score: number }> = []

  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) {
      continue
    }

    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) {
        continue
      }
      let score = 0
      if (isPrivateLanIpv4(info.address)) {
        score += 10
      }
      if (name === 'en0' || name === 'wlan0' || name === 'eth0') {
        score += 5
      }
      candidates.push({ name, address: info.address, score })
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))

  return [...new Set(candidates.map((c) => c.address))]
}

const PIN_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

/** Сгенерировать читаемый 6-значный цифробуквенный PIN лектора (формат XXX-XXX). */
function generateHostPin(): { normalized: string; formatted: string } {
  const bytes = randomBytes(6)
  let raw = ''

  for (let i = 0; i < 6; i++) {
    raw += PIN_ALPHABET[bytes[i] % PIN_ALPHABET.length]
  }

  return { normalized: raw, formatted: `${raw.slice(0, 3)}-${raw.slice(3)}` }
}

function normalizeHostPin(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function resolvePublicWsUrl(request: Request, port: number, explicitUrl?: string): string {
  if (explicitUrl) {
    return explicitUrl
  }

  try {
    const url = new URL(request.url)
    const host = url.hostname
    const scheme = url.protocol === 'https:' ? 'wss' : 'ws'

    return `${scheme}://${host}:${port}`
  } catch {
    return `ws://localhost:${port}`
  }
}

/**
 * Определяет адрес клиента, используемый для бакетов rate-limit.
 *
 * Forwarded-заголовки подделываемы, поэтому они учитываются, только когда
 * развёртывание явно доверяет обратному прокси. Иначе берётся реальный адрес
 * сокета через переданный резолвер (Bun `server.requestIP`) — так не связанные
 * клиенты остаются в разных бакетах и не схлопываются в общий `'unknown'`.
 *
 * @param request входящий запрос
 * @param trustProxy можно ли доверять X-Forwarded-For / X-Real-IP
 * @param resolveSocketIp резолвер реального адреса сокета, если доступен
 * @returns IP клиента или `'unknown'`, если определить не удалось
 */
export function extractRequestIp(
  request: Request,
  trustProxy: boolean,
  resolveSocketIp?: (request: Request) => string | undefined,
): string {
  if (trustProxy) {
    const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) {
      return normalizeIp(forwarded)
    }
    const real = request.headers.get('x-real-ip')?.trim()
    if (real) {
      return normalizeIp(real)
    }
  }

  try {
    const socketIp = resolveSocketIp?.(request)
    if (socketIp) {
      return normalizeIp(socketIp)
    }
  } catch {
    // Сбой резолвера игнорируем — переходим к 'unknown'.
  }

  return 'unknown'
}

const logger = createLogger()

function unauthorizedResponse(message = 'Invalid or missing credentials'): Response {
  return new Response(
    JSON.stringify({ error: 'unauthorized', message }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  )
}

function adminUnauthorizedResponse(): Response {
  const message = getAdminAuthMode() === 'superadmin'
    ? 'Invalid or missing superadmin token'
    : 'Invalid or missing API key'

  return unauthorizedResponse(message)
}

function isRoomHostRequestAuthorized(room: { hostToken: string }, request: Request): boolean {
  const candidate = extractRequestSecret(request)

  return candidate !== null && constantTimeEqual(room.hostToken, candidate)
}

function isConfiguredAdminRequest(request: Request): boolean {
  return Boolean(config.apiKey || config.superadminToken) && isAdminRequestAuthorized(request)
}

/** Inline Swagger UI HTML — no extra dependencies */
const SWAGGER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Raylay API — Swagger UI</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.18.2/swagger-ui.css">
  <style>body{margin:0} .topbar{display:none}</style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5.18.2/swagger-ui-bundle.js"></script>
  <script>
    SwaggerUIBundle({
      url: '/api-docs',
      dom_id: '#swagger-ui',
      deepLinking: true,
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIBundle.SwaggerUIStandalonePreset],
      layout: "BaseLayout"
    });
  </script>
</body>
</html>`

/**
 * Start the HTTP server.
 * Accepts an abstract IRoomRepository (Clean Architecture — depends on interface).
 */
export async function startHttpServer(
  repo: IRoomRepository,
  port = config.http.port,
  hostname = config.http.host,
  hooks?: RoomHandlerRegistry,
  sessions?: RoomSessionController,
) {
  const useCase = new CreateRoomUseCase(repo)

  // Значение присваивается после `app.listen()`, когда появится handle Bun-сервера
  // (и его `requestIP`); обработчики вызываются позже, поэтому замыкание видит его.
  let resolveSocketIp: ((request: Request) => string | undefined) | undefined
  const getRequestIp = (request: Request): string =>
    extractRequestIp(request, config.http.trustProxy, resolveSocketIp)

  const createRoomRateLimitStore = new Map<string, HttpRateBucket>()
  const resolveTokenRateLimitStore = new Map<string, HttpRateBucket>()
  const hostPinStore = new Map<string, { roomId: string; hostToken: string; accessToken: string }>()
  const turnCredentialRateLimitStore = new Map<string, HttpRateBucket>()

  function checkHttpRateLimit(
    store: Map<string, HttpRateBucket>,
    ip: string,
    maxPerMinute: number,
  ): boolean {
    const now = Date.now()
    // Периодически очищаем просроченные бакеты и ограничиваем размер map (защита от OOM).
    if (store.size > 500) {
      for (const [key, entry] of store) {
        if (now > entry.resetAt) {
          store.delete(key)
        }
      }

      if (store.size > 5000) {
        store.clear()
      }
    }
    const bucket = store.get(ip) ?? { count: 0, resetAt: now + 60000 }
    if (now > bucket.resetAt) {
      bucket.count = 0
      bucket.resetAt = now + 60000
    }
    bucket.count++
    store.set(ip, bucket)

    return bucket.count <= maxPerMinute
  }

  const app = new Elysia()
    .use(cors({ origin: config.cors.origins }))
    .get('/healthz', () => ({
      status: 'ok',
      uptime: process.uptime(),
      lanHosts: getLanIpv4Addresses(),
      createRoomProtected: Boolean(process.env.API_KEY || process.env.SUPERADMIN_TOKEN),
    }))
    .get('/api-docs', ({ request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }

      return getOpenApiSpec()
    })
    .post('/create-room', async ({ body, request }) => {
      if (!isCreateRoomRequestAuthorized(request)) {
        return unauthorizedResponse('Invalid or missing API key or admin token')
      }
      const ip = getRequestIp(request)
      if (!checkHttpRateLimit(createRoomRateLimitStore, ip, config.httpRateLimit.createRoomPerMinute)) {
        return new Response(
          JSON.stringify({ error: 'rate_limited', message: 'Too many create-room requests. Try again later.' }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }

      try {
        const input = body as {
          mode?: 'controller' | 'broadcast' | 'edge';
          relayEnabled?: boolean;
          app?: unknown;
        } | null
        const requestedMode = input?.mode ?? 'broadcast'

        // Enforce server mode restrictions
        if (config.mode === 'edge' && requestedMode !== 'edge') {
          return new Response(
            JSON.stringify({ error: 'mode_not_allowed', message: 'Server is in edge-only mode. Only mode=edge rooms can be created.' }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        if (config.mode === 'full' && requestedMode === 'edge') {
          return new Response(
            JSON.stringify({ error: 'mode_not_allowed', message: 'Server is in full-relay mode. Edge rooms are not available.' }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }

        let descriptor = LEGACY_APP_DESCRIPTOR
        if (input?.app !== undefined) {
          try {
            descriptor = validateAppDescriptor(input.app)
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)

            return new Response(
              JSON.stringify({ error: 'descriptor_invalid', message }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            )
          }
        }

        const result = await useCase.execute({
          mode: requestedMode,
          relayEnabled: requestedMode === 'edge' ? false : input?.relayEnabled,
          app: descriptor,
        })
        const room = result.room
        const pin = generateHostPin()
        if (hostPinStore.size > 5000) {
          hostPinStore.clear()
        }
        hostPinStore.set(pin.normalized, {
          roomId: room.id,
          hostToken: room.hostToken,
          accessToken: room.accessToken,
        })
        logger.info('room_created', { roomId: room.id, mode: room.mode, appId: room.app.appId })
        void fireWebhook('room.created', { roomId: room.id, mode: room.mode, app: room.app })

        return {
          roomId: room.id,
          accessToken: room.accessToken,
          hostToken: room.hostToken,
          hostPin: pin.formatted,
          mode: room.mode,
          relayEnabled: room.relayEnabled,
          app: room.app,
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)

        return new Response(
          JSON.stringify({ error: 'invalid_input', message }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
    }, { body: createRoomSchema })

    // ── Claim host role via room's generated alphanumeric PIN ───────────────
    .post('/claim-host', async ({ body, request }) => {
      const claimIp = getRequestIp(request)
      if (!checkHttpRateLimit(resolveTokenRateLimitStore, claimIp, config.httpRateLimit.resolveTokenPerMinute)) {
        return new Response(
          JSON.stringify({ error: 'rate_limited', message: 'Too many PIN attempts. Try again later.' }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      const input = body as { pin?: string } | null
      const normalized = typeof input?.pin === 'string' ? normalizeHostPin(input.pin) : ''
      if (normalized.length !== 6) {
        return new Response(
          JSON.stringify({ error: 'invalid_pin', message: 'Invalid lecturer PIN.' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }
      const entry = hostPinStore.get(normalized)
      if (!entry) {
        return new Response(
          JSON.stringify({ error: 'invalid_pin', message: 'Invalid or expired lecturer PIN.' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }
      const room = await repo.findById(entry.roomId)
      if (!room) {
        hostPinStore.delete(normalized)

        return new Response(
          JSON.stringify({ error: 'room_not_found', message: 'Room no longer exists.' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }

      return {
        roomId: room.id,
        hostToken: entry.hostToken,
        accessToken: entry.accessToken,
        role: 'host',
      }
    })

    // ── Edge Runtime: resolve-token (public, no API key) ───────────────────
    // Given an accessToken or hostToken, returns the minimal info an Edge shell
    // needs to connect: roomId, role, mode, wsUrl, and the app descriptor.
    // Token is NOT consumed here — actual consumption happens at WS auth.
    .post('/resolve-token', async ({ body, request }) => {
      const input = body as { token?: string } | null
      const token = input?.token
      if (!token || typeof token !== 'string') {
        return new Response(
          JSON.stringify({ error: 'invalid_input', message: 'token is required' }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }

      const resolveIp = getRequestIp(request)
      if (!checkHttpRateLimit(resolveTokenRateLimitStore, resolveIp, config.httpRateLimit.resolveTokenPerMinute)) {
        return new Response(
          JSON.stringify({ error: 'rate_limited', message: 'Too many resolve-token requests. Try again later.' }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }

      // Try host token first, then access token. Don't leak which one matched.
      const hostRoom = repo.findByHostToken(token)
      const room = hostRoom ?? repo.findByAccessToken(token)
      if (!room) {
        return new Response(
          JSON.stringify({ error: 'token_not_found', message: 'Token is invalid or expired.' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }

      // Best-effort wsUrl: prefer configured public URL, fall back to request host.
      const wsUrl = resolvePublicWsUrl(request, config.ws.port, config.ws.publicUrl)
      const sfuUrl = config.sfu.enabled
        ? resolvePublicWsUrl(request, config.sfu.port)
        : undefined

      return {
        roomId: room.id,
        role: hostRoom ? ('host' as const) : ('client' as const),
        mode: room.mode,
        relayEnabled: room.relayEnabled,
        wsUrl,
        sfuUrl,
        app: room.app,
      }
    }, { body: resolveTokenSchema })

    // Краткоживущие TURN REST credentials. Токен комнаты подтверждает право
    // использовать relay, общий HMAC-секрет никогда не покидает сервер.
    .post('/turn-credentials', async ({ body, request }) => {
      const token = (body as { token?: string } | null)?.token
      if (!token || typeof token !== 'string') {
        return new Response(JSON.stringify({ error: 'invalid_input', message: 'token is required' }), {
          status: 400, headers: { 'content-type': 'application/json' },
        })
      }
      const ip = getRequestIp(request)
      if (!checkHttpRateLimit(turnCredentialRateLimitStore, ip, config.httpRateLimit.resolveTokenPerMinute)) {
        return new Response(JSON.stringify({ error: 'rate_limited', message: 'Too many TURN credential requests. Try again later.' }), {
          status: 429, headers: { 'content-type': 'application/json' },
        })
      }
      if (!config.turn.urls || !config.turn.sharedSecret) {
        return new Response(JSON.stringify({ error: 'turn_unavailable', message: 'TURN is not configured on this server.' }), {
          status: 503, headers: { 'content-type': 'application/json' },
        })
      }
      const hostRoom = repo.findByHostToken(token)
      const room = hostRoom ?? repo.findByAccessToken(token)
      if (!room) {
        return new Response(JSON.stringify({ error: 'token_not_found', message: 'Token is invalid or expired.' }), {
          status: 404, headers: { 'content-type': 'application/json' },
        })
      }
      const credentials = createTurnCredentials(`${room.id}-${hostRoom ? 'host' : 'client'}`, {
        secret: config.turn.sharedSecret,
        ttlSeconds: config.turn.credentialTtlSeconds,
      })

      return {
        iceServers: [{
          urls: config.turn.urls.split(',').map((url) => url.trim()).filter(Boolean),
          username: credentials.username,
          credential: credentials.credential,
        }],
        ttl: credentials.ttl,
      }
    }, { body: resolveTokenSchema })

  // ── Room identity / RBAC / audit ───────────────────────────────────────

    .get('/rooms/:id/permissions', async ({ params, request }) => {
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      }
      const token = extractRequestSecret(request)
      if (!token || (!constantTimeEqual(room.hostToken, token) && !constantTimeEqual(room.accessToken, token))) {
        return unauthorizedResponse('Room token is required')
      }
      const role: Role = constantTimeEqual(room.hostToken, token) ? 'host' : 'client'

      return { role, permissions: getRoomPermissions(role) }
    })

    .post('/rooms/:id/peers/:peerId/role', async ({ params, body, request }) => {
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      }
      if (!isConfiguredAdminRequest(request) && !isRoomHostRequestAuthorized(room, request)) {
        return unauthorizedResponse('Host room token or admin token is required')
      }
      const role = (body as { role?: unknown } | null)?.role
      if (role !== 'cohost' && role !== 'client' && role !== 'viewer') {
        return new Response(JSON.stringify({ error: 'invalid_role', message: 'role must be cohost, client, or viewer' }), { status: 400 })
      }
      const peer = room.getPeer(params.peerId)
      if (!peer) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Peer not found' }), { status: 404 })
      }
      if (peer.role === 'host') {
        return new Response(JSON.stringify({ error: 'host_role_immutable' }), { status: 409 })
      }
      const previousRole = peer.role
      room.setPeerRole(params.peerId, role)
      room.recordAudit({
        at: Date.now(), action: 'role.changed', actor: isRoomHostRequestAuthorized(room, request) ? 'host-token' : 'admin',
        targetPeerId: params.peerId, details: { previousRole, role },
      })
      await repo.sync(room)
      sessions?.updatePeerRole(params.id, params.peerId, role)

      return { peerId: params.peerId, role, permissions: getRoomPermissions(role) }
    })

    .get('/rooms/:id/audit', async ({ params, request }) => {
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
      }
      if (!isConfiguredAdminRequest(request) && !isRoomHostRequestAuthorized(room, request)) {
        return unauthorizedResponse('Host room token or admin token is required')
      }

      return { roomId: room.id, events: room.auditTrail }
    })

  // ── Room management endpoints ──────────────────────────────────────────

    .get('/rooms', async ({ request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const rooms = repo.list()

      return rooms.map((r) => ({
        id: r.id,
        mode: r.mode,
        relayEnabled: r.relayEnabled,
        peerCount: r.peers.size,
        hostId: r.hostId,
        app: r.app,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }))
    })

    .get('/rooms/:id', async ({ params, request }) => {
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(
          JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }
      if (!isAdminRequestAuthorized(request)) {
        return {
          id: room.id,
          mode: room.mode,
          relayEnabled: room.relayEnabled,
          app: room.app,
          peerCount: room.peers.size,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
        }
      }

      return {
        id: room.id,
        mode: room.mode,
        relayEnabled: room.relayEnabled,
        hostId: room.hostId,
        accessToken: room.accessToken,
        state: room.state,
        app: room.app,
        peers: Array.from(room.peers.values()).map((p) => ({
          peerId: p.id,
          role: p.role,
          connectionType: p.connectionType,
          networkLocation: p.networkLocation,
          lastSeen: p.lastSeen,
        })),
        peerCount: room.peers.size,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
      }
    })

    .delete('/rooms/:id', async ({ params, request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const deleted = await repo.deleteById(params.id)
      if (!deleted) {
        return new Response(
          JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }
      sessions?.closeRoom(params.id)
      logger.info('room_deleted', { roomId: params.id })
      void fireWebhook('room.deleted', { roomId: params.id })

      return { success: true, roomId: params.id }
    })

    .get('/rooms/:id/peers', async ({ params, request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(
          JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }

      return Array.from(room.peers.values()).map((p) => ({
        peerId: p.id,
        role: p.role,
        connectionType: p.connectionType,
        networkLocation: p.networkLocation,
        lastSeen: p.lastSeen,
      }))
    })

    .get('/stats', ({ request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const rooms = repo.list()
      let totalPeers = 0
      let activeRooms = 0

      for (const room of rooms) {
        if (room.peers.size > 0) {
          activeRooms++
        }
        totalPeers += room.peers.size
      }

      return {
        totalRooms: rooms.length,
        activeRooms,
        totalPeers,
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
        sfu: {
          enabled: config.sfu.enabled,
          port: config.sfu.port,
        },
      }
    })

  // ── onRequest hook: per-room HTTP handler ──────────────────────────────

    .all('/rooms/:id/request/*', async ({ params, request }) => {
      if (!isCreateRoomRequestAuthorized(request)) {
        return unauthorizedResponse()
      }
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(
          JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        )
      }

      const handler = hooks?.resolve(room.id)
      if (!handler?.onRequest) {
        return new Response(
          JSON.stringify({ error: 'not_implemented', message: 'No onRequest handler for this room' }),
          { status: 501, headers: { 'content-type': 'application/json' } },
        )
      }

      const url = new URL(request.url)
      const subPath = url.pathname.replace(`/rooms/${params.id}/request`, '') || '/'
      const headers: Record<string, string> = {}
      request.headers.forEach((v, k) => {
        headers[k] = v
      })
      const query: Record<string, string> = {}
      url.searchParams.forEach((v, k) => {
        query[k] = v
      })

      let body: unknown
      if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
        try {
          body = await request.json()
        } catch {
          body = await request.text()
        }
      }

      const roomReq: RoomRequest = {
        method: request.method,
        path: subPath,
        headers,
        query,
        body,
      }

      try {
        const result = await handler.onRequest(roomReq, room)
        const status = result.status ?? 200
        const resHeaders = result.headers ?? {}
        if (typeof result.body === 'object' && result.body !== null) {
          return new Response(JSON.stringify(result.body), {
            status,
            headers: { 'content-type': 'application/json', ...resHeaders },
          })
        }

        return new Response(String(result.body ?? ''), { status, headers: resHeaders })
      } catch (err) {
        logger.error('onRequest_error', { roomId: params.id, error: String(err) })

        return new Response(
          JSON.stringify({ error: 'handler_error', message: 'Room request handler failed' }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        )
      }
    })

  // ── Swagger UI ─────────────────────────────────────────────────────────

    .get('/docs', ({ request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }

      return new Response(SWAGGER_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    })

  // ── Room state snapshot / export ─────────────────────────────────────────

    .get('/rooms/:id/snapshot', async ({ params, request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } })
      }

      return {
        roomId: room.id,
        mode: room.mode,
        app: room.app,
        state: room.state,
        peers: Array.from(room.peers.values()).map(p => ({
          peerId: p.id, role: p.role, connectionType: p.connectionType,
        })),
        peerCount: room.peers.size,
        createdAt: room.createdAt,
        exportedAt: Date.now(),
      }
    })

    .post('/rooms/:id/snapshot', async ({ params, request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } })
      }
      // Save current state as a bounded snapshot in the room's state under __snapshots
      const snapshots = Array.isArray(room.state.__snapshots)
        ? [...(room.state.__snapshots as Array<Record<string, unknown>>)]
        : []
      snapshots.push({
        savedAt: Date.now(),
        state: { ...room.state, __snapshots: undefined },
        peers: Array.from(room.peers.values()).map(p => ({ peerId: p.id, role: p.role })),
      })
      const boundedSnapshots = snapshots.slice(-20)
      const nextState = { ...room.state, __snapshots: boundedSnapshots }
      if (Buffer.byteLength(JSON.stringify(nextState), 'utf8') > config.room.maxStateSizeBytes) {
        return new Response(
          JSON.stringify({ error: 'state_too_large', message: 'Room state snapshot exceeds maximum allowed size' }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        )
      }
      room.state.__snapshots = boundedSnapshots
      room.touch()
      await repo.sync(room)

      return { success: true, snapshotCount: boundedSnapshots.length }
    })

  // ── Admin SSE event stream ──────────────────────────────────────────────

    .get('/admin/events', ({ request }) => {
      if (!isAdminEventStreamRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }
      const url = new URL(request.url)
      const roomFilter = url.searchParams.get('room')

      let heartbeat: ReturnType<typeof setInterval> | null = null
      let maxTimer: ReturnType<typeof setTimeout> | null = null
      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          const send = (event: string, data: unknown) => {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
          }
          send('connected', { ts: Date.now(), filter: roomFilter })
          // Heartbeat every 15s
          heartbeat = setInterval(() => {
            try {
              send('heartbeat', { ts: Date.now() })
            } catch {
              if (heartbeat) {
                clearInterval(heartbeat)
              }
              heartbeat = null
            }
          }, 15000)
          // Close after 30 minutes max
          maxTimer = setTimeout(() => {
            if (heartbeat) {
              clearInterval(heartbeat)
              heartbeat = null
            }

            try {
              controller.close()
            } catch { /* already closed */ }
          }, 1800000)
        },
        cancel() {
          // Client disconnected: do not leave the heartbeat / 30-min timer alive.
          if (heartbeat) {
            clearInterval(heartbeat)
            heartbeat = null
          }
          if (maxTimer) {
            clearTimeout(maxTimer)
            maxTimer = null
          }
        },
      })

      return new Response(stream, {
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'connection': 'keep-alive',
        },
      })
    })

  // ── Moderation ──────────────────────────────────────────────────────────

    .post('/admin/rooms/:id/peers/:peerId/kick', async ({ params, request }) => {
      const room = await repo.findById(params.id)
      if (!room) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Room not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } })
      }
      const peer = room.peers.get(params.peerId)
      if (!peer) {
        return new Response(JSON.stringify({ error: 'not_found', message: 'Peer not found' }),
          { status: 404, headers: { 'content-type': 'application/json' } })
      }
      const requesterIsAdmin = isConfiguredAdminRequest(request)
      const requesterIsHost = isRoomHostRequestAuthorized(room, request)
      if (!requesterIsAdmin && !requesterIsHost) {
        return adminUnauthorizedResponse()
      }
      if (peer.role === 'host' && !requesterIsAdmin) {
        return new Response(JSON.stringify({ error: 'forbidden', message: 'Host cannot be kicked with a room token' }), { status: 403 })
      }
      room.removePeer(params.peerId)
      room.recordAudit({
        at: Date.now(), action: 'peer.kicked', actor: requesterIsHost ? 'host-token' : 'admin', targetPeerId: params.peerId,
        details: { previousRole: peer.role },
      })
      await repo.sync(room)
      sessions?.kickPeer(params.id, params.peerId)
      logger.info('peer_kicked', { roomId: params.id, peerId: params.peerId })

      return { success: true }
    })

  // ── Server info ─────────────────────────────────────────────────────────

    .get('/info', () => ({
      version: '0.1.0',
      specVersion: 1,
      runtimeApiVersion: '1.0.0',
      mode: config.mode,
      features: {
        preview: false,
        snapshots: true,
        sse: true,
      },
    }))

  // ── Metrics ─────────────────────────────────────────────────────────────

    .get('/metrics', ({ request }) => {
      if (!isAdminRequestAuthorized(request)) {
        return adminUnauthorizedResponse()
      }

      return metrics.snapshot()
    })

  const server = await app.listen({ port, hostname })
  const bunServer = (server as unknown as {
    server?: { requestIP?: (request: Request) => { address?: string } | null } | null;
  }).server
  if (bunServer && typeof bunServer.requestIP === 'function') {
    resolveSocketIp = (request) => {
      const info = bunServer.requestIP!(request)

      return info && typeof info.address === 'string' ? info.address : undefined
    }
  }
  logger.info('http_listening', { hostname, port })

  return server
}
