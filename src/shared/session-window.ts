// One session in a window of its own, beside the app's main window. A session shows in one place
// only, so while it has a window the main window leads to that window instead of showing it too.

import { hostOfSessionKey, rawSessionId } from './session-keys'

/** The session a window shows, by its key in the page's stores. */
export interface SessionWindowTarget {
  sessionId: string
  projectPath: string
}

/** One open window, as every page hears of it. */
export interface SessionWindowState {
  sessionId: string
  /** Whether it stays above other apps' windows, which each window has for itself. */
  pinned: boolean
}

/** What to bring into view in a session's window. */
export interface SessionWindowPlace {
  entryId?: string
  pendingFolder?: true
  sideSessionId?: string
  /** An artifact to open beside the thread. */
  artifactId?: string
}

/** A view a session's window has no place for, which the main window shows instead. */
export interface SessionWindowView {
  /** The main view, a view of New session's pane, or null when only Settings opens. */
  main: { kind: string } | null
  projectPath: string | null
  settings: { section: string | null; item: string | null; row?: string } | null
  /** What opens in the side panel of a session, asked for from the window of one of its tabs. */
  panel?: { sessionId: string; projectPath: string; open: { kind: string } }
}

export interface SessionWindowsPart {
  /** Sessions in windows of their own, which only the desktop app has. */
  sessionWindows?: SessionWindowsApi
}

/** What a page does with these windows, as `window.kettu.sessionWindows`. */
export interface SessionWindowsApi {
  /** The session this window is for; null in the main window. */
  own: SessionWindowTarget | null
  list(): Promise<SessionWindowState[]>
  onChanged(listener: (windows: SessionWindowState[]) => void): () => void
  /** Opens a window for the session, or shows the one it has. */
  open(target: SessionWindowTarget): void
  /** Shows the session's window, at a place in the session when one is given. */
  show(sessionId: string, place?: SessionWindowPlace): void
  /** Closes the session's window; false when the user kept it for its unsaved edits. */
  close(sessionId: string): Promise<boolean>
  /** Closes the session's window and opens the session in the main window. */
  putBack(sessionId: string): void
  pin(sessionId: string, pinned: boolean): void
  /**
   * From a session's window: closes it and archives its session in the main window, which stays to
   * offer Undo. The user said before whether its sub-sessions go too.
   */
  archive(subSessions: boolean): void
  /** From a session's window: shows a view in the main window. */
  showInMain(view: SessionWindowView): void
}

export interface SessionWindowInvokes {
  'session-windows:list': { args: []; result: SessionWindowState[] }
  'session-window:close': { args: [sessionId: string]; result: boolean }
}

export interface SessionWindowEvents {
  'session-windows:changed': SessionWindowState[]
}

export interface SessionWindowSends {
  'session-window:open': [target: SessionWindowTarget]
  'session-window:show': [sessionId: string, place: SessionWindowPlace]
  'session-window:put-back': [sessionId: string]
  'session-window:pin': [sessionId: string, pinned: boolean]
  'session-window:archive': [subSessions: boolean]
  'session-window:show-in-main': [view: SessionWindowView]
}

/** The argument that tells a window's preload which session it is for. */
export const SESSION_WINDOW_ARG = '--kettu-session-window='

const KEY_LIMIT = 512
const PATH_LIMIT = 8192
const VIEW_LIMIT = 65_536
const KIND = /^[a-z][a-z-]{0,39}$/

function text(value: unknown, limit: number): string | null {
  return typeof value === 'string' && value.trim() !== '' && value.length <= limit ? value : null
}

/** The session key a page sent, or null when it is none. */
export function parseSessionWindowId(value: unknown): string | null {
  return text(value, KEY_LIMIT)
}

/** What a page sent to open a window for, or null when it does not hold together. */
export function parseSessionWindowTarget(value: unknown): SessionWindowTarget | null {
  if (typeof value !== 'object' || value === null) return null
  const { sessionId, projectPath } = value as Record<string, unknown>
  const id = parseSessionWindowId(sessionId)
  if (id === null || typeof projectPath !== 'string' || projectPath.length > PATH_LIMIT) return null
  return { sessionId: id, projectPath }
}

export function parseSessionWindowPlace(value: unknown): SessionWindowPlace {
  if (typeof value !== 'object' || value === null) return {}
  const { entryId, sideSessionId, artifactId, pendingFolder } = value as Record<string, unknown>
  const entry = text(entryId, KEY_LIMIT)
  const side = text(sideSessionId, KEY_LIMIT)
  const artifact = text(artifactId, KEY_LIMIT)
  return {
    ...(entry ? { entryId: entry } : {}),
    ...(pendingFolder === true && !entry && !side && !artifact ? { pendingFolder: true } : {}),
    ...(side ? { sideSessionId: side } : {}),
    ...(artifact ? { artifactId: artifact } : {}),
  }
}

/**
 * The view a session's window sent on, as plain data of a bounded size, or null. The main window's
 * page shares the sender's code, so only the shape every view has is checked here.
 */
export function parseSessionWindowView(value: unknown): SessionWindowView | null {
  if (typeof value !== 'object' || value === null) return null
  let plain: Record<string, unknown>
  try {
    const json = JSON.stringify(value)
    if (json.length > VIEW_LIMIT) return null
    plain = JSON.parse(json) as Record<string, unknown>
  } catch {
    return null
  }
  const { main, projectPath, settings } = plain
  let view: SessionWindowView['main'] = null
  if (main !== null && main !== undefined) {
    if (typeof main !== 'object' || Array.isArray(main)) return null
    const { kind } = main as Record<string, unknown>
    if (typeof kind !== 'string' || !KIND.test(kind)) return null
    view = main as { kind: string }
  }
  let page: SessionWindowView['settings'] = null
  if (settings !== null && settings !== undefined) {
    if (typeof settings !== 'object') return null
    const { section, item, row } = settings as Record<string, unknown>
    const at = text(row, KEY_LIMIT)
    page = {
      section: text(section, KEY_LIMIT),
      item: text(item, KEY_LIMIT),
      ...(at ? { row: at } : {}),
    }
  }
  const panel = parsePanel(plain['panel'])
  if (view === null && page === null && panel === null) return null
  return {
    main: view,
    projectPath: typeof projectPath === 'string' ? projectPath.slice(0, PATH_LIMIT) : null,
    settings: page,
    ...(panel ? { panel } : {}),
  }
}

/** Of plain data, which the receiving page reads as its own code sent it. */
function parsePanel(value: unknown): NonNullable<SessionWindowView['panel']> | null {
  if (typeof value !== 'object' || value === null) return null
  const { open, ...session } = value as Record<string, unknown>
  const target = parseSessionWindowTarget(session)
  if (!target || typeof open !== 'object' || open === null) return null
  const { kind } = open as Record<string, unknown>
  return typeof kind === 'string' && KIND.test(kind)
    ? { ...target, open: open as { kind: string } }
    : null
}

/** The preload argument for a session's window. */
export function sessionWindowArg(target: SessionWindowTarget): string {
  return SESSION_WINDOW_ARG + encodeURIComponent(JSON.stringify(target))
}

/** The session a window's arguments name, or null in the main window. */
export function readSessionWindowArg(args: readonly string[]): SessionWindowTarget | null {
  const arg = args.find((a) => a.startsWith(SESSION_WINDOW_ARG))
  if (!arg) return null
  try {
    return parseSessionWindowTarget(
      JSON.parse(decodeURIComponent(arg.slice(SESSION_WINDOW_ARG.length))),
    )
  } catch {
    return null
  }
}

/** The command that opens a session, which names its computer beside its own id. */
export function openSessionCommand(
  sessionId: string,
  place: SessionWindowPlace = {},
): { kind: 'open-session'; sessionId: string; hostId?: string } & SessionWindowPlace {
  const hostId = hostOfSessionKey(sessionId)
  return {
    kind: 'open-session',
    sessionId: rawSessionId(sessionId),
    ...(hostId !== null ? { hostId } : {}),
    ...place,
  }
}
