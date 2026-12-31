// Tracks `document.hidden` and main-process window-hidden commands so infinite CSS animations,
// rAF loops, and ticking UI timers pause while a window is hidden or minimized (including macOS
// hide/hideOnClose where Chromium may leave `document.hidden` false) and catch up when shown again.

const listeners = new Set<(hidden: boolean) => void>()
let listening = false
let hostWindowHidden = false
let lastNotifiedHidden: boolean | null = null

export function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true
}

export function isPageHidden(): boolean {
  return isDocumentHidden() || hostWindowHidden
}

function notifyVisibility(): void {
  const hidden = isPageHidden()
  if (lastNotifiedHidden === hidden) return
  lastNotifiedHidden = hidden
  for (const listener of listeners) listener(hidden)
}

function handleVisibilityChange(): void {
  notifyVisibility()
}

/**
 * Mirrors main-process surface hide/show (`window-hidden` / `window-shown`) into page visibility
 * so renderers pause rAF/timer loops even when macOS leaves `document.hidden` false.
 */
export function setHostWindowHidden(hidden: boolean): void {
  if (hostWindowHidden === hidden) return
  hostWindowHidden = hidden
  notifyVisibility()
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

/** Subscribes to page visibility transitions (`document.hidden` or host window hidden). */
export function subscribePageVisibility(listener: (hidden: boolean) => void): () => void {
  listeners.add(listener)
  lastNotifiedHidden = isPageHidden()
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

const blurListeners = new Set<(blurred: boolean) => void>()
let windowUnfocused = false
let backgroundMotion = false

/** Whether another app has the focus, whatever the animations do then. */
export function isWindowUnfocused(): boolean {
  return windowUnfocused
}

/** Whether animations rest because another app has the focus: never with `backgroundMotion` on. */
export function isWindowBlurred(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.documentElement?.hasAttribute('data-window-blurred') === true
  )
}

/** Subscribes to changes of the window's focus and of whether its animations rest without it. */
export function subscribeWindowBlurred(listener: (blurred: boolean) => void): () => void {
  blurListeners.add(listener)
  return () => {
    blurListeners.delete(listener)
  }
}

/**
 * Mirrors the window's system focus onto `<html data-window-blurred="">`, which pauses the same
 * decorative loops but the small marks of a running task: while any CSS loop runs the compositor
 * draws every vsync, even at a lower rate. With `backgroundMotion` on the attribute stays off.
 * `data-window-unfocused` tells the focus alone, for what is drawn gray in a window at the back.
 */
export function setWindowBlurred(blurred: boolean): void {
  syncWindowBlurred(blurred, backgroundMotion)
}

/** Follows the setting that keeps animations playing in a visible window without the focus. */
export function setBackgroundMotion(on: boolean): void {
  syncWindowBlurred(windowUnfocused, on)
}

function syncWindowBlurred(unfocused: boolean, keepMotion: boolean): void {
  if (typeof document === 'undefined' || !document.documentElement) return
  const paused = unfocused && !keepMotion
  const wasPaused = windowUnfocused && !backgroundMotion
  const changed = unfocused !== windowUnfocused || paused !== wasPaused
  windowUnfocused = unfocused
  backgroundMotion = keepMotion
  if (!changed) return
  document.documentElement.toggleAttribute('data-window-blurred', paused)
  document.documentElement.toggleAttribute('data-window-unfocused', unfocused)
  for (const listener of blurListeners) listener(paused)
}

function isEmbeddedFrameFocused(): boolean {
  if (typeof document === 'undefined') return false
  const tag = document.activeElement?.tagName
  return tag === 'IFRAME' || tag === 'WEBVIEW'
}

function hasDocumentFocus(): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof document.hasFocus === 'function' &&
    document.hasFocus()
  )
}

/**
 * Tracks OS-level window focus onto `<html data-window-blurred="">`:
 * - Desktop: uses main-process BrowserWindow focus (covering attached WebContentsViews) and
 *   self-heals stale blurred state whenever the top-level document holds focus.
 * - Web: uses window focus/blur with iframe focus detection so clicking an embedded artifact or
 *   GenUI iframe does not pause in-window animations.
 */
export function followWindowFocus(
  subscribeDesktopFocus?: (listener: (focused: boolean) => void) => () => void,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  if (typeof subscribeDesktopFocus === 'function') {
    const unsubDesktop = subscribeDesktopFocus((focused) => {
      if (!focused && hasDocumentFocus()) {
        setWindowBlurred(false)
        return
      }
      setWindowBlurred(!focused)
    })
    const clearIfVisible = (): void => {
      if (!isPageHidden()) setWindowBlurred(false)
    }
    const onFocusIn = (): void => {
      if (!isPageHidden() && hasDocumentFocus()) setWindowBlurred(false)
    }
    const unsubVisibility = subscribePageVisibility((hidden) => {
      if (!hidden && hasDocumentFocus()) setWindowBlurred(false)
    })
    window.addEventListener('focus', clearIfVisible)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      unsubDesktop()
      unsubVisibility()
      window.removeEventListener('focus', clearIfVisible)
      document.removeEventListener('focusin', onFocusIn)
    }
  }

  let blurTimer: ReturnType<typeof setTimeout> | null = null
  const clearBlurTimer = (): void => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer)
      blurTimer = null
    }
  }
  const onFocus = (): void => {
    clearBlurTimer()
    if (!isPageHidden()) setWindowBlurred(false)
  }
  const onBlur = (): void => {
    clearBlurTimer()
    blurTimer = setTimeout(() => {
      blurTimer = null
      if (!isPageHidden() && (hasDocumentFocus() || isEmbeddedFrameFocused())) {
        setWindowBlurred(false)
        return
      }
      setWindowBlurred(true)
    }, 0)
  }
  const unsubVisibility = subscribePageVisibility((hidden) => {
    clearBlurTimer()
    if (hidden) setWindowBlurred(true)
    if (!hidden && (hasDocumentFocus() || isEmbeddedFrameFocused())) {
      setWindowBlurred(false)
    }
  })

  setWindowBlurred(isPageHidden() || (!hasDocumentFocus() && !isEmbeddedFrameFocused()))
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)
  document.addEventListener('focusin', onFocus)
  return () => {
    clearBlurTimer()
    unsubVisibility()
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('focusin', onFocus)
  }
}
