// Bounded reads of a session's turns from a database: the end of the conversation is kept.

import { MAX_IMPORT_REPLICA_TURNS } from '@shared/session-import'
import { sanitizePreviewText } from './bounded-io'
import type { DiskPreviewData, DiskReplicaTurn } from './reader-types'

/** The newest turns of `newestFirst` in conversation order, the first one marked when more exist. */
export function takeNewestTurns<T>(
  newestFirst: Iterable<T>,
  toTurn: (row: T) => DiskReplicaTurn | null,
): DiskReplicaTurn[] {
  const turns: DiskReplicaTurn[] = []
  for (const row of newestFirst) {
    const turn = toTurn(row)
    if (!turn) continue
    if (turns.length === MAX_IMPORT_REPLICA_TURNS) {
      turns[turns.length - 1]!.olderOmitted = true
      break
    }
    turns.push(turn)
  }
  return turns.reverse()
}

/** The text of the first prompt among `oldestFirst`, for a preview whose turns start later. */
export function firstPromptText<T>(
  oldestFirst: Iterable<T>,
  toTurn: (row: T) => DiskReplicaTurn | null,
): string | null {
  for (const row of oldestFirst) {
    const turn = toTurn(row)
    if (turn?.role === 'user') return turn.text
  }
  return null
}

export interface NewestTurns {
  turns: DiskReplicaTurn[]
  /** The session's first prompt, read only when `turns` leave older ones out. */
  firstPrompt: string | null
}

/** Corrects what a preview built from the newest turns alone says about the whole session. */
export function withOlderTurns(
  preview: DiskPreviewData,
  { turns, firstPrompt }: NewestTurns,
  messageCount: number | null | undefined,
): DiskPreviewData {
  if (!turns[0]?.olderOmitted) return preview
  return {
    ...preview,
    firstPrompt: sanitizePreviewText(firstPrompt) ?? preview.firstPrompt,
    turnCount: null,
    messageCount: messageCount ?? null,
  }
}
