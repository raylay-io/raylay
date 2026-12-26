/*
 * SFU ICE-конфигурация.
 *
 * TURN_URLS + TURN_SHARED_SECRET задают coturn с `use-auth-secret`:
 * SFU получает краткоживущие credentials, а общий секрет остаётся на сервере.
 */

import { createTurnCredentials } from '@/application/services/TurnCredentialService'

/** Минимальная форма ICE-сервера; совместима с werift RTCIceServer. */
export interface IceServerConfig {
  urls: string;
  username?: string;
  credential?: string;
}

const DEFAULT_TTL_SECONDS = 3600

/**
 * Собрать список ICE-серверов. STUN отдаётся как есть, для `turn:`/`turns:`
 * при заданном shared secret выпускаются эфемерные credentials.
 * werift ожидает `urls: string`, поэтому каждая URL — отдельная запись.
 */
export function buildIceServers(
  urlsRaw: string,
  sharedSecret: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
  subject = 'sfu',
): IceServerConfig[] {
  const urls = urlsRaw
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)

  if (urls.length === 0) {
    return []
  }

  const servers: IceServerConfig[] = []

  for (const url of urls) {
    const isTurn = url.startsWith('turn:') || url.startsWith('turns:')
    if (isTurn && sharedSecret) {
      const credentials = createTurnCredentials(subject, { secret: sharedSecret, ttlSeconds })
      servers.push({ urls: url, username: credentials.username, credential: credentials.credential })
    } else {
      servers.push({ urls: url })
    }
  }

  return servers
}
