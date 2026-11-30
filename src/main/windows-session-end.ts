// Keeps a lightweight hidden BaseWindow alive on Windows when all visible windows close into the
// tray, so Electron can still receive WM_QUERYENDSESSION / WM_ENDSESSION during OS shutdown or
// logout, and binds matching session-end listeners onto real app windows.

import { app, BaseWindow } from 'electron'

// Win32 WM_ENDSESSION message id; wParam == 0 indicates a previously queried shutdown was cancelled.
export const WM_ENDSESSION = 0x0016

export interface SessionEndEventLike {
  reasons?: readonly string[]
}

export interface SessionEndWindow {
  on(
    event: 'query-session-end' | 'session-end',
    listener: (event?: SessionEndEventLike) => void,
  ): unknown
  once(event: 'session-end', listener: (event?: SessionEndEventLike) => void): unknown
  once(event: 'closed', listener: () => void): unknown
  hookWindowMessage?(message: number, callback: (wParam: Buffer, lParam: Buffer) => void): void
  isDestroyed(): boolean
  destroy(): void
}

export interface WindowsSessionEndHandlers {
  onQuerySessionEnd?: (reasons?: readonly string[]) => void
  onSessionEnd: (reasons?: readonly string[]) => void
  onSessionEndCancelled?: () => void
}

export interface WindowsSessionEndWatcherOptions extends WindowsSessionEndHandlers {
  platform?: NodeJS.Platform
  createWindow?: () => SessionEndWindow
}

/** Whether a raw Win32 WPARAM buffer represents 0 (`FALSE`), independent of pointer width. */
export function isZeroWinParam(wParam: Uint8Array): boolean {
  return wParam.length > 0 && wParam.every((byte) => byte === 0)
}

/** Attaches Windows session-end lifecycle listeners and cancellation recovery onto a window. */
export function attachWindowsSessionEndListeners(
  win: Pick<SessionEndWindow, 'on' | 'once' | 'hookWindowMessage'>,
  handlers: WindowsSessionEndHandlers,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') return
  if (handlers.onQuerySessionEnd) {
    win.on('query-session-end', (event) => handlers.onQuerySessionEnd?.(event?.reasons))
  }
  win.once('session-end', (event) => handlers.onSessionEnd(event?.reasons))
  if (handlers.onSessionEndCancelled && typeof win.hookWindowMessage === 'function') {
    win.hookWindowMessage(WM_ENDSESSION, (wParam) => {
      if (isZeroWinParam(wParam)) handlers.onSessionEndCancelled?.()
    })
  }
}

function defaultCreateWindow(): SessionEndWindow {
  return new BaseWindow({
    title: app.name,
    show: false,
    skipTaskbar: true,
    focusable: false,
    width: 0,
    height: 0,
  })
}

export class WindowsSessionEndWatcher {
  private readonly platform: NodeJS.Platform
  private readonly createWindow: () => SessionEndWindow
  private hiddenWindow: SessionEndWindow | null = null
  private stopped = false

  constructor(private readonly options: WindowsSessionEndWatcherOptions) {
    this.platform = options.platform ?? process.platform
    this.createWindow = options.createWindow ?? defaultCreateWindow
  }

  /** Creates the hidden window if needed so Windows can deliver session-end while tray-only. */
  ensureHiddenWatcher(): void {
    if (this.platform !== 'win32' || this.stopped) return
    if (this.hiddenWindow && !this.hiddenWindow.isDestroyed()) return
    const win = this.createWindow()
    this.hiddenWindow = win
    attachWindowsSessionEndListeners(
      win,
      {
        onQuerySessionEnd: this.options.onQuerySessionEnd,
        onSessionEnd: (reasons) => {
          this.stopped = true
          this.options.onSessionEnd(reasons)
        },
        onSessionEndCancelled: this.options.onSessionEndCancelled,
      },
      this.platform,
    )
    win.once('closed', () => {
      if (this.hiddenWindow === win) this.hiddenWindow = null
    })
  }

  /** Destroys the hidden window while a real app window is open. */
  dispose(): void {
    const win = this.hiddenWindow
    this.hiddenWindow = null
    if (win && !win.isDestroyed()) win.destroy()
  }

  /**
   * Marks the watcher stopped without synchronously destroying the hidden window (used inside
   * WM_ENDSESSION so the active WndProc does not destroy its own HWND).
   */
  markStopped(): void {
    this.stopped = true
  }

  /** Permanently stops watching and destroys the hidden window once the app is quitting. */
  stop(): void {
    this.stopped = true
    this.dispose()
  }
}
