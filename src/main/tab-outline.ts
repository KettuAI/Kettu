// The window a dragged tab would open, drawn under the pointer once it is outside the app's own
// window. It only shows: the page that holds the drag says when it starts and ends.

import { screen, type BrowserWindow, type WebContents } from 'electron'
import type { TabOutline, TabWindowKind } from '@shared/tab-window'
import { isWaylandSession } from './global-shortcut'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { createOverlayWindow } from './window'

const log = createLogger('tab-outline')

const SIZE = { width: 420, height: 290 }
/** Where in the outline the pointer is. */
const GRIP = { x: 60, y: 18 }
const FRAME_MS = 16
/** Kept for the next time the pointer leaves, which within one drag is soon. */
const KEPT_MS = 3_000
/** Far longer than a drag lasts, for a page that never says its drag ended. */
const LIFE_MS = 120_000

const MARKS: Record<TabWindowKind, string> = {
  browser:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3.6 6 3.6 9s-.6 6-3.6 9c-3-3-3.6-6-3.6-9S9 6 12 3Z"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M13 15h4"/>',
  artifact:
    '<circle cx="7.5" cy="16.5" r="4"/><rect x="13.5" y="13" width="7" height="7" rx="1.5"/><path d="m12 3.5 4 6.5H8Z"/>',
  files:
    '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2.4 2.6h7A2.5 2.5 0 0 1 21 10v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17Z"/>',
  diff: '<path d="M6 3h8l4 4v14H6Z"/><path d="M12 9v6M9 12h6M9 18h6"/>',
  git: '<circle cx="6.5" cy="5.5" r="2.5"/><circle cx="6.5" cy="18.5" r="2.5"/><circle cx="17.5" cy="8.5" r="2.5"/><path d="M6.5 8v8M17.5 11c0 3.5-5 3-8.6 5.8"/>',
  board:
    '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 8.5v7M12 8.5v4M16 8.5v5.5"/>',
  side: '<path d="M21 11.5c0 4-4 7.2-9 7.2-1 0-2-.1-2.9-.4L4 20.5l1.3-3.8C3.9 15.3 3 13.5 3 11.5 3 7.5 7 4.3 12 4.3s9 3.2 9 7.2Z"/>',
  devices: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>',
  requests: '<path d="M7 20V5M7 5 3.5 8.5M7 5l3.5 3.5M17 4v15M17 19l-3.5-3.5M17 19l3.5-3.5"/>',
  swarm:
    '<circle cx="12" cy="5.5" r="2.5"/><circle cx="5.5" cy="17.5" r="2.5"/><circle cx="18.5" cy="17.5" r="2.5"/><path d="m10.8 7.8-4 7.4M13.2 7.8l4 7.4M8 17.5h8"/>',
  artifacts:
    '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
}

function escaped(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

/** The outline's page, which runs no scripts and loads nothing. */
export function outlinePage({ kind, name, hint, colors }: TabOutline): string {
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html,body{height:100%;margin:0;overflow:hidden;background:transparent}
body{box-sizing:border-box;display:flex;flex-direction:column;border:2px solid ${colors.accent};border-radius:12px;background:color-mix(in srgb,${colors.back} 72%,transparent);color:${colors.text};font:500 13px/1 system-ui,sans-serif;cursor:default;user-select:none}
header{display:flex;flex:none;align-items:center;gap:8px;height:40px;padding:0 14px;border-bottom:1px solid ${colors.edge}}
header span{min-width:0;overflow:hidden;line-height:1.4;text-overflow:ellipsis;white-space:nowrap}
svg{flex:none}
main{display:grid;flex:1;place-items:center;padding:0 24px;color:${colors.accent};font-size:15px;line-height:1.5;text-align:center}
</style>
<header><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${MARKS[kind]}</svg><span>${escaped(name)}</span></header>
<main>${escaped(hint)}</main>`
}

class TabOutlineWindow {
  private window: BrowserWindow | null = null
  private page = ''
  private wanted = false
  private sender: WebContents | null = null
  private following: NodeJS.Timeout | null = null
  private ending: NodeJS.Timeout | null = null

  /** Draws the outline for a drag in `sender`, or takes it away. */
  show(sender: WebContents, look: TabOutline | null): void {
    if (look === null) {
      if (sender === this.sender) this.hide()
      return
    }
    // Wayland tells no app where the pointer is on the desktop, nor lets it place a window there.
    if (isWaylandSession()) return
    if (this.sender !== sender) {
      this.end()
      this.sender = sender
      sender.once('destroyed', this.end)
    }
    this.wanted = true
    this.endIn(LIFE_MS)
    const page = outlinePage(look)
    if (!this.window || this.window.isDestroyed()) this.window = this.create()
    if (page === this.page) return this.appear()
    this.page = page
    const { window } = this
    const loaded = liveContents(window)?.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(page)}`,
    )
    loaded?.then(
      () => {
        if (window === this.window && page === this.page) this.appear()
      },
      (error: unknown) => log.warn(`Could not draw the outline of a dragged tab: ${String(error)}`),
    )
  }

  private appear(): void {
    const { window } = this
    if (!this.wanted || !window || window.isDestroyed() || this.following) return
    this.follow()
    window.showInactive()
    this.following = setInterval(() => this.follow(), FRAME_MS)
  }

  private follow(): void {
    const { x, y } = screen.getCursorScreenPoint()
    if (this.window?.isDestroyed() === false) {
      this.window.setBounds({ x: x - GRIP.x, y: y - GRIP.y, ...SIZE })
    }
  }

  private hide(): void {
    this.wanted = false
    if (this.following) clearInterval(this.following)
    this.following = null
    if (this.window?.isDestroyed() === false) this.window.hide()
    this.endIn(KEPT_MS)
  }

  private endIn(ms: number): void {
    if (this.ending) clearTimeout(this.ending)
    this.ending = setTimeout(this.end, ms)
  }

  private end = (): void => {
    if (this.following) clearInterval(this.following)
    if (this.ending) clearTimeout(this.ending)
    this.following = this.ending = null
    this.sender?.removeListener('destroyed', this.end)
    this.sender = null
    this.wanted = false
    this.page = ''
    if (this.window?.isDestroyed() === false) this.window.destroy()
    this.window = null
  }

  private create(): BrowserWindow {
    const window = createOverlayWindow({
      ...SIZE,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
      },
    })
    window.setIgnoreMouseEvents(true)
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    window.webContents.on('render-process-gone', this.end)
    return window
  }
}

export const tabOutline = new TabOutlineWindow()
