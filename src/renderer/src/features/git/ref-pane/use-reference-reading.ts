// Where the reader is in an issue's or pull request's tab, kept in a table outside the tab, so it
// outlives a switch of layout, of view or of session, the side panel folding away and the board
// showing in its place: the tab's pane drawn again shows what it showed.

import { createContext, useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import {
  ReadingMemory,
  type Picked,
  type ReadingAnchor,
  type ReadingState,
} from '@shared/reference-reading'
import { threadKeyOf } from '@renderer/stores/reference-threads'

export type {
  AnchorLine,
  PendingJump,
  Picked,
  ReadingAnchor,
  ReadingState,
} from '@shared/reference-reading'
export { threadExpanded } from '@shared/reference-reading'

// Readings kept for tabs not shown now; one shown is kept whatever the count.
const KEPT_READINGS = 24
const memory = new ReadingMemory(KEPT_READINGS)
// Jumps are told apart across every tab, so one asked for in a reading never lands in another.
let jumps = 0

function keyOf(panel: string, url: string): string {
  return `${panel}\u0000${threadKeyOf(null, url)}`
}

/** Forgets the reading of the tab at `panel` showing `url`, as it closes. */
export function forgetReferenceReading(panel: string, url: string): void {
  memory.drop(keyOf(panel, url))
}

export interface ReferenceReading {
  state: ReadingState
  /** What the reader looked at last, kept as they scroll; never state, so scrolling renders nothing. */
  anchor: { current: ReadingAnchor | null }
  /** How far down a view other than the files was scrolled when last seen. */
  scrollOf: (view: string) => number
  /** Notes how far down a view is scrolled, as the reader scrolls it. */
  keepScroll: (view: string, top: number) => void
  setView: (view: string) => void
  toggle: (path: string) => void
  open: (paths: ReadonlySet<string>) => void
  fold: (paths: readonly string[]) => void
  pick: (picked: Picked, inSplit: boolean) => void
  setElsewhereOpen: (open: boolean) => void
  expand: (id: string, open: boolean) => void
  /** Shows the files and goes to the thread at `path`. */
  jump: (path: string, threadId: string | null) => void
  /** The views found where the jump goes: the file it opens and chooses. */
  show: (seq: number, to: Picked) => void
  /** The jump landed, was given up, or (missed) found nothing. */
  end: (seq: number, missed?: { threadId: string; path: string } | null) => void
  dismissMissed: () => void
  openSingle: (path: string) => void
  listShown: () => void
}

/**
 * The reading state of the tab at `panel` showing the issue or pull request at `url` through
 * `hostId`'s `account`. Another host or account starts it over; an account unknown for a moment
 * keeps it.
 */
export function useReferenceReading(
  panel: string,
  hostId: string | null,
  url: string,
  account: string | null,
): ReferenceReading {
  const key = keyOf(panel, url)
  const subscribe = useCallback((listener: () => void) => memory.subscribe(key, listener), [key])
  const entry = useSyncExternalStore(subscribe, () => memory.read(key, hostId, account))
  // What other tabs read on this host through another account answers for someone else now.
  useEffect(() => {
    if (account === null) return
    memory.forget(
      (_, kept) => kept.hostId === hostId && kept.account !== null && kept.account !== account,
    )
  }, [hostId, account])
  const actions = useMemo(
    () => ({
      setView: (view: string) => memory.dispatch(key, { type: 'view', view }),
      toggle: (path: string) => memory.dispatch(key, { type: 'toggle', path }),
      open: (paths: ReadonlySet<string>) => memory.dispatch(key, { type: 'open', paths }),
      fold: (paths: readonly string[]) => memory.dispatch(key, { type: 'fold', paths }),
      pick: (picked: Picked, inSplit: boolean) =>
        memory.dispatch(key, { type: 'pick', picked, inSplit }),
      setElsewhereOpen: (open: boolean) => memory.dispatch(key, { type: 'elsewhere', open }),
      expand: (id: string, open: boolean) => memory.dispatch(key, { type: 'expand', id, open }),
      jump: (path: string, threadId: string | null) =>
        memory.dispatch(key, { type: 'jump', path, threadId, seq: ++jumps, view: 'files' }),
      show: (seq: number, to: Picked) => memory.dispatch(key, { type: 'show', seq, to }),
      end: (seq: number, missed: { threadId: string; path: string } | null = null) =>
        memory.dispatch(key, { type: 'end', seq, missed }),
      dismissMissed: () => memory.dispatch(key, { type: 'dismiss' }),
      openSingle: (path: string) => memory.dispatch(key, { type: 'single', path }),
      listShown: () => memory.dispatch(key, { type: 'listShown' }),
    }),
    [key],
  )
  const kept = entry.scroll
  const scrolls = useMemo(
    () => ({
      scrollOf: (view: string) => kept.get(view) ?? 0,
      keepScroll: (view: string, top: number) => void kept.set(view, top),
    }),
    [kept],
  )
  return { state: entry.state, anchor: entry.anchor, ...scrolls, ...actions }
}

/** How the threads of a view fold, kept by the tab so they stay as the reader left them. */
export interface ThreadFold {
  expanded: (thread: { id: string; resolved: boolean }) => boolean
  setExpanded: (id: string, open: boolean) => void
}

export const ThreadFoldContext = createContext<ThreadFold | null>(null)
