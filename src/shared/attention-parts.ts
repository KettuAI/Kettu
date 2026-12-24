// What a notification's text is made of, sent next to the text, so that a device can write Kettu's
// own words in its own language. The user's, the agent's and the command's words are the ones the
// text has; where they are long, both are cut. A device that does not know a kind, or gets no
// parts, shows the text. They say nothing of what may be allowed: the host decides that.

import { MAX_BODY, MAX_TITLE } from './attention'
import type { StopReason } from './thread'
import { cutText } from './whole-text'

/** What a request asks for. */
export type RequestParts =
  /**
   * A command: its first line, and how many more follow. Without `command` the agent did not give
   * it, and `agentWords` is what it says of it, which may be anything but the command.
   */
  | { kind: 'run'; command?: string; moreLines?: number; agentWords?: string }
  /** A change of files: the first, as the text names it, and how many more; `agentWords` as above. */
  | { kind: 'edit' | 'delete' | 'move'; file?: string; moreFiles?: number; agentWords?: string }
  /** Any other tool, by the name the text gives it. */
  | { kind: 'use'; tool: string }
  | { kind: 'ask'; question: string }
  /** A request that says nothing about itself. */
  | { kind: 'permission' }

/** A turn that ended. */
export interface TurnParts {
  kind: 'turn-ended'
  /** The session's title, without the words that say it is done. */
  session: string
  /** The session is done: the turn ended by itself and nothing runs in the background. */
  done?: true
  /** The reply's text. */
  reply?: string
  /** Why the turn ended, when it has no reply. With neither, the reply was too long to send twice. */
  reason?: StopReason
  changedFiles?: number
  backgroundTasks?: number
}

export type AttentionParts = RequestParts | TurnParts

const REASONS = {
  end_turn: true,
  max_tokens: true,
  max_turn_requests: true,
  refusal: true,
  cancelled: true,
} as const satisfies Record<StopReason, true>

const clip = (text: string, max: number): string =>
  text.length > max ? `${cutText(text, max - 1)}\u2026` : text

/** The parts with each text held to what a notification shows. */
export function clippedParts<P extends AttentionParts>(parts: P): P {
  return Object.fromEntries(
    Object.entries(parts).map(([key, value]) => [
      key,
      typeof value === 'string' ? clip(value, key === 'session' ? MAX_TITLE : MAX_BODY) : value,
    ]),
  ) as P
}

/** A turn's parts without its reply, which the text next to them has; null when they have none. */
export function partsWithoutReply(parts: AttentionParts): AttentionParts | null {
  if (parts.kind !== 'turn-ended' || parts.reply === undefined) return null
  const kept = { ...parts }
  delete kept.reply
  return kept
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_BODY

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** Parts as another process sent them, with the fields this version knows; null for malformed ones. */
export function parseAttentionParts(value: unknown): AttentionParts | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  switch (raw.kind) {
    case 'run':
      return {
        kind: raw.kind,
        ...(text(raw.command) ? { command: raw.command } : {}),
        ...(text(raw.command) && count(raw.moreLines) ? { moreLines: raw.moreLines } : {}),
        ...(text(raw.agentWords) ? { agentWords: raw.agentWords } : {}),
      }
    case 'edit':
    case 'delete':
    case 'move':
      return {
        kind: raw.kind,
        ...(text(raw.file) ? { file: raw.file } : {}),
        ...(text(raw.file) && count(raw.moreFiles) ? { moreFiles: raw.moreFiles } : {}),
        ...(text(raw.agentWords) ? { agentWords: raw.agentWords } : {}),
      }
    case 'use':
      return text(raw.tool) ? { kind: raw.kind, tool: raw.tool } : null
    case 'ask':
      return text(raw.question) ? { kind: raw.kind, question: raw.question } : null
    case 'permission':
      return { kind: raw.kind }
    case 'turn-ended':
      if (!text(raw.session)) return null
      return {
        kind: raw.kind,
        session: raw.session,
        ...(raw.done === true ? { done: true } : {}),
        ...(text(raw.reply) ? { reply: raw.reply } : {}),
        ...(typeof raw.reason === 'string' && Object.hasOwn(REASONS, raw.reason)
          ? { reason: raw.reason as StopReason }
          : {}),
        ...(count(raw.changedFiles) ? { changedFiles: raw.changedFiles } : {}),
        ...(count(raw.backgroundTasks) ? { backgroundTasks: raw.backgroundTasks } : {}),
      }
    default:
      return null
  }
}
