import { describe, expect, test } from 'bun:test'
import { Room, type RoomAuditEvent } from '@/domain/entities/Room'
import { getRoomPermissions, hasRoomPermission, resolveRoomPermissions } from '@/domain/services/RoomAuthorization'
import { validateAppDescriptor } from '@/domain/entities/AppDescriptor'
import { extractRequestIp } from '@/presentation/http/server'

describe('Room', () => {
  test('constructor creates tokens, empty peers and empty state', () => {
    const room = new Room('room-1')

    expect(room.accessToken).toMatch(/^[0-9a-f]{64}$/)
    expect(room.hostToken).toMatch(/^[0-9a-f]{64}$/)
    expect(room.accessToken).not.toBe(room.hostToken)
    expect(room.peers.size).toBe(0)
    expect(room.state).toEqual({})
    expect(room.isEmpty()).toBe(true)
  })

  test('addPeer sets hostId and returns peer', () => {
    const room = new Room('room-1')
    const peer = room.addPeer('p1', 'host')

    expect(room.hostId).toBe('p1')
    expect(room.getPeer('p1')).toEqual(peer)
    expect(peer.role).toBe('host')
    expect(room.isEmpty()).toBe(false)
  })

  test('setPeerRole changes role and rejects same role or unknown peer', () => {
    const room = new Room('room-1')
    room.addPeer('p2', 'client')

    expect(room.setPeerRole('p2', 'cohost')).toBe(true)
    expect(room.getPeer('p2')?.role).toBe('cohost')
    expect(room.setPeerRole('p2', 'cohost')).toBe(false)
    expect(room.setPeerRole('missing', 'client')).toBe(false)
  })

  test('removePeer clears hostId', () => {
    const room = new Room('room-1')
    room.addPeer('p1', 'host')

    expect(room.removePeer('p1')).toBe(true)
    expect(room.hostId).toBeUndefined()
    expect(room.getPeer('p1')).toBeNull()
  })

  test('recordAudit keeps at most 500 events', () => {
    const room = new Room('room-1')

    for (let i = 0; i < 520; i++) {
      const event: RoomAuditEvent = {
        at: i,
        action: 'role.changed',
        actor: 'host',
        targetPeerId: `p${i}`,
      }
      room.recordAudit(event)
    }

    expect(room.auditTrail.length).toBe(500)
    expect(room.auditTrail[0].at).toBe(20)
    expect(room.auditTrail[499].at).toBe(519)
  })

  test('toJSON exposes identity fields and peers array', () => {
    const room = new Room('room-1', 'broadcast')
    room.addPeer('p1', 'host')
    const json = room.toJSON()

    expect(json.id).toBe(room.id)
    expect(json.accessToken).toBe(room.accessToken)
    expect(json.hostToken).toBe(room.hostToken)
    expect(json.mode).toBe('broadcast')
    expect(Array.isArray(json.peers)).toBe(true)
    expect(json.peers.map((peer) => peer.id)).toEqual(['p1'])
  })
})

describe('RoomAuthorization', () => {
  test('role permissions follow the base policy', () => {
    expect(hasRoomPermission('host', 'manage_roles')).toBe(true)
    expect(hasRoomPermission('host', 'kick')).toBe(true)
    expect(hasRoomPermission('cohost', 'kick')).toBe(true)
    expect(hasRoomPermission('cohost', 'manage_roles')).toBe(false)
    expect(hasRoomPermission('client', 'publish')).toBe(true)
    expect(hasRoomPermission('client', 'subscribe')).toBe(true)
    expect(hasRoomPermission('client', 'kick')).toBe(false)
    expect(hasRoomPermission('viewer', 'subscribe')).toBe(true)
    expect(hasRoomPermission('viewer', 'publish')).toBe(false)
    expect(getRoomPermissions('viewer')).toEqual(['subscribe'])
  })

  test('resolveRoomPermissions applies inheritance, grants and revokes', () => {
    const permissions = resolveRoomPermissions('client', {
      inherits: 'viewer',
      grant: ['publish'],
      revoke: ['subscribe'],
    })

    expect(permissions).toEqual(['publish'])
  })
})

describe('validateAppDescriptor', () => {
  test('normalizes appId and title', () => {
    const descriptor = validateAppDescriptor({
      appId: 'My-App',
      runtimeApiVersion: '1.2.3',
      title: '  Demo  ',
      capabilities: ['presence', 'relay'],
      config: { a: 1 },
    })

    expect(descriptor.appId).toBe('my-app')
    expect(descriptor.title).toBe('Demo')
    expect(descriptor.capabilities).toEqual(['presence', 'relay'])
    expect(descriptor.config).toEqual({ a: 1 })
  })

  test('throws on invalid appId', () => {
    expect(() => validateAppDescriptor({
      appId: '1bad',
      runtimeApiVersion: '1.2.3',
    })).toThrow()
  })

  test('throws on non-semver runtimeApiVersion', () => {
    expect(() => validateAppDescriptor({
      appId: 'my-app',
      runtimeApiVersion: 'v1',
    })).toThrow()
  })

  test('throws on unknown capability', () => {
    expect(() => validateAppDescriptor({
      appId: 'my-app',
      runtimeApiVersion: '1.2.3',
      capabilities: ['unknown-cap'],
    })).toThrow()
  })

  test('throws on config larger than 4096 bytes', () => {
    expect(() => validateAppDescriptor({
      appId: 'my-app',
      runtimeApiVersion: '1.2.3',
      config: { payload: 'x'.repeat(5000) },
    })).toThrow()
  })
})

describe('extractRequestIp', () => {
  test('ignores x-forwarded-for when trustProxy is false', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    const ip = extractRequestIp(request, false, () => '10.0.0.5')

    expect(ip).toBe('10.0.0.5')
  })

  test('uses first x-forwarded-for address when trustProxy is true', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': '203.0.113.10, 70.41.3.18' },
    })
    const ip = extractRequestIp(request, true, () => '10.0.0.5')

    expect(ip).toBe('203.0.113.10')
  })

  test('returns unknown when no source is available', () => {
    const request = new Request('http://localhost/')

    expect(extractRequestIp(request, false)).toBe('unknown')
  })
})
