import { Room } from '@/domain/entities/Room'

/**
 * Repository interface for room operations.
 * Defines the contract that the infrastructure layer must implement.
 */
export interface IRoomRepository {
  create(room: Room): Promise<Room>;
  findById(id: string): Promise<Room | null>;
  findByAccessToken(token: string): Room | null;
  findByHostToken(token: string): Room | null;
  deleteById(id: string): Promise<boolean>;
  list(): Room[];
  /** Сохраняет изменения уже созданной комнаты. */
  sync(room: Room): Promise<void>;
  cleanup(opts?: CleanupOptions): void;
}

/**
 * Options for the room cleanup procedure.
 */
export interface CleanupOptions {
  maxRoomAgeMs?: number;
  emptyRoomIdleMs?: number;
}
