// The windows beside the main one that a launch brings back: which there are, where they are and
// which stay on top. What they show is for the kinds of windows built on this.

import { join } from 'node:path'
import { app, screen, type BrowserWindow, type WebContents } from 'electron'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from './json-file'
import { liveContents } from './live-contents'
import type { createLogger } from './log'
import { mainWindow, pinOwnWindow, WindowStateStore } from './window'
import { parseWindowState, type Rect, type SavedWindowState, type Size } from './window-bounds'

/** How far the next window sits from the one opened before it. */
const STEP = 28
/** How many a file may hold, so a damaged one cannot open windows without end. */
export const MAX_SAVED = 32

/** What a file keeps of every window. */
export interface SavedWindow {
  pinned: boolean
  state: SavedWindowState | null
}

interface OpenWindow {
  window: BrowserWindow
  /** Answers the call that asked for the window to close. */
  closing: ((closed: boolean) => void) | null
}

/** Reads what a file keeps of every window from one of its entries. */
export function parseSavedWindow(entry: unknown): SavedWindow {
  const { pinned, state } = (entry ?? {}) as Record<string, unknown>
  return {
    pinned: pinned === true,
    state: parseWindowState(
      typeof state === 'object' && state !== null ? { version: 1, ...state } : null,
    ),
  }
}

function within(at: number, low: number, room: number): number {
  return Math.round(Math.max(low, Math.min(at, low + Math.max(0, room))))
}

/** A window of `size` with its corner at `x`, `y`, moved and made smaller to fit its screen. */
export function fitWindow(x: number, y: number, size: Size, workArea: Rect): Rect {
  const width = Math.min(size.width, workArea.width)
  const height = Math.min(size.height, workArea.height)
  return {
    x: within(x, workArea.x, workArea.width - width),
    y: within(y, workArea.y, workArea.height - height),
    width,
    height,
  }
}

/** Where a new window opens: in the middle of `around`, a step further for each one open already. */
export function newWindowBounds(around: Rect, workArea: Rect, open: number, size: Size): Rect {
  const width = Math.min(size.width, workArea.width)
  const height = Math.min(size.height, workArea.height)
  const step = ((open % 6) + 1) * STEP
  return fitWindow(
    around.x + (around.width - width) / 2 + step,
    around.y + (around.height - height) / 2 + step,
    size,
    workArea,
  )
}

export abstract class KeptWindows<Entry extends SavedWindow> {
  protected readonly saved = new Map<string, Entry>()
  private readonly windows = new Map<string, OpenWindow>()
  private writer: Pick<JsonFileWriter, 'schedule' | 'flush'> | null = null
  private leaving: () => boolean = () => false
  private setAside = false
  private pinsChanged: () => void = () => {}

  constructor(
    private readonly file: string,
    private readonly log: ReturnType<typeof createLogger>,
  ) {}

  /** What names the window of an entry, which there is only one of. */
  protected abstract keyOf(entry: Entry): string
  protected abstract parse(raw: unknown): Entry[]
  protected abstract sizeOf(entry: Entry): { size: Size; min: Size }
  protected abstract make(
    entry: Entry,
    kind: { state: WindowStateStore; min: Size; onTop: () => boolean; quiet: boolean },
  ): BrowserWindow
  /** Tells every page which windows there are now. */
  protected abstract tell(): void

  /** Readies what a launch's window shows; false when that is gone, and the window with it. */
  protected revive(entry: Entry): boolean {
    void entry
    return true
  }

  /** Reads the windows the last run left open, unless a launch is to start afresh. */
  async load(
    userData: string,
    { leaving, restore }: { leaving: () => boolean; restore: boolean },
  ): Promise<void> {
    const path = join(userData, this.file)
    this.leaving = leaving
    this.writer = new JsonFileWriter(path, this.log)
    const read = await readJsonFile(path)
    if (read.kind !== 'ok') return
    if (!restore) return this.save()
    for (const entry of this.parse(read.value)) this.saved.set(this.keyOf(entry), entry)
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
    for (const [key, entry] of [...this.saved]) {
      if (this.windows.has(key)) continue
      this.saved.delete(key)
      if (!this.revive(entry)) continue
      this.saved.set(this.keyOf(entry), entry)
      this.create(entry, true)
    }
    this.save()
  }

  /** The app goes on without windows: those open now come back with the main window. */
  putAside(): void {
    this.setAside = true
  }

  close(key: string): Promise<boolean> {
    const open = this.windows.get(key)
    if (!open) {
      if (this.saved.delete(key)) {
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
    for (const open of this.windows.values()) {
      if (open.window !== window) continue
      open.closing?.(false)
      open.closing = null
    }
  }

  pin(key: string, pinned: boolean): void {
    const entry = this.saved.get(key)
    const window = this.windowOf(key)
    if (!entry || !window || entry.pinned === pinned) return
    entry.pinned = pinned
    pinOwnWindow(window, pinned)
    this.pinsChanged()
    this.changed()
    this.save()
  }

  /** Turns the pin of `window` on or off; false when it is none of these. */
  togglePin(window: BrowserWindow | null): boolean {
    const key = this.keyOfWindow(window)
    if (key === null) return false
    this.pin(key, !this.pinOf(window))
    return true
  }

  /** Whether `window` is pinned; null when it is none of these. */
  pinOf(window: BrowserWindow | null): boolean | null {
    const key = this.keyOfWindow(window)
    return key === null ? null : this.saved.get(key)?.pinned === true
  }

  /** Calls `sync` when the pin of the window in front may be another: the menu shows that one. */
  followPins(sync: () => void): void {
    this.pinsChanged = sync
    app.on('browser-window-focus', sync)
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    return this.writer?.flush(options) ?? Promise.resolve()
  }

  /** The window an entry has now, or null. */
  protected windowOf(key: string): BrowserWindow | null {
    return this.windows.get(key)?.window ?? null
  }

  /** What `contents` is the page of, or null. */
  protected entryOf(contents: WebContents): Entry | null {
    for (const [key, { window }] of this.windows) {
      if (liveContents(window) === contents) return this.saved.get(key) ?? null
    }
    return null
  }

  /** Keeps a window for the entry from now on, and opens it. */
  protected add(entry: Entry, quiet = false): void {
    this.saved.set(this.keyOf(entry), entry)
    this.create(entry, quiet)
    this.save()
  }

  /** An open window goes by the entry's new key. */
  protected rename(from: string, entry: Entry): void {
    const open = this.windows.get(from)
    if (!open) return
    this.windows.delete(from)
    this.saved.delete(from)
    this.windows.set(this.keyOf(entry), open)
    this.saved.set(this.keyOf(entry), entry)
    this.save()
    this.changed()
  }

  /** Where a new window goes, near the main one. */
  protected place(size: Size): SavedWindowState {
    const main = mainWindow()
    const display = main
      ? screen.getDisplayMatching(main.getBounds())
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const around = main?.isVisible() ? main.getBounds() : display.workArea
    const bounds = newWindowBounds(around, display.workArea, this.windows.size, size)
    return { bounds, maximized: false }
  }

  protected create(entry: Entry, quiet: boolean): void {
    const { size, min } = this.sizeOf(entry)
    const state = new WindowStateStore(
      entry.state,
      {
        schedule: (value) => {
          entry.state = parseWindowState(value)
          this.save()
        },
        flush: () => Promise.resolve(),
      },
      { size, min },
    )
    const window = this.make(entry, { state, min, onTop: () => entry.pinned, quiet })
    const open: OpenWindow = { window, closing: null }
    this.windows.set(this.keyOf(entry), open)
    window.once('closed', () => {
      const key = this.keyOf(entry)
      this.windows.delete(key)
      if (!this.leaving() && !this.setAside) {
        this.saved.delete(key)
        this.save()
      }
      this.changed()
      open.closing?.(true)
    })
    this.changed()
  }

  protected save(): void {
    this.writer?.schedule({ version: 1, windows: [...this.saved.values()] })
  }

  private changed(): void {
    if (!this.leaving()) this.tell()
  }

  private keyOfWindow(window: BrowserWindow | null): string | null {
    for (const [key, open] of this.windows) if (open.window === window) return key
    return null
  }
}

/** The entries of a parsed file, each read with `parse`, which leaves out what does not hold together. */
export function savedEntries<Entry>(
  raw: unknown,
  parse: (entry: unknown) => Entry | null,
): Entry[] {
  if (typeof raw !== 'object' || raw === null) return []
  const { version, windows } = raw as Record<string, unknown>
  if (version !== 1 || !Array.isArray(windows)) return []
  return windows.slice(0, MAX_SAVED).flatMap((entry) => parse(entry) ?? [])
}
