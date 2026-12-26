import { Room, createRoom, type RoomMode } from '@/domain/entities/Room'
import { AppDescriptor, LEGACY_APP_DESCRIPTOR } from '@/domain/entities/AppDescriptor'
import { IRoomRepository } from '@/domain/interfaces/RoomRepository'

export interface CreateRoomRequest {
  mode?: RoomMode;
  relayEnabled?: boolean;
  app?: AppDescriptor;
}

export interface CreateRoomResponse {
  room: Room;
}

export class CreateRoomUseCase {
  constructor(private repo: IRoomRepository) {}

  async execute(request: CreateRoomRequest): Promise<CreateRoomResponse> {
    const room = createRoom(request.mode, request.relayEnabled, request.app ?? LEGACY_APP_DESCRIPTOR)
    await this.repo.create(room)

    return { room }
  }
}