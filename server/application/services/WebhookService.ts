import { config } from '@/config'
import createLogger from '@/utils/logger'

const logger = createLogger()

export type WebhookEvent =
  | 'room.created'
  | 'room.deleted'
  | 'peer.joined'
  | 'peer.left'
  | 'peer.role_changed'
  | 'room.state_changed'
  | 'alarm.fired'

interface WebhookPayload {
  event: WebhookEvent;
  timestamp: number;
  data: Record<string, unknown>;
}

/**
 * Compute HMAC-SHA256 signature for webhook payload.
 */
async function computeSignature(body: string, secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(body))

  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * Fire a webhook event. Non-blocking — errors are logged, never thrown.
 */
export async function fireWebhook(event: WebhookEvent, data: Record<string, unknown>): Promise<void> {
  const { url, secret, timeoutMs } = config.webhooks
  if (!url) {
    return
  } // Webhooks disabled

  const payload: WebhookPayload = {
    event,
    timestamp: Date.now(),
    data,
  }

  const body = JSON.stringify(payload)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-webhook-event': event,
  }

  if (secret) {
    headers['x-webhook-signature'] = await computeSignature(body, secret)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    })

    if (!res.ok) {
      logger.warn('webhook_failed', { event, status: res.status, url })
    } else {
      logger.debug('webhook_sent', { event, url })
    }
  } catch (err) {
    logger.warn('webhook_error', { event, error: String(err), url })
  } finally {
    clearTimeout(timer)
  }
}
