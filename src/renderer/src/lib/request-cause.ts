// What most likely made the page ask its host for something, told by what happened just before: the
// window came to the front, a turn ended, the user did something, or the page is still starting.
// The host counts the processes it starts by it.

import type { WorkCause } from '@shared/perf'
import { subscribePageVisibility } from '@renderer/lib/page-visibility'

/** Covers a read that is put off a little, and one that follows from its answer. */
const HOLDS_MS = 1_000
const START_MS = 15_000
/** The click that brings the window to the front comes right after the focus. */
const FOCUS_CLICK_MS = 300

let startEnds = 0
let last: { cause: WorkCause; at: number } | null = null

export function noteCause(cause: WorkCause): void {
  last = { cause, at: performance.now() }
}

/** Undefined when nothing happened lately, as for what a timer reads. */
export function requestCause(): WorkCause | undefined {
  const now = performance.now()
  if (last && now - last.at < HOLDS_MS) return last.cause
  return now < startEnds ? 'start' : undefined
}

/** Follows the window and the user from the page's start on. */
export function followCauses(): void {
  startEnds = performance.now() + START_MS
  const cameToFront = (): void => {
    // A window that opens gets the focus too.
    if (performance.now() >= startEnds) noteCause('focus')
  }
  const acted = (): void => {
    if (last?.cause === 'focus' && performance.now() - last.at < FOCUS_CLICK_MS) return
    noteCause('user')
  }
  // Captured, so they run before the listeners that ask the host for something.
  window.addEventListener('focus', ({ target }) => target === window && cameToFront(), true)
  window.addEventListener('pointerdown', acted, true)
  window.addEventListener(
    'keydown',
    ({ key, metaKey, ctrlKey }) => {
      // Typing alone asks for nothing.
      if (key === 'Enter' || metaKey || ctrlKey) acted()
    },
    true,
  )
  subscribePageVisibility((hidden) => {
    if (!hidden) cameToFront()
  })
}
