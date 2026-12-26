/*
 * @raylay-io/client — Unified room hook that adapts to room mode
 *
 * Wraps RaylayClient (full mode) and EdgeHost/EdgeClient (edge mode)
 * behind a single Rules-of-Hooks-safe API. Apps can switch `mode` or `isHost`
 * dynamically via props without unmounting.
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { RaylayClient } from './client.js'
import { EdgeHost, EdgeClient } from './edge.js'
import type { RoomMode } from './types.js'

export interface UseRoomOptions {
  url: string;
  token: string;
  /** Room mode: 'broadcast' | 'controller' | 'edge'. Default: 'broadcast' */
  mode?: RoomMode;
  /** Whether this connection is the host. Required for edge mode. */
  isHost?: boolean;
  /** RTCConfiguration for edge mode (ICE servers, etc.) */
  rtcConfig?: RTCConfiguration;
}

export interface UseRoomResult {
  /** Connection state */
  state: string;
  peerId: string | null;
  roomId: string | null;
  /** Room shared state */
  roomState: Record<string, unknown>;
  /** Connected peers (in full mode) or open data-channel peers (in edge mode host) */
  peerCount: number;
  /** Whether the connection / data channel is ready */
  isReady: boolean;

  /** Send a message to a specific peer (relay in full mode, data channel in edge) */
  sendTo: (target: string, payload: Record<string, unknown>) => void;
  /** Broadcast a message to all peers */
  broadcast: (payload: Record<string, unknown>) => void;
  /** Set room state (host only) */
  setRoomState: (state: Record<string, unknown>) => void;

  /** Current room mode */
  mode: RoomMode;
}

interface ActiveAdapter {
  sendTo: (target: string, payload: Record<string, unknown>) => void;
  broadcast: (payload: Record<string, unknown>) => void;
  setRoomState: (state: Record<string, unknown>) => void;
  destroy: () => void;
}

/**
 * Unified React hook for Raylay room connections.
 * Automatically adapts between full relay and edge (WebRTC P2P) modes.
 * Safe to switch `mode` or `isHost` across renders.
 *
 * @example
 * ```tsx
 * function Room({ token, isHost, mode }: Props) {
 *   const room = useRoom({
 *     url: 'ws://localhost:3802',
 *     token,
 *     mode,       // 'broadcast' | 'edge'
 *     isHost,
 *   });
 *
 *   room.broadcast({ type: 'update', data: 42 });
 *
 *   return <div>{room.isReady ? 'Connected' : 'Connecting...'}</div>;
 * }
 * ```
 */
export function useRoom(options: UseRoomOptions): UseRoomResult {
  const mode: RoomMode = options.mode ?? 'broadcast'
  const isHost = Boolean(options.isHost)

  const [state, setState] = useState<string>('connecting')
  const [peerId, setPeerId] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [roomState, setRoomStateLocal] = useState<Record<string, unknown>>({})
  const [peerCount, setPeerCount] = useState<number>(0)
  const [isReady, setIsReady] = useState<boolean>(false)

  const adapterRef = useRef<ActiveAdapter | null>(null)
  const rtcConfigRef = useRef(options.rtcConfig)
  rtcConfigRef.current = options.rtcConfig

  useEffect(() => {
    // Сбрасываем снимок при переключении режима, роли или комнаты.
    setState('connecting')
    setPeerId(null)
    setRoomId(null)
    setRoomStateLocal({})
    setPeerCount(0)
    setIsReady(false)

    let adapter: ActiveAdapter

    if (mode === 'edge' && isHost) {
      const host = new EdgeHost({
        url: options.url,
        token: options.token,
        rtcConfig: rtcConfigRef.current,
      })

      const syncPeers = () => {
        const active = Array.from(host.connectedPeers.values()).filter((p) => p.channelOpen).length
        setPeerCount(active)
      }

      host.on('ready', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setState('authenticated')
        setIsReady(true)
      })
      host.on('peer:channel-open', syncPeers)
      host.on('peer:channel-close', syncPeers)
      host.on('peer:leave', syncPeers)
      host.start()

      adapter = {
        sendTo: (target, payload) => host.send(target, { type: 'message', payload }),
        broadcast: (payload) => host.broadcast({ type: 'broadcast', payload }),
        setRoomState: (next) => {
          host.setRoomState(next)
          setRoomStateLocal(next)
        },
        destroy: () => host.destroy(),
      }
    } else if (mode === 'edge') {
      const edgeClient = new EdgeClient({
        url: options.url,
        token: options.token,
        rtcConfig: rtcConfigRef.current,
      })

      edgeClient.on('ready', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setPeerCount(msg.hostId ? 1 : 0)
        setState('connected')
      })
      edgeClient.on('channel:open', () => {
        setState('authenticated')
        setIsReady(true)
      })
      edgeClient.on('channel:close', () => {
        setState('disconnected')
        setIsReady(false)
      })
      edgeClient.on('message', (msg) => {
        if (msg.type === 'room-state' && msg.payload) {
          setRoomStateLocal(msg.payload as Record<string, unknown>)
        }
      })
      edgeClient.connect()

      adapter = {
        sendTo: (_target, payload) => edgeClient.send({ type: 'message', payload }),
        broadcast: (payload) => edgeClient.send({ type: 'broadcast', payload }),
        setRoomState: () => {
          // В edge-режиме состояние комнаты задаёт только хост.
        },
        destroy: () => edgeClient.destroy(),
      }
    } else {
      const client = new RaylayClient({
        url: options.url,
        token: options.token,
      })

      client.on('state:change', ({ to }) => {
        setState(to)
        setIsReady(to === 'authenticated')
      })
      client.on('connected', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setState('authenticated')
        setIsReady(true)
      })
      client.on('reconnected', (msg) => {
        setPeerId(msg.peerId)
        setRoomId(msg.roomId)
        setState('authenticated')
        setIsReady(true)
      })
      client.on('room:state', (msg) => {
        setRoomStateLocal(msg.state)
      })
      client.on('peer:join', () => {
        setPeerCount(client.peers.size)
      })
      client.on('peer:leave', () => {
        setPeerCount(client.peers.size)
      })
      client.connect()

      adapter = {
        sendTo: (target, payload) => client.relay(target, payload),
        broadcast: (payload) => client.broadcast(payload),
        setRoomState: (next) => client.setRoomState(next),
        destroy: () => client.destroy(),
      }
    }

    adapterRef.current = adapter

    return () => {
      adapter.destroy()
      if (adapterRef.current === adapter) {
        adapterRef.current = null
      }
    }
  }, [mode, isHost, options.url, options.token])

  const sendTo = useCallback((target: string, payload: Record<string, unknown>) => {
    adapterRef.current?.sendTo(target, payload)
  }, [])

  const broadcast = useCallback((payload: Record<string, unknown>) => {
    adapterRef.current?.broadcast(payload)
  }, [])

  const setRoomState = useCallback((next: Record<string, unknown>) => {
    adapterRef.current?.setRoomState(next)
  }, [])

  return {
    state,
    peerId,
    roomId,
    roomState,
    peerCount,
    isReady,
    sendTo,
    broadcast,
    setRoomState,
    mode,
  }
}
