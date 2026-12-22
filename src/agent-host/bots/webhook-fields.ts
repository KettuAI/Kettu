// The fields a webhook's owner may set, its caller's tokens, and why a call was turned down.

import {
  BOT_WEBHOOK_CALLS_PER_MINUTE_MAX,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  isBotGrantLevel,
  cleanBotWebhookAuthHeader,
  cleanBotWebhookUrl,
  isBotWebhookAuthMode,
  isBotWebhookCallsPerMinute,
  isBotWebhookIdleMinutes,
  parseBotChannelProject,
  parseBotChatStart,
  type BotGrantLevel,
  type BotRequest,
  type BotWebhook,
  type BotWebhookDelivery,
  type BotWebhookInput,
} from '@shared/bots'
import { BOT_WEBHOOK_CAUSES, type BotWebhookCause } from '@shared/bot-webhook-answers'
import { HostError, invalidParams } from '../errors'
import type { WebhookAnswer } from './webhooks'

/** A header's value as one short token, or null for none. */
export function headerToken(value: string | undefined): string | null {
  const text = value?.trim() ?? ''
  return text.length > 0 && text.length <= 200 ? text : null
}

export function queryToken(query: string | undefined, name: string): string | null {
  if (!query) return null
  return headerToken(new URLSearchParams(query).get(name) ?? undefined)
}

/** The error for a computer whose Kettu is too old to take a message with its origin and level. */
export function hostOutdated(message: string): HostError {
  return new HostError('unavailable', message, { reason: 'host_outdated' })
}

export function isHostOutdated(error: unknown): boolean {
  return webhookRefusal(error) === 'host_outdated'
}

/** Why a call was turned down, when the error says so. */
export function webhookRefusal(error: unknown): BotWebhookCause | undefined {
  if (!(error instanceof HostError) || typeof error.data !== 'object') return undefined
  const { reason } = (error.data ?? {}) as { reason?: unknown }
  return BOT_WEBHOOK_CAUSES.find((cause) => cause === reason)
}

/** Runs `work` once what runs under the same key is over; without a key, at once. */
export async function inTurn<T>(
  turns: Map<string, Promise<unknown>>,
  key: string | null,
  work: () => Promise<T>,
): Promise<T> {
  if (key === null) return work()
  const turn = (turns.get(key) ?? Promise.resolve()).then(work)
  const over = turn.catch(() => {})
  turns.set(key, over)
  try {
    return await turn
  } finally {
    if (turns.get(key) === over) turns.delete(key)
  }
}

/** What decides whether work changes files in a folder without a worktree. */
export type WriterProbe = Pick<
  BotRequest,
  'agentId' | 'targetHostId' | 'projectPath' | 'targetPlatform' | 'scope'
> & {
  id?: string
  level?: BotGrantLevel
  requestedMode?: string | null
  workspace?: true
  inPlace?: true
}

/** What a webhook call came to: the answer for the caller and the work it led to. */
export interface RoutedWebhookCall {
  answer: WebhookAnswer
  outcome?: BotWebhookDelivery['outcome']
  requestId?: string
  /** Why the call was turned down, kept in the list in place of the answer's text. */
  cause?: BotWebhookCause
  /** The text of a cause whose answer carries none, as the callback address gets it. */
  reason?: string
  /** What only the list in Kettu says of the cause. */
  detail?: string
}

/** A webhook entry's fields with `input` applied over `current`, checked. */
export function webhookFields(
  input: Partial<BotWebhookInput>,
  current: BotWebhook | null,
): WebhookFields {
  const name = input.name !== undefined ? input.name.trim() : (current?.name ?? '')
  if (!name || name.length > BOT_WEBHOOK_NAME_CHARS) {
    throw invalidParams(`A webhook name must be 1 to ${BOT_WEBHOOK_NAME_CHARS} characters.`)
  }
  const instruction =
    input.instruction !== undefined ? input.instruction.trim() : (current?.instruction ?? '')
  if (!instruction || instruction.length > BOT_WEBHOOK_INSTRUCTION_CHARS) {
    throw invalidParams(
      `What to do when it fires must be 1 to ${BOT_WEBHOOK_INSTRUCTION_CHARS} characters.`,
    )
  }
  let callbackUrl = current?.callbackUrl ?? null
  if (input.callbackUrl !== undefined) {
    const text = input.callbackUrl?.trim() ?? ''
    callbackUrl = text ? cleanBotWebhookUrl(text) : null
    if (text && !callbackUrl) {
      throw invalidParams('The callback address must be an http or https URL without a password.')
    }
  }
  let project = current?.project ?? null
  if (input.project !== undefined) {
    project = input.project === null ? null : parseBotChannelProject(input.project)
    if (input.project !== null && !project) throw invalidParams('The project is not valid.')
  }
  const authMode = input.authMode ?? current?.authMode ?? 'signature'
  if (!isBotWebhookAuthMode(authMode)) {
    throw invalidParams('Webhook authMode must be signature, token or none.')
  }
  // Without a check anyone who learns the address can call it, so its work asks unless the owner
  // says otherwise in the same change.
  const unchecked = authMode === 'none' && authMode !== current?.authMode
  const maxLevel = input.maxLevel ?? (unchecked ? 'read' : (current?.maxLevel ?? 'full'))
  if (!isBotGrantLevel(maxLevel)) {
    throw invalidParams('Webhook maxLevel must be read, write, commands or full.')
  }
  let authHeader = current?.authHeader ?? null
  if (input.authHeader !== undefined) {
    const text = input.authHeader?.trim() ?? ''
    authHeader = text ? cleanBotWebhookAuthHeader(text) : null
    if (text && !authHeader) {
      throw invalidParams(
        'The custom auth header name may only contain letters, digits and hyphens.',
      )
    }
  }
  const enabled = input.enabled ?? current?.enabled ?? true
  let start = current?.start ?? null
  if (input.start !== undefined) {
    start = input.start === null ? null : parseBotChatStart(input.start)
    if (input.start !== null && !start) throw invalidParams('Webhook start must name an agent.')
  }
  const callsPerMinute =
    input.callsPerMinute !== undefined ? input.callsPerMinute : (current?.callsPerMinute ?? null)
  if (callsPerMinute !== null && !isBotWebhookCallsPerMinute(callsPerMinute)) {
    throw invalidParams(
      `Webhook callsPerMinute must be null or 1 to ${BOT_WEBHOOK_CALLS_PER_MINUTE_MAX}.`,
    )
  }
  const sessionIdleMinutes =
    input.sessionIdleMinutes !== undefined
      ? input.sessionIdleMinutes
      : (current?.sessionIdleMinutes ?? null)
  if (sessionIdleMinutes !== null && !isBotWebhookIdleMinutes(sessionIdleMinutes)) {
    throw invalidParams('Webhook sessionIdleMinutes is not one of the offered times.')
  }
  return {
    name,
    instruction,
    maxLevel,
    callbackUrl,
    enabled,
    authMode,
    authHeader,
    project,
    start,
    callsPerMinute,
    sessionIdleMinutes,
  }
}

type WebhookFields = Pick<
  BotWebhook,
  'name' | 'instruction' | 'maxLevel' | 'callbackUrl' | 'enabled' | 'authMode'
> & {
  project: BotWebhook['project'] | null
  authHeader: string | null
  start: BotWebhook['start'] | null
  callsPerMinute: number | null
  sessionIdleMinutes: number | null
}

/** An entry with checked fields put over it; a null project goes back to the Bot's own folder. */
export function withWebhookFields(
  hook: Pick<BotWebhook, 'id' | 'createdAt' | 'secretAt'> & Partial<BotWebhook>,
  fields: WebhookFields,
): BotWebhook {
  const { project, authHeader, start, callsPerMinute, sessionIdleMinutes, ...rest } = fields
  const next: BotWebhook = { ...hook, ...rest }
  if (project) next.project = project
  else delete next.project
  if (authHeader) next.authHeader = authHeader
  else delete next.authHeader
  if (start) next.start = start
  else delete next.start
  if (callsPerMinute !== null) next.callsPerMinute = callsPerMinute
  else delete next.callsPerMinute
  if (sessionIdleMinutes !== null) next.sessionIdleMinutes = sessionIdleMinutes
  else delete next.sessionIdleMinutes
  return next
}
