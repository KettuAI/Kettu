// While something runs, every CSS animation without an end steps on the beat (lib/beat.ts), a
// theme's as well as the app's own: each that ran by itself would have the window drawn on frames of
// its own. A held animation has a playback rate of 0 and is moved on by hand, which leaves
// `animation-play-state` to the style sheets. With nothing running, all go at the display's rate.

import { BEAT_MS, clearBeat, isBeatHeld, setBeatInterval, subscribeBeatHeld } from './beat'
import { isPageHidden, subscribePageVisibility } from './page-visibility'

/** How often loops that all rest are looked at again, since resuming one fires no event. */
const RESTING_MS = 240

const loops = new Set<CSSAnimation>()
let timer: number | null = null
let period = 0
let lastTick = 0

function isEndless(animation: Animation): animation is CSSAnimation {
  return (
    animation instanceof CSSAnimation &&
    animation.effect?.getComputedTiming().iterations === Infinity
  )
}

function hold(animation: Animation): void {
  if (loops.has(animation as CSSAnimation) || !isEndless(animation)) return
  animation.playbackRate = 0
  loops.add(animation)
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
  // All are read before any is written, so the styles are worked out once.
  for (const loop of loops) {
    const state = loop.playState
    if (state === 'idle') loops.delete(loop)
    else if (state === 'running') running.push(loop)
  }
  for (const loop of running) loop.currentTime = Number(loop.currentTime ?? 0) + passed
  sync(running.length > 0)
}

function sync(moving = true): void {
  if (loops.size === 0 || isPageHidden()) setPeriod(0)
  else setPeriod(moving ? BEAT_MS : RESTING_MS)
}

function onStart(event: AnimationEvent): void {
  if (!(event.target instanceof Element)) return
  const before = loops.size
  for (const animation of event.target.getAnimations({
    subtree: event.pseudoElement !== '',
  })) {
    hold(animation)
  }
  if (loops.size > before) sync()
}

function follow(held: boolean): void {
  if (held) {
    document.addEventListener('animationstart', onStart, true)
    document.getAnimations().forEach(hold)
  } else {
    document.removeEventListener('animationstart', onStart, true)
    for (const loop of loops) {
      if (loop.playState !== 'idle') loop.playbackRate = 1
    }
    loops.clear()
  }
  sync()
}

/** Keeps the page's endless CSS animations to the beat for as long as something runs. */
export function followLoops(): void {
  if (typeof CSSAnimation === 'undefined' || typeof document.getAnimations !== 'function') return
  subscribeBeatHeld(follow)
  subscribePageVisibility(() => sync())
  if (isBeatHeld()) follow(true)
}
