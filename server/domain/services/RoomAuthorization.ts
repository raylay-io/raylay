import type { Role } from '@/domain/entities/Peer'

/** Действия, которые control plane может разрешить участнику комнаты. */
export type RoomPermission = 'publish' | 'subscribe' | 'kick' | 'record' | 'manage_roles'

const ROLE_PERMISSIONS: Readonly<Record<Role, readonly RoomPermission[]>> = {
  host: ['publish', 'subscribe', 'kick', 'record', 'manage_roles'],
  cohost: ['publish', 'subscribe', 'kick'],
  client: ['publish', 'subscribe'],
  viewer: ['subscribe'],
}

/** Проверяет предсказуемую базовую политику ролей Raylay-комнаты. */
export function hasRoomPermission(role: Role, permission: RoomPermission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission)
}

/** Политика кастомной роли поверх канонической транспортной роли. */
export interface CustomRolePolicy {
  inherits: Role;
  grant?: readonly RoomPermission[];
  revoke?: readonly RoomPermission[];
}

/** Вычислить итоговый набор прав с учётом кастомной роли (например, lecturer / student). */
export function resolveRoomPermissions(
  role: Role,
  customPolicy?: CustomRolePolicy,
): readonly RoomPermission[] {
  const base = customPolicy ? ROLE_PERMISSIONS[customPolicy.inherits] : ROLE_PERMISSIONS[role]
  if (!customPolicy) {
    return base
  }
  const set = new Set<RoomPermission>(base)

  for (const p of customPolicy.grant ?? []) {
    set.add(p)
  }

  for (const p of customPolicy.revoke ?? []) {
    set.delete(p)
  }

  return [...set]
}

/** Возвращает grants для выдачи клиенту или записи в audit event. */
export function getRoomPermissions(role: Role): readonly RoomPermission[] {
  return ROLE_PERMISSIONS[role]
}
