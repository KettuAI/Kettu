// While something runs, every CSS animation without an end steps on the beat (lib/beat.ts), a
// theme's as well as the app's own: each that ran by itself would have the window drawn on frames of
// its own. A held animation has a playback rate of 0 and is moved on by hand, which leaves
// `animation-play-state` to the style sheets. With nothing running, all go at the display's rate.

import { BEAT_MS, clearBeat, isBeatHeld, setBeatInterval, subscribeBeatHeld } from './beat'
import { isPageHidden, subscribePageVisibility } from './page-visibility'

/** How often loops that all rest are looked at again, since resuming one fires no event. */
const RESTING_MS = 240

const loops = new Set<CSSAnimation>()
let lookDue = false
let timer: number | null = null
let period = 0
let lastTick = 0
let hiddenChannel: MessageChannel | null = null
let hiddenTaskQueued = false

function isEndless(animation: Animation): animation is CSSAnimation {
  return (
    animation instanceof CSSAnimation &&
    animation.effect?.getComputedTiming().iterations === Infinity
  )
}

function collectNew(): CSSAnimation[] {
  const found: CSSAnimation[] = []
  for (const animation of document.getAnimations()) {
    if (!loops.has(animation as CSSAnimation) && isEndless(animation)) found.push(animation)
  }
  return found
}

/**
 * Holds every loop of the page not held yet. `getAnimations()` goes through all animations of the
 * document, also when asked for those of one element. Asked for each that started, it froze the
 * window for seconds on a long paragraph, so visible-window starts coalesce onto the shared beat.
 */
function holdNew(): void {
  // All are read before any is written, so the styles are worked out once.
  const found = collectNew()
  for (const loop of found) {
    loop.playbackRate = 0
    loops.add(loop)
  }
  if (found.length > 0) sync()
}

function setPeriod(next: number): void {
  if (period === next) return
  clearBeat(timer)
  period = next
  timer = next > 0 ? setBeatInterval(tick, next) : null
  lastTick = performance.now()
}

function tick(): void {
  const now = performance.now()
  const passed = Math.min(now - lastTick, RESTING_MS)
  lastTick = now
  const running: CSSAnimation[] = []
  // Collect new loops and play states before changing playback rates so styles work out once.
  let found: CSSAnimation[] = []
  if (lookDue) {
    lookDue = false
    found = collectNew()
  }
  for (const loop of loops) {
    const state = loop.playState
    if (state === 'idle') loops.delete(loop)
    else if (state === 'running') running.push(loop)
  }
  for (const loop of found) {
    loop.playbackRate = 0
    loops.add(loop)
  }
  for (const loop of running) loop.currentTime = Number(loop.currentTime ?? 0) + passed
  sync(running.length > 0 || found.length > 0)
}

function sync(moving = true): void {
  if ((loops.size === 0 && !lookDue) || isPageHidden()) setPeriod(0)
  else setPeriod(moving || lookDue ? BEAT_MS : RESTING_MS)
}

function drainPending(): void {
  hiddenTaskQueued = false
  if (!lookDue) return
  lookDue = false
  if (isBeatHeld()) {
    holdNew()
    if (loops.size === 0) sync(false)
  }
}

function scheduleHiddenDrain(): void {
  if (hiddenTaskQueued) return
  hiddenTaskQueued = true
  if (typeof MessageChannel === 'function') {
    if (!hiddenChannel) {
      hiddenChannel = new MessageChannel()
      hiddenChannel.port1.onmessage = drainPending
    }
    hiddenChannel.port2.postMessage(null)
    return
  }
  setTimeout(drainPending, 0)
}

function onStart(): void {
  if (lookDue) return
  // Coalesce onto the shared beat so one-shot animations never force style recalc on start.
  lookDue = true
  if (isPageHidden()) {
    // Host-hidden windows can still start CSS animations while JS beats are paused; coalesce into
    // one macrotask so simultaneous native animationstart events trigger a single scan.
    scheduleHiddenDrain()
    return
  }
  if (period !== BEAT_MS) sync()
}

function follow(held: boolean): void {
  if (held) {
    document.addEventListener('animationstart', onStart, true)
    lookDue = false
    holdNew()
  } else {
    document.removeEventListener('animationstart', onStart, true)
    lookDue = false
    hiddenTaskQueued = false
    if (hiddenChannel) {
      hiddenChannel.port1.close()
      hiddenChannel.port2.close()
      hiddenChannel = null
    }
    const left = [...loops].filter((loop) => loop.playState !== 'idle')
    for (const loop of left) loop.playbackRate = 1
    loops.clear()
    sync()
  }
}

/** Keeps the page's endless CSS animations to the beat for as long as something runs. */
export function followLoops(): void {
  if (typeof CSSAnimation === 'undefined' || typeof document.getAnimations !== 'function') return
  subscribeBeatHeld(follow)
  subscribePageVisibility((hidden) => {
    if (hidden) drainPending()
    sync()
  })
  if (isBeatHeld()) follow(true)
}
