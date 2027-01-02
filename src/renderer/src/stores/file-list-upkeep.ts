// When the lists of projects' files are read again. What a view shows is read at once. Any other
// list that may be out of date is marked: it is read when something asks for it, or, one at a
// time, while the user rests and no agent works.

import { isActivelyRunning } from '@shared/agent-host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { hostOfSession, useSessionsStore } from './sessions'

/** The user rests this long after the last key, click, return to the window or end of a turn. */
const REST_AFTER_MS = 5_000
/** How old a marked list is before it is read while the user rests. */
const REST_AGE_MS = 5 * 60_000
/** How long a project that could not be listed is left alone, doubled with each more failure. */
const FIRST_RETRY_MS = 30_000
const LONGEST_RETRY_MS = 10 * 60_000

/** Projects whose files may have changed since their list was read. */
const marked = new Set<string>()
/** When each project's list was last read, however that went. */
const readAt = new Map<string, number>()
/** By project that could not be listed: how often in a row, and when it is tried again. */
const failures = new Map<string, { count: number; dueAt: number }>()
/** By project, how many views show its list now. */
const shown = new Map<string, number>()

export const isListMarked = (projectPath: string): boolean => marked.has(projectPath)

/** Marks the project's list as maybe out of date, for when something needs it. */
export function markList(projectPath: string): void {
  marked.add(projectPath)
  look()
}

/** The project's list is being read, with every change made so far. */
export function listingStarted(projectPath: string): void {
  marked.delete(projectPath)
}

export function listingEnded(projectPath: string, failed: boolean): void {
  const now = Date.now()
  readAt.set(projectPath, now)
  if (!failed) {
    failures.delete(projectPath)
    return
  }
  const count = (failures.get(projectPath)?.count ?? 0) + 1
  const pause = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** (count - 1))
  failures.set(projectPath, { count, dueAt: now + pause })
}

/** Whether the project could not be listed lately, so that only the user makes it try again. */
export function listingPaused(projectPath: string): boolean {
  return Date.now() < (failures.get(projectPath)?.dueAt ?? 0)
}

/** Lets projects that could not be listed be tried again now that the reason may be gone. */
export function endListingPauses(over: (projectPath: string) => boolean): void {
  for (const projectPath of failures.keys()) if (over(projectPath)) failures.delete(projectPath)
}

export function forgetList(projectPath: string): void {
  marked.delete(projectPath)
  readAt.delete(projectPath)
  failures.delete(projectPath)
}

export const isListShown = (projectPath: string): boolean => shown.has(projectPath)

/** Notes a view that shows the project's list, until the call it returns. */
export function noteListShown(projectPath: string): () => void {
  shown.set(projectPath, (shown.get(projectPath) ?? 0) + 1)
  return () => {
    const count = (shown.get(projectPath) ?? 1) - 1
    if (count > 0) shown.set(projectPath, count)
    else shown.delete(projectPath)
  }
}

interface RestReads {
  /** Whether a mounted view uses the project's list; the others wait until one does. */
  used: (projectPath: string) => boolean
  read: (projectPath: string) => Promise<void>
}

let reads: RestReads | null = null
/** When the user was last busy, or an agent stopped working. */
let busyAt = 0
let followsInput = false
let reading = false
/** Ends the wait for the next chance to read a marked list. */
let stopWaiting: (() => void) | null = null

/** Has the marked lists read while the user rests. */
export function readMarkedLists(given: RestReads): void {
  reads = given
}

/** The user is busy now, as on coming back to the window. */
export const noteBusy = (): void => {
  busyAt = Date.now()
}

/** Follows keys and clicks, which it does only while a marked list waits for the user to rest. */
function followInput(on: boolean): void {
  if (on === followsInput) return
  followsInput = on
  if (on) noteBusy()
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  for (const type of ['pointerdown', 'keydown'] as const) {
    if (on) window.addEventListener(type, noteBusy, { capture: true, passive: true })
    else window.removeEventListener(type, noteBusy, { capture: true })
  }
}

/** The computers on which an agent works; one that waits for the user's answer does not. */
function workingHosts(): Set<string | null> {
  const working = Object.values(useSessionsStore.getState().byId).filter(
    (summary) => summary.status !== 'awaiting_permission' && isActivelyRunning(summary),
  )
  return new Set(working.map(hostOfSession))
}

/**
 * The marked list in use that may be read first, never while an agent works on its computer. A
 * computer that left in the middle of a turn is still said to work, so it holds up no other.
 */
function nextMarked(): { projectPath: string; dueAt: number } | null {
  const working = workingHosts()
  let next: { projectPath: string; dueAt: number } | null = null
  for (const projectPath of marked) {
    if (!reads?.used(projectPath)) continue
    const dueAt = working.has(hostOfPath(projectPath))
      ? Infinity
      : (failures.get(projectPath)?.dueAt ?? (readAt.get(projectPath) ?? 0) + REST_AGE_MS)
    if (next === null || dueAt < next.dueAt) next = { projectPath, dueAt }
  }
  return next
}

const lookAfterRest = (): void => {
  noteBusy()
  look()
}

/** Reads the next marked list, or waits for whatever is in the way of that. */
function look(): void {
  stopWaiting?.()
  stopWaiting = null
  if (reading) return
  const next = nextMarked()
  followInput(next !== null)
  if (next === null) return
  if (isPageHidden()) {
    stopWaiting = subscribePageVisibility(lookAfterRest)
    return
  }
  if (next.dueAt === Infinity) {
    stopWaiting = useSessionsStore.subscribe(() => {
      if (nextMarked()?.dueAt !== Infinity) lookAfterRest()
    })
    return
  }
  const left = Math.max(next.dueAt, busyAt + REST_AFTER_MS) - Date.now()
  if (left > 0) {
    const timer = setTimeout(look, left)
    stopWaiting = () => clearTimeout(timer)
    return
  }
  reading = true
  void reads!.read(next.projectPath).finally(() => {
    reading = false
    look()
  })
}
