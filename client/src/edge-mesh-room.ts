/**
 * @raylay-io/client — Zero-server QR Edge Room (EdgeMeshRoom)
 *
 * Полноценный движок комнаты поверх EdgeMesh без какого-либо сервера:
 * устройство-хост хранит авторитетное состояние (roomState), рассылает его
 * новым участникам и синхронизирует события напрямую по WebRTC DataChannel.
 * При потере связи с хостом состояние уже отреплицировано на пирах.
 */

import { EdgeMesh, type EdgeMeshDebugInfo, type EdgeMeshOptions } from './edge-mesh.js'
import { TypedEmitter } from './emitter.js'
import type { PeerInfo, PeerRole } from './types.js'

export interface EdgeMeshRoomOptions extends EdgeMeshOptions {
  /** Начальная роль устройства (хост создаёт офер и владеет состоянием). */
  isHost: boolean;
  /** Начальное состояние комнаты (применяется на хосте). */
  initialState?: Record<string, unknown>;
}

export interface EdgeMeshRoomMessage {
  from: string;
  fromRole: PeerRole;
  payload: unknown;
}

export interface EdgeMeshRoomEventMap {
  'room:state': { state: Record<string, unknown> };
  message: EdgeMeshRoomMessage;
  'peer:join': { peerId: string; role: PeerRole };
  'peer:leave': { peerId: string };
  peerschange: PeerInfo[];
  topologychange: EdgeMeshDebugInfo;
  error: { reason: string };
  close: void;
}

interface MeshEnvelope {
  __raylayEdgeRoom: 1;
  kind: 'state' | 'broadcast' | 'send' | 'hello';
  role: PeerRole;
  payload: unknown;
}

function isMeshEnvelope(value: unknown): value is MeshEnvelope {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).__raylayEdgeRoom === 1 &&
    typeof (value as Record<string, unknown>).kind === 'string'
  )
}

/**
 * Комната нулевого сервера поверх EdgeMesh (QR-рукопожатие + WebRTC DataChannel).
 */
export class EdgeMeshRoom extends TypedEmitter<EdgeMeshRoomEventMap> {
  readonly mesh: EdgeMesh
  readonly peerId: string
  private _isHost: boolean
  private _roomState: Record<string, unknown>
  private readonly peerRoles = new Map<string, PeerRole>()
  private knownPeers = new Set<string>()
  private closed = false

  constructor(options: EdgeMeshRoomOptions) {
    super()
    this._isHost = options.isHost
    this._roomState = options.initialState ? { ...options.initialState } : {}
    this.mesh = new EdgeMesh(options)
    this.peerId = this.mesh.peerId

    this.mesh.on('peerschange', (nextPeerIds) => {
      const nextSet = new Set(nextPeerIds)

      for (const id of nextPeerIds) {
        if (!this.knownPeers.has(id)) {
          const role = this.peerRoles.get(id) ?? 'client'
          this.peerRoles.set(id, role)
          this.emit('peer:join', { peerId: id, role })
          // При появлении нового пира отправляем ему приветствие с ролью и актуальным состоянием.
          this.sendEnvelope(id, 'hello', null)
          if (this._isHost) {
            this.sendEnvelope(id, 'state', this._roomState)
          }
        }
      }

      for (const id of this.knownPeers) {
        if (!nextSet.has(id)) {
          this.peerRoles.delete(id)
          this.emit('peer:leave', { peerId: id })
        }
      }

      this.knownPeers = nextSet
      this.emit('peerschange', this.peers)
    })

    this.mesh.on('data', ({ from, data }) => {
      if (!isMeshEnvelope(data)) {
        this.emit('message', {
          from,
          fromRole: this.peerRoles.get(from) ?? 'client',
          payload: data,
        })

        return
      }

      if (data.role === 'host' || data.role === 'cohost' || data.role === 'client' || data.role === 'viewer') {
        const prevRole = this.peerRoles.get(from)
        this.peerRoles.set(from, data.role)
        if (prevRole !== data.role) {
          this.emit('peerschange', this.peers)
        }
      }

      if (data.kind === 'hello') {
        if (this._isHost) {
          this.sendEnvelope(from, 'state', this._roomState)
        }

        return
      }

      if (data.kind === 'state') {
        if (data.payload && typeof data.payload === 'object' && !Array.isArray(data.payload)) {
          this._roomState = { ...(data.payload as Record<string, unknown>) }
          this.emit('room:state', { state: this._roomState })
        }

        return
      }

      this.emit('message', {
        from,
        fromRole: this.peerRoles.get(from) ?? data.role ?? 'client',
        payload: data.payload,
      })
    })

    this.mesh.on('topologychange', (info) => this.emit('topologychange', info))
    this.mesh.on('error', (err) => this.emit('error', err))
    this.mesh.on('close', () => {
      this.closed = true
      this.emit('close', undefined)
    })
  }

  get isHost(): boolean {
    return this._isHost
  }

  get role(): PeerRole {
    return this._isHost ? 'host' : 'client'
  }

  get leader(): string {
    return this.mesh.leader
  }

  get roomState(): Record<string, unknown> {
    return this._roomState
  }

  get peers(): PeerInfo[] {
    const list: PeerInfo[] = [
      { peerId: this.peerId, role: this.role },
    ]

    for (const id of this.mesh.peers) {
      list.push({ peerId: id, role: this.peerRoles.get(id) ?? 'client' })
    }

    return list
  }

  /** Шаг 1 (Хост): создать компактный QR-офер для подключения гостя. */
  createOffer(): Promise<string> {
    return this.mesh.createOffer()
  }

  /** Шаг 2 (Гость): принять офер хоста и получить компактный QR-ответ. */
  acceptOffer(offer: string): Promise<string> {
    return this.mesh.acceptOffer(offer)
  }

  /** Шаг 3 (Хост): принять QR-ответ гостя — после этого открывается прямой DataChannel. */
  acceptAnswer(answer: string): Promise<void> {
    return this.mesh.acceptAnswer(answer)
  }

  /** Обновить состояние комнаты (рассылается всем участникам). */
  setRoomState(next: Record<string, unknown>): void {
    if (this.closed) {
      return
    }
    this._roomState = { ...next }
    this.emit('room:state', { state: this._roomState })
    this.broadcastEnvelope('state', this._roomState)
  }

  /** Отправить событие всем участникам комнаты. */
  broadcast(payload: unknown): void {
    if (this.closed) {
      return
    }
    this.broadcastEnvelope('broadcast', payload)
  }

  /** Отправить событие (хосту, если мы клиент, или всем, если мы хост). */
  send(payload: unknown): void {
    if (this.closed) {
      return
    }
    if (this._isHost) {
      this.broadcastEnvelope('broadcast', payload)

      return
    }
    const hostPeer = [...this.peerRoles.entries()].find(([, r]) => r === 'host')?.[0]
    if (hostPeer) {
      this.sendEnvelope(hostPeer, 'send', payload)
    } else {
      this.broadcastEnvelope('send', payload)
    }
  }

  getDebugInfo(): EdgeMeshDebugInfo {
    return this.mesh.getDebugInfo()
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.mesh.close()
    this.removeAllListeners()
  }

  private broadcastEnvelope(kind: MeshEnvelope['kind'], payload: unknown): void {
    const env: MeshEnvelope = {
      __raylayEdgeRoom: 1,
      kind,
      role: this.role,
      payload,
    }
    this.mesh.sendData(env)
  }

  private sendEnvelope(to: string, kind: MeshEnvelope['kind'], payload: unknown): void {
    const env: MeshEnvelope = {
      __raylayEdgeRoom: 1,
      kind,
      role: this.role,
      payload,
    }
    this.mesh.sendData(env, to)
  }
}
