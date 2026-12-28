// The windows that each show one computer's screen, apart from the main window. Their page may only
// read the look and the language, connect to a computer and speak to this module.

import { join } from 'node:path'
import {
  BrowserWindow,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron'
import type { IpcInvokeChannel, IpcInvokeResult, IpcSendContract } from '@shared/ipc'
import type { Locale } from '@shared/locale'
import {
  parseScreenHandover,
  parseScreenLastFrameDataUrl,
  parseScreenWindowError,
  screenHostId,
  type ScreenHandover,
  type ScreenWindowError,
  type ScreenWindowState,
} from '@shared/screen-window'
import { broadcast, limitBroadcasts, sendCommand, sendEvent } from '../events'
import { liveContents } from '../live-contents'
import { createLogger } from '../log'
import { loadRenderer, rendererPage } from '../renderer'
import { createScreenWindow, currentWindow } from '../window'

const log = createLogger('screen-window')

const DEFAULT_SIZE = { width: 1280, height: 800 }
const MIN_SIZE = { width: 480, height: 320 }
/** How far the next window sits from the one opened before it. */
const STEP = 28

interface Entry {
  window: BrowserWindow
  target: ScreenHandover
  taken: boolean
  readyToShow: boolean
}

export class ScreenWindows {
  private readonly byHost = new Map<string, Entry>()

  constructor(private readonly deps: { systemLocale: Locale }) {}

  list(): ScreenWindowState[] {
    return [...this.byHost.values()].map(({ target, taken }) => ({
      hostId: target.hostId,
      hostName: target.hostName,
      taken,
    }))
  }

  /** Shows the computer's window, which there is only one of. */
  open(target: ScreenHandover): void {
    const open = this.byHost.get(target.hostId)
    if (open) {
      if (open.taken || !open.target.deferShow) this.focus(target.hostId)
      return
    }
    const entry: Entry = {
      window: null as unknown as BrowserWindow,
      target,
      taken: false,
      readyToShow: false,
    }
    const window = this.create(target, entry)
    entry.window = window
    this.byHost.set(target.hostId, entry)
    window.once('closed', () => {
      if (this.byHost.get(target.hostId)?.window !== window) return
      this.byHost.delete(target.hostId)
      this.changed()
    })
    void loadRenderer(window, 'screen').catch((error: unknown) =>
      log.error('Could not load the page', error),
    )
    this.changed()
  }

  focus(hostId: string): void {
    const window = this.byHost.get(hostId)?.window
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }

  close(hostId: string): void {
    const window = this.byHost.get(hostId)?.window
    if (window && !window.isDestroyed()) window.close()
  }

  closeAll(): void {
    for (const hostId of [...this.byHost.keys()]) this.close(hostId)
  }

  /** What the page of `contents` is to show. */
  targetOf(contents: WebContents): ScreenHandover | null {
    return this.entryOf(contents)?.target ?? null
  }

  /** The page of `contents` is connected, so the main window lets go of the computer. */
  setTaken(contents: WebContents): void {
    const entry = this.entryOf(contents)
    if (!entry || entry.taken) return
    entry.taken = true
    if (entry.target.deferShow && entry.readyToShow && !entry.window.isDestroyed()) {
      entry.window.show()
      entry.window.focus()
    }
    this.changed()
  }

  /** Closes a deferred window that failed before going live and reports the failure to the main window. */
  reportFailed(contents: WebContents, error: ScreenWindowError): void {
    const entry = this.entryOf(contents)
    if (!entry || entry.taken) return
    const hostId = entry.target.hostId
    this.close(hostId)
    broadcast('screen-window:open-failed', { hostId, error })
  }

  /** Relays the last decoded frame thumbnail in memory to the main window so the hub card shows it. */
  saveLastFrame(contents: WebContents, dataUrl: string): void {
    const entry = this.entryOf(contents)
    if (!entry) return
    broadcast('screen-window:last-frame', { hostId: entry.target.hostId, dataUrl })
  }

  /** Has the window's page hand its screen back, since only it knows its mode and quality now. */
  askBack(hostId: string): void {
    const window = this.byHost.get(hostId)?.window
    const contents = window ? liveContents(window) : null
    if (contents) sendEvent(contents, 'screen-window:asked-back', null)
  }

  /** Has the main window go on with it. This one stays until that one is connected. */
  giveBack(contents: WebContents, handover: ScreenHandover): void {
    const entry = this.entryOf(contents)
    if (!entry || handover.hostId !== entry.target.hostId) return
    sendCommand({ kind: 'show-screen', handover })
  }

  closeOf(contents: WebContents): void {
    const entry = this.entryOf(contents)
    if (entry) this.close(entry.target.hostId)
  }

  private entryOf(contents: WebContents): Entry | null {
    for (const entry of this.byHost.values()) {
      if (liveContents(entry.window) === contents) return entry
    }
    return null
  }

  private changed(): void {
    broadcast('screen-windows:changed', this.list())
  }

  private create(target: ScreenHandover, entry: Entry): BrowserWindow {
    const main = currentWindow()
    const { workArea } = main
      ? screen.getDisplayMatching(main.getBounds())
      : screen.getPrimaryDisplay()
    const width = Math.min(DEFAULT_SIZE.width, workArea.width)
    const height = Math.min(DEFAULT_SIZE.height, workArea.height)
    const step = (this.byHost.size % 6) * STEP
    const window = createScreenWindow({
      title: target.hostName,
      width,
      height,
      x: Math.round(workArea.x + (workArea.width - width) / 2 + step),
      y: Math.round(workArea.y + (workArea.height - height) / 2 + step),
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      webPreferences: {
        preload: join(__dirname, '../preload/screen.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // The picture goes on behind another window, as on a second display.
        backgroundThrottling: false,
        additionalArguments: [`--kettu-system-locale=${this.deps.systemLocale}`],
      },
    })
    const contents = window.webContents
    limitBroadcasts(contents, ['settings:changed', 'themes:changed'])
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // Its own page may reload, as the dev server asks after some changes; it goes nowhere else.
    contents.on('will-navigate', (event, url) => {
      if (rendererPage(url) !== 'screen') event.preventDefault()
    })
    contents.on('render-process-gone', () => window.destroy())
    window.once('ready-to-show', () => {
      entry.readyToShow = true
      if (!target.deferShow || entry.taken) window.show()
    })
    return window
  }
}

type ScreenIpcHandle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  handler: (
    caller: { event: IpcMainInvokeEvent; window: BrowserWindow | null },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

type ScreenIpcOn = <C extends keyof IpcSendContract>(
  channel: C,
  listener: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

/** Registers all IPC handlers for standalone screen windows. */
export function registerScreenWindowIpc(
  handle: ScreenIpcHandle,
  on: ScreenIpcOn,
  screenWindows: ScreenWindows,
): void {
  handle('screen-windows:list', 0, () => screenWindows.list())
  handle('screen-window:target', 0, ({ event }) => screenWindows.targetOf(event.sender))
  on('screen-window:open', (_, value) => {
    const handover = parseScreenHandover(value)
    if (handover) screenWindows.open(handover)
  })
  on('screen-window:focus', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.focus(hostId)
  })
  on('screen-window:ask-back', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.askBack(hostId)
  })
  on('screen-window:close', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.close(hostId)
  })
  on('screen-window:taken', (event) => screenWindows.setTaken(event.sender))
  on('screen-window:failed', (event, value) => {
    const error = parseScreenWindowError(value)
    if (error) screenWindows.reportFailed(event.sender, error)
  })
  on('screen-window:last-frame', (event, value) => {
    const dataUrl = parseScreenLastFrameDataUrl(value)
    if (dataUrl) screenWindows.saveLastFrame(event.sender, dataUrl)
  })
  on('screen-window:give-back', (event, value) => {
    const handover = parseScreenHandover(value)
    if (handover) screenWindows.giveBack(event.sender, handover)
  })
  on('screen-window:close-own', (event) => screenWindows.closeOf(event.sender))
}
