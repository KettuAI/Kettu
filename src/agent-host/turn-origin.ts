// Who set off a session's turn, the one judgment Kettu's own confirmations follow. It belongs to
// the turn, not to the session: the same session can answer its owner and then someone else.

import type { FromSession, QueuedPrompt } from '@shared/thread'
import type { SessionRecord } from './storage'

/**
 * - `owner`: the user's own message in this session, from this computer or a paired device.
 * - `owner_channel`: the user's own message from their paired private chat.
 * - `outside`: someone else's text, from a group chat, a comment or a webhook, or work that a turn
 *   of that kind handed on.
 * - `unattended`: anything else, such as a Routine, a Bot's work or another session's message.
 */
export const TURN_ORIGINS = ['owner', 'owner_channel', 'outside', 'unattended'] as const
export type TurnOrigin = (typeof TURN_ORIGINS)[number]

export function isTurnOrigin(value: unknown): value is TurnOrigin {
  return TURN_ORIGINS.some((origin) => origin === value)
}

/** A prompt as its origin is read from it; `own` when the user wrote it in this session. */
export interface TurnPrompt extends Pick<QueuedPrompt, 'from' | 'channel' | 'approval' | 'kettu'> {
  own: boolean
}

type OriginRecord = Pick<
  SessionRecord,
  | 'origin'
  | 'bot'
  | 'task'
  | 'routine'
  | 'parentId'
  | 'startedBy'
  | 'remoteStartedBy'
  | 'turnOrigin'
>

/**
 * Whether the session exists to answer someone else: a group's chat, work a call opened, or a step
 * of a workflow or a Routine's run that such a turn started.
 */
export function holdsOutsideText(record: Pick<SessionRecord, 'bot' | 'task' | 'routine'>): boolean {
  if (record.task?.outside || record.routine?.outside) return true
  const kind = record.bot?.sourceKind
  return kind === 'channel' || kind === 'webhook'
}

/** What `cameThroughChannel` reads of a session. */
export interface SessionStart {
  /** It answers a channel or a webhook, or started where that cannot be ruled out. */
  channel: boolean
  /** The sessions it was started from. */
  from: readonly string[]
}

/**
 * Whether the session, or any it was started from, came through a channel. It counts as such when
 * one of them is gone or no session of this host, since nothing then tells where it began.
 */
export function cameThroughChannel(
  sessionId: string,
  startOf: (sessionId: string) => SessionStart | null,
): boolean {
  const seen = new Set<string>()
  const left = [sessionId]
  for (let id = left.pop(); id !== undefined; id = left.pop()) {
    if (seen.has(id)) continue
    seen.add(id)
    const start = startOf(id)
    if (!start || start.channel) return true
    left.push(...start.from)
  }
  return false
}

/** Whether another session, here or on a paired computer, started the session. */
export function startedByAnother(
  record: Pick<SessionRecord, 'parentId' | 'startedBy' | 'remoteStartedBy'>,
): boolean {
  return (
    record.parentId !== null ||
    record.startedBy !== undefined ||
    record.remoteStartedBy !== undefined
  )
}

/** What an unmarked turn of `record` is: never the owner's unless only the owner writes there. */
function originOfRecord(record: OriginRecord): TurnOrigin {
  if (holdsOutsideText(record)) return 'outside'
  if (record.origin === 'bot_main') return 'owner'
  return record.origin === 'user' &&
    !record.parentId &&
    record.startedBy === undefined &&
    record.remoteStartedBy === undefined
    ? 'owner'
    : 'unattended'
}

/** The origin of the session's last turn, or of its first one before that starts. */
export function turnOriginOf(record: OriginRecord): TurnOrigin {
  return record.turnOrigin ?? originOfRecord(record)
}

/** Whether Kettu wrote the prompt to carry on what the session was doing, as after a restart. */
function carriesOn({ from, approval, kettu }: TurnPrompt): boolean {
  if (from) return from.sessionId === '' && from.event !== undefined
  return approval === true || kettu === true
}

/**
 * The origin a turn that `prompt` starts has. Kettu's own prompts that carry on earlier work keep
 * the origin of that work. `fromOutside` tells whether a sending session's turn is `outside`.
 */
export function originOfPrompt(
  record: OriginRecord,
  prompt: TurnPrompt,
  fromOutside: (from: FromSession) => boolean,
): TurnOrigin {
  if (prompt.channel) {
    return prompt.channel.direct === true && !holdsOutsideText(record) ? 'owner_channel' : 'outside'
  }
  // Kettu's prompts to a step carry on its workflow, not a message the user wrote there meanwhile.
  if (record.task?.outside && prompt.kettu) return 'outside'
  if (carriesOn(prompt)) return turnOriginOf(record)
  if (prompt.from === undefined && prompt.own) return 'owner'
  if (holdsOutsideText(record) || (prompt.from && fromOutside(prompt.from))) return 'outside'
  return 'unattended'
}

/** The origin of a running turn once a message of `added` joins it: it never becomes more trusted. */
export function joinedOrigin(running: TurnOrigin, added: TurnOrigin): TurnOrigin {
  if (running === 'outside' || added === 'outside') return 'outside'
  return added === 'owner_channel' ? added : running
}

/**
 * Keeps on the record what `prompts`, of the origin `added`, make of the turn they start or, with
 * `joins`, reach. True when the user wrote one of them in the session: only that answers what the
 * session asked them, and `userTurnAt` tells a paired computer whose step runs here of it.
 */
export function keepTurnPrompts(
  record: SessionRecord,
  prompts: readonly TurnPrompt[],
  added: TurnOrigin,
  at: { now: number; joins: boolean },
): boolean {
  if (added === 'outside' && record.turnOrigin === undefined && startedByAnother(record)) {
    record.startedOutside = true
  }
  record.turnOrigin = at.joins ? joinedOrigin(turnOriginOf(record), added) : added
  if (!prompts.some((prompt) => prompt.own)) return false
  // After the end of the turn before it, also when it waited in the queue and starts at that moment.
  record.userTurnAt = Math.max(at.now, (record.lastTurn?.endedAt ?? 0) + 1)
  return true
}
