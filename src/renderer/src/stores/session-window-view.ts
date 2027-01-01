import { readJson, removeKey, writeJson } from '@renderer/lib/storage'
import type { ReadingPosition } from '@renderer/features/session/reading-position'
import { ownSession, ownTab } from '@renderer/lib/window-role'
import { panelOfTab } from './tab-window-view'

// What a session's window keeps of its view, apart from the main window's, and how the two hand
// the session's side panel and reading position to each other.

export const MAIN_VIEW_KEY = 'view:v1'
const VIEW = 'session-window:v1:'
const READING = 'session-window-reading:v1:'

/** The maps of a saved view that have an entry per panel. */
const PANEL_MAPS = [
  'sidePanes',
  'sideLast',
  'sideTabs',
  'sideOrder',
  'sideDocs',
  'sideDoc',
  'sideFile',
  'bottomTerminals',
  'floatingBoardOpen',
] as const

type SavedView = Record<string, unknown>

/** Where this window keeps its view; null for a tab's window, whose view nothing else goes by. */
export function viewStorageKey(): string | null {
  if (ownTab()) return null
  const own = ownSession()
  return own ? VIEW + own.sessionId : MAIN_VIEW_KEY
}

function readView(key: string): SavedView {
  const saved = readJson<unknown>(key, {})
  return typeof saved === 'object' && saved !== null ? (saved as SavedView) : {}
}

function placements({ terminalPlacement, boardPlacement }: SavedView): SavedView {
  return {
    ...(terminalPlacement !== undefined ? { terminalPlacement } : {}),
    ...(boardPlacement !== undefined ? { boardPlacement } : {}),
  }
}

/** The panel of `sessionId` in a saved view, and no other. */
function panelIn(view: SavedView, sessionId: string): SavedView {
  return Object.fromEntries(
    PANEL_MAPS.map((name) => {
      const map = view[name]
      const has = typeof map === 'object' && map !== null && Object.hasOwn(map, sessionId)
      return [name, has ? { [sessionId]: (map as SavedView)[sessionId] } : {}]
    }),
  )
}

/**
 * The view this window starts from. A session's window takes the main window's preferences, with
 * the panel and the placements it was left with itself; a tab's window takes the preferences, and
 * of a panel only its tab.
 */
export function readSavedView(): SavedView {
  const main = readView(MAIN_VIEW_KEY)
  const tab = ownTab()
  if (tab) {
    return {
      ...main,
      ...panelIn({}, ''),
      ...panelOfTab(tab),
      layout: undefined,
      lastSessionId: null,
      projectPath: tab.projectPath,
      panelOrder: [],
    }
  }
  const own = ownSession()
  if (!own) return main
  const kept = readView(VIEW + own.sessionId)
  return {
    ...main,
    ...placements(kept),
    ...panelIn(kept, own.sessionId),
    layout: undefined,
    lastSessionId: null,
    projectPath: own.projectPath,
    panelOrder: [own.sessionId],
  }
}

/**
 * Hands the session's panel, as the main window last saved it, and where it was read to the window
 * about to open. The panel starts closed there, and opens at the tab it had in front.
 */
export function handToOwnWindow(sessionId: string, reading: ReadingPosition | null): void {
  const view = readView(MAIN_VIEW_KEY)
  const panel = panelIn(view, sessionId)
  writeJson(VIEW + sessionId, {
    ...placements(view),
    ...panel,
    sidePanes: {},
    sideLast: { ...(panel['sideLast'] as SavedView), ...(panel['sidePanes'] as SavedView) },
  })
  if (reading) writeJson(READING + sessionId, reading)
  else removeKey(READING + sessionId)
}

export function saveOwnReading(sessionId: string, reading: ReadingPosition | null): void {
  if (reading) writeJson(READING + sessionId, reading)
  else removeKey(READING + sessionId)
}

export function readOwnReading(sessionId: string): ReadingPosition | null {
  const saved = readJson<Partial<ReadingPosition> | null>(READING + sessionId, null)
  return typeof saved?.item === 'string' && typeof saved.offset === 'number'
    ? (saved as ReadingPosition)
    : null
}

/** What a session's closed window left, which is taken once; null when there is nothing. */
export function takeFromOwnWindow(
  sessionId: string,
): { view: SavedView; reading: ReadingPosition | null } | null {
  const key = VIEW + sessionId
  const view = readJson<unknown>(key, null)
  if (typeof view !== 'object' || view === null) return null
  const left = {
    view: panelIn(view as SavedView, sessionId),
    reading: readOwnReading(sessionId),
  }
  removeKey(key)
  removeKey(READING + sessionId)
  return left
}

/** The sessions whose windows left something behind. */
export function leftBehind(): string[] {
  try {
    return Object.keys(localStorage).flatMap((key) =>
      key.startsWith(VIEW) ? [key.slice(VIEW.length)] : [],
    )
  } catch {
    return []
  }
}

/** The session a storage key belongs to, when its window's view is kept under it. */
export function sessionOfViewKey(key: string | null): string | null {
  return key?.startsWith(VIEW) ? key.slice(VIEW.length) : null
}
