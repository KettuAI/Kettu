// How the computer a Bot lives on answers a webhook call: what its caller gets, and why it was not
// worked on, which the webhook's list and Kettu's notices say in the user's language.

/** How the home computer answered a webhook call. */
export type BotWebhookAnswerStatus = 'accepted' | 'invalid_signature' | 'rate_limited' | 'rejected'

/** The HTTP status the caller of a webhook gets for each answer of the home computer. */
export const BOT_WEBHOOK_HTTP_STATUS: Readonly<Record<BotWebhookAnswerStatus, number>> = {
  accepted: 202,
  invalid_signature: 401,
  rate_limited: 429,
  rejected: 409,
}

/** Why the home computer turned a webhook call down, stored so the log reads in any language. */
export const BOT_WEBHOOK_CAUSES = [
  'no_secret',
  'off',
  'paused',
  'private',
  'grant_gone',
  'start_failed',
  'queue_full',
  'bad_key',
  'host_offline',
  'host_outdated',
  'no_mode',
  'too_many',
  'daily_limit',
  'plan_used',
  'agent_unusable',
  'expired',
] as const
export type BotWebhookCause = (typeof BOT_WEBHOOK_CAUSES)[number]

/** The causes of failed work whose text names a computer or an agent, or tells what to do. */
const REQUEST_CAUSES = [
  'host_outdated',
  'host_offline',
  'grant_gone',
  'no_mode',
  'interrupted',
] as const
export type BotRequestCause = (typeof REQUEST_CAUSES)[number]

export function isRequestCause(value: unknown): value is BotRequestCause {
  return (REQUEST_CAUSES as readonly unknown[]).includes(value)
}

/** The most calls one webhook got within a minute lately, shown so its owner may set a limit. */
export interface BotWebhookBurst {
  webhookId: string
  at: number
  calls: number
}
