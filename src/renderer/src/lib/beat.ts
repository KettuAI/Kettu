// The one clock of what moves or counts without end. Its beats lie on a fixed grid, and all that is
// due on a beat runs in one task, so the window is drawn once for all of it however much moves.
// Pauses completely while the page/window is hidden so hidden windows execute zero DOMTimer/rAF ticks.

import { flushSync } from 'react-dom'
import { isPageHidden, subscribePageVisibility } from './page-visibility'

/** About 16.7 frames a second, and a divisor of the turn dots' loops. */
export const BEAT_MS = 60
/** The pace of what has to move faster, such as text that appears: every other step is a beat. */
export const HALF_BEAT_MS = BEAT_MS / 2

/** How long to wait at `now` for the first half beat from `at` on. */
export function untilHalfBeat(now: number, at = now): number {
  return Math.ceil(at / HALF_BEAT_MS) * HALF_BEAT_MS - now
}

interface Entry {
  fn: () => void
  /** When it is wanted; it runs on the first beat from then on. */
  wanted: number
  every: number | null
}

interface PendingLoopFrame {
  fn: (now: number) => void
  cancelActive: (() => void) | null
  cancelled: boolean
}

const entries = new Map<number, Entry>()
const activeLoopFrames = new Set<PendingLoopFrame>()
let lastId = 0
let lastBeat = 0
let timer: ReturnType<typeof setTimeout> | undefined
let timerBeat = Infinity
let visibilitySubscribed = false

const beatFrom = (at: number): number => Math.max(lastBeat + 1, Math.ceil(at / BEAT_MS))

function stopTimer(): void {
  clearTimeout(timer)
  timer = undefined
  timerBeat = Infinity
}

function ensureVisibilitySubscription(): void {
  if (visibilitySubscribed) return
  visibilitySubscribed = true
  subscribePageVisibility((hidden) => {
    if (hidden) {
      stopTimer()
      for (const loop of activeLoopFrames) {
        loop.cancelActive?.()
        loop.cancelActive = null
      }
      return
    }
    // Resume cleanly on visibility restore without replaying missed beats.
    const now = performance.now()
    lastBeat = Math.floor(now / BEAT_MS)
    arm()
    for (const loop of [...activeLoopFrames]) {
      if (!loop.cancelled && loop.cancelActive === null) {
        scheduleLoopFrame(loop)
      }
    }
  })
}

function arm(): void {
  if (isPageHidden()) {
    stopTimer()
    return
  }
  let next = Infinity
  for (const { wanted } of entries.values()) next = Math.min(next, beatFrom(wanted))
  if (next === timerBeat) return
  clearTimeout(timer)
  timer = undefined
  timerBeat = next
  if (next !== Infinity) {
    timer = setTimeout(run, Math.max(0, next * BEAT_MS - performance.now()))
  }
}

function run(): void {
  timer = undefined
  if (isPageHidden()) {
    timerBeat = Infinity
    return
  }
  const now = performance.now()
  // A timer can fire a moment before the time it was set for.
  const beat = Math.max(timerBeat, Math.floor(now / BEAT_MS))
  timerBeat = Infinity
  const due = [...entries].filter(([, { wanted }]) => beatFrom(wanted) <= beat)
  lastBeat = beat
  try {
    // React would commit a clock's new time in a task of its own, often a frame later than the rest.
    flushSync(() => {
      for (const [id, entry] of due) {
        // One before it may have cancelled it.
        if (!entries.has(id)) continue
        if (entry.every === null) entries.delete(id)
        // After a pause, as on a computer that slept, the missed beats are not made up for.
        else entry.wanted = Math.max(entry.wanted + entry.every, now + entry.every - BEAT_MS)
        try {
          entry.fn()
        } catch (error) {
          queueMicrotask(() => {
            throw error
          })
        }
      }
    })
  } finally {
    arm()
  }
}

function add(fn: () => void, ms: number, every: number | null): number {
  ensureVisibilitySubscription()
  lastId += 1
  entries.set(lastId, { fn, wanted: performance.now() + ms, every })
  arm()
  return lastId
}

/** `setTimeout`, on the first beat once `ms` have passed. Cancel it with `clearBeat`. */
export function setBeatTimeout(fn: () => void, ms: number): number {
  return add(fn, ms, null)
}

/** `setInterval`, on the beat. Cancel it with `clearBeat`. */
export function setBeatInterval(fn: () => void, ms: number = BEAT_MS): number {
  return add(fn, ms, Math.max(ms, BEAT_MS))
}

export function clearBeat(id: number | null | undefined): void {
  if (id !== null && id !== undefined && entries.delete(id)) arm()
}

let holds = 0
const holdListeners = new Set<(held: boolean) => void>()

/** Whether something is running, so that every endless loop of the page keeps to the beat. */
export function isBeatHeld(): boolean {
  return holds > 0
}

/** Keeps every endless loop of the page to the beat until the returned function is called. */
export function holdBeat(): () => void {
  holds += 1
  if (holds === 1) for (const listener of holdListeners) listener(true)
  let released = false
  return () => {
    if (released) return
    released = true
    holds -= 1
    if (holds === 0) for (const listener of holdListeners) listener(false)
  }
}

export function subscribeBeatHeld(listener: (held: boolean) => void): () => void {
  holdListeners.add(listener)
  return () => holdListeners.delete(listener)
}

function scheduleLoopFrame(loop: PendingLoopFrame): void {
  if (loop.cancelled || isPageHidden()) return
  const invoke = (now: number): void => {
    if (loop.cancelled) return
    loop.cancelActive = null
    activeLoopFrames.delete(loop)
    if (isPageHidden()) {
      // Page hid between scheduling and firing: park until visible again.
      activeLoopFrames.add(loop)
      return
    }
    loop.fn(now)
  }
  if (holds > 0) {
    const id = setBeatTimeout(() => invoke(performance.now()), 0)
    loop.cancelActive = () => clearBeat(id)
    return
  }
  const id = requestAnimationFrame(invoke)
  loop.cancelActive = () => cancelAnimationFrame(id)
}

/**
 * `requestAnimationFrame` for a loop that draws without end: the next beat while something runs,
 * the display's next frame otherwise, and paused with zero wakeups while the page is hidden.
 * Returns what cancels it.
 */
export function nextLoopFrame(fn: (now: number) => void): () => void {
  ensureVisibilitySubscription()
  const loop: PendingLoopFrame = { fn, cancelActive: null, cancelled: false }
  activeLoopFrames.add(loop)
  if (!isPageHidden()) {
    scheduleLoopFrame(loop)
  }
  return () => {
    if (loop.cancelled) return
    loop.cancelled = true
    loop.cancelActive?.()
    loop.cancelActive = null
    activeLoopFrames.delete(loop)
  }
}
