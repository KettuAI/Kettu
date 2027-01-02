// The windows that each show one tab of a side panel. They load the app's own page, told which tab
// it is for.

import { screen, type BrowserWindow, type IpcMainEvent, type WebContents } from 'electron'
import { parseComposerContent } from '@shared/composer-content'
import type { IpcInvokeChannel, IpcInvokeResult, IpcSendContract } from '@shared/ipc'
import { openSessionCommand } from '@shared/session-window'
import {
  parseScreenPoint,
  parseTabOutline,
  parseTabWindowId,
  parseTabWindowKey,
  parseTabWindowPage,
  parseTabWindowShape,
  parseTabWindowTarget,
  tabWindowArg,
  tabWindowKey,
  type ScreenPoint,
  type TabWindowKind,
  type TabWindowPage,
  type TabWindowShape,
  type TabWindowState,
  type TabWindowTarget,
} from '@shared/tab-window'
import { broadcast, sendCommand, sendEvent } from './events'
import {
  fitWindow,
  KeptWindows,
  parseSavedWindow,
  savedEntries,
  type SavedWindow,
} from './kept-windows'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { tabOutline } from './tab-outline'
import { bringForward, createTabWindow, mainWindow, sessionWindowOf } from './window'
import type { Rect, SavedWindowState, Size } from './window-bounds'

const SIZES: Record<TabWindowKind, Size> = {
  browser: { width: 1000, height: 760 },
  terminal: { width: 760, height: 480 },
  artifact: { width: 1000, height: 780 },
  files: { width: 1000, height: 740 },
  diff: { width: 940, height: 700 },
  git: { width: 1000, height: 720 },
  board: { width: 400, height: 680 },
  side: { width: 460, height: 660 },
  devices: { width: 420, height: 880 },
  requests: { width: 860, height: 660 },
  swarm: { width: 860, height: 660 },
  artifacts: { width: 480, height: 660 },
}
const MIN_SIZE: Size = { width: 360, height: 240 }
/** The room between a page's window and the one of what that page opened. */
const GAP = 12
/** Where in a new window the pointer that dropped its tab is. */
const GRIP = { x: 120, y: 22 }
const URL_LIMIT = 8192

export interface SavedTabWindow extends TabWindowTarget, SavedWindow {
  /** The address a page was at, which it opens again after a restart. */
  url: string | null
}

/**
 * Reads a parsed tab-windows.json, leaving out what does not hold together. A page's tab gets an id
 * no open one has: each run numbers its tabs anew, so its own may be another page's by now. No
 * session holds a device any longer once the app was closed.
 */
export function parseTabWindows(raw: unknown): SavedTabWindow[] {
  const entries = savedEntries(raw, (entry): SavedTabWindow | null => {
    const target = parseTabWindowTarget(entry)
    if (!target || target.kind === 'devices') return null
    const { url } = entry as Record<string, unknown>
    const address = typeof url === 'string' && url.length <= URL_LIMIT ? url : null
    return { ...target, ...parseSavedWindow(entry), url: address }
  })
  const windows = [...new Map(entries.map((entry) => [tabWindowKey(entry), entry])).values()]
  return windows.map((entry, at) =>
    entry.kind === 'browser' ? { ...entry, id: `earlier-${at}` } : entry,
  )
}

/** Where a window opens for what a page opened: beside the page's own, where there is room. */
export function besideWindow(from: Rect, size: Size, workArea: Rect): Rect {
  const right = from.x + from.width + GAP
  if (right + size.width <= workArea.x + workArea.width) {
    return fitWindow(right, from.y, size, workArea)
  }
  const left = from.x - GAP - size.width
  if (left >= workArea.x) return fitWindow(left, from.y, size, workArea)
  return fitWindow(from.x + 28, from.y + 28, size, workArea)
}

/** The browser's pages, whose tabs these windows show. */
export interface TabWindowPages {
  popOut(sessionId: string, tabId: string): boolean
  dock(tabId: string): void
  hasTab(tabId: string): boolean
  restoreTab(sessionId: string, url: string): string | null
}

/**
 * The content of a device's window once the device has this shape: its screen as large as it was,
 * lying on its side when the device turned.
 */
export function shapedContent(now: Size, shape: TabWindowShape, before?: TabWindowShape): Size {
  const { width, height, around } = shape
  const lies = width > height
  const turned = before !== undefined && before.width > before.height !== lies
  const held = before?.around ?? around
  const room = { width: now.width - held.width, height: now.height - held.height }
  const scale = turned
    ? Math.min(room.height / width, room.width / height)
    : Math.min(room.width / width, room.height / height)
  return {
    width: Math.round(width * scale + around.width),
    height: Math.round(height * scale + around.height),
  }
}

export class TabWindows extends KeptWindows<SavedTabWindow> {
  private pages: TabWindowPages | null = null
  private readonly shapes = new WeakMap<BrowserWindow, TabWindowShape>()

  constructor() {
    super('tab-windows.json', createLogger('tab-windows'))
  }

  /** Connects the built-in browser, whose pages move between its panes and these windows. */
  usePages(pages: TabWindowPages): void {
    this.pages = pages
  }

  list(): TabWindowState[] {
    return [...this.saved.values()].map((entry) => ({ ...tabOf(entry), pinned: entry.pinned }))
  }

  /** Opens a window for the tab, where it was dropped if it was, or shows the one it has. */
  open(target: TabWindowTarget, at: ScreenPoint | null = null): void {
    const window = this.windowOf(tabWindowKey(target))
    if (window) return void bringForward(window)
    if (target.kind === 'browser' && !this.popOut(target)) return
    const size = SIZES[target.kind]
    this.add({
      ...target,
      pinned: false,
      url: null,
      state: at ? dropped(at, size) : this.place(size),
    })
  }

  /** Opens a window for a tab that a page in such a window opened, beside that one. */
  openBeside({
    sessionId,
    tabId,
    beside,
    quiet,
  }: {
    sessionId: string
    tabId: string
    beside: string
    quiet: boolean
  }): void {
    const from = this.saved.get(tabWindowKey({ kind: 'browser', id: beside }))
    const window = from && this.windowOf(tabWindowKey(from))
    const size = SIZES.browser
    const state = window
      ? at(
          besideWindow(
            window.getBounds(),
            size,
            screen.getDisplayMatching(window.getBounds()).workArea,
          ),
        )
      : this.place(size)
    this.add(
      {
        kind: 'browser',
        id: tabId,
        sessionId,
        projectPath: from?.projectPath ?? null,
        pinned: from?.pinned === true,
        url: null,
        state,
      },
      quiet,
    )
  }

  /** Shows the window, at `page` of its tab when one is asked for. */
  show(key: string, page: TabWindowPage | null = null): void {
    const window = this.windowOf(key)
    const entry = this.saved.get(key)
    if (window) {
      bringForward(window)
      if (page !== null) sendEvent(liveContents(window), 'tab-window:page', page)
    } else if (entry && this.revive(entry)) this.create(entry, false)
  }

  /** Closes the window and shows its tab in the panel or the main area it came from. */
  async putBack(key: string): Promise<void> {
    const entry = this.saved.get(key)
    if (!entry || !(await this.close(key))) return
    sendCommand({ kind: 'show-tab', tab: tabOf(entry) })
  }

  /** The tab whose window's page `contents` is, or null. */
  targetOf(contents: WebContents): TabWindowTarget | null {
    return this.entryOf(contents)
  }

  /** The window a page of the browser has to itself, or null. */
  windowOfPage(tabId: string): BrowserWindow | null {
    return this.windowOf(tabWindowKey({ kind: 'browser', id: tabId }))
  }

  /** Whether `window` shows a page of the browser. */
  showsPage(window: BrowserWindow): boolean {
    const contents = liveContents(window)
    return contents !== null && this.entryOf(contents)?.kind === 'browser'
  }

  /**
   * Whether `window` is told what the user picked in a page: the one with the session, whose
   * composer takes it, and the page's own, which says so.
   */
  hearsPick(window: BrowserWindow, page: { sessionId: string; tabId: string }): boolean {
    return (
      window === (sessionWindowOf(page.sessionId) ?? mainWindow()) ||
      window === this.windowOfPage(page.tabId)
    )
  }

  /** The tab ended, and its window with it. */
  gone(kind: TabWindowKind, id: string): void {
    void this.close(tabWindowKey({ kind, id }))
  }

  /** The sessions ended, which takes the windows of their tabs along. */
  endSessions(sessionIds: readonly string[]): void {
    const ended = new Set(sessionIds)
    for (const [key, { sessionId }] of [...this.saved]) {
      if (sessionId !== null && ended.has(sessionId)) void this.close(key)
    }
  }

  /** A page in a window of its own is at another address, which a restart opens again. */
  pageMoved(tabId: string, url: string | null): void {
    const entry = this.saved.get(tabWindowKey({ kind: 'browser', id: tabId }))
    if (!entry || url === null || entry.url === url) return
    entry.url = url
    this.save()
  }

  /**
   * The window `contents` shows another tab of its session: the terminal that took the place of one
   * whose shell ended, or the side chat the user went on to.
   */
  renewed(contents: WebContents, id: string): void {
    const entry = this.entryOf(contents)
    if ((entry?.kind !== 'terminal' && entry?.kind !== 'side') || entry.id === id) return
    const from = tabWindowKey(entry)
    if (this.saved.has(tabWindowKey({ kind: entry.kind, id }))) return
    entry.id = id
    if (entry.beside === id) delete entry.beside
    this.rename(from, entry)
  }

  /** The terminal in the window `contents` is split with another one, or no longer. */
  split(contents: WebContents, beside: string | null): void {
    const entry = this.entryOf(contents)
    if (entry?.kind !== 'terminal' || (entry.beside ?? null) === beside) return
    if (beside === null) delete entry.beside
    else if (beside !== entry.id) entry.beside = beside
    this.save()
    this.tell()
  }

  /** A device's window takes the proportions of its screen, and keeps them as it is resized. */
  shape(contents: WebContents, told: TabWindowShape): void {
    const entry = this.entryOf(contents)
    const window = entry?.kind === 'devices' ? this.windowOf(tabWindowKey(entry)) : null
    if (!window) return
    // The page measures the room around the screen in its own pixels, which the zoom scales.
    const zoom = contents.getZoomFactor()
    const around = { width: told.around.width * zoom, height: told.around.height * zoom }
    const shape = { ...told, around }
    const before = this.shapes.get(window)
    this.shapes.set(window, shape)
    // Only macOS leaves the room around the screen out of the ratio.
    if (process.platform === 'darwin') {
      window.setAspectRatio(shape.width / shape.height, shape.around)
    }
    if (window.isMaximized() || window.isFullScreen()) return
    const { x, y, width, height } = window.getContentBounds()
    const size = shapedContent({ width, height }, shape, before)
    const { workArea } = screen.getDisplayMatching(window.getBounds())
    const left = x + (width - size.width) / 2
    window.setContentBounds(fitWindow(left, y, size, workArea))
  }

  /** Before the window goes: a page in it goes back to its session's window while both are there. */
  leave(window: BrowserWindow): void {
    for (const entry of this.saved.values()) {
      if (entry.kind === 'browser' && this.windowOf(tabWindowKey(entry)) === window) {
        this.pages?.dock(entry.id)
      }
    }
  }

  protected keyOf(entry: SavedTabWindow): string {
    return tabWindowKey(entry)
  }

  protected parse(raw: unknown): SavedTabWindow[] {
    return parseTabWindows(raw)
  }

  protected sizeOf({ kind }: SavedTabWindow): { size: Size; min: Size } {
    return { size: SIZES[kind], min: MIN_SIZE }
  }

  protected make(
    entry: SavedTabWindow,
    window: Parameters<KeptWindows<SavedTabWindow>['make']>[1],
  ): BrowserWindow {
    return createTabWindow({
      ...window,
      args: [tabWindowArg(tabOf(entry))],
    })
  }

  /** A page that is open goes back to its window; an earlier run's opens again at its address. */
  protected override revive(entry: SavedTabWindow): boolean {
    if (entry.kind !== 'browser') return true
    if (this.pages?.hasTab(entry.id)) return this.popOut(entry)
    if (entry.url === null || entry.sessionId === null) return false
    const id = this.pages?.restoreTab(entry.sessionId, entry.url) ?? null
    if (id === null) return false
    entry.id = id
    return this.popOut(entry)
  }

  protected tell(): void {
    broadcast('tab-windows:changed', this.list())
  }

  private popOut({ id, sessionId }: TabWindowTarget): boolean {
    return sessionId !== null && this.pages?.popOut(sessionId, id) === true
  }
}

/** The tab of an entry, without what only its window has. */
function tabOf(entry: SavedTabWindow): TabWindowTarget {
  const { kind, id, sessionId, projectPath, beside, diff, floated } = entry
  return {
    kind,
    id,
    sessionId,
    projectPath,
    ...(beside !== undefined ? { beside } : {}),
    ...(diff ? { diff } : {}),
    ...(floated ? { floated } : {}),
  }
}

function at(bounds: Rect): SavedWindowState {
  return { bounds, maximized: false }
}

/** Where a window opens for a tab dropped at `point`: its title row comes under the pointer. */
function dropped(point: ScreenPoint, size: Size): SavedWindowState {
  const { workArea } = screen.getDisplayNearestPoint(point)
  return at(fitWindow(point.x - GRIP.x, point.y - GRIP.y, size, workArea))
}

export const tabWindows = new TabWindows()

type Handle = <C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  handler: (
    caller: unknown,
    ...args: unknown[]
  ) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
) => void

type On = <C extends keyof IpcSendContract>(
  channel: C,
  listener: (event: IpcMainEvent, ...args: unknown[]) => void,
) => void

/** Registers what pages ask of the windows that each show one tab. */
export function registerTabWindowIpc(handle: Handle, on: On, windows = tabWindows): void {
  handle('tab-windows:list', 0, () => windows.list())
  handle('tab-window:close', 1, (_, value) => {
    const key = parseTabWindowKey(value)
    if (key === null) throw new Error('A tab window must be named by its tab')
    return windows.close(key)
  })
  on('tab-window:open', (_, value, point) => {
    const target = parseTabWindowTarget(value)
    if (target) windows.open(target, parseScreenPoint(point))
  })
  on('tab-window:show', (_, value, page) => {
    const key = parseTabWindowKey(value)
    if (key) windows.show(key, parseTabWindowPage(page))
  })
  on('tab-window:put-back', (_, value) => {
    const key = parseTabWindowKey(value)
    if (key) void windows.putBack(key)
  })
  on('tab-window:pin', (_, value, pinned) => {
    const key = parseTabWindowKey(value)
    if (key && typeof pinned === 'boolean') windows.pin(key, pinned)
  })
  on('tab-window:show-session', (event) => {
    const target = windows.targetOf(event.sender)
    if (target?.sessionId) sendCommand(openSessionCommand(target.sessionId))
  })
  on('tab-window:compose', (event, value) => {
    const content = value === null ? null : parseComposerContent(value)
    if (content === null && value !== null) return
    const target = windows.targetOf(event.sender)
    if (!target?.sessionId) return
    const { kind, id, sessionId, projectPath } = target
    sendCommand(
      {
        kind: 'compose-tab',
        tab: { kind, id, sessionId, projectPath },
        content,
      },
      { quiet: true },
    )
  })
  on('tab-window:renewed', (event, value) => {
    const id = parseTabWindowId(value)
    if (id) windows.renewed(event.sender, id)
  })
  on('tab-window:split', (event, value) => {
    const beside = value === null ? null : parseTabWindowId(value)
    if (beside !== null || value === null) windows.split(event.sender, beside)
  })
  on('tab-window:shape', (event, value) => {
    const shape = parseTabWindowShape(value)
    if (shape) windows.shape(event.sender, shape)
  })
  on('tab-window:outline', (event, value) => tabOutline.show(event.sender, parseTabOutline(value)))
}
