// Formatting and source-turn lookup for quoting a selected message passage into the composer.

import type { OutlineEntry } from '@shared/agent-host'
import type { ThreadState } from '@shared/thread'

/** Normalizes line breaks, collapses excessive blank lines, and trims outer whitespace. */
export function normalizeQuoteText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Formats a selected passage as a Markdown blockquote without trailing blank lines, or returns an
 * empty string for blank input.
 */
export function formatSelectionQuoteBlock(text: string): string {
  const normalized = normalizeQuoteText(text)
  if (!normalized) return ''
  return normalized
    .split('\n')
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n')
}

/**
 * Formats a selected passage as a Markdown blockquote with a trailing blank line so the user can
 * type immediately underneath, or returns an empty string for blank input.
 */
export function formatSelectionQuote(text: string): string {
  const block = formatSelectionQuoteBlock(text)
  return block ? `${block}\n\n` : ''
}

/**
 * Computes the 1-based conversation turn number of `entryId` in a session's thread, or undefined
 * when unloaded older pages prevent knowing the exact turn index.
 */
export function turnNumberOfEntry(
  replica:
    | {
        state: Pick<ThreadState, 'order' | 'byId'> | null
        older: number | null
        gap?: { from: number; before: number } | null
      }
    | undefined,
  outline: readonly Pick<OutlineEntry, 'entryId' | 'pos'>[] | null,
  entryId: string,
): number | undefined {
  const state = replica?.state
  if (!state) return undefined
  const targetIndex = state.order.indexOf(entryId)
  if (targetIndex < 0) return undefined
  const isTurnStart = (id: string): boolean => {
    const entry = state.byId[id]
    return entry?.kind === 'user' && !entry.from && !entry.approval && !entry.kettu
  }
  let turnsInLoaded = 0
  let lastTurnStartId: string | null = null
  for (let i = 0; i <= targetIndex; i++) {
    const id = state.order[i]!
    if (isTurnStart(id)) {
      turnsInLoaded++
      lastTurnStartId = id
    }
  }
  if (replica.older === null && !replica.gap) {
    return turnsInLoaded > 0 ? turnsInLoaded : state.byId[entryId]?.kind === 'agent' ? 1 : undefined
  }
  if (!outline || outline.length === 0) return undefined
  if (lastTurnStartId) {
    const idx = outline.findIndex((item) => item.entryId === lastTurnStartId)
    if (idx >= 0) return idx + 1
    if (replica.older === null) return undefined
    const olderTurns = outline.filter((item) => item.pos < replica.older!).length
    return olderTurns + turnsInLoaded
  }
  if (replica.older === null) return undefined
  const olderTurns = outline.filter((item) => item.pos < replica.older!).length
  return olderTurns > 0 ? olderTurns : undefined
}
