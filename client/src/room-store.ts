/*
 * @raylay-io/client — RoomStore
 * Снимок состояния комнаты для UI.
 *
 * Комната отдаёт события, а интерфейсу нужен цельный снимок и подписка на его
 * изменения. Хранилище независимо от фреймворка: React берёт его через
 * useSyncExternalStore, Vue или Svelte — своей подпиской.
 */

/** События комнаты, которые отражаются в снимке. */
export interface RoomStoreEventMap {
  'peer.joined': { peerId: string };
  'peer.left': { peerId: string };
  'track': { peerId: string; streams: readonly MediaStream[] };
  'peer.audio': { peerId: string; enabled: boolean };
  'media:state': { camera: boolean; mic: boolean };
  'statechange': { to: string };
  'error': { reason: string };
}

/** Минимальный контракт комнаты, которого достаточно хранилищу. */
export interface RoomStoreRoomLike {
  readonly state: string;
  readonly micEnabled: boolean;
  readonly cameraEnabled: boolean;
  getPeers(): string[];
  on<K extends keyof RoomStoreEventMap>(event: K, handler: (data: RoomStoreEventMap[K]) => void): unknown;
  off<K extends keyof RoomStoreEventMap>(event: K, handler: (data: RoomStoreEventMap[K]) => void): unknown;
}

export interface RoomSnapshot {
  /** Состояние медиа-сессии. */
  state: string;
  /** Идентификаторы удалённых участников. */
  peers: string[];
  /** Входящие потоки по участникам. */
  streams: Record<string, MediaStream[]>;
  /** Кто из участников заглушил микрофон (по их собственным сообщениям). */
  mutedPeers: string[];
  micEnabled: boolean;
  cameraEnabled: boolean;
  /** Последняя ошибка комнаты, если была. */
  error: string | null;
}

export interface RoomStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): RoomSnapshot;
  destroy(): void;
}

/**
 * Создать хранилище снимков комнаты.
 * Идентичность снимка меняется только при реальном изменении состояния,
 * поэтому подписчики не перерисовываются вхолостую.
 */
export function createRoomStore(room: RoomStoreRoomLike): RoomStore {
  let snapshot: RoomSnapshot = {
    state: room.state,
    peers: room.getPeers(),
    streams: {},
    mutedPeers: [],
    micEnabled: room.micEnabled,
    cameraEnabled: room.cameraEnabled,
    error: null,
  }

  const listeners = new Set<() => void>()

  const update = (patch: Partial<RoomSnapshot>): void => {
    snapshot = { ...snapshot, ...patch }

    for (const listener of listeners) {
      try {
        listener()
      } catch { /* ошибка подписчика не ломает комнату */ }
    }
  }

  const unbind: Array<() => void> = []
  const bind = <K extends keyof RoomStoreEventMap>(
    event: K,
    handler: (data: RoomStoreEventMap[K]) => void,
  ): void => {
    room.on(event, handler)
    unbind.push(() => {
      room.off(event, handler)
    })
  }

  bind('peer.joined', ({ peerId }) => {
    if (snapshot.peers.includes(peerId)) {
      return
    }
    update({ peers: [...snapshot.peers, peerId] })
  })

  bind('peer.left', ({ peerId }) => {
    const streams = { ...snapshot.streams }
    delete streams[peerId]
    update({
      peers: snapshot.peers.filter((id) => id !== peerId),
      streams,
      mutedPeers: snapshot.mutedPeers.filter((id) => id !== peerId),
    })
  })

  bind('track', ({ peerId, streams }) => {
    const existing = snapshot.streams[peerId] ?? []
    const added = streams.filter((stream) => !existing.includes(stream))
    if (added.length === 0) {
      return
    }
    update({
      peers: snapshot.peers.includes(peerId) ? snapshot.peers : [...snapshot.peers, peerId],
      streams: { ...snapshot.streams, [peerId]: [...existing, ...added] },
    })
  })

  bind('peer.audio', ({ peerId, enabled }) => {
    const muted = new Set(snapshot.mutedPeers)
    if (enabled) {
      muted.delete(peerId)
    } else {
      muted.add(peerId)
    }
    update({ mutedPeers: [...muted] })
  })

  bind('media:state', ({ camera, mic }) => update({ micEnabled: mic, cameraEnabled: camera }))

  bind('statechange', ({ to }) => update({ state: to }))

  bind('error', ({ reason }) => update({ error: reason }))

  return {
    subscribe(listener) {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    destroy() {
      for (const off of unbind) {
        off()
      }

      listeners.clear()
    },
  }
}
