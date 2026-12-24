// The one clock of what moves or counts without end. Its beats lie on a fixed grid, and all that is
// due on a beat runs in one task, so the window is drawn once for all of it however much moves.

import { flushSync } from 'react-dom'

/** About 16.7 frames a second, and a divisor of the turn dots' loops. */
export const BEAT_MS = 60

interface Entry {
  fn: () => void
  /** When it is wanted; it runs on the first beat from then on. */
  wanted: number
  every: number | null
}

const entries = new Map<number, Entry>()
let lastId = 0
let lastBeat = 0
let timer: ReturnType<typeof setTimeout> | undefined
let timerBeat = Infinity

const beatFrom = (at: number): number => Math.max(lastBeat + 1, Math.ceil(at / BEAT_MS))

function arm(): void {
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

/**
 * `requestAnimationFrame` for a loop that draws without end: the next beat while something runs,
 * the display's next frame otherwise. Returns what cancels it.
 */
export function nextLoopFrame(fn: (now: number) => void): () => void {
  if (holds > 0) {
    const id = setBeatTimeout(() => fn(performance.now()), 0)
    return () => clearBeat(id)
  }
  const id = requestAnimationFrame(fn)
  return () => cancelAnimationFrame(id)
}
