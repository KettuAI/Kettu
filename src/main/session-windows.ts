// The windows that each show one session, apart from the main window. They load the app's own page,
// told which session it is for.

import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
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
import { KeptWindows, parseSavedWindow, savedEntries, type SavedWindow } from './kept-windows'
import { createLogger } from './log'
import { tabWindows } from './tab-windows'
import { bringForward, createSessionWindow } from './window'
import type { Size } from './window-bounds'

/** Wide enough for the side panel to open beside the thread. */
const SIZE: Size = { width: 920, height: 820 }
const MIN_SIZE: Size = { width: 420, height: 480 }

export interface SavedSessionWindow extends SessionWindowTarget, SavedWindow {}

/** Reads a parsed session-windows.json, leaving out what does not hold together. */
export function parseSessionWindows(raw: unknown): SavedSessionWindow[] {
  const entries = savedEntries(raw, (entry): SavedSessionWindow | null => {
    const target = parseSessionWindowTarget(entry)
    return target && { ...target, ...parseSavedWindow(entry) }
  })
  return [...new Map(entries.map((entry) => [entry.sessionId, entry])).values()]
}

export class SessionWindows extends KeptWindows<SavedSessionWindow> {
  constructor() {
    super('session-windows.json', createLogger('session-windows'))
  }

  /** Every session with a window, those included that come back once the main window shows. */
  list(): SessionWindowState[] {
    return [...this.saved.values()].map(({ sessionId, pinned }) => ({ sessionId, pinned }))
  }

  /** Shows the session's window, which there is only one of. */
  open(target: SessionWindowTarget): void {
    const window = this.windowOf(target.sessionId)
    if (window) bringForward(window)
    else this.add({ ...target, pinned: false, state: this.place(SIZE) })
  }

  show(sessionId: string, place: SessionWindowPlace): void {
    const window = this.windowOf(sessionId)
    if (!window) {
      const entry = this.saved.get(sessionId)
      if (entry) this.create(entry, false)
      return
    }
    // Its page has the session in view already: a command is only for a place in it.
    if (Object.keys(place).length > 0) sendCommand(openSessionCommand(sessionId, place))
    else bringForward(window)
  }

  async putBack(sessionId: string): Promise<void> {
    if (!this.saved.has(sessionId)) return
    if (await this.close(sessionId)) sendCommand(openSessionCommand(sessionId))
  }

  /** The session whose window's page `contents` is, or null. */
  sessionOf(contents: WebContents): string | null {
    return this.entryOf(contents)?.sessionId ?? null
  }

  /** Archives the session in the main window, whose Undo outlives the session's own. */
  async archive(sessionId: string, subSessions: boolean): Promise<void> {
    if (!(await this.close(sessionId))) return
    sendCommand({ ...openSessionCommand(sessionId), kind: 'archive-session', subSessions })
  }

  protected keyOf({ sessionId }: SavedSessionWindow): string {
    return sessionId
  }

  protected parse(raw: unknown): SavedSessionWindow[] {
    return parseSessionWindows(raw)
  }

  protected sizeOf(): { size: Size; min: Size } {
    return { size: SIZE, min: MIN_SIZE }
  }

  protected make(
    { sessionId, projectPath }: SavedSessionWindow,
    kind: Parameters<KeptWindows<SavedSessionWindow>['make']>[1],
  ): BrowserWindow {
    return createSessionWindow(sessionId, {
      ...kind,
      args: [sessionWindowArg({ sessionId, projectPath })],
    })
  }

  protected tell(): void {
    broadcast('session-windows:changed', this.list())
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
    // A tab's window has no place for a view either.
    const own = windows.sessionOf(event.sender) ?? tabWindows.targetOf(event.sender)
    if (view && own) sendCommand({ kind: 'show-view', view })
  })
  on('session-window:archive', (event, subSessions) => {
    const sessionId = windows.sessionOf(event.sender)
    if (sessionId && typeof subSessions === 'boolean') void windows.archive(sessionId, subSessions)
  })
}
