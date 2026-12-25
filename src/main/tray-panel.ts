// The menu bar panel: the page the tray icon's left click opens on macOS, anchored under the icon
// on the system's popover material, gone as soon as it loses focus. It costs nothing while closed:
// hidden, it takes no broadcasts and no host events, and a minute later its window and renderer go.

import { join } from 'node:path'
import { screen, type BrowserWindow, type Rectangle, type WebContents } from 'electron'
import type { Locale } from '@shared/locale'
import {
  TRAY_BROADCASTS,
  TRAY_PANEL_HEIGHT,
  type TrayHostAgents,
  type TraySwitch,
  type TraySwitchAction,
  type TrayTarget,
  type TrayWidgetItem,
} from '@shared/tray'
import { limitBroadcasts, sendCommand } from './events'
import type { IslandTarget } from './island/bridge'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { loadRenderer, rendererPage } from './renderer'
import { LimitReads } from './tray-limit-reads'
import { createPanelWindow, showMainWindow } from './window'

const log = createLogger('tray-panel')

export const PANEL_WIDTH = 340
// Below the menu bar, and clear of the screen's edges.
const GAP = 6
const MARGIN = 8
// A click on the icon blurs the open panel before the click arrives, so a click this soon after
// the blur closed it leaves it closed instead of opening it again.
const REOPEN_AFTER_BLUR_MS = 300
// How long an opening waits for the page to say its height before it shows anyway.
const SIZE_WAIT_MS = 3000
/**
 * How long the window and its renderer stay after the panel hides, so an opening within it shows
 * at once. Raise it to 5 minutes if a cold opening of a production build takes over 300 ms.
 */
export const KEEP_AFTER_HIDE_MS = 60_000

/**
 * Where the panel goes: centred under the icon, or over it when the icon sits low on its screen,
 * kept inside the work area.
 */
export function panelBounds(icon: Rectangle, height: number, workArea: Rectangle): Rectangle {
  const h = Math.min(height, workArea.height - 2 * MARGIN)
  const left = workArea.x + MARGIN
  const right = workArea.x + workArea.width - MARGIN - PANEL_WIDTH
  const x = Math.round(Math.min(Math.max(icon.x + icon.width / 2 - PANEL_WIDTH / 2, left), right))
  const below = icon.y + icon.height / 2 < workArea.y + workArea.height / 2
  // The menu bar's edge needs no margin: the gap under the icon is the panel's own.
  const top = workArea.y
  const bottom = workArea.y + workArea.height - MARGIN - h
  const y = below ? icon.y + icon.height + GAP : icon.y - GAP - h
  return { x, y: Math.round(Math.min(Math.max(y, top), bottom)), width: PANEL_WIDTH, height: h }
}

/** The page's height, or null for anything but a finite number of pixels. */
export function panelHeight(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(Math.min(Math.max(value, TRAY_PANEL_HEIGHT.min), TRAY_PANEL_HEIGHT.max))
}

/** Where main sends the user: the panel's targets, and a session, as the island opens one. */
export type OpenTarget =
  TrayTarget | { kind: 'session'; sessionId: string; hostId?: string; entryId?: string }

const PAGE_COMMANDS = {
  usage: 'open-usage',
  routines: 'open-routines',
  artifacts: 'open-artifacts',
  marketplace: 'open-marketplace',
} as const

const SETTING_ROWS: Record<TraySwitch, { section: string; row: string }> = {
  remote: { section: 'remote', row: 'remote' },
  island: { section: 'notifications', row: 'island' },
  sound: { section: 'notifications', row: 'sound' },
  'prevent-sleep': { section: 'remote', row: 'prevent-sleep' },
  theme: { section: 'appearance', row: 'theme' },
}

/** Brings the main window forward at `target`. */
export function openTrayTarget(target: OpenTarget): void {
  switch (target.kind) {
    case 'app':
      showMainWindow()
      return
    case 'new-session':
      sendCommand({ kind: 'new-session' })
      return
    case 'settings':
      sendCommand({ kind: 'open-settings' })
      return
    case 'setting':
      sendCommand({ kind: 'open-settings', ...SETTING_ROWS[target.row] })
      return
    case 'page':
      sendCommand({ kind: PAGE_COMMANDS[target.page] })
      return
    case 'plugin': {
      const { entry, item } = target
      sendCommand({ kind: 'open-plugin-line', entry, ...(item === undefined ? {} : { item }) })
      return
    }
    case 'session':
      sendCommand({
        kind: 'open-session',
        sessionId: target.sessionId,
        ...(target.hostId !== undefined ? { hostId: target.hostId } : {}),
        ...(target.entryId !== undefined ? { entryId: target.entryId } : {}),
      })
  }
}

/** Brings the main window forward for a Dynamic Island click, preserving the target's host scope. */
export function openIslandTarget(target: IslandTarget | null): void {
  if (target?.kind === 'task') {
    sendCommand({ kind: 'open-task', taskId: target.taskId })
    return
  }
  if (target?.kind === 'overview-request') {
    sendCommand({
      kind: 'open-overview-request',
      sessionId: target.sessionId,
      hostId: target.hostKey === 'local' ? 'self' : target.hostKey,
      entryId: target.entryId,
    })
    return
  }
  openTrayTarget(
    target === null
      ? { kind: 'app' }
      : target.kind === 'new-session'
        ? { kind: 'new-session' }
        : {
            kind: 'session',
            sessionId: target.sessionId,
            hostId: target.hostKey === 'local' ? 'self' : target.hostKey,
            ...(target.entryId !== undefined ? { entryId: target.entryId } : {}),
          },
  )
}

export interface TrayPanelDeps {
  systemLocale: Locale
  /** Brings the main window forward at `target`. */
  open(target: TrayTarget): void
  restart?(): void
  quit(): void
  /** A switch tile's click: turns it on or off, retries after failure, or cycles modes. */
  toggle(which: TraySwitch, action: TraySwitchAction): void
  /** Saves the panel's customized widget list to settings. */
  saveWidgets?(widgets: TrayWidgetItem[]): void
  /** The panel hid or its window closed: what main follows for it stops until it shows again. */
  onHidden?(): void
}

export class TrayPanel {
  private window: BrowserWindow | null = null
  private icon: Rectangle | null = null
  private height: number = TRAY_PANEL_HEIGHT.min
  // Between an opening and the next hiding, whether the window is up yet or not.
  private shown = false
  // The page let an opening run out without saying its height; the next one starts a fresh page.
  private failed = false
  // An opening that waits for the page's height, so it shows the page's new content at its size.
  private pending: ReturnType<typeof setTimeout> | null = null
  private closing: ReturnType<typeof setTimeout> | null = null
  private blurredAt = 0
  // Outlives the page, which a new one replaces a minute after the panel hides.
  private readonly limitReads = new LimitReads()

  constructor(private readonly deps: TrayPanelDeps) {}

  /** Whether `sender` is the panel's own page, the only one the tray's calls are taken from. */
  owns(sender: WebContents): boolean {
    return liveContents(this.window) === sender
  }

  toggle(icon: Rectangle): void {
    // A click while an opening waits cancels it, so a slow page never pops up after the user left.
    if (this.shown) {
      this.hide()
      return
    }
    if (Date.now() - this.blurredAt < REOPEN_AFTER_BLUR_MS) return
    this.icon = icon
    this.show()
  }

  hide(): void {
    if (!this.shown) return
    this.shown = false
    this.stopWaiting()
    const window = this.alive()
    if (window) {
      if (window.isVisible()) window.hide()
      // 隐藏面板后立即释放 macOS 毛玻璃合成层，避免 60s 保活期间 WindowServer 持续高占 CPU/GPU。
      if (process.platform === 'darwin') window.setVibrancy(null)
      limitBroadcasts(liveContents(window), [])
      liveContents(window)?.send('tray:hidden', null)
      this.closing = setTimeout(() => {
        this.closing = null
        if (!this.shown) {
          const stale = this.alive()
          if (stale) {
            this.window = null
            stale.destroy()
          }
        }
      }, KEEP_AFTER_HIDE_MS)
    }
    this.deps.onHidden?.()
  }

  /** Immediately hides and destroys the panel window when the tray icon is turned off. */
  dispose(): void {
    const wasShown = this.shown
    this.shown = false
    this.icon = null
    this.failed = false
    this.stopWaiting()
    if (this.closing) {
      clearTimeout(this.closing)
      this.closing = null
    }
    const window = this.alive()
    if (window) {
      this.window = null
      if (process.platform === 'darwin') window.setVibrancy(null)
      limitBroadcasts(liveContents(window), [])
      window.destroy()
    }
    this.blurredAt = 0
    if (wasShown) this.deps.onHidden?.()
  }

  open(target: TrayTarget): void {
    this.hide()
    this.deps.open(target)
  }

  restart(): void {
    this.hide()
    this.deps.restart?.()
  }

  quit(): void {
    this.hide()
    this.deps.quit()
  }

  switchTile(which: TraySwitch, action: TraySwitchAction): void {
    this.deps.toggle(which, action)
  }

  saveWidgets(widgets: TrayWidgetItem[]): void {
    this.deps.saveWidgets?.(widgets)
  }

  /** Of the accounts the page finds old, those it may read now; see `LimitReads`. */
  limitsDue(keys: readonly string[], now = Date.now()): string[] {
    return this.limitReads.take(keys, now)
  }

  resize(value: unknown): void {
    const height = panelHeight(value)
    if (height === null) return
    this.height = height
    this.failed = false
    if (this.pending || (this.shown && this.window?.isVisible())) this.place()
  }

  /** Pushes other connected hosts' agents to the panel while it shows. */
  sendHostAgents(hosts: TrayHostAgents[]): void {
    const window = this.alive()
    if (window && this.shown) liveContents(window)?.send('tray:host-agents-changed', hosts)
  }

  private alive(): BrowserWindow | null {
    return this.window && !this.window.isDestroyed() ? this.window : null
  }

  private show(): void {
    this.shown = true
    if (this.closing) clearTimeout(this.closing)
    this.closing = null
    let window = this.alive()
    // A page that is gone, or that let the last opening run out, makes way for a fresh one.
    if (window && (this.failed || !liveContents(window))) {
      // Detach before destroying so the synchronous `closed` event ignores the stale window.
      this.window = null
      window.destroy()
      window = null
    }
    const kept = window !== null
    window ??= this.create()
    limitBroadcasts(liveContents(window), TRAY_BROADCASTS)
    // A page that never reports, such as one that failed to start, still opens, to be seen.
    this.pending = setTimeout(() => {
      log.warn('The panel did not report its height')
      this.failed = true
      this.place()
    }, SIZE_WAIT_MS)
    // A new page starts as shown; one kept from before draws what it had and says its height.
    if (kept) liveContents(window)?.send('tray:shown', null)
  }

  private stopWaiting(): void {
    if (this.pending) clearTimeout(this.pending)
    this.pending = null
  }

  private place(): void {
    this.stopWaiting()
    const window = this.alive()
    if (!window || !this.icon || !this.shown) return
    const { workArea } = screen.getDisplayMatching(this.icon)
    window.setBounds(panelBounds(this.icon, this.height, workArea))
    if (!window.isVisible()) {
      if (process.platform === 'darwin') window.setVibrancy('popover')
      window.show()
      window.focus()
    }
  }

  private create(): BrowserWindow {
    this.failed = false
    const window = createPanelWindow({
      width: PANEL_WIDTH,
      height: this.height,
      show: false,
      frame: false,
      // An NSPanel that floats over full-screen apps and takes the keyboard without bringing the
      // app's other windows forward.
      type: 'panel',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: true,
      vibrancy: 'popover',
      // 跟随窗口活跃态合成，配合显隐动态挂载/卸载 vibrancy，彻底消除隐藏态 WindowServer 常驻开销。
      visualEffectState: 'followWindow',
      roundedCorners: true,
      hasShadow: true,
      webPreferences: {
        preload: join(__dirname, '../preload/tray.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: [`--kettu-system-locale=${this.deps.systemLocale}`],
      },
    })
    window.setAlwaysOnTop(true, 'pop-up-menu')
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    })
    window.on('blur', () => {
      this.blurredAt = Date.now()
      this.hide()
    })
    window.on('closed', () => {
      // A failed window closing after its replacement opened leaves the replacement alone.
      if (this.window !== window) return
      this.window = null
      this.stopWaiting()
      if (this.closing) clearTimeout(this.closing)
      this.closing = null
      if (this.shown) {
        this.shown = false
        this.deps.onHidden?.()
      }
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // Its own page may reload, as the dev server asks after some changes; it goes nowhere else.
    window.webContents.on('will-navigate', (event, url) => {
      if (rendererPage(url) !== 'tray') event.preventDefault()
    })
    window.webContents.on('render-process-gone', () => {
      if (!window.isDestroyed()) window.destroy()
    })
    window.webContents.on('did-fail-load', (_event, code, description) =>
      log.error(`The panel did not load: ${code} ${description}`),
    )
    this.window = window
    void loadRenderer(window, 'tray').catch((error: unknown) =>
      log.error('Could not load the panel', error),
    )
    return window
  }
}
