// The windows that each show one session, apart from the main window: which there are, where they
// are, and what a launch brings back. They load the app's own page, told which session it is for.

import { join } from 'node:path'
import {
  app,
  screen,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron'
import type { IpcInvokeChannel, IpcInvokeResult, IpcSendContract } from '@shared/ipc'
import {
  openSessionCommand,
  parseSessionWindowId,
  parseSessionWindowPlace,
  parseSessionWindowTarget,
  parseSessionWindowView,
  sessionWindowArg,
  type SessionWindowPlace,
  type SessionWindowState,
  type SessionWindowTarget,
} from '@shared/session-window'
import { broadcast, sendCommand } from './events'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from './json-file'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import {
  bringForward,
  createSessionWindow,
  mainWindow,
  pinSessionWindow,
  sessionWindowOf,
  WindowStateStore,
} from './window'
import { parseWindowState, type Rect, type SavedWindowState, type Size } from './window-bounds'

const log = createLogger('session-windows')

const FILE = 'session-windows.json'
/** Wide enough for the side panel to open beside the thread. */
const DEFAULT_SIZE: Size = { width: 920, height: 820 }
const MIN_SIZE: Size = { width: 420, height: 480 }
/** How far the next window sits from the one opened before it. */
const STEP = 28
/** How many a file may hold, so a damaged one cannot open windows without end. */
const MAX_SAVED = 32

export interface SavedSessionWindow extends SessionWindowTarget {
  pinned: boolean
  state: SavedWindowState | null
}

interface OpenWindow {
  window: BrowserWindow
  /** Answers the call that asked for the window to close. */
  closing: ((closed: boolean) => void) | null
}

/** Reads a parsed session-windows.json, leaving out what does not hold together. */
export function parseSessionWindows(raw: unknown): SavedSessionWindow[] {
  if (typeof raw !== 'object' || raw === null) return []
  const { version, windows } = raw as Record<string, unknown>
  if (version !== 1 || !Array.isArray(windows)) return []
  const saved = new Map<string, SavedSessionWindow>()
  for (const entry of windows.slice(0, MAX_SAVED)) {
    const target = parseSessionWindowTarget(entry)
    if (!target) continue
    const { pinned, state } = entry as Record<string, unknown>
    saved.set(target.sessionId, {
      ...target,
      pinned: pinned === true,
      state: parseWindowState(
        typeof state === 'object' && state !== null ? { version: 1, ...state } : null,
      ),
    })
  }
  return [...saved.values()]
}

/** Where a new window opens: in the middle of `around`, a step further for each one open already. */
export function newWindowBounds(around: Rect, workArea: Rect, open: number): Rect {
  const width = Math.min(DEFAULT_SIZE.width, workArea.width)
  const height = Math.min(DEFAULT_SIZE.height, workArea.height)
  const step = ((open % 6) + 1) * STEP
  const within = (at: number, low: number, room: number): number =>
    Math.round(Math.max(low, Math.min(at, low + Math.max(0, room))))
  return {
    x: within(around.x + (around.width - width) / 2 + step, workArea.x, workArea.width - width),
    y: within(around.y + (around.height - height) / 2 + step, workArea.y, workArea.height - height),
    width,
    height,
  }
}

export class SessionWindows {
  private readonly saved = new Map<string, SavedSessionWindow>()
  private readonly open_ = new Map<string, OpenWindow>()
  private writer: Pick<JsonFileWriter, 'schedule' | 'flush'> | null = null
  private leaving: () => boolean = () => false
  private setAside = false
  private pinsChanged: () => void = () => {}

  /** Reads the windows the last run left open, unless a launch is to start afresh. */
  async load(
    userData: string,
    { leaving, restore }: { leaving: () => boolean; restore: boolean },
  ): Promise<void> {
    const path = join(userData, FILE)
    this.leaving = leaving
    this.writer = new JsonFileWriter(path, log)
    const read = await readJsonFile(path)
    if (read.kind !== 'ok') return
    if (!restore) return this.save()
    for (const entry of parseSessionWindows(read.value)) this.saved.set(entry.sessionId, entry)
  }

  /** Every session with a window, those included that come back once the main window shows. */
  list(): SessionWindowState[] {
    return [...this.saved.values()].map(({ sessionId, pinned }) => ({ sessionId, pinned }))
  }

  /** Brings the windows back once the user sees the main window, which a login may start minimized. */
  restoreBeside(main: BrowserWindow): void {
    const seen = (): void => {
      if (main.isDestroyed() || !main.isVisible() || main.isMinimized()) return
      main.off('show', soon)
      main.off('restore', soon)
      this.restore()
    }
    const soon = (): void => void setImmediate(seen)
    main.on('show', soon)
    main.on('restore', soon)
  }

  /** Opens the windows that were open and are not now, without taking the focus. */
  restore(): void {
    this.setAside = false
    for (const entry of [...this.saved.values()]) {
      if (!this.open_.has(entry.sessionId)) this.create(entry, true)
    }
  }

  /** The app goes on without windows: those open now come back with the main window. */
  putAside(): void {
    this.setAside = true
  }

  /** Shows the session's window, which there is only one of. */
  open(target: SessionWindowTarget): void {
    const window = sessionWindowOf(target.sessionId)
    if (window) {
      bringForward(window)
      return
    }
    const entry: SavedSessionWindow = {
      ...target,
      pinned: false,
      state: { bounds: this.place(), maximized: false },
    }
    this.saved.set(target.sessionId, entry)
    this.create(entry, false)
    this.save()
  }

  show(sessionId: string, place: SessionWindowPlace): void {
    const window = sessionWindowOf(sessionId)
    if (!window) {
      const entry = this.saved.get(sessionId)
      if (entry) this.create(entry, false)
      return
    }
    // Its page has the session in view already: a command is only for a place in it.
    if (Object.keys(place).length > 0) sendCommand(openSessionCommand(sessionId, place))
    else bringForward(window)
  }

  close(sessionId: string): Promise<boolean> {
    const open = this.open_.get(sessionId)
    if (!open) {
      if (this.saved.delete(sessionId)) {
        this.save()
        this.changed()
      }
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      open.closing?.(false)
      open.closing = resolve
      open.window.close()
    })
  }

  /** The user kept the window for its unsaved edits, so whoever asked for it to close hears no. */
  kept(window: BrowserWindow): void {
    for (const open of this.open_.values()) {
      if (open.window !== window) continue
      open.closing?.(false)
      open.closing = null
    }
  }

  async putBack(sessionId: string): Promise<void> {
    if (!this.saved.has(sessionId)) return
    if (await this.close(sessionId)) sendCommand(openSessionCommand(sessionId))
  }

  pin(sessionId: string, pinned: boolean): void {
    const entry = this.saved.get(sessionId)
    const window = sessionWindowOf(sessionId)
    if (!entry || !window || entry.pinned === pinned) return
    entry.pinned = pinned
    pinSessionWindow(window, pinned)
    this.pinsChanged()
    this.changed()
    this.save()
  }

  /** Turns the pin of the session window `window` on or off; false for any other window. */
  togglePin(window: BrowserWindow | null): boolean {
    for (const [sessionId, open] of this.open_) {
      if (open.window !== window) continue
      this.pin(sessionId, !this.pinOf(window))
      return true
    }
    return false
  }

  /** Whether the session window `window` is pinned; null for any other window. */
  pinOf(window: BrowserWindow | null): boolean | null {
    for (const [sessionId, open] of this.open_) {
      if (open.window === window) return this.saved.get(sessionId)?.pinned === true
    }
    return null
  }

  /** Calls `sync` when the pin of the window in front may be another: the menu shows that one. */
  followPins(sync: () => void): void {
    this.pinsChanged = sync
    app.on('browser-window-focus', sync)
  }

  /** The session whose window's page `contents` is, or null. */
  sessionOf(contents: WebContents): string | null {
    for (const [sessionId, { window }] of this.open_) {
      if (liveContents(window) === contents) return sessionId
    }
    return null
  }

  /** Archives the session in the main window, whose Undo outlives the session's own. */
  async archive(sessionId: string, subSessions: boolean): Promise<void> {
    if (!(await this.close(sessionId))) return
    sendCommand({ ...openSessionCommand(sessionId), kind: 'archive-session', subSessions })
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    return this.writer?.flush(options) ?? Promise.resolve()
  }

  private place(): Rect {
    const main = mainWindow()
    const display = main
      ? screen.getDisplayMatching(main.getBounds())
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const around = main?.isVisible() ? main.getBounds() : display.workArea
    return newWindowBounds(around, display.workArea, this.open_.size)
  }

  private create(entry: SavedSessionWindow, quiet: boolean): void {
    const { sessionId, projectPath } = entry
    const state = new WindowStateStore(
      entry.state,
      {
        schedule: (value) => {
          entry.state = parseWindowState(value)
          this.save()
        },
        flush: () => Promise.resolve(),
      },
      { size: DEFAULT_SIZE, min: MIN_SIZE },
    )
    const window = createSessionWindow(sessionId, {
      state,
      min: MIN_SIZE,
      args: [sessionWindowArg({ sessionId, projectPath })],
      onTop: () => entry.pinned,
      quiet,
    })
    const open: OpenWindow = { window, closing: null }
    this.open_.set(sessionId, open)
    window.once('closed', () => {
      this.open_.delete(sessionId)
      if (!this.leaving() && !this.setAside) {
        this.saved.delete(sessionId)
        this.save()
      }
      this.changed()
      open.closing?.(true)
    })
    this.changed()
  }

  private changed(): void {
    if (!this.leaving()) broadcast('session-windows:changed', this.list())
  }

  private save(): void {
    this.writer?.schedule({ version: 1, windows: [...this.saved.values()] })
  }
}

export const sessionWindows = new SessionWindows()

type Handle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  handler: (
    caller: { event: IpcMainInvokeEvent; window: BrowserWindow | null },
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

type On = <C extends keyof IpcSendContract>(
  channel: C,
  listener: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

/** Registers what pages ask of the windows that each show one session. */
export function registerSessionWindowIpc(handle: Handle, on: On, windows = sessionWindows): void {
  handle('session-windows:list', 0, () => windows.list())
  handle('session-window:close', 1, (_, value) => {
    const sessionId = parseSessionWindowId(value)
    if (sessionId === null) throw new Error('A session id must be a string')
    return windows.close(sessionId)
  })
  on('session-window:open', (_, value) => {
    const target = parseSessionWindowTarget(value)
    if (target) windows.open(target)
  })
  on('session-window:show', (_, value, place) => {
    const sessionId = parseSessionWindowId(value)
    if (sessionId) windows.show(sessionId, parseSessionWindowPlace(place))
  })
  on('session-window:put-back', (_, value) => {
    const sessionId = parseSessionWindowId(value)
    if (sessionId) void windows.putBack(sessionId)
  })
  on('session-window:pin', (_, value, pinned) => {
    const sessionId = parseSessionWindowId(value)
    if (sessionId && typeof pinned === 'boolean') windows.pin(sessionId, pinned)
  })
  on('session-window:show-in-main', (event, value) => {
    const view = parseSessionWindowView(value)
    if (view && windows.sessionOf(event.sender)) sendCommand({ kind: 'show-view', view })
  })
  on('session-window:archive', (event, subSessions) => {
    const sessionId = windows.sessionOf(event.sender)
    if (sessionId && typeof subSessions === 'boolean') void windows.archive(sessionId, subSessions)
  })
}
