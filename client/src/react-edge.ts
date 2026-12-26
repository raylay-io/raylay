/*
 * @raylay-io/client — React hooks for Edge mode
 * Provides useEdgeHost and useEdgeClient hooks.
 */

import { useState, useEffect, useRef, useCallback } from 'react'
import { EdgeHost, EdgeClient } from './edge.js'
import type {
  EdgeHostOptions,
  EdgeClientOptions,
  EdgeDataMessage,
  EdgePeerState,
} from './types.js'

/**
 * React hook for Edge mode host.
 *
 * @example
 * ```tsx
 * function HostRoom({ token }: { token: string }) {
 *   const { host, peerId, roomId, peers, roomState, send, broadcast, setRoomState } =
 *     useEdgeHost({ url: 'ws://localhost:3802', token });
 *
 *   useEffect(() => {
 *     if (!host) return;
 *     const handler = (msg: EdgeDataMessage) => console.log('Got:', msg);
 *     host.on('message', handler);
 *     return () => { host.off('message', handler); };
 *   }, [host]);
 *
 *   return <div>Peers: {peers.length}</div>;
 * }
 * ```
 */
export function useEdgeHost(options: EdgeHostOptions) {
  const [peerId, setPeerId] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [peers, setPeers] = useState<EdgePeerState[]>([])
  const [roomState, setRoomStateLocal] = useState<Record<string, unknown>>({})
  const hostRef = useRef<EdgeHost | null>(null)
  const optsRef = useRef(options)
  optsRef.current = options

  useEffect(() => {
    const host = new EdgeHost(optsRef.current)
    hostRef.current = host

    host.on('ready', (msg) => {
      setPeerId(msg.peerId)
      setRoomId(msg.roomId)
    })

    host.on('peer:channel-open', () => {
      setPeers(Array.from(host.connectedPeers.values()))
    })

    host.on('peer:leave', () => {
      setPeers(Array.from(host.connectedPeers.values()))
    })

    host.on('peer:channel-close', () => {
      setPeers(Array.from(host.connectedPeers.values()))
    })

    host.start()

    return () => {
      host.destroy()
      hostRef.current = null
    }
  }, [options.url, options.token])

  const send = useCallback((peerId: string, message: EdgeDataMessage) => {
    hostRef.current?.send(peerId, message)
  }, [])

  const broadcast = useCallback((message: EdgeDataMessage) => {
    hostRef.current?.broadcast(message)
  }, [])

  const setRoomState = useCallback((state: Record<string, unknown>) => {
    hostRef.current?.setRoomState(state)
    setRoomStateLocal(state)
  }, [])

  return {
    host: hostRef.current,
    peerId,
    roomId,
    peers,
    roomState,
    send,
    broadcast,
    setRoomState,
  }
}

/**
 * React hook for Edge mode client.
 *
 * @example
 * ```tsx
 * function ClientRoom({ token }: { token: string }) {
 *   const { client, peerId, roomId, hostId, isChannelOpen, roomState, send } =
 *     useEdgeClient({ url: 'ws://localhost:3802', token });
 *
 *   useEffect(() => {
 *     if (!client) return;
 *     const handler = (msg: EdgeDataMessage) => console.log('From host:', msg);
 *     client.on('message', handler);
 *     return () => { client.off('message', handler); };
 *   }, [client]);
 *
 *   return <div>Connected: {isChannelOpen ? 'yes' : 'no'}</div>;
 * }
 * ```
 */
export function useEdgeClient(options: EdgeClientOptions) {
  const [peerId, setPeerId] = useState<string | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [hostId, setHostId] = useState<string | null>(null)
  const [isChannelOpen, setIsChannelOpen] = useState(false)
  const [roomState, setRoomState] = useState<Record<string, unknown>>({})
  const clientRef = useRef<EdgeClient | null>(null)
  const optsRef = useRef(options)
  optsRef.current = options

  useEffect(() => {
    const edgeClient = new EdgeClient(optsRef.current)
    clientRef.current = edgeClient

    edgeClient.on('ready', (msg) => {
      setPeerId(msg.peerId)
      setRoomId(msg.roomId)
      setHostId(msg.hostId)
    })

    edgeClient.on('channel:open', () => {
      setIsChannelOpen(true)
    })

    edgeClient.on('channel:close', () => {
      setIsChannelOpen(false)
    })

    edgeClient.on('message', (msg) => {
      if (msg.type === 'room-state' && msg.payload) {
        setRoomState(msg.payload as Record<string, unknown>)
      }
    })

    edgeClient.connect()

    return () => {
      edgeClient.destroy()
      clientRef.current = null
    }
  }, [options.url, options.token])

  const send = useCallback((message: EdgeDataMessage) => {
    clientRef.current?.send(message)
  }, [])

  return {
    client: clientRef.current,
    peerId,
    roomId,
    hostId,
    isChannelOpen,
    roomState,
    send,
  }
}
