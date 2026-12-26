/*
 * @raylay-io/client — React hooks
 * React integration for Raylay client SDK.
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { RaylayClient } from './client.js'
import type {
  RaylayClientOptions,
  ConnectionState,
  PeerInfo,
  DataReceivedMessage,
  BroadcastReceivedMessage,
  PeerConnectedMessage,
  PeerDisconnectedMessage,
} from './types.js'

/**
 * React hook for Raylay connection.
 *
 * @example
 * ```tsx
 * function Room({ token }: { token: string }) {
 *   const {
 *     client, state, peerId, roomId, peers, roomState,
 *     send, broadcast, relay, setRoomState,
 *   } = useRaylay({
 *     url: 'ws://localhost:3802',
 *     token,
 *   });
 *
 *   useEffect(() => {
 *     if (!client) return;
 *     const handler = (msg: DataReceivedMessage) => {
 *       console.log('Got message:', msg);
 *     };
 *     client.on('message', handler);
 *     return () => { client.off('message', handler); };
 *   }, [client]);
 *
 *   return <div>State: {state}, Peers: {peers.length}</div>;
 * }
 * ```
 */
export function useRaylay(options: RaylayClientOptions) {
  const [state, setState] = useState<ConnectionState>('disconnected')
  const [peerId, setPeerId] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [peers, setPeers] = useState<PeerInfo[]>([])
  const [roomState, setRoomState] = useState<Record<string, unknown>>({})
  const clientRef = useRef<RaylayClient | null>(null)

  // Stable options ref to prevent re-creating on every render
  const optsRef = useRef(options)
  optsRef.current = options

  useEffect(() => {
    const client = new RaylayClient(optsRef.current)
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
    client.on('peer:join', () => {
      setPeers(Array.from(client.peers.values()))
    })
    client.on('peer:leave', () => {
      setPeers(Array.from(client.peers.values()))
    })
    client.on('room:state', (msg) => {
      setRoomState(msg.state)
    })

    client.connect()

    return () => {
      client.destroy()
      clientRef.current = null
    }
  }, [options.url, options.token, options.peerId, options.hidden, options.adminToken]) // re-connect when auth options change

  const send = useCallback((to: string, payload: Record<string, unknown>) => {
    clientRef.current?.send(to, payload)
  }, [])

  const broadcastFn = useCallback((payload: Record<string, unknown>) => {
    clientRef.current?.broadcast(payload)
  }, [])

  const relayFn = useCallback((target: string, payload: Record<string, unknown>) => {
    clientRef.current?.relay(target, payload)
  }, [])

  const setRoomStateFn = useCallback((state: Record<string, unknown>) => {
    clientRef.current?.setRoomState(state)
  }, [])

  return {
    client: clientRef.current,
    state,
    peerId,
    roomId,
    peers,
    roomState,
    send,
    broadcast: broadcastFn,
    relay: relayFn,
    setRoomState: setRoomStateFn,
  }
}

/**
 * Hook that subscribes to incoming messages with a handler.
 * Automatically cleans up on unmount.
 */
export function useOnMessage(
  client: RaylayClient | null,
  handler: (msg: DataReceivedMessage) => void,
) {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (!client) {
      return
    }
    const fn = (msg: DataReceivedMessage) => handlerRef.current(msg)
    client.on('message', fn)

    return () => {
      client.off('message', fn)
    }
  }, [client])
}

/**
 * Hook that subscribes to broadcast messages.
 */
export function useOnBroadcast(
  client: RaylayClient | null,
  handler: (msg: BroadcastReceivedMessage) => void,
) {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    if (!client) {
      return
    }
    const fn = (msg: BroadcastReceivedMessage) => handlerRef.current(msg)
    client.on('broadcast', fn)

    return () => {
      client.off('broadcast', fn)
    }
  }, [client])
}

/**
 * Hook that subscribes to peer join/leave events.
 */
export function useOnPeerChange(
  client: RaylayClient | null,
  handlers: {
    onJoin?: (msg: PeerConnectedMessage) => void;
    onLeave?: (msg: PeerDisconnectedMessage) => void;
  },
) {
  const handlersRef = useRef(handlers)
  handlersRef.current = handlers

  useEffect(() => {
    if (!client) {
      return
    }
    const joinFn = (msg: PeerConnectedMessage) => handlersRef.current.onJoin?.(msg)
    const leaveFn = (msg: PeerDisconnectedMessage) => handlersRef.current.onLeave?.(msg)
    client.on('peer:join', joinFn)
    client.on('peer:leave', leaveFn)

    return () => {
      client.off('peer:join', joinFn)
      client.off('peer:leave', leaveFn)
    }
  }, [client])
}
