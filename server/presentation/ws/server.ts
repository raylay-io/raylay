import { WebSocketServer } from 'ws'
import WebSocket from 'ws'
import {
  isAuthMessage,
  isSignalingMessage,
  isRelayMessage,
  isBroadcastMessage,
  isNetworkInfoMessage,
  isPingMessage,
  isSetRoomStateMessage,
  isDataMessage,
  isGetPeersMessage,
  isSetConnectionStateMessage,
  isGetConnectionStateMessage,
  isSetTagsMessage,
  isTaggedRelayMessage,
  isUpdatePresenceMessage,
  isGetPresenceMessage,
  isSetAlarmMessage,
} from './schemas'
import { IRoomRepository } from '@/domain/interfaces/RoomRepository'
import { Room } from '@/domain/entities/Room'
import type { PeerInfo } from '@/domain/entities/Peer'
import { RoomHandlerRegistry, type ConnectionContext, type MessageContext, type CloseContext } from '@/application/hooks/RoomHandler'
import { MiddlewarePipeline, type MiddlewareContext } from '@/application/middleware/Middleware'
import { fireWebhook } from '@/application/services/WebhookService'
import { config } from '@/config'
import { constantTimeEqual, isHiddenConnectionAuthorized } from '@/presentation/auth'
import { metrics, METRIC } from '@/utils/metrics'
import createLogger from '@/utils/logger'
import { SfuBridge } from '@/presentation/sfu/bridge'
import { SfuWsServer } from '@/presentation/sfu/server'
import crypto from 'crypto'

const logger = createLogger()

// ─── Types ───────────────────────────────────────────────────────────────────

/** Authenticated connection context */
interface AuthContext {
  peerId: string;
  roomId: string;
  role: 'host' | 'cohost' | 'client' | 'viewer';
  hidden: boolean;
  /** Remote address of the underlying socket, if known. */
  ip?: string;
}

/** Rate limiter state */
interface RateBucket {
  count: number;
  lastReset: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Generate a new peerId for a fresh connection. */
function generatePeerId(): string {
  return crypto.randomUUID()
}

const MAX_WS_BUFFERED_BYTES = 1_048_576

/** Send a JSON message over a WebSocket (safe, with backpressure guard) */
function sendJson(ws: WebSocket, data: Record<string, unknown>): boolean {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
        logger.warn('send_backpressure_drop', { bufferedAmount: ws.bufferedAmount })

        return false
      }
      ws.send(JSON.stringify(data))

      return true
    }
  } catch (err) {
    logger.warn('send_failed', { error: String(err) })
  }

  return false
}

/** Send an error to the client */
function sendError(ws: WebSocket, reason: string): void {
  sendJson(ws, { type: 'error', reason })
}

function resolveSfuPort(wsPort: number): number {
  return wsPort === config.ws.port ? config.sfu.port : wsPort + 1
}

// ─── Server ──────────────────────────────────────────────────────────────────

/** Контроллер живых WS/SFU-сессий, связывающий HTTP-управление с активными сокетами. */
export interface RoomSessionController {
  kickPeer(roomId: string, peerId: string): boolean;
  updatePeerRole(roomId: string, peerId: string, role: 'host' | 'cohost' | 'client' | 'viewer'): boolean;
  closeRoom(roomId: string): void;
}

function peerKey(roomId: string, peerId: string): string {
  return `${roomId}:${peerId}`
}

export function startWsServer(
  repo: IRoomRepository,
  port = config.ws.port,
  hostname = config.ws.host,
  hooks?: RoomHandlerRegistry,
  middleware?: MiddlewarePipeline,
  enableSfu = config.sfu.enabled,
): WebSocketServer & { sessions: RoomSessionController } {
  const server = new WebSocketServer({ port, host: hostname, maxPayload: config.ws.maxMessageSize })
  logger.info('ws_listening', { hostname, port, maxPayload: config.ws.maxMessageSize })

  const startedRooms = new Set<string>()
  const edgeRooms = new Set<string>()
  const sfuPort = resolveSfuPort(port)
  const sfuBridge = enableSfu ? new SfuBridge() : null
  const sfuWsServer = sfuBridge
    ? new SfuWsServer(sfuBridge, repo, { port: sfuPort, host: hostname })
    : null

  server.on('error', (err) => {
    logger.error('wss_error', { error: String(err) })
  })

  server.on('close', () => {
    for (const timer of roomAlarms.values()) {
      clearTimeout(timer)
    }

    roomAlarms.clear()
    sfuWsServer?.stop()
    sfuBridge?.destroy()
  })

  // Per-room maps: roomId → Map<peerId, WebSocket>
  const roomPeers = new Map<string, Map<string, WebSocket>>()
  // Hidden observer sockets, excluded from room presence.
  const roomObservers = new Map<string, Map<string, WebSocket>>()
  // Reverse lookup: WebSocket → AuthContext
  const authByWs = new Map<WebSocket, AuthContext>()
  // Rate limiter state
  const rateState = new Map<string, RateBucket>()
  // Per-connection state
  const connectionState = new Map<string, Record<string, unknown>>()
  // Per-connection tags
  const connectionTags = new Map<string, Set<string>>()
  // Per-connection presence data
  const presenceData = new Map<string, Record<string, unknown>>()
  // Room alarm timers
  const roomAlarms = new Map<string, ReturnType<typeof setTimeout>>()
  // Remote address per socket (captured at upgrade time for middleware/IP checks).
  const socketIp = new Map<WebSocket, string>()

  // SFU bridge (lazy init)
  if (sfuBridge && sfuWsServer) {
    logger.info('sfu_bridge_ready')
    sfuWsServer.start()
  }

  // ── Hook helpers ─────────────────────────────────────────────────────────

  function getConnectionCtx(ctx: AuthContext): ConnectionContext {
    return {
      peerId: ctx.peerId,
      roomId: ctx.roomId,
      role: ctx.role,
      state: connectionState.get(peerKey(ctx.roomId, ctx.peerId)) ?? {},
      ip: ctx.ip,
    }
  }

  async function invokeHook<T>(
    roomId: string,
    fn: (handler: NonNullable<ReturnType<RoomHandlerRegistry['resolve']>>) => T | Promise<T>,
    hookName = 'hook',
  ): Promise<T | undefined> {
    if (!hooks) {
      return undefined
    }
    const handler = hooks.resolve(roomId)
    if (!handler) {
      return undefined
    }

    try {
      return await fn(handler)
    } catch (err) {
      // A throwing user handler must not become an unhandled rejection that
      // leaves the connection/lifecycle in an undefined state.
      logger.error('hook_error', { roomId, hook: hookName, error: String(err) })

      return undefined
    }
  }

  /**
   * Persist a mutated room back to the repository.
   * On SQLite `findById` reconstructs a fresh Room from the DB, so any
   * mutation made by the WS layer is lost unless it is synced explicitly.
   */
  async function persist(room: Room): Promise<void> {
    try {
      await repo.sync(room)
    } catch (err) {
      logger.error('room_persist_failed', { roomId: room.id, error: String(err) })
    }
  }

  // ── Rate limiting ────────────────────────────────────────────────────────

  function allowMessage(roomId: string, peerId: string): boolean {
    const key = peerKey(roomId, peerId)
    const now = Date.now()
    const st = rateState.get(key) ?? { count: 0, lastReset: now }
    if (now - st.lastReset >= 1000) {
      st.count = 0
      st.lastReset = now
    }
    st.count += 1
    rateState.set(key, st)

    return st.count <= config.rateLimit.messagesPerSecond
  }

  // ── Room-peer helpers ────────────────────────────────────────────────────

  function getRoomMap(roomId: string): Map<string, WebSocket> {
    let map = roomPeers.get(roomId)
    if (!map) {
      map = new Map()
      roomPeers.set(roomId, map)
    }

    return map
  }

  function getObserverMap(roomId: string): Map<string, WebSocket> {
    let map = roomObservers.get(roomId)
    if (!map) {
      map = new Map()
      roomObservers.set(roomId, map)
    }

    return map
  }

  function registerPeer(ctx: AuthContext, ws: WebSocket): void {
    const map = ctx.hidden ? getObserverMap(ctx.roomId) : getRoomMap(ctx.roomId)
    // Close previous connection if it exists
    const prevWs = map.get(ctx.peerId)
    if (prevWs && prevWs !== ws) {
      try {
        prevWs.close()
      } catch { /* ignore */ }

      authByWs.delete(prevWs)
    }
    map.set(ctx.peerId, ws)
    authByWs.set(ws, ctx)
  }

  function unregisterPeer(ws: WebSocket): AuthContext | undefined {
    const ctx = authByWs.get(ws)
    if (!ctx) {
      return undefined
    }
    authByWs.delete(ws)
    const map = ctx.hidden ? roomObservers.get(ctx.roomId) : roomPeers.get(ctx.roomId)
    if (map) {
      // Only remove if this is the same ws (not replaced by reconnect)
      if (map.get(ctx.peerId) === ws) {
        map.delete(ctx.peerId)
      }
      if (map.size === 0) {
        if (ctx.hidden) {
          roomObservers.delete(ctx.roomId)
        } else {
          roomPeers.delete(ctx.roomId)
          startedRooms.delete(ctx.roomId) // Reset onStart for next activation
          edgeRooms.delete(ctx.roomId)
          // Clear alarm timer
          const alarm = roomAlarms.get(ctx.roomId)
          if (alarm) {
            clearTimeout(alarm)
            roomAlarms.delete(ctx.roomId)
          }
        }
      }
    }
    rateState.delete(peerKey(ctx.roomId, ctx.peerId))

    return ctx
  }

  /** Get the WebSocket of a peer in the same room */
  function getPeerWsInRoom(roomId: string, peerId: string): WebSocket | undefined {
    return roomPeers.get(roomId)?.get(peerId)
  }

  /** Send a message to all peers in a room (except excludeId) */
  function broadcastToRoom(roomId: string, data: Record<string, unknown>, excludeId?: string): number {
    const map = roomPeers.get(roomId)
    if (!map) {
      return 0
    }
    let count = 0

    for (const [pid, peerWs] of map) {
      if (pid === excludeId) {
        continue
      }
      if (sendJson(peerWs, data)) {
        count++
      }
    }

    return count
  }

  function broadcastToObservers(roomId: string, data: Record<string, unknown>, excludeId?: string): number {
    const map = roomObservers.get(roomId)
    if (!map) {
      return 0
    }
    let count = 0

    for (const [pid, peerWs] of map) {
      if (pid === excludeId) {
        continue
      }
      if (sendJson(peerWs, data)) {
        count++
      }
    }

    return count
  }

  // ── Auth handler ─────────────────────────────────────────────────────────

  async function handleAuth(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const token = msg.token as string
    const room = repo.findByAccessToken(token) ?? repo.findByHostToken(token)
    if (!room) {
      sendError(ws, 'invalid_token')
      logger.warn('auth_failed', { reason: 'invalid_token' })
      ws.close()

      return
    }

    const hidden = msg.hidden === true
    if (hidden && !isHiddenConnectionAuthorized(msg.adminToken)) {
      sendError(ws, 'admin_token_required')
      logger.warn('auth_failed', { reason: 'admin_token_required', roomId: room.id })
      ws.close()

      return
    }

    const tokenRole: 'host' | 'cohost' | 'client' | 'viewer' = constantTimeEqual(room.hostToken, token) ? 'host' : 'client'
    const requestedPeerId = msg.peerId as string | undefined
    let peerId = generatePeerId()
    let isReconnect = false
    // Resolve identity once: the peer lookup must use the *final* peerId, not
    // the requested one, otherwise a rejected hijack would inherit the active
    // owner's role and never register as a peer.
    let existing: PeerInfo | null = null

    // Claiming an existing peerId is allowed without proof of prior ownership.
    // That is a conscious limitation until a per-peer reconnect-secret exists
    // (see artifacts/2026-09-12-sdk-review/06-proposals.md §5); the role
    // checks below already prevent privilege escalation through the claim.
    if (requestedPeerId) {
      const activeWs = getPeerWsInRoom(room.id, requestedPeerId)
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        // Another live connection holds this peerId — reject hijack.
        logger.warn('peer_id_rejected', { roomId: room.id, requestedPeerId, assignedPeerId: peerId })
      } else {
        peerId = requestedPeerId
        if (!hidden) {
          existing = room.getPeer(requestedPeerId)
          if (existing) {
            isReconnect = true
            existing.lastSeen = Date.now()
          }
        }
      }
    }

    // ── onStart hook: invoke once per room lifecycle ──
    if (!hidden && !startedRooms.has(room.id)) {
      startedRooms.add(room.id)
      void invokeHook(room.id, async (h) => {
        if (h.onStart) {
          await h.onStart(room)
          logger.debug('hook_onStart', { roomId: room.id })
        }
      }, 'onStart')
    }

    let role: 'host' | 'cohost' | 'client' | 'viewer' = tokenRole
    if (existing) {
      if (tokenRole === 'host') {
        // A valid host token must fully restore host identity — not just
        // the connection role. Otherwise a persisted peer keeps its old role and
        // `room.hostId` stays unset, so broadcast / set-room-state (which
        // authorize via `room.hostId === ctx.peerId`) would reject the host.
        role = 'host'
        existing.role = 'host'
        existing.lastSeen = Date.now()
        room.hostId = peerId
      } else if (existing.role === 'host' || existing.role === 'cohost') {
        // A reconnect must never escalate privileges. A non-host token
        // claiming a privileged peerId is not bound to that identity at all:
        // mint a fresh peerId so `ctx.peerId` can neither equal `room.hostId`
        // nor inherit the stale record's role. Registering the fresh identity
        // as a peer keeps the claim honest instead of silently hijacking.
        peerId = generatePeerId()
        role = 'client'
        isReconnect = false
        existing = null
        room.addPeer(peerId, role)
      } else {
        role = existing.role
      }
    } else if (!hidden) {
      if (room.peers.size >= config.room.maxPeers) {
        sendError(ws, 'room_full')
        ws.close()

        return
      }
      room.addPeer(peerId, role)
    }
    if (!hidden) {
      await persist(room)
    }

    const ctx: AuthContext = { peerId, roomId: room.id, role, hidden, ip: socketIp.get(ws) }
    const pKey = peerKey(room.id, peerId)
    // Initialize per-connection state
    if (!connectionState.has(pKey)) {
      connectionState.set(pKey, {})
    }
    registerPeer(ctx, ws)

    // Track edge-mode rooms
    if (room.mode === 'edge') {
      edgeRooms.add(room.id)
    }

    // ── Middleware pipeline: connect event ──
    if (!hidden && middleware && middleware.length > 0) {
      const passed = await middleware.execute({
        event: 'connect',
        peerId,
        roomId: room.id,
        role,
        room,
        meta: { ip: ctx.ip },
      })
      if (!passed) {
        sendError(ws, 'blocked_by_middleware')
        room.removePeer(peerId)
        await persist(room)
        unregisterPeer(ws)
        connectionState.delete(pKey)
        ws.close()

        return
      }
    }

    // Invoke onConnect hook before confirming authentication so blocked peers
    // never receive `authenticated`, `room-state`, or peer notifications.
    let onConnectResult: { block?: boolean; reply?: Record<string, unknown>; broadcast?: Record<string, unknown> } | void | undefined
    if (!hidden) {
      onConnectResult = await invokeHook(room.id, async (h) => {
        if (!h.onConnect) {
          return undefined
        }

        try {
          return await h.onConnect(getConnectionCtx(ctx), room)
        } catch (err) {
          // A handler that throws leaves the peer half-joined: reject and clean up.
          logger.error('hook_onConnect_error', { roomId: room.id, peerId, error: String(err) })

          return { block: true }
        }
      }, 'onConnect')
      if (onConnectResult && onConnectResult.block) {
        sendError(ws, 'connection_rejected')
        room.removePeer(peerId)
        await persist(room)
        unregisterPeer(ws)
        connectionState.delete(pKey)
        ws.close()

        return
      }
    }

    sendJson(ws, { type: 'authenticated', peerId, role, roomId: room.id, isReconnect, mode: room.mode, hidden })
    if (onConnectResult?.reply) {
      sendJson(ws, onConnectResult.reply)
    }
    if (onConnectResult?.broadcast) {
      broadcastToRoom(room.id, onConnectResult.broadcast, peerId)
    }
    logger.info('peer_authenticated', { roomId: room.id, peerId, role, isReconnect, mode: room.mode, hidden })
    metrics.increment(METRIC.PEERS_CONNECTED)
    metrics.increment(METRIC.WS_CONNECTIONS)
    if (!hidden) {
      void fireWebhook('peer.joined', { roomId: room.id, peerId, role, isReconnect })
    }

    // Send room state to the new client (not in edge mode — state is managed client-side)
    if (room.mode !== 'edge' && Object.keys(room.state).length > 0) {
      sendJson(ws, { type: 'room-state', state: room.state })
    }

    // Notify the new peer about existing peers in the room
    const peerMap = roomPeers.get(room.id)
    if (peerMap) {
      for (const [existingId, existingWs] of peerMap) {
        if (existingId === peerId || existingWs.readyState !== WebSocket.OPEN) {
          continue
        }
        const existingPeer = room.getPeer(existingId)
        sendJson(ws, { type: 'peer_connected', peerId: existingId, role: existingPeer?.role ?? 'client' })
      }
    }

    if (hidden) {
      return
    }

    // Notify other peers in the room
    const event = isReconnect ? 'peer_reconnected' : 'peer_connected'
    broadcastToRoom(room.id, { type: event, peerId, role }, peerId)
    broadcastToObservers(room.id, { type: event, peerId, role })
  }

  // ── Signaling handler ────────────────────────────────────────────────────

  function handleSignaling(ctx: AuthContext, msg: Record<string, unknown>): void {
    const to = msg.to as string
    const dest = getPeerWsInRoom(ctx.roomId, to)
    if (!dest) {
      return
    }
    // `role` is overwritten with the authenticated role, like every other
    // relay path, so receivers can trust it instead of the client payload.
    const outMsg = { ...msg, from: ctx.peerId, role: ctx.role }
    sendJson(dest, outMsg)
    broadcastToObservers(ctx.roomId, outMsg)
  }

  // ── Relay handler ────────────────────────────────────────────────────────

  function handleRelay(ctx: AuthContext, msg: Record<string, unknown>): void {
    const target = msg.target as string
    // `from` and `role` are server-stamped so receivers can trust the sender
    // identity instead of the client-supplied payload.
    const outMsg = { ...msg, from: ctx.peerId, role: ctx.role }
    let targets: string[] = []

    if (target === 'all') {
      const map = roomPeers.get(ctx.roomId)
      if (map) {
        targets = Array.from(map.keys()).filter((id) => id !== ctx.peerId)
      }
    } else if (target === 'host') {
      void repo.findById(ctx.roomId).then((room) => {
        if (room?.hostId) {
          const dest = getPeerWsInRoom(ctx.roomId, room.hostId)
          if (dest) {
            sendJson(dest, outMsg)
          }
        }
      })
      broadcastToObservers(ctx.roomId, outMsg)

      return
    } else {
      if (getPeerWsInRoom(ctx.roomId, target)) {
        targets = [target]
      }
    }

    let delivered = 0

    for (const targetId of targets) {
      const dest = getPeerWsInRoom(ctx.roomId, targetId)
      if (dest && sendJson(dest, outMsg)) {
        delivered++
      }
    }

    broadcastToObservers(ctx.roomId, outMsg)
    logger.debug('relay_delivered', { from: ctx.peerId, roomId: ctx.roomId, count: delivered })
  }

  // ── Broadcast handler (host only) ────────────────────────────────────────

  async function handleBroadcast(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): Promise<void> {
    const room = await repo.findById(ctx.roomId)
    const canBroadcast = Boolean(room && (room.hostId === ctx.peerId || ctx.role === 'host' || ctx.role === 'cohost'))
    if (!canBroadcast) {
      sendError(ws, 'not_authorized_for_broadcast')

      return
    }
    const outMsg = { type: 'broadcast', from: ctx.peerId, role: ctx.role, payload: msg.payload }
    broadcastToRoom(ctx.roomId, outMsg, ctx.peerId)
    broadcastToObservers(ctx.roomId, outMsg)
    metrics.increment(METRIC.MESSAGES_BROADCAST)
  }

  // ── Set room state handler (host only) ────────────────────────────────────

  async function handleSetRoomState(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): Promise<void> {
    const room = await repo.findById(ctx.roomId)
    const canSetState = Boolean(room && (room.hostId === ctx.peerId || ctx.role === 'host' || ctx.role === 'cohost'))
    if (!room || !canSetState) {
      sendError(ws, 'not_authorized_for_room_state')

      return
    }
    const stateSize = JSON.stringify(msg.state).length
    if (stateSize > config.room.maxStateSizeBytes) {
      sendError(ws, 'room_state_too_large')
      logger.warn('room_state_too_large', { from: ctx.peerId, size: stateSize })

      return
    }
    room.state = msg.state as Record<string, unknown>
    await persist(room)
    logger.info('set_room_state', { from: ctx.peerId, keys: Object.keys(msg.state as object) })
    broadcastToRoom(ctx.roomId, { type: 'room-state', state: msg.state })
    broadcastToObservers(ctx.roomId, { type: 'room-state', state: msg.state })
  }

  // ── Data message handler ──────────────────────────────────────────────────

  function handleDataMessage(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const to = msg.to as string
    const dest = getPeerWsInRoom(ctx.roomId, to)
    if (dest) {
      sendJson(dest, { type: 'message', from: ctx.peerId, role: ctx.role, payload: msg.payload })
      broadcastToObservers(ctx.roomId, { type: 'message', from: ctx.peerId, role: ctx.role, to, payload: msg.payload })
    } else {
      sendError(ws, 'target_peer_not_found')
    }
  }

  // ── Get peers handler ─────────────────────────────────────────────────────

  async function handleGetPeers(ws: WebSocket, ctx: AuthContext): Promise<void> {
    const room = await repo.findById(ctx.roomId)
    if (!room) {
      sendError(ws, 'room_not_found')

      return
    }
    const peersList = Array.from(room.peers.values()).map((peer) => ({
      peerId: peer.id,
      role: peer.role,
      connectionType: peer.connectionType,
      networkLocation: peer.networkLocation,
    }))
    sendJson(ws, { type: 'peers-list', peers: peersList })
  }

  // ── Per-connection state handlers ─────────────────────────────────────────

  function handleSetConnectionState(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const newState = msg.state as Record<string, unknown>
    const merge = msg.merge === true
    const key = peerKey(ctx.roomId, ctx.peerId)
    const nextState = merge ? { ...(connectionState.get(key) ?? {}), ...newState } : newState
    if (JSON.stringify(nextState).length > config.room.maxStateSizeBytes) {
      sendError(ws, 'state_too_large')

      return
    }
    connectionState.set(key, nextState)
    sendJson(ws, { type: 'connection-state-updated', state: nextState })
    // Broadcast the state change to room peers
    broadcastToRoom(ctx.roomId, {
      type: 'peer-state-changed',
      peerId: ctx.peerId,
      state: nextState,
    }, ctx.peerId)
  }

  function handleGetConnectionState(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const targetPeerId = (msg.peerId as string) || ctx.peerId
    const isSameRoomPeer = targetPeerId === ctx.peerId || Boolean(roomPeers.get(ctx.roomId)?.has(targetPeerId))
    const state = isSameRoomPeer ? (connectionState.get(peerKey(ctx.roomId, targetPeerId)) ?? {}) : {}
    sendJson(ws, { type: 'connection-state', peerId: targetPeerId, state })
  }

  // ── Connection tags handlers ──────────────────────────────────────────────

  function handleSetTags(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const tags = msg.tags as string[]
    connectionTags.set(peerKey(ctx.roomId, ctx.peerId), new Set(tags))
    sendJson(ws, { type: 'tags-updated', tags })
  }

  function handleTaggedRelay(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const targetTags = msg.tags as string[]
    const matchMode = (msg.match as string) || 'any'
    const payload = msg.payload as Record<string, unknown>

    const map = roomPeers.get(ctx.roomId)
    if (!map) {
      return
    }

    let delivered = 0

    for (const [pid, peerWs] of map) {
      if (pid === ctx.peerId) {
        continue
      }
      const peerTagSet = connectionTags.get(peerKey(ctx.roomId, pid))
      if (!peerTagSet || peerTagSet.size === 0) {
        continue
      }

      let matches = false
      if (matchMode === 'all') {
        matches = targetTags.every((t) => peerTagSet.has(t))
      } else {
        matches = targetTags.some((t) => peerTagSet.has(t))
      }

      if (matches) {
        if (sendJson(peerWs, { type: 'tagged-relay', from: ctx.peerId, role: ctx.role, tags: targetTags, payload })) {
          delivered++
        }
      }
    }

    logger.debug('tagged_relay', { from: ctx.peerId, tags: targetTags, matchMode, delivered })
  }

  // ── Presence handlers ─────────────────────────────────────────────────────

  function handleUpdatePresence(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): void {
    const data = msg.data as Record<string, unknown>
    const key = peerKey(ctx.roomId, ctx.peerId)
    // Merge with existing presence and enforce size limit on the merged object
    const existing = presenceData.get(key) ?? {}
    const merged = { ...existing, ...data }
    if (JSON.stringify(merged).length > config.presence.maxSizeBytes) {
      sendError(ws, 'presence_too_large')

      return
    }
    presenceData.set(key, merged)

    // Broadcast presence change to all peers in room
    broadcastToRoom(ctx.roomId, {
      type: 'presence-update',
      peerId: ctx.peerId,
      data: merged,
    }, ctx.peerId)
    broadcastToObservers(ctx.roomId, {
      type: 'presence-update',
      peerId: ctx.peerId,
      data: merged,
    })
  }

  function handleGetPresence(ws: WebSocket, ctx: AuthContext): void {
    const map = roomPeers.get(ctx.roomId)
    if (!map) {
      sendJson(ws, { type: 'presence-list', peers: [] })

      return
    }
    const peers: Array<{ peerId: string; data: Record<string, unknown> }> = []

    for (const [pid] of map) {
      peers.push({
        peerId: pid,
        data: presenceData.get(peerKey(ctx.roomId, pid)) ?? {},
      })
    }

    sendJson(ws, { type: 'presence-list', peers })
  }

  // ── Alarm / Cron handler ──────────────────────────────────────────────────

  async function handleSetAlarm(ws: WebSocket, ctx: AuthContext, msg: Record<string, unknown>): Promise<void> {
    if (!config.cron.enabled) {
      sendError(ws, 'cron_disabled')

      return
    }
    // Host only
    const room = await repo.findById(ctx.roomId)
    if (!room || room.hostId !== ctx.peerId) {
      sendError(ws, 'not_authorized')

      return
    }
    const delayMs = msg.delayMs as number
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 2_147_483_647) {
      sendError(ws, 'invalid_delay')

      return
    }

    // Clear existing alarm for this room
    const existing = roomAlarms.get(ctx.roomId)
    if (existing) {
      clearTimeout(existing)
    }

    const timer = setTimeout(async () => {
      roomAlarms.delete(ctx.roomId)
      const currentRoom = await repo.findById(ctx.roomId)
      if (!currentRoom) {
        return
      }

      // Invoke onAlarm hook
      await invokeHook(ctx.roomId, async (h) => {
        if (h.onAlarm) {
          await h.onAlarm(currentRoom)
          logger.debug('hook_onAlarm', { roomId: ctx.roomId })
        }
      }, 'onAlarm')

      void fireWebhook('alarm.fired', { roomId: ctx.roomId })

      // Notify room
      broadcastToRoom(ctx.roomId, { type: 'alarm-fired', roomId: ctx.roomId })
    }, delayMs)

    roomAlarms.set(ctx.roomId, timer)
    sendJson(ws, { type: 'alarm-set', delayMs })
    logger.debug('alarm_set', { roomId: ctx.roomId, delayMs })
  }

  // ── Connection handler ────────────────────────────────────────────────────

  server.on('connection', (ws: WebSocket, req: { socket?: { remoteAddress?: string } }) => {
    if (req?.socket?.remoteAddress) {
      socketIp.set(ws, req.socket.remoteAddress)
    }

    // Auth timeout: disconnect if not authenticated
    const authTimer = setTimeout(() => {
      if (!authByWs.has(ws)) {
        sendError(ws, 'auth_timeout')
        ws.close()
      }
    }, config.ws.authTimeoutMs)

    ws.on('message', async (raw: WebSocket.RawData, isBinary: boolean) => {
      // ── Binary message passthrough ──
      if (isBinary) {
        const ctx = authByWs.get(ws)
        if (!ctx) {
          sendError(ws, 'not_authenticated')

          return
        }
        if (!allowMessage(ctx.roomId, ctx.peerId)) {
          sendError(ws, 'rate_limited')

          return
        }
        // Edge rooms don't relay binary data through the server
        if (edgeRooms.has(ctx.roomId)) {
          sendError(ws, 'edge_mode_no_relay')

          return
        }
        if (ctx.role === 'viewer') {
          sendError(ws, 'viewer_read_only')

          return
        }
        // Binary relay: first byte = target type (0=all, 1=host, 2=specific peer)
        // For specific peer: bytes 1..37 = peerId (36-char UUID), rest = payload
        // For all/host: rest = payload
        let buf: Buffer
        if (Buffer.isBuffer(raw)) {
          buf = raw
        } else if (Array.isArray(raw)) {
          buf = Buffer.concat(raw)
        } else {
          buf = Buffer.from(raw)
        }
        if (buf.length === 0) {
          return
        }

        const targetType = buf[0]
        const map = roomPeers.get(ctx.roomId)
        if (!map) {
          return
        }

        // Prepend sender info header: 0xFF + 36-byte peerId (ASCII, NUL-padded)
        const senderHeader = Buffer.alloc(37)
        senderHeader[0] = 0xFF
        senderHeader.write(ctx.peerId.slice(0, 36), 1, 'ascii')

        if (targetType === 0) {
          // Broadcast binary to all
          const payload = buf.subarray(1)
          const outBuf = Buffer.concat([senderHeader, payload])

          for (const [pid, peerWs] of map) {
            if (pid === ctx.peerId) {
              continue
            }

            try {
              if (peerWs.readyState === WebSocket.OPEN && peerWs.bufferedAmount <= MAX_WS_BUFFERED_BYTES) {
                peerWs.send(outBuf)
              }
            } catch { /* ignore */ }
          }
        } else if (targetType === 1) {
          // Send to host
          const payload = buf.subarray(1)
          const outBuf = Buffer.concat([senderHeader, payload])
          void repo.findById(ctx.roomId).then((room) => {
            if (room?.hostId) {
              const dest = map!.get(room.hostId)
              if (dest && dest.readyState === WebSocket.OPEN && dest.bufferedAmount <= MAX_WS_BUFFERED_BYTES) {
                try {
                  dest.send(outBuf)
                } catch { /* ignore */ }
              }
            }
          }).catch(() => {})
        } else if (targetType === 2 && buf.length > 37) {
          // Send to specific peer
          const targetPeerId = buf.subarray(1, 37).toString('ascii').replace(/\0+$/, '')
          const payload = buf.subarray(37)
          const outBuf = Buffer.concat([senderHeader, payload])
          const dest = map.get(targetPeerId)
          if (dest && dest.readyState === WebSocket.OPEN && dest.bufferedAmount <= MAX_WS_BUFFERED_BYTES) {
            try {
              dest.send(outBuf)
            } catch { /* ignore */ }
          }
        }

        return
      }

      // ── JSON messages ──
      let msg: Record<string, unknown>

      try {
        const str = String(raw)
        msg = JSON.parse(str)
      } catch {
        sendError(ws, 'invalid_json')

        return
      }

      try {
        // ── Auth ──
        if (isAuthMessage(msg)) {
          if (authByWs.has(ws)) {
            sendError(ws, 'already_authenticated')

            return
          }
          clearTimeout(authTimer)
          await handleAuth(ws, msg)

          return
        }

        // All other messages require authentication
        const ctx = authByWs.get(ws)
        if (!ctx) {
          sendError(ws, 'not_authenticated')

          return
        }

        // Rate limiting
        if (!allowMessage(ctx.roomId, ctx.peerId)) {
          sendError(ws, 'rate_limited')
          logger.warn('rate_limited', { peerId: ctx.peerId })

          return
        }

        if (ctx.hidden) {
          if (isGetPeersMessage(msg)) {
            await handleGetPeers(ws, ctx)
          } else if (isGetConnectionStateMessage(msg)) {
            handleGetConnectionState(ws, ctx, msg)
          } else if (isGetPresenceMessage(msg)) {
            handleGetPresence(ws, ctx)
          } else if (isPingMessage(msg)) {
            const now = Date.now()
            const clientTimestamp = typeof msg.timestamp === 'number' ? msg.timestamp : now
            sendJson(ws, {
              type: 'pong',
              latency: now - clientTimestamp,
              serverTime: now,
              clientTimestamp,
              ...(msg.requestId ? { requestId: msg.requestId } : {}),
            })
          } else {
            sendError(ws, 'hidden_connection_read_only')
          }

          return
        }

        // ── Middleware pipeline ──
        if (middleware && middleware.length > 0) {
          const mctx: MiddlewareContext = {
            event: 'message',
            peerId: ctx.peerId,
            roomId: ctx.roomId,
            role: ctx.role,
            message: msg,
            meta: { ip: ctx.ip },
          }
          const passed = await middleware.execute(mctx)
          if (!passed) {
            sendError(ws, 'blocked_by_middleware')

            return
          }
        }

        // ── onMessage hook ──
        const hookResult = await invokeHook(ctx.roomId, async (h) => {
          try {
            const room = await repo.findById(ctx.roomId)
            if (!room || !h.onMessage) {
              return undefined
            }
            const mctx: MessageContext = {
              type: msg.type as string,
              raw: msg,
              connection: getConnectionCtx(ctx),
            }

            return await h.onMessage(mctx, room)
          } catch (err) {
            // Fail closed, mirroring onConnect: a throwing handler must not
            // silently let the message through to routing.
            logger.error('hook_onMessage_error', { roomId: ctx.roomId, peerId: ctx.peerId, error: String(err) })

            return { block: true }
          }
        }, 'onMessage')
        if (hookResult?.block) {
          return
        }
        if (hookResult?.reply) {
          sendJson(ws, hookResult.reply)
        }
        if (hookResult?.broadcast) {
          broadcastToRoom(ctx.roomId, hookResult.broadcast, ctx.peerId)
        }
        // If mutatedMessage, use it instead
        const routeMsg: Record<string, unknown> = (hookResult?.mutatedMessage ?? msg) as Record<string, unknown>

        // ── Edge mode: signaling-only ──
        // In edge rooms the server only forwards signaling and peer lifecycle.
        // All data operations are handled P2P via WebRTC data channels.
        if (edgeRooms.has(ctx.roomId)) {
          if (isSignalingMessage(routeMsg)) {
            handleSignaling(ctx, routeMsg)
          } else if (isGetPeersMessage(routeMsg)) {
            await handleGetPeers(ws, ctx)
          } else if (isNetworkInfoMessage(routeMsg)) {
            logger.debug('network_info', { peerId: ctx.peerId })
          } else if (isPingMessage(routeMsg)) {
            const now = Date.now()
            const clientTimestamp = typeof routeMsg.timestamp === 'number' ? routeMsg.timestamp : now
            sendJson(ws, {
              type: 'pong',
              latency: now - clientTimestamp,
              serverTime: now,
              clientTimestamp,
              ...(routeMsg.requestId ? { requestId: routeMsg.requestId } : {}),
            })
          } else {
            sendError(ws, 'edge_mode_no_relay')
          }

          return
        }

        // ── Viewer RBAC: read-only enforcement ──
        if (ctx.role === 'viewer') {
          if (isSignalingMessage(routeMsg)) {
            handleSignaling(ctx, routeMsg)
          } else if (isGetPeersMessage(routeMsg)) {
            await handleGetPeers(ws, ctx)
          } else if (isGetConnectionStateMessage(routeMsg)) {
            handleGetConnectionState(ws, ctx, routeMsg)
          } else if (isGetPresenceMessage(routeMsg)) {
            handleGetPresence(ws, ctx)
          } else if (isNetworkInfoMessage(routeMsg)) {
            logger.debug('network_info', { peerId: ctx.peerId })
          } else if (isPingMessage(routeMsg)) {
            const now = Date.now()
            const clientTimestamp = typeof routeMsg.timestamp === 'number' ? routeMsg.timestamp : now
            sendJson(ws, {
              type: 'pong',
              latency: now - clientTimestamp,
              serverTime: now,
              clientTimestamp,
              ...(routeMsg.requestId ? { requestId: routeMsg.requestId } : {}),
            })
          } else {
            sendError(ws, 'viewer_read_only')
          }

          return
        }

        // ── Route ──
        if (isSignalingMessage(routeMsg)) {
          handleSignaling(ctx, routeMsg)
        } else if (isRelayMessage(routeMsg)) {
          handleRelay(ctx, routeMsg)
        } else if (isBroadcastMessage(routeMsg)) {
          await handleBroadcast(ws, ctx, routeMsg)
        } else if (isSetRoomStateMessage(routeMsg)) {
          await handleSetRoomState(ws, ctx, routeMsg)
        } else if (isDataMessage(routeMsg)) {
          handleDataMessage(ws, ctx, routeMsg)
        } else if (isGetPeersMessage(routeMsg)) {
          await handleGetPeers(ws, ctx)
        } else if (isSetConnectionStateMessage(routeMsg)) {
          handleSetConnectionState(ws, ctx, routeMsg)
        } else if (isGetConnectionStateMessage(routeMsg)) {
          handleGetConnectionState(ws, ctx, routeMsg)
        } else if (isSetTagsMessage(routeMsg)) {
          handleSetTags(ws, ctx, routeMsg)
        } else if (isTaggedRelayMessage(routeMsg)) {
          handleTaggedRelay(ws, ctx, routeMsg)
        } else if (isUpdatePresenceMessage(routeMsg)) {
          handleUpdatePresence(ws, ctx, routeMsg)
        } else if (isGetPresenceMessage(routeMsg)) {
          handleGetPresence(ws, ctx)
        } else if (isSetAlarmMessage(routeMsg)) {
          await handleSetAlarm(ws, ctx, routeMsg)
        } else if (isNetworkInfoMessage(routeMsg)) {
          logger.debug('network_info', { peerId: ctx.peerId })
        } else if (isPingMessage(routeMsg)) {
          const now = Date.now()
          const clientTimestamp = typeof routeMsg.timestamp === 'number' ? routeMsg.timestamp : now
          sendJson(ws, {
            type: 'pong',
            latency: now - clientTimestamp,
            serverTime: now,
            clientTimestamp,
            ...(routeMsg.requestId ? { requestId: routeMsg.requestId } : {}),
          })
        } else {
          sendError(ws, 'unknown_message_type')
        }
      } catch (err) {
        logger.error('message_handling_error', { error: String(err) })
        sendError(ws, 'internal_error')
      }
    })

    ws.on('close', async (code: number, reason: Buffer) => {
      clearTimeout(authTimer)
      socketIp.delete(ws)
      const ctx = unregisterPeer(ws)
      if (ctx) {
        const pKey = peerKey(ctx.roomId, ctx.peerId)
        if (ctx.hidden) {
          connectionState.delete(pKey)
          connectionTags.delete(pKey)
          presenceData.delete(pKey)
          logger.info('observer_disconnected', { peerId: ctx.peerId, roomId: ctx.roomId })

          return
        }
        // Remove peer from domain model (guard against reconnect race)
        const room = await repo.findById(ctx.roomId)
        const activeWs = roomPeers.get(ctx.roomId)?.get(ctx.peerId)
        if (activeWs && activeWs !== ws) {
          return
        }
        if (room) {
          room.removePeer(ctx.peerId)
          // Invoke onClose hook
          await invokeHook(ctx.roomId, async (h) => {
            if (!h.onClose) {
              return
            }
            const closeCtx: CloseContext = {
              connection: getConnectionCtx(ctx),
              code,
              reason: reason?.toString() || '',
            }
            const result = await h.onClose(closeCtx, room)
            if (result?.broadcast) {
              broadcastToRoom(ctx.roomId, result.broadcast, ctx.peerId)
            }
          }, 'onClose')
          await persist(room)
        }
        // Clean up per-connection state and tags
        connectionState.delete(pKey)
        connectionTags.delete(pKey)
        presenceData.delete(pKey)
        logger.info('peer_disconnected', { peerId: ctx.peerId, roomId: ctx.roomId })
        metrics.increment(METRIC.PEERS_DISCONNECTED)
        void fireWebhook('peer.left', { roomId: ctx.roomId, peerId: ctx.peerId })
        broadcastToRoom(ctx.roomId, { type: 'peer_disconnected', peerId: ctx.peerId }, ctx.peerId)
        broadcastToObservers(ctx.roomId, { type: 'peer_disconnected', peerId: ctx.peerId })

        // Clean up SFU peer
        sfuBridge?.removePeer(ctx.roomId, ctx.peerId)
      }
    })

    ws.on('error', (err) => {
      logger.error('ws_error', { error: String(err) })
      const ctx = authByWs.get(ws)
      if (ctx) {
        void invokeHook(ctx.roomId, async (h) => {
          if (!h.onError) {
            return
          }
          const room = await repo.findById(ctx.roomId)
          await h.onError(err, getConnectionCtx(ctx), room)
        }, 'onError')
      }
    })
  })

  const sessions: RoomSessionController = {
    kickPeer(roomId: string, peerId: string): boolean {
      const peerWs = roomPeers.get(roomId)?.get(peerId)
      const sfuKicked = sfuWsServer?.kickPeer(roomId, peerId) ?? false
      if (!peerWs) {
        return sfuKicked
      }
      sendError(peerWs, 'kicked')

      try {
        peerWs.close(4003, 'kicked')
      } catch { /* ignore */ }

      return true
    },
    updatePeerRole(roomId: string, peerId: string, role: 'host' | 'cohost' | 'client' | 'viewer'): boolean {
      const peerWs = roomPeers.get(roomId)?.get(peerId)
      sfuWsServer?.updatePeerRole(roomId, peerId, role)
      if (!peerWs) {
        return false
      }
      const ctx = authByWs.get(peerWs)
      if (!ctx) {
        return false
      }
      ctx.role = role
      sendJson(peerWs, { type: 'role-updated', peerId, role })

      return true
    },
    closeRoom(roomId: string): void {
      const alarm = roomAlarms.get(roomId)
      if (alarm) {
        clearTimeout(alarm)
        roomAlarms.delete(roomId)
      }
      startedRooms.delete(roomId)
      edgeRooms.delete(roomId)
      const peers = roomPeers.get(roomId)
      if (peers) {
        for (const peerWs of Array.from(peers.values())) {
          try {
            peerWs.close(4004, 'room_closed')
          } catch { /* ignore */ }
        }
      }
      const observers = roomObservers.get(roomId)
      if (observers) {
        for (const obsWs of Array.from(observers.values())) {
          try {
            obsWs.close(4004, 'room_closed')
          } catch { /* ignore */ }
        }
      }
      sfuWsServer?.closeRoom(roomId)
    },
  }

  return Object.assign(server, { sessions })
}
