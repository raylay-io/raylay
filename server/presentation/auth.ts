import { config } from '@/config'
import crypto from 'crypto'
import createLogger from '@/utils/logger'

const logger = createLogger()

/**
 * Constant-time string comparison using HMAC to normalize length.
 * Prevents both timing attacks and length-leaking early returns.
 */
export function constantTimeEqual(expected: string, actual: string): boolean {
  const key = crypto.randomBytes(32)
  const a = crypto.createHmac('sha256', key).update(expected).digest()
  const b = crypto.createHmac('sha256', key).update(actual).digest()

  return crypto.timingSafeEqual(a, b)
}

function extractBearerValue(value: string | null): string | null {
  if (!value) {
    return null
  }

  return value.replace(/^Bearer\s+/i, '').trim() || null
}

export function getAdminSecret(): string {
  return config.superadminToken || config.apiKey || ''
}

export function getAdminAuthMode(): 'open' | 'apiKey' | 'superadmin' {
  if (config.superadminToken) {
    return 'superadmin'
  }
  if (config.apiKey) {
    return 'apiKey'
  }

  return 'open'
}

export function extractRequestSecret(request: Request): string | null {
  return (
    request.headers.get('x-superadmin-token')
    ?? request.headers.get('x-api-key')
    ?? extractBearerValue(request.headers.get('authorization'))
  )
}

function extractEventStreamSecret(request: Request): string | null {
  const url = new URL(request.url)
  const queryToken = url.searchParams.get('adminToken') ?? url.searchParams.get('superadminToken')
  if (queryToken) {
    logger.warn('auth_deprecated_query_param', {
      message: 'adminToken in query params is deprecated. Use X-Superadmin-Token or Authorization header instead.',
    })
  }

  return queryToken
}

export function isApiRequestAuthorized(request: Request): boolean {
  const secret = config.apiKey
  if (!secret) {
    return true
  }
  const candidate = extractRequestSecret(request)
  if (!candidate) {
    return false
  }

  return constantTimeEqual(secret, candidate)
}

export function isAdminRequestAuthorized(request: Request): boolean {
  const secret = getAdminSecret()
  if (!secret) {
    return true
  }
  const candidate = extractRequestSecret(request)
  if (!candidate) {
    return false
  }

  return constantTimeEqual(secret, candidate)
}

export function isAdminEventStreamRequestAuthorized(request: Request): boolean {
  const secret = getAdminSecret()
  if (!secret) {
    return true
  }
  const candidate = extractRequestSecret(request) ?? extractEventStreamSecret(request)
  if (!candidate) {
    return false
  }

  return constantTimeEqual(secret, candidate)
}

export function isCreateRoomRequestAuthorized(request: Request): boolean {
  if (isApiRequestAuthorized(request)) {
    return true
  }

  return isAdminRequestAuthorized(request)
}

export function isHiddenConnectionAuthorized(secretValue: unknown): boolean {
  const secret = getAdminSecret()
  if (!secret) {
    return true
  }
  if (typeof secretValue !== 'string') {
    return false
  }
  const candidate = secretValue.trim()
  if (!candidate) {
    return false
  }

  return constantTimeEqual(secret, candidate)
}
