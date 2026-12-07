// Tracks `document.hidden` so infinite CSS animations and ticking UI timers pause while a window
// is hidden or minimized and immediately catch up when it becomes visible again.

const listeners = new Set<(hidden: boolean) => void>()
let listening = false

export function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

function handleVisibilityChange(): void {
  const hidden = isPageHidden()
  for (const listener of listeners) listener(hidden)
}

function ensureListener(): void {
  if (
    listening ||
    typeof document === 'undefined' ||
    typeof document.addEventListener !== 'function'
  ) {
    return
  }
  document.addEventListener('visibilitychange', handleVisibilityChange)
  listening = true
}

function maybeRemoveListener(): void {
  if (!listening || listeners.size > 0) return
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  listening = false
}

/** Subscribes to page visibility transitions (`document.hidden`). */
export function subscribePageVisibility(listener: (hidden: boolean) => void): () => void {
  listeners.add(listener)
  ensureListener()
  return () => {
    listeners.delete(listener)
    maybeRemoveListener()
  }
}

/**
 * Mirrors `document.hidden` onto `<html data-page-hidden="">` so global CSS can pause infinite
 * decorative animations while the window is offscreen.
 */
export function followPageVisibility(onChange?: (hidden: boolean) => void): () => void {
  const sync = (hidden: boolean): void => {
    if (typeof document !== 'undefined' && document.documentElement) {
      if (hidden) document.documentElement.dataset.pageHidden = ''
      else delete document.documentElement.dataset.pageHidden
    }
    onChange?.(hidden)
  }
  sync(isPageHidden())
  return subscribePageVisibility(sync)
}

/**
 * Mirrors the window's system focus onto `<html data-window-blurred="">`, which pauses the same
 * decorative loops: while any loop runs the compositor draws every vsync, even at a lower rate.
 */
export function setWindowBlurred(blurred: boolean): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.toggleAttribute('data-window-blurred', blurred)
  }
}
