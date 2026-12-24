import { create } from 'zustand'
import type { SessionFindMatch } from '@shared/agent-host'

/** What a session's find bar has found: its matches, oldest first, and the one it is at. */
export interface ShownFind {
  matches: readonly SessionFindMatch[]
  currentId: string | null
}

/** An entry that a find navigation or search reveal asked to unfold so matches are visible. */
export interface FindReveal {
  entryId: string
  nonce: number
  /** Folded words of the active query, empty when revealing without find marks. */
  words: readonly string[]
}

interface FindStore {
  /** By session, while its find bar is open and has matches; the outline marks them. */
  shown: Record<string, ShownFind>
  /** A match the outline asked the find bar to go to; `nonce` tells a repeated ask apart. */
  asked: Record<string, { entryId: string; nonce: number }>
  /** By session, the entry whose collapsed card, run group, or clamp should expand for search. */
  revealed: Record<string, FindReveal>
}

export const useFindStore = create<FindStore>()(() => ({ shown: {}, asked: {}, revealed: {} }))

export function showFind(sessionId: string, find: ShownFind | null): void {
  useFindStore.setState((s) => {
    if (find) return { shown: { ...s.shown, [sessionId]: find } }
    if (!(sessionId in s.shown)) return s
    const shown = { ...s.shown }
    delete shown[sessionId]
    return { shown }
  })
}

let nonce = 0

/** Asks the session's find bar to go to one of its matches. */
export function askFindMatch(sessionId: string, entryId: string): void {
  useFindStore.setState((s) => ({
    asked: { ...s.asked, [sessionId]: { entryId, nonce: ++nonce } },
  }))
}

/** Asks collapsed cards, groups, and clamps owning `entryId` to expand so matches are visible. */
export function revealFindEntry(
  sessionId: string,
  entryId: string,
  words: readonly string[] = [],
): number {
  const next = ++nonce
  useFindStore.setState((s) => ({
    revealed: { ...s.revealed, [sessionId]: { entryId, nonce: next, words } },
  }))
  return next
}

/** Clears any active reveal target for `sessionId` when its find bar closes. */
export function clearFindReveal(sessionId: string): void {
  useFindStore.setState((s) => {
    if (!(sessionId in s.revealed)) return s
    const revealed = { ...s.revealed }
    delete revealed[sessionId]
    return { revealed }
  })
}

/** Subscribes to the reveal nonce for one entry, returning 0 unless this entry is targeted. */
export function useFindRevealNonce(sessionId: string, entryId: string): number {
  return useFindStore((s) => {
    const reveal = s.revealed[sessionId]
    return reveal?.entryId === entryId ? reveal.nonce : 0
  })
}

/** Subscribes to the active reveal payload for one entry, or null unless this entry is targeted. */
export function useFindReveal(sessionId: string, entryId: string): FindReveal | null {
  return useFindStore((s) => {
    const reveal = s.revealed[sessionId]
    return reveal?.entryId === entryId ? reveal : null
  })
}

/** Subscribes to the reveal nonce when any entry inside `entryIds` is targeted by search. */
export function useFindRevealGroupNonce(sessionId: string, entryIds: readonly string[]): number {
  return useFindStore((s) => {
    const reveal = s.revealed[sessionId]
    return reveal && entryIds.includes(reveal.entryId) ? reveal.nonce : 0
  })
}

/** The entry a search went to in the session, while `enabled`; null when there is none. */
export function useFindRevealedId(sessionId: string, enabled: boolean): string | null {
  return useFindStore((s) => (enabled ? (s.revealed[sessionId]?.entryId ?? null) : null))
}

/** What the session's open find bar has found, while `enabled`; null when there is nothing. */
export function useFindMatches(
  sessionId: string,
  enabled: boolean,
): readonly SessionFindMatch[] | null {
  return useFindStore((s) => (enabled ? (s.shown[sessionId]?.matches ?? null) : null))
}
