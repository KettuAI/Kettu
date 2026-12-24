// Single shared clock for all visible declarative Bot avatar rigs: the display's frames, or the beat
// (lib/beat.ts) while something runs.
// Runs zero frames (0% CPU) when no visible rigs are subscribed, or when the page is hidden,
// the window is blurred, or reduced motion is enabled.

import { nextLoopFrame } from '@renderer/lib/beat'
import { prefersReducedMotion } from '@renderer/stores/settings'

export type RigTickListener = (nowSec: number, dtSec: number) => void

const listeners = new Set<RigTickListener>()
let cancelFrame: (() => void) | null = null
let lastMs = 0
let simSec = 0
let watchersInstalled = false

function isPausedGlobally(): boolean {
  if (typeof document === 'undefined') return true
  const root = document.documentElement
  return (
    document.hidden ||
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred') ||
    prefersReducedMotion()
  )
}

function stopLoop(): void {
  cancelFrame?.()
  cancelFrame = null
  lastMs = 0
}

function step(ms: number): void {
  cancelFrame = null
  if (listeners.size === 0 || isPausedGlobally()) {
    lastMs = 0
    return
  }
  const dt = lastMs > 0 ? Math.min(0.1, Math.max(0, (ms - lastMs) / 1000)) : 1 / 60
  lastMs = ms
  simSec += dt
  for (const fn of listeners) {
    fn(simSec, dt)
  }
  if (listeners.size > 0 && !isPausedGlobally()) {
    cancelFrame = nextLoopFrame(step)
  }
}

function syncLoop(): void {
  if (listeners.size === 0 || isPausedGlobally()) {
    stopLoop()
  } else if (!cancelFrame) {
    lastMs = 0
    cancelFrame = nextLoopFrame(step)
  }
}

function ensureWatchers(): void {
  if (watchersInstalled || typeof document === 'undefined' || typeof window === 'undefined') return
  watchersInstalled = true
  const mo = new MutationObserver(() => syncLoop())
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-page-hidden', 'data-window-blurred', 'data-reduce-motion'],
  })
  document.addEventListener('visibilitychange', syncLoop)
  window.matchMedia?.('(prefers-reduced-motion: reduce)')?.addEventListener?.('change', syncLoop)
}

/** Subscribes a visible `<BotRig>` to the shared clock; returns an unsubscribe cleanup callback. */
export function subscribeRigClock(listener: RigTickListener): () => void {
  ensureWatchers()
  listeners.add(listener)
  syncLoop()
  return () => {
    listeners.delete(listener)
    syncLoop()
  }
}

/** Returns whether global motion is currently paused (reduced motion / hidden / blurred). */
export function isRigMotionPaused(): boolean {
  return isPausedGlobally()
}

/** Current shared simulation timestamp in seconds (matches `nowSec` passed to listeners). */
export function getRigClockSec(): number {
  return simSec
}
