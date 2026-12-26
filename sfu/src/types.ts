/*
 * @raylay-io/sfu — Core types
 */

import type { RTCIceServer, RtcpPacket } from 'werift'

/** Конфигурация SFU-сервера */
export interface SfuConfig {
  enabled?: boolean;
  port?: number;
  host?: string;
  iceServers?: RTCIceServer[];
  maxRooms?: number;
  maxPeersPerRoom?: number;
  /** Максимум входящих media-треков от одного peer. */
  maxTracksPerPeer?: number;
  /** Максимум входящих media-треков в комнате. */
  maxTracksPerRoom?: number;
  /** Общий потолок исходящего RTP комнаты в битах/с. */
  maxEgressBitrateBps?: number;
  codecs?: SfuCodecConfig[];
}

export interface SfuCodecConfig {
  kind: 'audio' | 'video';
  mimeType: string;
  payloadType?: number;
  clockRate?: number;
}

/** Состояние peer в SFU-комнате */
export interface SfuPeer {
  peerId: string;
  /** Транспорт публикации (offers RTP в SFU). Один на peer. */
  transport?: PeerConnectionTransport;
  /** Транспорты подписки: targetPeerId → transport (downlink к этому peer). */
  subscribers: Map<string, PeerConnectionTransport>;
  producers: Map<string, MediaProducer>;
  consumers: Map<string, MediaConsumer>;
  joinedAt: number;
}

/** Транспорт (werift peer connection) */
export interface PeerConnectionTransport {
  // Используем unknown для избежания жёсткой привязки к werift
  peerConnection: unknown;
  iceState: string;
  dtlsState: string;
}

/** Медиа-продюсер (публикуемый трек) */
export interface MediaProducer {
  id: string;
  peerId: string;
  kind: 'audio' | 'video';
  trackId: string;
  ssrc?: number;
  mid?: string;
  /** Внутренний werift MediaStreamTrack с входящим RTP. Не сериализуется наружу. */
  sourceTrack?: unknown;
  /** Отправляет RTCP обратно в транспорт исходного publisher. Не сериализуется наружу. */
  sendRtcp?: (packets: RtcpPacket[]) => Promise<void>;
}

/** Медиа-консьюмер (подписка на трек) */
export interface MediaConsumer {
  id: string;
  peerId: string;
  producerId: string;
  /** ID участника-источника трека (нужен для точечной отписки после его ухода). */
  producerPeerId?: string;
  kind: 'audio' | 'video';
  rtpParameters?: unknown;
}

/** Публичное описание трека для roster/сигналинга. */
export interface SfuTrackDescriptor {
  trackId: string;
  kind: 'audio' | 'video';
}

/** Публичное описание peer-а для roster. */
export interface SfuPeerDescriptor {
  peerId: string;
  tracks: SfuTrackDescriptor[];
}

/** События SFU-сервера */
export interface SfuServerEvents {
  [key: string]: unknown;
  roomcreated: { roomId: string };
  roomclosed: { roomId: string };
  peerconnected: { roomId: string; peerId: string };
  peerdisconnected: { roomId: string; peerId: string };
  error: { reason: string };
}

/** События одной SFU-комнаты (для signalling-слоя). */
export interface SfuRoomEvents {
  [key: string]: unknown;
  peerjoined: { roomId: string; peerId: string };
  peerleft: { roomId: string; peerId: string };
  trackpublished: { roomId: string; peerId: string; trackId: string; kind: 'audio' | 'video' };
  trackunpublished: { roomId: string; peerId: string; trackId: string };
}

/** Опции комнаты */
export interface SfuRoomOptions {
  maxPeers?: number;
  maxTracksPerPeer?: number;
  maxTracksPerRoom?: number;
  /** Общий потолок исходящего RTP комнаты в битах/с. */
  maxEgressBitrateBps?: number;
  iceServers?: RTCIceServer[];
  /** Явные host-candidates для окружений с loopback/tun-интерфейсами. */
  iceAdditionalHostAddresses?: string[];
}
