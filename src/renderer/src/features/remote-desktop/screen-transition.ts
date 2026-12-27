// Shared-element screen expansion transition between a Remote Desktop hub card and its viewer.
// Uses the browser's View Transitions API (~380 ms ease-out curve), immediately drops the name
// after finishing so layout/input coordinates are never affected, and falls back to an instant
// swap whenever reduced motion is active or the API is unavailable.

import { flushSync } from 'react-dom'
import { remoteDesktopSessionKey } from '@renderer/stores/remote-desktop-sessions'

const TRANSITION_NAME = 'rd-screen'

let preloaded = false

/** Warms lazy chunks for both hub and viewer so View Transitions never hit a Suspense fallback. */
export function preloadRemoteDesktopViews(): void {
  if (preloaded) return
  preloaded = true
  void import('./remote-desktop-hub').catch(() => {
    preloaded = false
  })
  void import('./remote-desktop-page').catch(() => {
    preloaded = false
  })
}

function prefersReducedMotion(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return true
  if (document.documentElement.dataset.reduceMotion === 'always') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function findScreenElement(key: string): HTMLElement | null {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key
  return document.querySelector<HTMLElement>(`[data-rd-screen="${escaped}"]`)
}

function clearTransitionNames(): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-rd-screen]')) {
    if (el.style.viewTransitionName) el.style.viewTransitionName = ''
  }
}

function markScreen(key: string): boolean {
  clearTransitionNames()
  const el = findScreenElement(key)
  if (!el) return false
  el.style.viewTransitionName = TRANSITION_NAME
  return true
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<void> }
}

/**
 * Transitions the screen element for `hostId` between its hub card and viewer position.
 * Always commits `change` synchronously inside the transition callback and cleans up on finish.
 */
export function transitionRemoteDesktopScreen(hostId: string | null, change: () => void): void {
  const doc = typeof document !== 'undefined' ? (document as DocumentWithViewTransition) : null
  const key = remoteDesktopSessionKey(hostId)
  if (
    !doc ||
    typeof doc.startViewTransition !== 'function' ||
    prefersReducedMotion() ||
    doc.fullscreenElement !== null ||
    !markScreen(key)
  ) {
    clearTransitionNames()
    change()
    return
  }

  try {
    const vt = doc.startViewTransition(() => {
      flushSync(change)
      markScreen(key)
    })
    void vt.finished.catch(() => {}).finally(clearTransitionNames)
  } catch {
    clearTransitionNames()
    change()
  }
}
