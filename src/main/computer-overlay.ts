// Computer use while Kettu is in the background: a label floats at the top of the screen with
// Take over, Stop and Hand back, and the light and the agent's pointer are drawn around the real
// window in a transparent window that lets every click through, placed just above that window so
// windows over it cover the light too. Both go when one of Kettu's windows comes to the front.
// The stop shortcut works from anywhere while a session holds the computer.

import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Rectangle,
  type WebContents,
} from 'electron'
import {
  COMPUTER_OVERLAY_CHANNELS as CHANNELS,
  isComputerOverlayAction,
  type ComputerOverlayPart,
  type ComputerOverlayState,
} from '@shared/computer-overlay'
import { defaultStopShortcut, type ComputerFrame, type ComputerHold } from '@shared/computer-use'
import type { Locale } from '@shared/locale'
import type { RemoteDesktopIndicatorState, RemoteDesktopPointerEvent } from '@shared/remote-desktop'
import type { SettingsFile } from '@shared/settings'
import type { ThemesState } from '@shared/themes'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { loadRenderer, rendererPage } from './renderer'
import { appFocused, createOverlayWindow } from './window'

const log = createLogger('computer-overlay')

/** How often the real window's place is read while the light follows it. */
export const FOLLOW_MS = 300
/** Maximum backoff between overlay frame polls after consecutive empty/failed reads. */
export const FOLLOW_MAX_BACKOFF_MS = 2_000
/** Room around the real window for the light, which reaches past its edges. */
const LIGHT_PAD = 96
/** The label's distance from the top of the screen's work area when expanded. */
export const LABEL_TOP = 6
/** How long the label lets clicks through after remote pointer input over it. */
export const REMOTE_POINTER_PASS_MS = 250
/** A window this close to its screen's work area fills it, and takes the light inside. */
const FILL_SLACK = 2
const MAX_LABEL = { width: 960, height: 120 }
const ICONS_KEPT = 64

export interface ComputerOverlayDeps {
  control(sessionId: string, action: 'take-over' | 'hand-back' | 'stop'): void
  /** Handles actions from the top-of-screen Remote Desktop indicator pill and emergency shortcut. */
  remoteDesktopControl?(action: 'rd-read-only' | 'rd-disconnect'): void
  frame(): Promise<ComputerFrame | null>
  appIcon(path: string): Promise<string | null>
  /** The settings and themes the pages look as the window does with. */
  settings(): SettingsFile
  themes(): ThemesState
  systemLocale: Locale
}

interface Page {
  window: BrowserWindow
  part: ComputerOverlayPart
  loaded: boolean
  lastBounds: Rectangle | null
}

function boundsEqual(a: Rectangle | null, b: Rectangle): boolean {
  return a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** An accelerator that is empty means the platform's own. */
export function stopAccelerator(shortcut: string, platform: NodeJS.Platform): string {
  return shortcut || defaultStopShortcut(platform)
}

/** Whether `bounds` covers the work area it lies on, as a maximized or full-screen window does. */
export function fillsScreen(bounds: Rectangle, area: Rectangle): boolean {
  return (
    bounds.x <= area.x + FILL_SLACK &&
    bounds.y <= area.y + FILL_SLACK &&
    bounds.x + bounds.width >= area.x + area.width - FILL_SLACK &&
    bounds.y + bounds.height >= area.y + area.height - FILL_SLACK
  )
}

export class ComputerOverlay {
  private hold: ComputerHold | null = null
  private remoteDesktop: RemoteDesktopIndicatorState | null = null
  private frame: ComputerFrame | null = null
  private label: Page | null = null
  private light: Page | null = null
  private labelSize: { width: number; height: number } | null = null
  private labelTucked = false
  private labelOffsetX = 0
  private labelPass: ReturnType<typeof setTimeout> | null = null
  private follow: ReturnType<typeof setTimeout> | null = null
  private reading = false
  private frameRead = false
  private followMisses = 0
  private icons = new Map<string, string>()
  private iconLoads = new Set<string>()
  private shortcut: string | null = null
  private extraShortcut: string | null = null
  private syncing: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: ComputerOverlayDeps) {
    ipcMain.on(CHANNELS.action, (event, action: unknown) => this.onAction(event, action))
    ipcMain.on(CHANNELS.resize, (event, width: unknown, height: unknown, tucked?: unknown) =>
      this.onResize(event, width, height, tucked),
    )
    ipcMain.on(CHANNELS.dragX, (event, deltaX: unknown) => this.onDragX(event, deltaX))
    ipcMain.on(CHANNELS.resetPosition, (event) => this.onResetPosition(event))
    ipcMain.handle(CHANNELS.settings, (event) => {
      if (!this.ownFrame(event)) throw new Error('Not an overlay page')
      return this.deps.settings()
    })
    ipcMain.handle(CHANNELS.themes, (event) => {
      if (!this.ownFrame(event)) throw new Error('Not an overlay page')
      return this.deps.themes()
    })
    // Focus moves between windows as a blur then a focus: the next turn sees where it went.
    const later = () => this.syncSoon()
    app.on('browser-window-focus', later)
    app.on('browser-window-blur', later)
    app.on('did-become-active', later)
    app.on('did-resign-active', later)
    app.on('will-quit', () => this.end())
  }

  /** The host's hold changed: what the pages draw follows it. */
  setHold(hold: ComputerHold | null): void {
    const before = this.hold
    this.hold = hold
    if (!hold) {
      if (!this.remoteDesktop) {
        this.end()
        return
      }
      this.frame = null
      this.frameRead = false
      this.followMisses = 0
      this.stopFollowing()
      this.hide(this.light)
      this.syncShortcut()
      this.sync()
      return
    }
    if (before?.window?.id !== hold.window?.id || before?.window?.pid !== hold.window?.pid) {
      this.frame = null
      this.frameRead = false
      this.followMisses = 0
    }
    if (hold.appPath) {
      const path = hold.appPath
      const cached = this.icons.get(path)
      if (cached !== undefined) {
        this.icons.delete(path)
        this.icons.set(path, cached)
      } else if (!this.iconLoads.has(path)) {
        this.iconLoads.add(path)
        void this.deps
          .appIcon(path)
          .catch(() => null)
          .then((icon) => {
            this.iconLoads.delete(path)
            if (!icon) return
            this.icons.delete(path)
            this.icons.set(path, icon)
            if (this.icons.size > ICONS_KEPT) this.icons.delete(this.icons.keys().next().value!)
            if (this.hold?.appPath === path) this.send()
          })
      }
    }
    this.syncShortcut()
    this.sync()
  }

  /** Updates the non-dismissible top-of-screen indicator pill for active Remote Desktop viewers. */
  setRemoteDesktop(indicator: RemoteDesktopIndicatorState | null): void {
    this.remoteDesktop = indicator
    if (!indicator) {
      this.endLabelPass()
      this.labelTucked = false
      if (!this.hold) {
        this.end()
        return
      }
    }
    this.syncShortcut()
    this.sync()
  }

  /**
   * Remote pointer input is about to be injected. The remote picture leaves the label out, so input
   * over it goes to what the viewer sees there. The label takes clicks again after a moment, which
   * keeps it usable for the person at the computer.
   */
  remotePointerInput(event: RemoteDesktopPointerEvent, onPrimaryDisplay: boolean): void {
    const page = this.label
    if (!this.remoteDesktop || !page || page.window.isDestroyed() || !page.window.isVisible()) {
      return
    }
    try {
      if (!pointerOver(page.window.getBounds(), event, onPrimaryDisplay)) return
    } catch (error) {
      log.debug(`Could not place the remote pointer: ${String(error)}`)
      return
    }
    if (this.labelPass) clearTimeout(this.labelPass)
    else page.window.setIgnoreMouseEvents(true)
    this.labelPass = setTimeout(() => this.endLabelPass(), REMOTE_POINTER_PASS_MS)
  }

  private endLabelPass(): void {
    if (!this.labelPass) return
    clearTimeout(this.labelPass)
    this.labelPass = null
    const window = this.label?.window
    if (window && !window.isDestroyed()) window.setIgnoreMouseEvents(false)
  }

  /** The settings or the themes changed: the shortcut and the pages' look follow them. */
  settingsChanged(): void {
    this.syncShortcut()
    for (const page of [this.label, this.light]) {
      const contents = liveContents(page?.window)
      if (!contents) continue
      contents.send(CHANNELS.settingsChanged, this.deps.settings())
      contents.send(CHANNELS.themesChanged, this.deps.themes())
    }
  }

  /** Whether `contents` is one of the overlay's pages, the only senders of its channels. */
  owns(contents: WebContents): boolean {
    return [this.label, this.light].some((page) => liveContents(page?.window) === contents)
  }

  private syncSoon(): void {
    if (this.syncing) return
    this.syncing = setTimeout(() => {
      this.syncing = null
      this.sync()
    }, 0)
  }

  /** Shows what Kettu in the background shows, and keeps Remote Desktop & remote-Agent pills always visible. */
  private sync(): void {
    const hold = this.hold
    const showRemoteDesktop = this.remoteDesktop !== null
    const isRemoteHold = Boolean(hold?.sourceHostName)
    const showHold = hold !== null && (!appFocused() || isRemoteHold)
    if (!showRemoteDesktop && !showHold) {
      this.endLabelPass()
      this.syncContentProtection(this.label, false)
      this.hide(this.label)
      this.hide(this.light)
      this.stopFollowing()
      return
    }
    if (!showRemoteDesktop) this.endLabelPass()
    this.label ??= this.create('label')
    this.syncContentProtection(this.label, showRemoteDesktop || isRemoteHold)
    this.placeLabel()
    if (showHold && hold.window) {
      this.startFollowing()
      this.placeLight()
    } else {
      this.stopFollowing()
      this.hide(this.light)
    }
    this.send()
  }

  private syncContentProtection(page: Page | null, enabled: boolean): void {
    if (!page || page.window.isDestroyed()) return
    if (typeof page.window.setContentProtection === 'function') {
      page.window.setContentProtection(enabled)
    }
  }

  private hide(page: Page | null): void {
    if (page && !page.window.isDestroyed() && page.window.isVisible()) page.window.hide()
  }

  /** Everything goes with the hold: the windows, the following and the shortcut. */
  private end(): void {
    this.hold = null
    this.remoteDesktop = null
    this.frame = null
    this.frameRead = false
    this.followMisses = 0
    this.labelSize = null
    this.labelTucked = false
    if (this.syncing) clearTimeout(this.syncing)
    this.syncing = null
    this.stopFollowing()
    this.endLabelPass()
    this.syncContentProtection(this.label, false)
    const pages = [this.label, this.light]
    this.label = null
    this.light = null
    for (const page of pages) {
      if (page && !page.window.isDestroyed()) page.window.destroy()
    }
    this.syncShortcut()
  }

  private startFollowing(): void {
    if (this.follow || this.reading) return
    const delay = !this.frameRead
      ? 0
      : this.followMisses === 0
        ? FOLLOW_MS
        : Math.min(FOLLOW_MS * 2 ** Math.min(this.followMisses, 3), FOLLOW_MAX_BACKOFF_MS)
    this.follow = setTimeout(() => {
      this.follow = null
      void this.readFrame()
    }, delay)
  }

  private stopFollowing(): void {
    if (this.follow) clearTimeout(this.follow)
    this.follow = null
  }

  private async readFrame(): Promise<void> {
    const hold = this.hold
    if (!hold?.window) return
    this.reading = true
    let frame: ComputerFrame | null = null
    try {
      frame = await this.deps.frame()
    } catch (error) {
      log.warn(`Could not read the active window frame: ${String(error)}`)
    } finally {
      this.reading = false
    }
    // A frame read for an earlier window says nothing of this one.
    if (this.hold?.window?.id !== hold.window.id || this.hold?.window?.pid !== hold.window.pid) {
      if (this.hold?.window && (!appFocused() || Boolean(this.hold.sourceHostName))) {
        this.startFollowing()
      }
      return
    }
    this.frameRead = true
    this.frame = frame
    this.followMisses = frame ? 0 : this.followMisses + 1
    if (this.hold && (!appFocused() || Boolean(this.hold.sourceHostName))) {
      this.placeLight()
      this.send('light')
      this.startFollowing()
    }
  }

  /** The light's window over the real one, or inside its edges when it fills the screen. */
  private placeLight(): void {
    const hold = this.hold
    const frame = this.frame
    if (!hold?.window || !frame?.visible) {
      this.hide(this.light)
      return
    }
    const bounds = toDip(frame.bounds)
    let inside: boolean
    try {
      inside = fillsScreen(bounds, screen.getDisplayMatching(bounds).workArea)
    } catch (error) {
      log.debug(`Could not match display for light overlay: ${String(error)}`)
      return
    }
    const pad = inside ? 0 : LIGHT_PAD
    const page = (this.light ??= this.create('light'))
    if (!page.loaded || page.window.isDestroyed()) return
    try {
      const nextBounds: Rectangle = {
        x: Math.round(bounds.x - pad),
        y: Math.round(bounds.y - pad),
        width: Math.round(bounds.width + 2 * pad),
        height: Math.round(bounds.height + 2 * pad),
      }
      if (!boundsEqual(page.lastBounds, nextBounds)) {
        page.window.setBounds(nextBounds)
        page.lastBounds = nextBounds
      }
      if (!page.window.isVisible()) page.window.showInactive()
    } catch (error) {
      log.debug(`Could not position the light overlay: ${String(error)}`)
      return
    }
    try {
      // Just above the real window, so a window over it covers the light as well.
      page.window.moveAbove(`window:${hold.window.id}:0`)
    } catch (error) {
      log.debug(`The light could not go above window ${hold.window.id}: ${String(error)}`)
    }
  }

  /** The label at the top centre of the primary display (Remote Desktop) or the real window's display. */
  private placeLabel(): void {
    const page = this.label
    const size = this.labelSize
    if (!page || !page.loaded || !size || page.window.isDestroyed()) return
    try {
      const isRemoteDesktop = this.remoteDesktop !== null
      let display: Electron.Display
      if (isRemoteDesktop) {
        display = screen.getPrimaryDisplay()
      } else {
        const bounds = this.frame ? toDip(this.frame.bounds) : null
        display = bounds
          ? screen.getDisplayMatching(bounds)
          : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      }
      const area = display.workArea
      const baseX = area.x + (area.width - size.width) / 2
      const minX = area.x
      const maxX = Math.max(area.x, area.x + area.width - size.width)
      const offsetX = isRemoteDesktop ? this.labelOffsetX : 0
      const x = Math.round(Math.min(Math.max(baseX + offsetX, minX), maxX))
      const y = isRemoteDesktop && this.labelTucked ? area.y : area.y + LABEL_TOP
      const nextBounds: Rectangle = {
        x,
        y,
        width: size.width,
        height: size.height,
      }
      if (!boundsEqual(page.lastBounds, nextBounds)) {
        page.window.setBounds(nextBounds)
        page.lastBounds = nextBounds
      }
      if (!page.window.isVisible()) page.window.showInactive()
    } catch (error) {
      log.debug(`Could not position the floating label: ${String(error)}`)
    }
  }

  private state(part: ComputerOverlayPart): ComputerOverlayState | null {
    if (part === 'label' && this.remoteDesktop) {
      return {
        agentId: '',
        agentName: '',
        app: null,
        appIcon: null,
        control: this.remoteDesktop.mode === 'control' ? 'agent' : 'you',
        act: null,
        frame: null,
        remoteDesktop: this.remoteDesktop,
      }
    }
    const hold = this.hold
    if (!hold) return null
    let frame: ComputerOverlayState['frame'] = null
    if (part === 'light' && this.frame) {
      const bounds = toDip(this.frame.bounds)
      let inside = false
      try {
        inside = fillsScreen(bounds, screen.getDisplayMatching(bounds).workArea)
      } catch (error) {
        log.debug(`Could not compute overlay display bounds: ${String(error)}`)
      }
      frame = { width: bounds.width, height: bounds.height, pad: inside ? 0 : LIGHT_PAD, inside }
    }
    return {
      agentId: hold.agentId,
      agentName: hold.agentName,
      sourceHostName: hold.sourceHostName ?? null,
      targetHostName: hold.targetHostName ?? null,
      app: hold.app,
      appIcon: hold.appPath ? (this.icons.get(hold.appPath) ?? null) : null,
      control: hold.control,
      act: hold.act,
      frame,
    }
  }

  private send(only?: ComputerOverlayPart): void {
    const pages =
      only === 'label' ? [this.label] : only === 'light' ? [this.light] : [this.label, this.light]
    for (const page of pages) {
      if (!page || !page.loaded) continue
      const state = this.state(page.part)
      if (state) liveContents(page.window)?.send(CHANNELS.state, state)
    }
  }

  private create(part: ComputerOverlayPart): Page {
    const mac = process.platform === 'darwin'
    const window = createOverlayWindow({
      width: part === 'label' ? 480 : 400,
      height: part === 'label' ? 64 : 300,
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
      // Neither takes the focus from the app the user is in; the label still takes clicks.
      focusable: false,
      ...(part === 'label'
        ? { alwaysOnTop: true, acceptFirstMouse: true, ...(mac ? { type: 'panel' } : {}) }
        : { enableLargerThanScreen: true, roundedCorners: false }),
      webPreferences: {
        preload: join(__dirname, '../preload/computer-overlay.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        additionalArguments: [
          `--kettu-system-locale=${this.deps.systemLocale}`,
          `--kettu-overlay-part=${part}`,
        ],
      },
    })
    const page: Page = { window, part, loaded: false, lastBounds: null }
    if (part === 'light') window.setIgnoreMouseEvents(true)
    else {
      // On Windows, 'screen-saver' keeps the non-activating label reliably above modal File Open dialogs.
      window.setAlwaysOnTop(true, process.platform === 'win32' ? 'screen-saver' : 'floating')
      this.syncContentProtection(page, this.remoteDesktop !== null)
    }
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event, url) => {
      if (rendererPage(url) !== 'computer-overlay') event.preventDefault()
    })
    window.webContents.on('did-finish-load', () => {
      page.loaded = true
      this.sync()
    })
    window.webContents.on('render-process-gone', () => {
      if (!window.isDestroyed()) window.destroy()
    })
    window.on('closed', () => {
      if (this.label === page) {
        this.endLabelPass()
        this.label = null
        this.labelSize = null
        this.labelTucked = false
      }
      if (this.light === page) this.light = null
    })
    void loadRenderer(window, 'computer-overlay', part).catch((error: unknown) =>
      log.error(`Could not load the ${part} page`, error),
    )
    return page
  }

  /** Whether a request comes from the main frame of one of the overlay's own pages. */
  private ownFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame
    return (
      this.owns(event.sender) &&
      frame !== null &&
      frame === event.sender.mainFrame &&
      rendererPage(frame.url) === 'computer-overlay'
    )
  }

  private sender(event: IpcMainEvent): Page | null {
    if (!this.ownFrame(event)) return null
    return [this.label, this.light].find((page) => liveContents(page?.window) === event.sender)!
  }

  private onAction(event: IpcMainEvent, action: unknown): void {
    const page = this.sender(event)
    if (page?.part !== 'label' || !isComputerOverlayAction(action)) return
    if (action === 'rd-read-only' || action === 'rd-disconnect') {
      if (this.remoteDesktop) this.deps.remoteDesktopControl?.(action)
      return
    }
    const hold = this.hold
    if (!hold) return
    this.deps.control(hold.sessionId, action)
  }

  private onResize(event: IpcMainEvent, width: unknown, height: unknown, tucked?: unknown): void {
    const page = this.sender(event)
    if (page?.part !== 'label' || typeof width !== 'number' || typeof height !== 'number') return
    if (!Number.isFinite(width) || !Number.isFinite(height)) return
    this.labelSize = {
      width: Math.ceil(Math.min(Math.max(width, 1), MAX_LABEL.width)),
      height: Math.ceil(Math.min(Math.max(height, 1), MAX_LABEL.height)),
    }
    this.labelTucked = this.remoteDesktop !== null && tucked === true
    if (this.remoteDesktop || (this.hold && (!appFocused() || Boolean(this.hold.sourceHostName)))) {
      this.placeLabel()
    }
  }

  private onDragX(event: IpcMainEvent, deltaX: unknown): void {
    const page = this.sender(event)
    if (
      page?.part !== 'label' ||
      !this.remoteDesktop ||
      !this.labelSize ||
      typeof deltaX !== 'number' ||
      !Number.isFinite(deltaX) ||
      deltaX === 0
    ) {
      return
    }
    try {
      const area = screen.getPrimaryDisplay().workArea
      const baseX = area.x + (area.width - this.labelSize.width) / 2
      const minOffset = area.x - baseX
      const maxOffset = Math.max(area.x, area.x + area.width - this.labelSize.width) - baseX
      const current = Math.min(Math.max(this.labelOffsetX, minOffset), maxOffset)
      this.labelOffsetX = Math.min(Math.max(current + deltaX, minOffset), maxOffset)
      this.placeLabel()
    } catch (error) {
      log.debug(`Could not drag the floating label: ${String(error)}`)
    }
  }

  private onResetPosition(event: IpcMainEvent): void {
    const page = this.sender(event)
    if (page?.part !== 'label') return
    this.labelOffsetX = 0
    if (this.remoteDesktop || (this.hold && (!appFocused() || Boolean(this.hold.sourceHostName)))) {
      this.placeLabel()
    }
  }

  /** The stop shortcut, registered while a session holds the computer or a Remote Desktop viewer is connected. */
  private syncShortcut(): void {
    const shortcut = this.deps.settings().computerUse.stopShortcut
    const active = Boolean(this.hold || this.remoteDesktop)
    const wanted = active ? stopAccelerator(shortcut, process.platform) : null
    const secondary =
      this.remoteDesktop && wanted !== 'CommandOrControl+Alt+Shift+.'
        ? 'CommandOrControl+Alt+Shift+.'
        : null

    if (wanted !== this.shortcut) {
      if (this.shortcut) globalShortcut.unregister(this.shortcut)
      this.shortcut = null
      if (wanted) {
        try {
          if (globalShortcut.register(wanted, () => this.stopFromShortcut())) this.shortcut = wanted
          else log.warn(`Another app has the stop shortcut ${wanted}`)
        } catch (error) {
          log.warn(`Could not register the stop shortcut ${wanted}: ${String(error)}`)
        }
      }
    }

    if (secondary !== this.extraShortcut) {
      if (this.extraShortcut) globalShortcut.unregister(this.extraShortcut)
      this.extraShortcut = null
      if (secondary) {
        try {
          if (globalShortcut.register(secondary, () => this.stopFromShortcut())) {
            this.extraShortcut = secondary
          }
        } catch (error) {
          log.debug(
            `Could not register secondary emergency shortcut ${secondary}: ${String(error)}`,
          )
        }
      }
    }
  }

  private stopFromShortcut(): void {
    if (this.remoteDesktop) {
      this.deps.remoteDesktopControl?.('rd-disconnect')
    }
    const hold = this.hold
    if (hold) this.deps.control(hold.sessionId, 'stop')
  }
}

/** Whether remote pointer input lands in `bounds`, which lie on the primary display. */
function pointerOver(
  bounds: Rectangle,
  event: RemoteDesktopPointerEvent,
  onPrimaryDisplay: boolean,
): boolean {
  const inside = (x: number, y: number): boolean =>
    x >= bounds.x && x <= bounds.x + bounds.width && y >= bounds.y && y <= bounds.y + bounds.height
  if (event.kind !== 'mouseMoveRel' && event.x !== undefined && event.y !== undefined) {
    if (!onPrimaryDisplay) return false
    const area = screen.getPrimaryDisplay().bounds
    return inside(area.x + event.x * area.width, area.y + event.y * area.height)
  }
  // Input without a position acts where the pointer is, or moves it from there.
  const cursor = screen.getCursorScreenPoint()
  if (inside(cursor.x, cursor.y)) return true
  return event.kind === 'mouseMoveRel' && inside(cursor.x + event.dx, cursor.y + event.dy)
}

/** The driver's screen points as Electron's: Windows reports physical pixels. */
function toDip(bounds: ComputerFrame['bounds']): Rectangle {
  const rect = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
  }
  if (process.platform !== 'win32') return rect
  try {
    return screen.screenToDipRect(null, rect)
  } catch (error) {
    log.debug(`Could not convert window bounds to DIP: ${String(error)}`)
    return rect
  }
}
