// A turn that ended normally though the agent gave nothing: no words, no tool call and nothing
// else to show for it. It is read off the thread, so a reopened session, a fork and an export all
// agree, and anything that may count as an answer, or cannot be told, is no empty reply.

import { startsWithCommand } from './prompt-blocks'
import { isOwnPrompt } from './rewind'
import type { ThreadEntry, ThreadState } from './thread'

type Thread = Pick<ThreadState, 'order' | 'byId'>
type Prompt = Extract<ThreadEntry, { kind: 'user' }>

/** Whether an entry inside a turn says nothing of what the agent did or answered. */
function saysNothing(entry: ThreadEntry): boolean {
  switch (entry.kind) {
    case 'thought':
      return true
    case 'bot_channel_reply':
      // Kettu's own line about where a reply went, which may come once the next turn has started.
      return true
    case 'agent':
      return entry.markdown.trim() === '' && entry.attachments.length === 0
    case 'notice':
      // About the session's setup, which can come at the start of any turn.
      return Boolean(entry.configWarning || entry.restarted || entry.runsOn)
    default:
      return false
  }
}

/** A command's turn often ends with no reply, as `/compact` does. */
function isCommand(prompt: Prompt): boolean {
  const text = prompt.content.find((part) => part.type === 'text')
  return text !== undefined && (text.command !== undefined || startsWithCommand(text.text))
}

/**
 * The message whose turn ended at the `turn_end` entry `endId` with an empty reply; null for any
 * other turn, and for one whose message is not loaded.
 */
export function emptyReplyPrompt({ order, byId }: Thread, endId: string): Prompt | null {
  const end = byId[endId]
  if (end?.kind !== 'turn_end' || end.stopReason !== 'end_turn') return null
  const at = order.lastIndexOf(endId)
  let prompt: Prompt | null = null
  for (let i = at - 1; i >= 0 && !prompt; i--) {
    const entry = byId[order[i]!]
    if (!entry) return null
    // A round background work set off ends after the turn's own end, so it finds that end here.
    if (entry.kind === 'user' && !entry.steered) prompt = entry
    else if (!saysNothing(entry)) return null
  }
  if (!prompt || prompt.approval || prompt.shown || isCommand(prompt)) return null
  // The agent went on by itself after the end, as when its background work was over.
  for (let i = at + 1; i < order.length; i++) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'user' && !entry.steered) break
    if (entry.kind === 'turn_end' || entry.kind === 'git') continue
    if (entry.kind === 'bot_channel_reply') continue
    if (entry.kind === 'notice' && !entry.backgroundEnded) continue
    return null
  }
  return prompt
}

/** Whether the latest turn that ended in `entries` gave nothing. */
export function endedEmpty(entries: readonly ThreadEntry[]): boolean {
  const end = entries.findLast((entry) => entry.kind === 'turn_end')
  if (!end) return false
  const order = entries.map((entry) => entry.id)
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
  return emptyReplyPrompt({ order, byId }, end.id) !== null
}

/** What a computer answers for the reply of a turn that gave nothing. */
export const EMPTY_TURN = { empty: true } as const

export function isEmptyTurn(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'empty' in answer && answer.empty === true
}

/**
 * The message Retry sends again for the empty reply that ended at `endId`: only the user's own of
 * the thread's latest turn, since an older one would go out of its order.
 */
export function emptyReplyRetry(state: ThreadState, endId: string): Prompt | null {
  const { origin } = state.session
  if (origin === 'subagent' || origin === 'bot_work') return null
  const prompt = emptyReplyPrompt(state, endId)
  // An answer to a channel's message goes back to its chat, which one sent from here would not.
  if (!prompt || !isOwnPrompt(prompt) || prompt.channel) return null
  for (let i = state.order.length - 1; i >= 0; i--) {
    const id = state.order[i]!
    if (id === endId) return prompt
    const entry = state.byId[id]
    // A failure after the turn has a retry of its own.
    if (entry?.kind === 'user' || (entry?.kind === 'notice' && entry.severity === 'error')) break
  }
  return null
}
