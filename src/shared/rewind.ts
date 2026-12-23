// Edit from here: which sent messages an edit can start from, and what an edit from one takes away.

import { harnessOf } from './agents'
import type { SessionView, StopReason, ThreadEntry, ThreadState, UserContent } from './thread'
import { cutText } from './whole-text'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>
type Thread = Pick<ThreadState, 'order' | 'byId'>
type SessionThread = Thread & {
  session?: Pick<SessionView, 'agentId' | 'noForkRewind'>
}

interface SessionSpan {
  switchAt: number
  firstUserAt: number
  hasSubagent: boolean
}

const sessionSpans = new WeakMap<readonly string[], SessionSpan>()

function sessionSpanOf(thread: Thread, switchAt: number): SessionSpan {
  const cached = sessionSpans.get(thread.order)
  if (cached && cached.switchAt === switchAt) return cached
  let firstUserAt = -1
  let hasSubagent = false
  for (let i = switchAt + 1; i < thread.order.length; i++) {
    const entry = thread.byId[thread.order[i]!]
    if (!entry) continue
    if (firstUserAt < 0 && entry.kind === 'user' && !entry.steered) firstUserAt = i
    if (entry.kind === 'subagent') hasSubagent = true
    if (firstUserAt >= 0 && hasSubagent) break
  }
  const span: SessionSpan = { switchAt, firstUserAt, hasSubagent }
  sessionSpans.set(thread.order, span)
  return span
}

/** A message the user wrote: not one another session's agent, Kettu or a card's answer did. */
function isOwnMessage(entry: ThreadEntry | undefined): entry is UserEntry {
  return (
    entry?.kind === 'user' &&
    entry.from === undefined &&
    entry.approval === undefined &&
    entry.kettu === undefined
  )
}

/** A message the user sent as a turn of its own, not steered into a running turn. */
export function isOwnPrompt(entry: ThreadEntry | undefined): entry is UserEntry {
  return isOwnMessage(entry) && !entry.steered
}

/**
 * Where the message that started the turn is, for the user's own message at `at` steered into it;
 * -1 for any other entry, when that message is not loaded, and for a turn the agent began itself,
 * as when its background task ended. `gapAt` is the first entry after a gap in the loaded history,
 * -1 for none.
 */
export function steeredTurnStart(thread: Thread, at: number, gapAt = -1): number {
  const steered = thread.byId[thread.order[at]!]
  if (!isOwnMessage(steered) || !steered.steered) return -1
  const from = at >= gapAt ? Math.max(0, gapAt) : 0
  for (let i = at - 1; i >= from; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user' && !entry.steered) return i
    if (entry?.kind === 'turn_end') return -1
  }
  return -1
}

/** Where the latest agent switch is in the thread, -1 for none: an edit goes back no further. */
export function lastSwitchAt(thread: Thread): number {
  for (let i = thread.order.length - 1; i >= 0; i--) {
    if (thread.byId[thread.order[i]!]?.kind === 'takeover') return i
  }
  return -1
}

/** Whether the entry at `at` is an own prompt after the latest agent switch. */
export function isEditablePrompt(
  thread: Thread,
  at: number,
  switchAt = lastSwitchAt(thread),
): boolean {
  return at > switchAt && isOwnPrompt(thread.byId[thread.order[at]!])
}

/**
 * Whether editing from `at` requires an upstream fork that Antigravity refuses because the
 * current native conversation has invoked subagents. Editing the first turn still works because
 * Antigravity resets to a fresh empty session without calling `session/fork`.
 */
export function isForkRewindBlockedAt(
  thread: SessionThread,
  at: number,
  switchAt = lastSwitchAt(thread),
  hasOlder = false,
): boolean {
  const session = thread.session
  if (!session || harnessOf(session.agentId) !== 'antigravity') return false
  const span = sessionSpanOf(thread, switchAt)
  if (!session.noForkRewind && !span.hasSubagent) return false
  const isFirst = (switchAt >= 0 || !hasOlder) && at === span.firstUserAt
  return !isFirst
}

/** Whether an edit can start from the entry at `at`, with the latest agent switch at `switchAt`. */
export function canEditAt(
  thread: SessionThread,
  at: number,
  switchAt = lastSwitchAt(thread),
  hasOlder = false,
): boolean {
  return (
    isEditablePrompt(thread, at, switchAt) && !isForkRewindBlockedAt(thread, at, switchAt, hasOlder)
  )
}

/** The turns an edit from the entry at `at` takes away: every message from it on that opened one. */
export function turnsFrom(thread: Thread, at: number): number {
  let turns = 0
  for (let i = Math.max(0, at); i < thread.order.length; i++) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user' && !entry.steered) turns++
  }
  return turns
}

/** The first line of a message's text, which finds its prompt in an agent's history without an id. */
export function promptLine(content: readonly UserContent[]): string {
  for (const item of content) {
    if (item.type !== 'text') continue
    const line = item.text
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part !== '')
    if (line) return cutText(line, 200)
  }
  return ''
}

/**
 * Which of the messages before it, and including it, with the same first line the entry at `at`
 * is, 1-based: every message the agent got since the latest switch counts, steered ones too.
 */
export function promptOccurrence(thread: Thread, at: number): number {
  const line = promptLine(userContent(thread.byId[thread.order[at]!]))
  let count = 0
  for (let i = lastSwitchAt(thread) + 1; i <= at && i < thread.order.length; i++) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind !== 'user') continue
    if (line === '' || userText(entry.content).includes(line)) count++
  }
  return Math.max(1, count)
}

/** The context in tokens as the last turn of the thread ended, when it said; null when unknown. */
export function usedAtEnd(thread: Thread): number | null {
  for (let i = thread.order.length - 1; i >= 0; i--) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'turn_end') return entry.used ?? null
  }
  return 0
}

/**
 * Whether `entries` include any agent-recorded output or completed turn.
 * Only user prompts, notices, and zero-output cancelled turn markers can exist in a turn that
 * never entered the agent's history; any other entry (reply, thought, tool call, plan, completed
 * turn_end, subagent, compaction, etc.) proves the agent recorded work for those turns, so a
 * missing rewind point must still fail.
 */
export function hasAgentOutput(entries: readonly ThreadEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.kind !== 'user' &&
      entry.kind !== 'notice' &&
      !(entry.kind === 'turn_end' && entry.stopReason === 'cancelled'),
  )
}

export interface UserEditPlacement {
  /** Show the persistent inline Edit button beside a cancelled last turn's ending tag. */
  showCancelledEdit: boolean
  /** Show the Edit icon button inside the hover action bar next to Copy. */
  showHoverEdit: boolean
  /** Keep the hover meta row visible while the edit confirmation popover anchors to its button. */
  keepHoverRowOpen: boolean
}

/**
 * Where a user message renders its edit affordance: a last turn cancelled before any reply shows
 * the inline Edit button beside its turn-end tag instead of duplicating the hover Edit icon.
 */
export function userEditPlacement(params: {
  editable: boolean
  lastTurn: boolean
  stopReason?: StopReason
  popoverOpen?: boolean
}): UserEditPlacement {
  const showCancelledEdit = params.editable && params.lastTurn && params.stopReason === 'cancelled'
  const showHoverEdit = params.editable && !showCancelledEdit
  return {
    showCancelledEdit,
    showHoverEdit,
    keepHoverRowOpen: showHoverEdit && Boolean(params.popoverOpen),
  }
}

function userContent(entry: ThreadEntry | undefined): readonly UserContent[] {
  return entry?.kind === 'user' ? entry.content : []
}

function userText(content: readonly UserContent[]): string {
  return content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('\n')
}
