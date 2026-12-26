/*
 * @raylay-io/client — useRoomConnection hook
 *
 * Provides a unified connection interface that works identically
 * in both full-relay mode and edge (WebRTC P2P) mode.
 *
 * Единый стабильный граф React-хуков (без нарушения Rules of Hooks при смене mode/isHost).
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { RaylayClient } from './client.js'
import { EdgeHost, EdgeClient } from './edge.js'
import { RoomEventBus } from './room-event-bus.js'
import type {
  ConnectionState,
  PeerInfo,
  PeerRole,
  RoomMode,
} from './types.js'

// ─── Options ─────────────────────────────────────────────────────────────────

export interface UseRoomConnectionOptions {
  url: string;
  token: string;
  mode?: RoomMode;
  isHost?: boolean;
  rtcConfig?: RTCConfiguration;
  hidden?: boolean;
  adminToken?: string;
}

// ─── Return type ─────────────────────────────────────────────────────────────

export interface RoomConnection {
  /** Relay-compatible event bus. Subscribe with bus.on('relay', handler) */
  bus: RoomEventBus;
  /** Underlying RaylayClient (only in full relay mode or signaling client in edge mode) */
  client: RaylayClient | null;
  /** Connection state string */
  state: ConnectionState | string;
  /** Own peer ID */
  peerId: string | null;
  /** Room ID */
  roomId: string | null;
  /** Peer list */
  peers: PeerInfo[];
  /** Room shared state */
  roomState: Record<string, unknown>;
  /** Send relay to target ('all' | 'host' | peerId) */
  relay: (target: string, payload: Record<string, unknown>) => void;
  /** Broadcast payload (host only) */
  broadcast: (payload: Record<string, unknown>) => void;
  /** Set room state (host only) */
  setRoomState: (state: Record<string, unknown>) => void;
  /** Current mode */
  mode: RoomMode;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useRoomConnection(options: UseRoomConnectionOptions): RoomConnection {
  const mode: RoomMode = options.mode ?? 'broadcast'
  const isEdgeHost = mode === 'edge' && Boolean(options.isHost)
  const isEdgeClient = mode === 'edge' && !options.isHost

  const [state, setState] = useState<ConnectionState>('disconnected')
  const [peerId, setPeerId] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [peers, setPeers] = useState<PeerInfo[]>([])
  const [roomState, setRoomStateLocal] = useState<Record<string, unknown>>({})

  const busRef = useRef(new RoomEventBus())
  const clientRef = useRef<RaylayClient | null>(null)
  const edgeHostRef = useRef<EdgeHost | null>(null)
  const edgeClientRef = useRef<EdgeClient | null>(null)

  useEffect(() => {
    setState('disconnected')
    setPeerId(null)
    setRoomId(null)
    setPeers([])
    setRoomStateLocal({})

    if (isEdgeHost) {
      const host = new EdgeHost({
        url: options.url,
        token: options.token,
        rtcConfig: options.rtcConfig,
      })
      edgeHostRef.current = host

      const syncPeers = () => {
        setPeers(Array.from(host.connectedPeers.values()).map((p) => ({
          peerId: p.peerId,
          role: p.role,
        })))
      }

      host.on('ready', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setState('authenticated')
      })
      host.on('peer:channel-open', syncPeers)
      host.on('peer:leave', syncPeers)
      host.on('peer:channel-close', syncPeers)
      host.on('message', (msg) => {
        const payload = (msg.payload ?? msg) as Record<string, unknown>
        busRef.current.push('relay', {
          from: msg.from ?? '',
          target: 'host',
          payload,
        })
        if (msg.from) {
          for (const [pid] of host.connectedPeers) {
            if (pid !== msg.from) {
              host.send(pid, { ...msg, from: msg.from })
            }
          }
        }
      })
      host.on('error', () => {})

      host.start()
      setState('connecting')

      return () => {
        host.destroy()
        edgeHostRef.current = null
      }
    }

    if (isEdgeClient) {
      const edgeClient = new EdgeClient({
        url: options.url,
        token: options.token,
        rtcConfig: options.rtcConfig,
      })
      edgeClientRef.current = edgeClient

      edgeClient.on('ready', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setPeers(msg.hostId ? [{ peerId: msg.hostId, role: 'host' as PeerRole }] : [])
        setState('authenticated')
      })
      edgeClient.on('channel:open', () => setState('authenticated'))
      edgeClient.on('channel:close', () => setState('disconnected'))
      edgeClient.on('message', (msg) => {
        if (msg.type === 'room-state' && msg.payload) {
          setRoomStateLocal(msg.payload as Record<string, unknown>)
        }
        const payload = (msg.payload ?? msg) as Record<string, unknown>
        if (msg.type === 'relay' || msg.type === 'broadcast') {
          busRef.current.push('relay', {
            from: msg.from ?? '',
            target: 'all',
            payload,
          })
        }
      })
      edgeClient.on('error', () => {})

      edgeClient.connect()
      setState('connecting')

      return () => {
        edgeClient.destroy()
        edgeClientRef.current = null
      }
    }

    const client = new RaylayClient({
      url: options.url,
      token: options.token,
      hidden: options.hidden,
      adminToken: options.adminToken,
      autoReconnect: true,
    })
    clientRef.current = client

    client.on('state:change', ({ to }) => setState(to))
    client.on('connected', (msg) => {
      setPeerId(msg.peerId)
      setRoomId(msg.roomId)
    })
    client.on('reconnected', (msg) => {
      setPeerId(msg.peerId)
      setRoomId(msg.roomId)
    })
    client.on('peer:join', () => setPeers(Array.from(client.peers.values())))
    client.on('peer:leave', () => setPeers(Array.from(client.peers.values())))
    client.on('room:state', (msg) => setRoomStateLocal(msg.state))
    client.on('relay', (msg) => {
      busRef.current.push('relay', {
        from: msg.from,
        role: msg.role,
        target: msg.target,
        payload: msg.payload,
      })
    })
    client.on('broadcast', (msg) => {
      busRef.current.push('broadcast', { from: msg.from, role: msg.role, payload: msg.payload })
    })
    client.on('message', (msg) => {
      busRef.current.push('message', { from: msg.from, role: msg.role, payload: msg.payload })
    })

    client.connect()

    return () => {
      client.destroy()
      clientRef.current = null
    }
  }, [options.url, options.token, options.rtcConfig, options.hidden, options.adminToken, isEdgeHost, isEdgeClient])

  const relay = useCallback((target: string, payload: Record<string, unknown>) => {
    if (edgeHostRef.current) {
      if (target === 'all') {
        edgeHostRef.current.broadcast({ type: 'relay', payload })
      } else {
        edgeHostRef.current.send(target, { type: 'relay', payload })
      }

      return
    }
    if (edgeClientRef.current) {
      edgeClientRef.current.send({ type: 'relay', payload })

      return
    }
    clientRef.current?.relay(target, payload)
  }, [])

  const broadcast = useCallback((payload: Record<string, unknown>) => {
    if (edgeHostRef.current) {
      edgeHostRef.current.broadcast({ type: 'broadcast', payload })

      return
    }
    if (edgeClientRef.current) {
      edgeClientRef.current.send({ type: 'broadcast', payload })

      return
    }
    clientRef.current?.broadcast(payload)
  }, [])

  const setRoomState = useCallback((newState: Record<string, unknown>) => {
    if (edgeHostRef.current) {
      edgeHostRef.current.setRoomState(newState)
      setRoomStateLocal(newState)

      return
    }
    if (edgeClientRef.current) {
      return
    }
    clientRef.current?.setRoomState(newState)
  }, [])

  const activeClient =
    clientRef.current ??
    edgeHostRef.current?.signalingClient ??
    edgeClientRef.current?.signalingClient ??
    null

  return {
    bus: busRef.current,
    client: activeClient,
    state,
    peerId,
    roomId,
    peers,
    roomState,
    relay,
    broadcast,
    setRoomState,
    mode: mode === 'edge' ? 'edge' : 'broadcast',
  }
}
