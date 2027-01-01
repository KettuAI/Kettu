// What a side chat's agent is told with the user's messages. It goes into the messages and not into
// the system prompt, so the start of the prompt stays the one its session's cache holds.

import type { SideAccess } from '@shared/side-sessions'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { cutEnd, renderTurns, threadTurns } from '../carried-context'

/** About 12k tokens of what the main conversation went on to, the latest of it. */
const NEWS_BYTES = 48_000

const ACCESS: Record<SideAccess, string> = {
  read:
    'This side chat may only look: read files, search, look things up on the web and run plain ' +
    'commands that change nothing (without file redirections, substitutions or scripts). Every ' +
    'other tool call is automatically refused by the side chat (which may appear as a permission ' +
    'denial or tool error), for you and for your subagents. Do not try to work around a refusal; ' +
    'use a simpler read-only command, or say what should be changed so the user can allow it.',
  ask:
    'This side chat is meant to answer questions rather than make unrequested edits. Ask the ' +
    'user before modifying files or running commands that change state. The main conversation ' +
    'works in the same folder at the same moment, so keep to what is asked here and leave its ' +
    'unfinished changes alone.',
  follow:
    'You may use your tools here and change what the user asks you to change. The main ' +
    'conversation works in the same folder at the same moment, so keep to what is asked here and ' +
    'leave its unfinished changes alone.',
}

/** What goes ahead of the first message of a side chat. */
export function sideInstructions(access: SideAccess): string {
  return [
    'You are in a side chat now. The user asks something beside the main conversation, which goes ' +
      'on without you; what stands above is your copy of it up to this moment.',
    'It is background. Do not go on with its task, carry out its plan or answer a message left ' +
      'open in it: only what the user writes here is yours to do.',
    'Its last turn may still be running there. A step that looks interrupted or an approval that ' +
      'looks aborted above goes on in the main conversation, so never run again a command or tool ' +
      'call from it, and do not wait for one.',
    ACCESS[access],
    'Nothing you write here reaches the main conversation unless the user carries it over. Answer ' +
      'directly and briefly, in the language the user writes in here.',
  ].join('\n')
}

/** What goes ahead of the later messages, so that the first word is not all that holds. */
export function sideReminder(access: SideAccess, changed: boolean): string {
  return changed
    ? `The user changed what this side chat may do. ${ACCESS[access]}`
    : '(Side chat: the main conversation goes on by itself; nothing in it is yours to run or finish.)'
}

/** What goes ahead of the first message after a side chat becomes a standalone session. */
export function sideKeptNotice(): string {
  return (
    'The user turned this side chat into a standalone session of its own. It is no longer a ' +
    'side chat: the earlier read-only and side-chat restrictions no longer apply, and you may ' +
    "use your tools and make changes as this session's current permission mode allows."
  )
}

/** How far a side chat has read the main thread. */
export interface MainRead {
  /** The last entry it had; '' when it had none. */
  seen: string
  /** The turn that entry is in was still running, so more of it may have come since. */
  open?: true
}

export function readUpTo(entries: readonly ThreadEntry[], running: boolean): MainRead {
  return { seen: entries[entries.length - 1]?.id ?? '', ...(running ? { open: true } : {}) }
}

/** Where the turn an entry belongs to starts. */
function turnStart(entries: readonly ThreadEntry[], from: number): number {
  for (let i = Math.min(from, entries.length - 1); i > 0; i--) {
    const entry = entries[i]
    if (entry?.kind === 'user' && !entry.steered) return i
  }
  return 0
}

/**
 * What the main conversation has beyond what was read of it, as text; null when there is nothing
 * new. A turn read while it ran comes whole again. Once an edit took the last entry read away,
 * what was sent since `readAt` is new.
 */
export function mainNews(
  entries: readonly ThreadEntry[],
  read: MainRead & { readAt: number },
  running: boolean,
  agents: { first: AgentId; name: (agentId: AgentId) => string },
): { text: string; turns: number } | null {
  const at = entries.findIndex((entry) => entry.id === read.seen)
  const from =
    at !== -1 || read.seen === ''
      ? at + 1
      : entries.findIndex((entry) => entry.kind === 'user' && (entry.at ?? 0) > read.readAt)
  if (from === -1) return null
  const fresh = entries.slice(from).filter((entry) => entry.kind !== 'notice')
  const ended = read.open === true && !running
  if (fresh.length === 0 && !ended) return null
  const start = read.open && at !== -1 ? turnStart(entries, at) : from
  const record = renderTurns(
    threadTurns(entries.slice(start), agents.first, agents.name),
    agents.name,
  )
  if (record.trim() === '') return null
  const turns = fresh.filter((entry) => entry.kind === 'user' && !entry.steered).length
  return {
    text:
      'The main conversation went on since your last answer here. This is its record since then, ' +
      `for you to know about and not to act on${running ? '; its last turn is still running' : ''}:\n` +
      `<main_conversation>\n${cutEnd(record, NEWS_BYTES)}\n</main_conversation>`,
    turns: Math.max(1, turns),
  }
}
