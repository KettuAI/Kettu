// What came of a webhook call, as its row on the webhook's page says it.

import { botDeliveryWaits } from '@shared/bot-delivery'
import type { BotWebhookCause } from '@shared/bot-webhook-answers'
import { BOT_QUEUE_EXPIRE_MS, type BotRequest, type BotWebhookDelivery } from '@shared/bots'

export type WebhookResult =
  'done' | 'running' | 'queued' | 'waiting' | 'failed' | 'stopped' | 'repeat' | 'too_many' | 'taken'

export interface WebhookCallResult {
  result: WebhookResult
  /** Why it was not done, when a word of ours says it. */
  cause?: BotWebhookCause | 'bad_signature'
  /** Why it was not done, in the words of what failed. */
  error?: string | null
}

function ofWork(request: BotRequest): WebhookCallResult {
  switch (request.status) {
    case 'running':
      return { result: 'running' }
    case 'waiting_user':
    case 'approval_timeout':
      return { result: 'waiting' }
    case 'delivered':
      return { result: botDeliveryWaits(request.delivery) ? 'waiting' : 'done' }
    case 'failed':
      return { result: 'failed', error: request.error }
    case 'expired':
      return { result: 'failed', cause: 'expired' }
    case 'cancelled':
    case 'paused':
      return { result: 'stopped' }
    default:
      return { result: 'queued' }
  }
}

export function webhookCallResult(
  delivery: BotWebhookDelivery,
  request: BotRequest | undefined,
  now: number,
): WebhookCallResult {
  const { status, cause, outcome } = delivery
  if (cause === 'too_many') return { result: 'too_many' }
  if (cause) {
    // Its text names the computer to update and the version it needs, which our word does not.
    if (cause === 'host_outdated' && delivery.reason) {
      return { result: 'failed', error: delivery.reason }
    }
    const error = cause === 'start_failed' ? (request?.error ?? delivery.reason) : undefined
    return { result: 'failed', cause, error }
  }
  if (status === 'invalid_signature') return { result: 'failed', cause: 'bad_signature' }
  // Calls listed before the cause was kept.
  if (status === 'rate_limited') return { result: 'too_many' }
  if (status !== 'accepted') return { result: 'failed', error: delivery.reason }
  if (outcome === 'repeat') return { result: 'repeat' }
  // Work that went on with a later call says how that one stands, not this one.
  if (request && request.source.deliveryId === delivery.id) return ofWork(request)
  if (delivery.result) return { result: delivery.result }
  return { result: !outcome && now - delivery.at < BOT_QUEUE_EXPIRE_MS ? 'queued' : 'taken' }
}
