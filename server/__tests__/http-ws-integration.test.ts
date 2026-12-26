import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import WebSocket from 'ws'
import { RaylayClient } from '../../client/src/client'
import type { RaylayEventMap } from '../../client/src/types'
import { InMemoryRoomRepository } from '@/infrastructure/repositories/InMemoryRoomRepository'
import { SqliteRoomRepository } from '@/infrastructure/repositories/SqliteRoomRepository'
import { startHttpServer } from '@/presentation/http/server'
import { startWsServer } from '@/presentation/ws/server'

const CLIENT_TIMEOUT_MS = 3000
const HTTP_PORT = 14801
const WS_PORT = 14802
const BASE_URL = `http://127.0.0.1:${HTTP_PORT}`
const WS_URL = `ws://127.0.0.1:${WS_PORT}`

let repo: InMemoryRoomRepository
let wsServer: ReturnType<typeof startWsServer> | null = null
let httpServer: Awaited<ReturnType<typeof startHttpServer>> | null = null

interface CreatedRoom {
  roomId: string;
  hostToken: string;
  accessToken: string;
  hostPin: string;
}

interface ClientOptions {
  token: string;
  peerId?: string;
  url?: string;
}

function postJson(path: string, body: unknown, baseUrl = BASE_URL): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function createRoom(baseUrl = BASE_URL): Promise<CreatedRoom> {
  const response = await postJson('/create-room', { mode: 'broadcast', relayEnabled: true }, baseUrl)
  expect(response.status).toBe(200)

  return await response.json() as CreatedRoom
}

function createClient(options: ClientOptions): RaylayClient {
  return new RaylayClient({
    url: options.url ?? WS_URL,
    token: options.token,
    peerId: options.peerId,
    autoReconnect: false,
    connectTimeout: CLIENT_TIMEOUT_MS,
  })
}

function connectClient(client: RaylayClient, timeoutMs = CLIENT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      client.off('connected', onConnected)
      client.off('error', onError)
    }
    const onConnected = (): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve()
    }
    const onError = (payload: { reason: string }): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      client.destroy()
      reject(new Error(`client_auth_error: ${payload.reason}`))
    }
    timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      client.destroy()
      reject(new Error('client_connect_timeout'))
    }, timeoutMs)
    client.on('connected', onConnected)
    client.on('error', onError)
    client.connect()
  })
}

async function openClient(options: ClientOptions): Promise<RaylayClient> {
  const client = createClient(options)

  try {
    await connectClient(client)

    return client
  } catch (error) {
    client.destroy()
    throw error
  }
}

function waitForEvent<K extends keyof RaylayEventMap>(
  client: RaylayClient,
  event: K,
  timeoutMs = CLIENT_TIMEOUT_MS,
): Promise<RaylayEventMap[K]> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handler = (payload: RaylayEventMap[K]): void => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      client.off(event, handler)
      resolve(payload)
    }
    timer = setTimeout(() => {
      client.off(event, handler)
      reject(new Error(`event_timeout: ${String(event)}`))
    }, timeoutMs)
    client.on(event, handler)
  })
}

function openRawClient(token: string, peerId: string, url = WS_URL): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      ws.terminate()
      reject(new Error('raw_client_timeout'))
    }, CLIENT_TIMEOUT_MS)
    const fail = (error: Error): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      ws.terminate()
      reject(error)
    }
    ws.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))))
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token, peerId }))
    })
    ws.on('message', (raw) => {
      if (settled) {
        return
      }
      let msg: { type?: string; reason?: string }

      try {
        msg = JSON.parse(String(raw)) as { type?: string; reason?: string }
      } catch {
        return
      }

      if (msg.type === 'authenticated') {
        settled = true
        clearTimeout(timer)
        resolve(ws)
      } else if (msg.type === 'error') {
        fail(new Error(`raw_client_error: ${msg.reason ?? 'unknown'}`))
      }
    })
  })
}

beforeAll(async () => {
  repo = new InMemoryRoomRepository()
  const ws = startWsServer(repo, WS_PORT, '127.0.0.1', undefined, undefined, false)
  wsServer = ws
  httpServer = await startHttpServer(repo, HTTP_PORT, '127.0.0.1', undefined, ws.sessions)
})

afterAll(async () => {
  wsServer?.close()
  await httpServer?.stop?.()
})

describe('HTTP API', () => {
  test('healthz and info respond with expected payloads', async () => {
    const health = await fetch(`${BASE_URL}/healthz`)
    expect(health.status).toBe(200)
    const healthBody = await health.json() as { status: string }
    expect(healthBody.status).toBe('ok')

    const info = await fetch(`${BASE_URL}/info`)
    expect(info.status).toBe(200)
    const infoBody = await info.json() as { version: string; features: { preview: boolean } }
    expect(infoBody.version).toBe('0.1.0')
    expect(infoBody.features.preview).toBe(false)
  })

  test('create-room, resolve-token and claim-host work with room tokens and PIN', async () => {
    const created = await createRoom()
    expect(typeof created.roomId).toBe('string')
    expect(typeof created.hostToken).toBe('string')
    expect(typeof created.accessToken).toBe('string')
    expect(typeof created.hostPin).toBe('string')

    const hostResolve = await postJson('/resolve-token', { token: created.hostToken })
    expect(hostResolve.status).toBe(200)
    const hostResolved = await hostResolve.json() as { role: string; roomId: string }
    expect(hostResolved.role).toBe('host')
    expect(hostResolved.roomId).toBe(created.roomId)

    const clientResolve = await postJson('/resolve-token', { token: created.accessToken })
    expect(clientResolve.status).toBe(200)
    const clientResolved = await clientResolve.json() as { role: string }
    expect(clientResolved.role).toBe('client')

    const invalidResolve = await postJson('/resolve-token', { token: '0'.repeat(64) })
    expect(invalidResolve.status).toBe(404)

    const claim = await postJson('/claim-host', { pin: created.hostPin })
    expect(claim.status).toBe(200)
    const claimed = await claim.json() as { roomId: string; hostToken: string; role: string }
    expect(claimed.roomId).toBe(created.roomId)
    expect(claimed.hostToken).toBe(created.hostToken)
    expect(claimed.role).toBe('host')

    const invalidClaim = await postJson('/claim-host', { pin: '000-000' })
    expect(invalidClaim.status).toBe(401)
  })

  test('room snapshot saves and returns state in open mode', async () => {
    const created = await createRoom()
    const saved = await fetch(`${BASE_URL}/rooms/${created.roomId}/snapshot`, { method: 'POST' })
    expect(saved.status).toBe(200)
    const savedBody = await saved.json() as { success: boolean; snapshotCount: number }
    expect(savedBody.success).toBe(true)
    expect(savedBody.snapshotCount).toBe(1)

    const fetched = await fetch(`${BASE_URL}/rooms/${created.roomId}/snapshot`)
    expect(fetched.status).toBe(200)
    const snapshot = await fetched.json() as { roomId: string; state: { __snapshots?: unknown[] } }
    expect(snapshot.roomId).toBe(created.roomId)
    expect(Array.isArray(snapshot.state.__snapshots)).toBe(true)
    expect(snapshot.state.__snapshots?.length).toBe(1)
  })

  test('turn-credentials without TURN secret returns an error response', async () => {
    const created = await createRoom()
    const response = await postJson('/turn-credentials', { token: created.accessToken })
    expect([400, 401, 403, 404, 429, 503]).toContain(response.status)
  })
})

describe('WebSocket integration', () => {
  test('late join receives room state and relay targets host', async () => {
    const created = await createRoom()
    const host = await openClient({ token: created.hostToken, peerId: 'host-1' })
    let guest: RaylayClient | null = null

    try {
      const hostStatePromise = waitForEvent(host, 'room:state')
      host.setRoomState({ slide: 7 })
      const hostState = await hostStatePromise
      expect(hostState.state).toEqual({ slide: 7 })

      guest = createClient({ token: created.accessToken, peerId: 'guest-1' })
      const guestStatePromise = waitForEvent(guest, 'room:state')
      void guestStatePromise.catch(() => undefined)
      await connectClient(guest)
      const guestState = await guestStatePromise
      expect(guestState.state).toEqual({ slide: 7 })

      const hostRelayPromise = waitForEvent(host, 'relay')
      guest.relay('host', { ack: 7 })
      const relay = await hostRelayPromise
      expect(relay.from).toBe('guest-1')
      expect(relay.target).toBe('host')
      expect(relay.payload).toEqual({ ack: 7 })
    } finally {
      host.destroy()
      guest?.destroy()
    }
  })

  test('signaling overwrites spoofed from with authenticated peerId', async () => {
    const created = await createRoom()
    const host = await openClient({ token: created.hostToken, peerId: 'host-1' })
    let rawGuest: WebSocket | null = null

    try {
      rawGuest = await openRawClient(created.accessToken, 'guest-1')
      const signalingPromise = waitForEvent(host, 'signaling')
      rawGuest.send(JSON.stringify({
        type: 'offer',
        to: 'host-1',
        from: 'spoofed-peer',
        payload: { sdp: 'fake' },
      }))
      const signaling = await signalingPromise
      expect(signaling.type).toBe('offer')
      expect(signaling.from).toBe('guest-1')
      expect(signaling.from).not.toBe('spoofed-peer')
      expect(signaling.payload).toEqual({ sdp: 'fake' })
    } finally {
      host.destroy()
      rawGuest?.terminate()
    }
  })

  test('client role cannot set room state', async () => {
    const created = await createRoom()
    const guest = await openClient({ token: created.accessToken, peerId: 'guest-1' })

    try {
      const errorPromise = waitForEvent(guest, 'error')
      guest.setRoomState({ hacked: true })
      const error = await errorPromise
      expect(error.reason).toBe('not_authorized_for_room_state')

      const stored = await repo.findById(created.roomId)
      expect(stored?.state).toEqual({})
    } finally {
      guest.destroy()
    }
  })

  test('invalid token is rejected with an error', async () => {
    await expect(openClient({ token: 'invalid-token' })).rejects.toThrow('invalid_token')
  })

  test('kick closes guest and notifies host', async () => {
    const created = await createRoom()
    const host = await openClient({ token: created.hostToken, peerId: 'host-1' })
    let guest: RaylayClient | null = null

    try {
      guest = await openClient({ token: created.accessToken, peerId: 'guest-1' })
      const guestDisconnected = waitForEvent(guest, 'disconnected')
      const hostPeerLeave = waitForEvent(host, 'peer:leave')
      const response = await fetch(`${BASE_URL}/admin/rooms/${created.roomId}/peers/guest-1/kick`, {
        method: 'POST',
        headers: { authorization: `Bearer ${created.hostToken}` },
      })
      expect(response.status).toBe(200)

      const disconnected = await guestDisconnected
      expect(disconnected.willReconnect).toBe(false)
      const leave = await hostPeerLeave
      expect(leave.type).toBe('peer_disconnected')
      expect(leave.peerId).toBe('guest-1')
    } finally {
      host.destroy()
      guest?.destroy()
    }
  })

  test('clock sync returns offset and non-negative rtt', async () => {
    const created = await createRoom()
    const host = await openClient({ token: created.hostToken, peerId: 'host-1' })

    try {
      const sync = await host.syncClock()
      expect(typeof sync.offsetMs).toBe('number')
      expect(sync.rttMs).toBeGreaterThanOrEqual(0)
      expect(sync.sampleCount).toBeGreaterThan(0)
    } finally {
      host.destroy()
    }
  })
})

describe('SQLite WS persistence', () => {
  test('set-room-state persists to sqlite', async () => {
    const sqliteRepo = new SqliteRoomRepository(':memory:')
    const ws = startWsServer(sqliteRepo, 14804, '127.0.0.1', undefined, undefined, false)
    let http: Awaited<ReturnType<typeof startHttpServer>> | null = null
    let host: RaylayClient | null = null

    try {
      http = await startHttpServer(sqliteRepo, 14803, '127.0.0.1', undefined, ws.sessions)
      const created = await createRoom('http://127.0.0.1:14803')
      host = await openClient({
        token: created.hostToken,
        peerId: 'host-1',
        url: 'ws://127.0.0.1:14804',
      })
      const statePromise = waitForEvent(host, 'room:state')
      host.setRoomState({ persisted: true })
      await statePromise

      const stored = await sqliteRepo.findById(created.roomId)
      expect(stored?.state.persisted).toBe(true)
    } finally {
      host?.destroy()
      await new Promise<void>((resolve) => setTimeout(() => resolve(), 50))
      ws.close()
      await http?.stop?.()
      sqliteRepo.close()
    }
  })
})
