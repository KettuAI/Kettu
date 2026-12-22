import { liveContents } from './live-contents'

/**
 * Short settle window after a blur event before reporting the window blurred to the renderer.
 * Absorbs transient focus handoffs between a BrowserWindow and its attached child WebContentsViews.
 */
export const WINDOW_BLUR_SETTLE_MS = 50

/** Minimal WebContents shape checked for focus state so main focus logic stays unit-testable. */
export interface FocusableWebContents {
  isDestroyed(): boolean
  isFocused?(): boolean
}

/** Minimal child View shape (e.g. Electron WebContentsView) inspected under `contentView.children`. */
export interface FocusableView {
  webContents?: FocusableWebContents | null
  children?: readonly FocusableView[]
}

/** Minimal BrowserWindow shape tracked for OS window focus state. */
export interface FocusableWindow {
  isDestroyed(): boolean
  isFocused(): boolean
  isMinimized?(): boolean
  webContents?: FocusableWebContents | null
  contentView?: FocusableView | null
}

export interface WindowFocusDeps<W extends FocusableWindow> {
  /** Returns all live primary app windows. */
  getWindows(): readonly W[]
  /** Sends the resolved OS window focus state to the window's renderer. */
  sendFocus(window: W, focused: boolean): void
  /** Delay in ms before emitting blur after a blur event. */
  blurSettleMs?: number
}

function isWebContentsFocused(contents: FocusableWebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed()) return false
  return typeof contents.isFocused === 'function' && contents.isFocused()
}

function hasFocusedChildView(
  view: FocusableView | null | undefined,
  visited = new Set<FocusableView>(),
): boolean {
  if (!view || visited.has(view)) return false
  visited.add(view)
  if (isWebContentsFocused(view.webContents)) return true
  if (!view.children || view.children.length === 0) return false
  for (const child of view.children) {
    if (hasFocusedChildView(child, visited)) return true
  }
  return false
}

/**
 * Returns whether the OS window itself, its main WebContents, or any attached child WebContentsView
 * currently holds focus.
 */
export function isWindowFocusActive(window: FocusableWindow): boolean {
  if (window.isDestroyed()) return false
  if (typeof window.isMinimized === 'function' && window.isMinimized()) return false
  if (window.isFocused()) return true
  if (isWebContentsFocused(liveContents(window))) return true
  return hasFocusedChildView(window.contentView)
}

/**
 * Tracks OS-level focus for primary BrowserWindows, including attached native WebContentsViews
 * (built-in browser tabs, overlays, and docked DevTools), and pushes deduplicated `window:focus`
 * updates to each window's renderer.
 */
export class WindowFocusTracker<W extends FocusableWindow> {
  private readonly registered = new WeakSet<W>()
  private readonly lastSent = new WeakMap<W, boolean>()
  private readonly blurTimers = new Map<W, ReturnType<typeof setTimeout>>()

  constructor(private readonly deps: WindowFocusDeps<W>) {}

  registerWindow(window: W): void {
    this.registered.add(window)
  }

  onWindowLoaded(window: W): void {
    if (!this.isTracked(window)) return
    this.clearBlurTimer(window)
    this.emit(window, isWindowFocusActive(window), true)
  }

  onWindowFocus(window: W): void {
    if (!this.isTracked(window)) return
    this.clearBlurTimer(window)
    this.emit(window, true)
  }

  onWebContentsFocus(window: W): void {
    if (!this.isTracked(window)) return
    this.clearBlurTimer(window)
    this.emit(window, true)
  }

  onWindowShow(window: W): void {
    if (!this.isTracked(window)) return
    if (isWindowFocusActive(window)) {
      this.clearBlurTimer(window)
      this.emit(window, true)
    }
  }

  onWindowRestore(window: W): void {
    if (!this.isTracked(window)) return
    if (isWindowFocusActive(window)) {
      this.clearBlurTimer(window)
      this.emit(window, true)
    }
  }

  onWindowBlur(window: W): void {
    if (!this.isTracked(window)) return
    this.scheduleBlurCheck(window)
  }

  onChildViewFocus(window: W): void {
    if (!this.isTracked(window)) return
    this.clearBlurTimer(window)
    this.emit(window, true)
  }

  onChildViewBlur(window: W): void {
    if (!this.isTracked(window)) return
    this.scheduleBlurCheck(window)
  }

  onAppBecomeActive(): void {
    for (const window of this.deps.getWindows()) {
      if (!this.isTracked(window)) continue
      if (isWindowFocusActive(window)) {
        this.clearBlurTimer(window)
        this.emit(window, true)
      }
    }
  }

  onAppResignActive(): void {
    for (const window of this.deps.getWindows()) {
      if (!this.isTracked(window)) continue
      this.scheduleBlurCheck(window)
    }
  }

  onWindowClosed(window: W): void {
    this.clearBlurTimer(window)
    this.lastSent.delete(window)
  }

  dispose(): void {
    for (const timer of this.blurTimers.values()) clearTimeout(timer)
    this.blurTimers.clear()
  }

  private isTracked(window: W): boolean {
    return !window.isDestroyed() && this.registered.has(window)
  }

  private scheduleBlurCheck(window: W): void {
    const settleMs = this.deps.blurSettleMs ?? WINDOW_BLUR_SETTLE_MS
    if (settleMs <= 0) {
      this.clearBlurTimer(window)
      if (!this.isTracked(window)) return
      this.emit(window, isWindowFocusActive(window))
      return
    }
    this.clearBlurTimer(window)
    const timer = setTimeout(() => {
      this.blurTimers.delete(window)
      if (!this.isTracked(window)) return
      this.emit(window, isWindowFocusActive(window))
    }, settleMs)
    timer.unref?.()
    this.blurTimers.set(window, timer)
  }

  private clearBlurTimer(window: W): void {
    const timer = this.blurTimers.get(window)
    if (timer === undefined) return
    clearTimeout(timer)
    this.blurTimers.delete(window)
  }

  private emit(window: W, focused: boolean, force = false): void {
    if (window.isDestroyed()) return
    if (!force && this.lastSent.get(window) === focused) return
    this.lastSent.set(window, focused)
    this.deps.sendFocus(window, focused)
  }
}

export interface WindowChildFocusHooks {
  onChildFocus(window: FocusableWindow): void
  onChildBlur(window: FocusableWindow): void
}

let childFocusHooks: WindowChildFocusHooks | null = null

/** Registers the active main-window focus tracker for child WebContentsView notifications. */
export function setWindowChildFocusHooks(hooks: WindowChildFocusHooks | null): void {
  childFocusHooks = hooks
}

/** Notifies the main focus tracker that an attached child WebContentsView received focus. */
export function notifyWindowChildFocus(window: FocusableWindow | null | undefined): void {
  if (!window) return
  childFocusHooks?.onChildFocus(window)
}

/** Notifies the main focus tracker that an attached child WebContentsView lost focus. */
export function notifyWindowChildBlur(window: FocusableWindow | null | undefined): void {
  if (!window) return
  childFocusHooks?.onChildBlur(window)
}
