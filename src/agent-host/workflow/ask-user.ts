// A step that waits for the user. Its agent asks with `waiting_for_user`, in `report_step` or in the
// report block of its reply, whatever outcomes the workflow gives the step. The step stays open
// with the question on it, no reminder is sent, and the user's reply in its session goes on with it.

import type { SessionSummary } from '@shared/agent-host'
import { cutText } from '@shared/whole-text'
import { QUESTION_CHARS, type TaskStepSummary, type TaskSummary } from '@shared/workflow'
import { t } from '../i18n'
import type { RoundRecord } from './model'

export const WAIT_FIELD = 'waiting_for_user'

/** How a step's agent is told of it; `how` is the call or the block it asks with. */
export function askUserText(how: string): string {
  return (
    `When you cannot go on without the user, such as for their approval before an action outside ` +
    `this folder or for a decision only they can make, ${how} and end your turn. The step then ` +
    `stays open with your question shown to the user, and their reply comes as your next message. ` +
    `Never report an outcome in place of asking.`
  )
}

/** Sent when the user lets a step go on without answering what it asked. */
export const UNANSWERED =
  `The user did not answer your question and wants the step to go on. That is no approval: leave ` +
  `out what you asked it for, or ask again when the step cannot be done without it.`

/** The JSON of the last report block in a reply, or null when it has none. */
export function lastReportBlock(reply: string): string | null {
  const pattern = /(`{3,})kettu-step-report[ \t]*\r?\n([\s\S]*?)\r?\n\1(?=[ \t]*(?:\r?\n|$))/g
  let last: string | null = null
  for (const match of reply.matchAll(pattern)) last = match[2] ?? null
  return last
}

/** A question as it is kept and shown, or null when there is none. */
export function questionOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === '' ? null : cutText(text, QUESTION_CHARS)
}

/** What the reply's report block asks the user, or null when it does not ask. */
export function questionIn(reply: string | null | undefined): string | null {
  const block = lastReportBlock(reply ?? '')
  if (block === null) return null
  try {
    const value = JSON.parse(block.trim()) as unknown
    return typeof value === 'object' && value !== null
      ? questionOf((value as Record<string, unknown>)[WAIT_FIELD])
      : null
  } catch {
    return null
  }
}

/**
 * Whether the round still waits for its answer as its session on a paired computer stands.
 *
 * What answers a question is the same wherever the step runs: a message the user wrote in the step's
 * session, in a turn of its own or in the running one, or what they decide on the task about the step
 * itself, such as the note they resume it with. A note for the whole task, a message from another
 * session and a turn the agent starts by itself answer nothing.
 *
 * A computer before 0.1.104 does not say who wrote, so any later turn there counts as the answer.
 */
export function stillAsks(
  round: RoundRecord,
  { userTurnAt }: Pick<SessionSummary, 'userTurnAt'>,
): boolean {
  if (round.question === undefined || round.askedAt === undefined) return false
  return userTurnAt !== undefined && (userTurnAt ?? 0) <= round.askedAt
}

/** Takes the user's reply as the answer to what the round asked; false when it asked nothing. */
export function takeAnswer(round: RoundRecord): boolean {
  if (round.question === undefined) return false
  delete round.question
  delete round.askedAt
  round.reminded = false
  return true
}

/** What a task's notification says of the step that waits: its question, when it asked one. */
export function needsYouBody(task: TaskSummary, step: TaskStepSummary | undefined): string {
  const name = step?.name ?? ''
  if (!step?.question) return t('tasks.needsYouBody', { step: name, workflow: task.workflowName })
  // A notification shows plain text, so the marks of bold and code go.
  const question = step.question.replace(/\*\*|`/g, '').replace(/\s+/g, ' ')
  const short = question.length > 200 ? `${cutText(question, 199)}…` : question
  return t('tasks.waitsBody', { step: name, question: short })
}

/** Summary of a live pending user request blocking a workflow step session. */
export interface PendingSessionRequest {
  /** Pending request id (e.g. `p1`), or entry id when no request id is exposed. */
  id: string
  /** Tool entry id in the session thread, when available. */
  entryId?: string
  /** Short human-readable question or tool title for diagnostics. */
  summary?: string
  /** True when the request is a non-blocking async question card. */
  nonBlocking?: boolean
}

function formatPendingRequest(item: PendingSessionRequest): string {
  const ref = item.entryId ? `${item.id} (${item.entryId})` : item.id
  const summary = item.summary?.replace(/\s+/g, ' ').trim()
  if (!summary) return ref
  const clipped = summary.length > 80 ? `${cutText(summary, 77)}...` : summary
  return `${ref}: "${clipped}"`
}

/** Why `tool` is refused while the user owes an answer: to `question`, or to the pending `items`. */
export function formatAskingRejection(
  items: readonly PendingSessionRequest[],
  tool = 'report_step',
  question?: string,
): string {
  const wait = `End your turn and wait for their reply before calling ${tool}.`
  if (question) return `Your question is still waiting for the user: "${question}". ${wait}`
  if (items.length === 0) return `A question or request is still waiting for the user. ${wait}`
  const listed = items.slice(0, 3).map(formatPendingRequest).join('; ')
  const more = items.length > 3 ? ` (+${items.length - 3} more)` : ''
  return `A question or request is still waiting for the user (${listed}${more}). ${wait}`
}
