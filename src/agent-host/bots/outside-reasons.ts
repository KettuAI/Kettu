// What those outside Kettu are told when a message or work fails: the failure in words without a
// name, version or folder, since any error may hold one. Only Kettu itself shows its full text.

import { isRequestCause, type BotRequestCause } from '@shared/bot-webhook-answers'
import type { BotRemoteAnswer, BotRequest } from '@shared/bots'
import { HostError } from '../errors'
import { t } from '../i18n'
import { hostOutdated, webhookRefusal } from './webhook-fields'

function told(cause: BotRequestCause): string {
  if (cause === 'host_outdated') return t('bot.channel.reply.hostOutdated')
  if (cause === 'host_offline') return t('bot.channel.reply.hostOffline')
  if (cause === 'interrupted') return t('bot.channel.reply.interrupted')
  if (cause === 'no_mode') return t('bot.channel.reply.notHandled')
  return t('bot.channel.reply.grantGone')
}

/** The cause of `error` when its text names a computer or an agent. */
export function namedCause(error: unknown): BotRequestCause | undefined {
  const cause = webhookRefusal(error)
  return isRequestCause(cause) ? cause : undefined
}

const REMOVED = 'webhook_removed'

/** The error for a call whose webhook was removed before the call had its answer. */
export function webhookRemoved(): HostError {
  return new HostError('invalid_params', t('bot.webhook.removed'), { reason: REMOVED })
}

/** Why something failed, as a webhook's caller or someone in a channel is told. */
export function outsideReason(error: unknown): string {
  if (error instanceof HostError && (error.data as { reason?: unknown })?.reason === REMOVED) {
    return error.message
  }
  const cause = namedCause(error)
  return cause ? told(cause) : t('bot.channel.reply.notHandled')
}

/** The error of another computer's answer, with its cause where its text names that computer. */
export function remoteError(answer: Extract<BotRemoteAnswer, { ok: false }>): HostError {
  if (answer.code === 'outdated') return hostOutdated(answer.message)
  return new HostError(
    'unavailable',
    answer.message,
    answer.code === 'offline' ? { reason: 'host_offline' } : undefined,
  )
}

/** Sets why work failed, and what of it may be told outside. */
export function setWorkError(
  request: BotRequest,
  error: unknown,
  cause: BotRequestCause | undefined = namedCause(error),
): void {
  request.error = error instanceof Error ? error.message : String(error)
  if (cause) request.errorCause = { cause, error: request.error }
  else delete request.errorCause
}

/** The cause of the error work has now; one kept from an earlier error does not count. */
export function workErrorCause(
  request: Pick<BotRequest, 'error' | 'errorCause'>,
): BotRequestCause | undefined {
  return request.error !== null && request.errorCause?.error === request.error
    ? request.errorCause.cause
    : undefined
}

/** Why work failed, as those outside are told. */
export function outsideWorkError(request: Pick<BotRequest, 'error' | 'errorCause'>): string | null {
  if (request.error === null) return null
  const cause = workErrorCause(request)
  return cause ? told(cause) : t('bot.channel.reply.failedOutside')
}
