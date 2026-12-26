/*
 * @raylay-io/client — Vue composables
 * Framework-agnostic composables for Vue 3 applications.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useRaylayClient } from '@raylay-io/client/vue';
 *
 * const { state, peerId, roomId, peers, connect, disconnect } = useRaylayClient({
 *   url: 'ws://localhost:3802',
 *   token: import.meta.env.VITE_ROOM_TOKEN,
 * });
 * </script>
 * ```
 */

import { ref, shallowRef, onScopeDispose, type Ref } from 'vue'
import { RaylayClient } from './client.js'
import { SfuSession } from './sfu-session.js'
import type { RaylayClientOptions, ConnectionState, PeerInfo } from './types.js'
import type { SfuSessionStartOptions, SfuTrackEvent, SfuPeerInfo, SfuSessionState } from './sfu-session.js'

export type UseRaylayClientOptions = RaylayClientOptions

export interface UseRaylayClientReturn {
  client: RaylayClient | null;
  state: Ref<ConnectionState>;
  peerId: Ref<string | null>;
  roomId: Ref<string | null>;
  peers: Ref<PeerInfo[]>;
  connect: () => void;
  disconnect: () => void;
}

export function useRaylayClient(options: UseRaylayClientOptions): UseRaylayClientReturn {
  const client = shallowRef<RaylayClient | null>(null)
  const state = ref<ConnectionState>('disconnected')
  const peerId = ref<string | null>(null)
  const roomId = ref<string | null>(null)
  const peers = ref<PeerInfo[]>([])

  function connect(): void {
    if (client.value) {
      return
    }
    const c = new RaylayClient(options)
    client.value = c

    c.on('state:change', ({ to }) => {
      state.value = to
    })
    c.on('connected', (msg) => {
      peerId.value = msg.peerId
      roomId.value = msg.roomId
    })
    c.on('reconnected', (msg) => {
      peerId.value = msg.peerId
      roomId.value = msg.roomId
    })
    c.on('peer:join', () => {
      peers.value = Array.from(c.peers.values())
    })
    c.on('peer:leave', () => {
      peers.value = Array.from(c.peers.values())
    })
    c.connect()
  }

  function disconnect(): void {
    client.value?.disconnect()
  }

  onScopeDispose(() => {
    client.value?.destroy()
    client.value = null
  })

  return { client: client.value, state, peerId, roomId, peers, connect, disconnect }
}

// ─── useSfuRoom ─────────────────────────────────────────────────────────────

export type UseSfuRoomConfig = SfuSessionStartOptions

export interface UseSfuRoomReturn {
  session: Ref<SfuSession | null>;
  tracks: Ref<Map<string, SfuTrackEvent[]>>;
  peers: Ref<SfuPeerInfo[]>;
  dataMessages: Ref<Array<{ from: string; data: unknown }>>;
  state: Ref<SfuSessionState>;
  /** Live media transport: 'mesh' (P2P) or 'sfu' (server). */
  mode: Ref<'mesh' | 'sfu'>;
  publish: (track: MediaStreamTrack | MediaStream) => void;
  sendData: (data: unknown) => void;
  leave: () => void;
}

export function useSfuRoom(config: UseSfuRoomConfig): UseSfuRoomReturn {
  const session = shallowRef<SfuSession | null>(null)
  const state = ref<SfuSessionState>('idle')
  const mode = ref<'mesh' | 'sfu'>('mesh')
  const tracks = ref<Map<string, SfuTrackEvent[]>>(new Map())
  const peers = ref<SfuPeerInfo[]>([])
  const dataMessages = ref<Array<{ from: string; data: unknown }>>([])

  async function start(): Promise<void> {
    if (session.value) {
      return
    }
    // useSfuRoom транспорт не создаёт: SfuSession работает на внедрённом
    // config.transport. Если транспорт не передан, разрушать нечего — true
    // безопасен и сохраняет прежнее поведение. Явное значение потребитель
    // передаёт через config.destroyTransportOnClose.
    const s = await SfuSession.start({
      ...config,
      destroyTransportOnClose: config.destroyTransportOnClose ?? !config.transport,
    })
    session.value = s

    state.value = s.state
    mode.value = s.mode

    s.on('statechange', ({ to }) => {
      state.value = to
    })
    s.on('modechange', ({ to }) => {
      mode.value = to
    })
    s.on('track', (ev) => {
      const t = tracks.value.get(ev.peerId) || []
      t.push(ev)
      tracks.value.set(ev.peerId, t)
      tracks.value = new Map(tracks.value)
    })
    s.on('peerjoined', (p) => {
      peers.value = [...peers.value, p]
    })
    s.on('peerleft', ({ peerId }) => {
      peers.value = peers.value.filter((p) => p.peerId !== peerId)
      tracks.value.delete(peerId)
      tracks.value = new Map(tracks.value)
    })
    s.on('message', (msg) => {
      dataMessages.value = [...dataMessages.value, msg]
    })
  }

  function publish(track: MediaStreamTrack | MediaStream): void {
    session.value?.publish(track)
  }

  function sendData(data: unknown): void {
    session.value?.sendData(data)
  }

  function leave(): void {
    session.value?.leave()
    state.value = 'disconnected'
  }

  onScopeDispose(() => {
    session.value?.destroy()
    session.value = null
  })

  // Auto-start
  start()

  return { session, tracks, peers, dataMessages, state, mode, publish, sendData, leave }
}
