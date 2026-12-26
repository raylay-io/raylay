import crypto from 'crypto'

/** Параметры краткоживущей TURN-учётной записи coturn REST API. */
export interface TurnCredentialOptions {
  secret: string;
  ttlSeconds: number;
  now?: Date;
}

/** Учётные данные, совместимые с coturn `use-auth-secret`. */
export interface TurnCredentials {
  username: string;
  credential: string;
  ttl: number;
}

/**
 * Создаёт краткоживущую пару username/password для coturn.
 *
 * Формат username `<unix-expiry>:<subject>` и HMAC-SHA1 строго соответствует
 * TURN REST API при `use-auth-secret` / `static-auth-secret` на стороне coturn.
 */
export function createTurnCredentials(subject: string, options: TurnCredentialOptions): TurnCredentials {
  if (!subject || subject.includes(':')) {
    throw new Error('TURN credential subject must be a non-empty value without ":"')
  }
  if (!options.secret) {
    throw new Error('TURN_SHARED_SECRET is not configured')
  }
  if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds <= 0) {
    throw new Error('TURN credential TTL must be a positive integer')
  }

  const expiresAt = Math.floor((options.now?.getTime() ?? Date.now()) / 1000) + options.ttlSeconds
  const username = `${expiresAt}:${subject}`
  const credential = crypto.createHmac('sha1', options.secret).update(username).digest('base64')

  return { username, credential, ttl: options.ttlSeconds }
}
