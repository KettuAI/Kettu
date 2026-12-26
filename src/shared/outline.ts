// The text the message outline shows for a user message, the same in the host and the renderer.

import { splitSessionMentionsPrompt } from './bot-session-mentions'
import { stripLegacyBotContextFromContent, type UserContent } from './thread'
import { cutText } from './whole-text'

/** How much of a message's text the outline reads: enough for its summary. */
export const OUTLINE_TEXT = 500
const LINE_CHARS = 120

/** A message's text parts, or the names of what it attached when it has none; cut short. */
export function outlineText(content: readonly UserContent[]): string {
  const cleaned = stripLegacyBotContextFromContent(content) ?? content
  const rawText = cleaned.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  const text = splitSessionMentionsPrompt(rawText)?.text ?? rawText
  if (text) return cutText(text, OUTLINE_TEXT)
  return cleaned
    .flatMap((part) => {
      if (part.type !== 'ref') return []
      const { ref } = part
      if (ref.kind === 'attachment') return [ref.attachment.name]
      return ref.kind === 'link' ? [ref.name] : []
    })
    .join(', ')
}

/** The first line with text, as a row shows it before the message has a title. */
export function firstLine(text: string): string {
  const line = text.split('\n').find((part) => part.trim() !== '') ?? ''
  return Array.from(line.trim()).slice(0, LINE_CHARS).join('')
}

export interface OutlineTotalTurnsInput {
  /** Full outline entries returned by `sessions.outline`, or null while unavailable/unloaded. */
  listed: readonly { entryId: string; pos: number; steered?: boolean }[] | null
  /** User message entry IDs currently loaded in the thread replica. */
  loadedUserIds: readonly string[]
  /** Loaded user message entry IDs steered into a running turn (do not open a new turn). */
  loadedSteeredIds?: ReadonlySet<string> | readonly string[]
  /** Whether the thread replica state (`order`) has hydrated. */
  hasState: boolean
  /** Earliest loaded position boundary when older history remains unloaded, or null if at start. */
  older: number | null
  /** Unloaded middle history range when jumped ahead of a gap, or null when contiguous. */
  gap: { from: number; before: number } | null
}

/**
 * Resolves the total turn count across the whole session, including unloaded earlier pages and
 * middle history gaps, excluding mid-turn steered messages that do not open a new turn. Returns
 * null instead of a too-small loaded-only count when unloaded history exists and the host's full
 * outline is not available yet.
 */
export function resolveOutlineTotalTurns({
  listed,
  loadedUserIds,
  loadedSteeredIds,
  hasState,
  older,
  gap,
}: OutlineTotalTurnsInput): number | null {
  const steeredSet = loadedSteeredIds instanceof Set ? loadedSteeredIds : new Set(loadedSteeredIds)
  if (listed === null) {
    if (!hasState || older !== null || gap !== null) return null
    let count = 0
    for (const id of loadedUserIds) {
      if (!steeredSet.has(id)) count++
    }
    return count
  }
  const loadedSet = new Set(loadedUserIds)
  const listedIds = new Set<string>()
  let count = 0
  for (const entry of listed) {
    listedIds.add(entry.entryId)
    const inLoadedRange =
      hasState &&
      (older === null || entry.pos >= older) &&
      !(gap !== null && entry.pos >= gap.from && entry.pos < gap.before)
    if (inLoadedRange && !loadedSet.has(entry.entryId)) continue
    if (entry.steered === true || steeredSet.has(entry.entryId)) continue
    count++
  }
  for (const id of loadedUserIds) {
    if (!listedIds.has(id) && !steeredSet.has(id)) count++
  }
  return count
}
