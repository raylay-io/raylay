/**
 * App descriptor — metadata that identifies which "app" (runtime module)
 * a room is wired for. Stored once at room creation, read-only afterwards.
 *
 * Clients can use this descriptor to select a runtime for the room.
 */

export type Capability =
  | 'presence'
  | 'broadcast'
  | 'data'
  | 'relay'
  | 'edge-p2p'
  | 'media-audio'
  | 'media-video'
  | 'storage'
  | 'webhooks'

export const ALL_CAPABILITIES: readonly Capability[] = [
  'presence',
  'broadcast',
  'data',
  'relay',
  'edge-p2p',
  'media-audio',
  'media-video',
  'storage',
  'webhooks',
] as const

export const VALID_CAPABILITIES = new Set<Capability>(ALL_CAPABILITIES)

export interface AppDescriptor {
  /** Stable short id. Must match /^[a-z][a-z0-9-]{2,31}$/. */
  appId: string;
  /** SemVer of the runtime contract the module was built against. */
  runtimeApiVersion: string;
  /** Human-friendly title for UI and inspection surfaces. */
  title?: string;
  /** 1-letter badge / emoji for room thumbnails. */
  icon?: string;
  /** Capabilities the module will use. Checked against an allowlist. */
  capabilities?: Capability[];
  /**
   * Opaque, app-defined init config. Never interpreted server-side.
   * Lives in the descriptor, not in room state, so it survives state resets.
   */
  config?: Record<string, unknown>;
}

/** Fallback used when a room is created without a descriptor. */
export const LEGACY_APP_DESCRIPTOR: AppDescriptor = {
  appId: 'legacy',
  runtimeApiVersion: '0.0.0',
}

const APP_ID_RE = /^[a-z][a-z0-9-]{2,31}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const MAX_CONFIG_BYTES = 4 * 1024

/**
 * Validate an incoming descriptor. Throws with a clear message on failure.
 * Normalizes: lower-cases appId, trims title.
 */
export function validateAppDescriptor(raw: unknown): AppDescriptor {
  if (!raw || typeof raw !== 'object') {
    throw new Error('app: must be an object')
  }
  const d = raw as Record<string, unknown>
  const appId = typeof d.appId === 'string' ? d.appId.toLowerCase() : ''
  if (!APP_ID_RE.test(appId)) {
    throw new Error('app.appId: must match /^[a-z][a-z0-9-]{2,31}$/')
  }
  const runtimeApiVersion = typeof d.runtimeApiVersion === 'string' ? d.runtimeApiVersion : ''
  if (!SEMVER_RE.test(runtimeApiVersion)) {
    throw new Error('app.runtimeApiVersion: must be SemVer')
  }

  const out: AppDescriptor = { appId, runtimeApiVersion }

  if (d.title !== undefined) {
    if (typeof d.title !== 'string' || d.title.length > 80) {
      throw new Error('app.title: string ≤ 80 chars')
    }
    out.title = d.title.trim()
  }
  if (d.icon !== undefined) {
    if (typeof d.icon !== 'string' || d.icon.length > 8) {
      throw new Error('app.icon: string ≤ 8 chars')
    }
    out.icon = d.icon
  }
  if (d.capabilities !== undefined) {
    if (!Array.isArray(d.capabilities)) {
      throw new Error('app.capabilities: must be array')
    }
    const caps: Capability[] = []

    for (const c of d.capabilities) {
      if (typeof c !== 'string' || !VALID_CAPABILITIES.has(c as Capability)) {
        throw new Error(`app.capabilities: unknown capability "${String(c)}"`)
      }
      caps.push(c as Capability)
    }

    out.capabilities = caps
  }
  if (d.config !== undefined) {
    if (!d.config || typeof d.config !== 'object' || Array.isArray(d.config)) {
      throw new Error('app.config: must be an object')
    }
    const serialized = JSON.stringify(d.config)
    if (serialized.length > MAX_CONFIG_BYTES) {
      throw new Error(`app.config: serialized size exceeds ${MAX_CONFIG_BYTES} bytes`)
    }
    out.config = d.config as Record<string, unknown>
  }

  return out
}
