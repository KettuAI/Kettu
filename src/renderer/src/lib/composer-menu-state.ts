import { useLayoutEffect } from 'react'

export const COMPOSER_MENU_OPEN_ATTR = 'data-composer-menu-open'

const openCounts = new WeakMap<HTMLElement, number>()
const listeners = new Set<() => void>()

function notifyListeners(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * Increments the open composer-menu reference count on `body` and marks
 * `body[data-composer-menu-open]` so toasts step aside without a document-level `body:has(...)`
 * selector. Returns an idempotent cleanup function that decrements and clears the attribute once
 * every menu closes or unmounts.
 */
export function acquireComposerMenuOpen(body?: HTMLElement | null): () => void {
  const target = body ?? (typeof document !== 'undefined' ? document.body : null)
  if (!target) return () => {}
  const prev = openCounts.get(target) ?? 0
  const next = prev + 1
  openCounts.set(target, next)
  if (next === 1 || !target.hasAttribute(COMPOSER_MENU_OPEN_ATTR)) {
    target.setAttribute(COMPOSER_MENU_OPEN_ATTR, '')
  }
  if (prev === 0) notifyListeners()
  let released = false
  return () => {
    if (released) return
    released = true
    const remaining = (openCounts.get(target) ?? 1) - 1
    if (remaining <= 0) {
      openCounts.delete(target)
      target.removeAttribute(COMPOSER_MENU_OPEN_ATTR)
      notifyListeners()
    } else {
      openCounts.set(target, remaining)
    }
  }
}

/** Returns the active open composer-menu count for `body` (defaults to `document.body`). */
export function composerMenuOpenCount(body?: HTMLElement | null): number {
  const target = body ?? (typeof document !== 'undefined' ? document.body : null)
  return target ? (openCounts.get(target) ?? 0) : 0
}

export function isComposerMenuOpen(): boolean {
  return composerMenuOpenCount() > 0
}

export function subscribeComposerMenuOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Tracks a composer menu's open state against `body[data-composer-menu-open]`. */
export function useComposerMenuOpen(open: boolean): void {
  useLayoutEffect(() => {
    if (!open) return
    return acquireComposerMenuOpen()
  }, [open])
}
