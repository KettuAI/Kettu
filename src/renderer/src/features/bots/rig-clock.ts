// Single shared requestAnimationFrame clock for all visible declarative Bot avatar rigs.
// Runs zero frames (0% CPU) when no visible rigs are subscribed, or when the page is hidden,
// the window is blurred, or reduced motion is enabled.

import { prefersReducedMotion } from '@renderer/stores/settings'

export type RigTickListener = (nowSec: number, dtSec: number) => void

const listeners = new Set<RigTickListener>()
let rafId = 0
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
  if (rafId) {
    cancelAnimationFrame(rafId)
    rafId = 0
  }
  lastMs = 0
}

function step(ms: number): void {
  rafId = 0
  if (listeners.size === 0 || isPausedGlobally()) {
    lastMs = 0
    return
  }
  const dt = lastMs > 0 ? Math.min(0.05, Math.max(0, (ms - lastMs) / 1000)) : 1 / 60
  lastMs = ms
  simSec += dt
  for (const fn of listeners) {
    fn(simSec, dt)
  }
  if (listeners.size > 0 && !isPausedGlobally()) {
    rafId = requestAnimationFrame(step)
  }
}

function syncLoop(): void {
  if (listeners.size === 0 || isPausedGlobally()) {
    stopLoop()
  } else if (!rafId) {
    lastMs = 0
    rafId = requestAnimationFrame(step)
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
