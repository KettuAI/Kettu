import { useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { BrowserState, BrowserTab } from '@shared/browser'
import {
  SINGLE_TAB_WINDOWS,
  TAB_WINDOW_KINDS,
  tabWindowId,
  tabWindowKey,
  type ScreenPoint,
  type TabWindowFile,
  type TabWindowKind,
  type TabWindowPage,
  type TabWindowState,
  type TabWindowTarget,
} from '@shared/tab-window'
import type { OpenGitPane } from '@renderer/features/git/pane/open-pane'
import { ownTab } from '@renderer/lib/window-role'
import { panelSession } from './view-panel-keys'
import type { DocTarget, SidePane } from './view'

// The side panel's tabs that are in windows of their own. Their panels keep them in the row, where
// they lead to the window and show nothing themselves.

interface TabWindowsStore {
  windows: readonly TabWindowState[]
  /** The tab this window shows, which for a terminal or a side chat may become another one. */
  own: TabWindowTarget | null
}

export const useTabWindows = create<TabWindowsStore>()(() => ({ windows: [], own: ownTab() }))

/** What the tab this window shows is called, for the window's title. */
export const useTabTitle = create<string>()(() => '')

export function setTabWindows(windows: readonly TabWindowState[]): void {
  useTabWindows.setState({ windows })
}

/** The window that shows the tab, which for a terminal may be the one it is split with. */
function windowIn(
  { windows, own }: TabWindowsStore,
  kind: TabWindowKind,
  id: string,
): TabWindowState | null {
  const window = windows.find(
    (other) => other.kind === kind && (other.id === id || other.beside === id),
  )
  if (!window) return null
  return own && own.kind === kind && own.id === window.id ? null : window
}

/** What names the window the tab is in, or null when the tab shows in this one. */
export function tabWindowOf(kind: TabWindowKind, id: string): string | null {
  const window = windowIn(useTabWindows.getState(), kind, id)
  return window && tabWindowKey(window)
}

/** `tabWindowOf` for a tab of a panel's row, by its key there. */
export function windowOfTab(panel: string, key: string): string | null {
  const at = key.indexOf(':')
  const kind = TAB_WINDOW_KINDS.find((other) => other === key.slice(0, at))
  if (kind === undefined) return null
  const id = key.slice(at + 1)
  const sessionId = panelSession(panel)
  if (sessionId !== null) return tabWindowOf(kind, tabWindowId(kind, sessionId, id))
  return SINGLE_TAB_WINDOWS.has(kind) || kind === 'diff' ? null : tabWindowOf(kind, id)
}

/** Whether a tab of a panel's row, by its key there, is in a window of its own instead of here. */
export function isAwayTab(panel: string, key: string): boolean {
  return windowOfTab(panel, key) !== null
}

/** Follows which tabs of the panel's row, by their keys there, are in windows of their own. */
export function useAwayKeys(panel: string): ReadonlySet<string> {
  const keys = useTabWindows(
    useShallow((state) =>
      TAB_WINDOW_KINDS.flatMap((kind) =>
        awayIn(state, kind).flatMap((id) => rowKey(panel, kind, id) ?? []),
      ),
    ),
  )
  return useMemo(() => new Set(keys), [keys])
}

/** The key that the panel's row has for a window's tab, or null for a tab of another panel. */
function rowKey(panel: string, kind: TabWindowKind, id: string): string | null {
  if (SINGLE_TAB_WINDOWS.has(kind)) return id === panel ? `${kind}:` : null
  if (kind !== 'diff') return `${kind}:${id}`
  return id.startsWith(`${panel}\n`) ? `${kind}:${id.slice(panel.length + 1)}` : null
}

/** Brings the window of a row's tab forward; false when it has none. */
export function showAwayTab(panel: string, key: string, page?: TabWindowPage): boolean {
  const own = windowOfTab(panel, key)
  if (own === null) return false
  window.kettu.tabWindows?.show(own, page)
  return true
}

/** Follows whether the tab is in a window of its own instead of here. */
export function useInTabWindow(kind: TabWindowKind, id: string | null): boolean {
  return useTabWindows((state) => id !== null && windowIn(state, kind, id) !== null)
}

/** The ids of the kind's tabs that are in windows of their own instead of here. */
export function awayTabs(kind: TabWindowKind): string[] {
  return awayIn(useTabWindows.getState(), kind)
}

/** Follows which of the kind's tabs are in windows of their own instead of here. */
export function useAwayTabs(kind: TabWindowKind): ReadonlySet<string> {
  const ids = useTabWindows(useShallow((state) => awayIn(state, kind)))
  return useMemo(() => new Set(ids), [ids])
}

function awayIn(state: TabWindowsStore, kind: TabWindowKind): string[] {
  return state.windows.flatMap((window) => {
    if (window.kind !== kind || windowIn(state, kind, window.id) === null) return []
    return window.beside === undefined ? [window.id] : [window.id, window.beside]
  })
}

/** A session's pages that its panel can show: those in no window of their own. */
export function dockedPages(browser: BrowserState | undefined): readonly BrowserTab[] {
  const away = awayTabs('browser')
  const pages = browser?.tabs ?? []
  return away.length === 0 ? pages : pages.filter((page) => !away.includes(page.id))
}

/** Brings the tab's own window forward, at `page` of it; false when it has none. */
export function showTabWindow(kind: TabWindowKind, id: string, page?: TabWindowPage): boolean {
  const key = tabWindowOf(kind, id)
  if (key === null) return false
  window.kettu.tabWindows?.show(key, page)
  return true
}

/** Opens a window for the tab, at the point it was dropped at, or shows the one it has. */
export function openTabWindow(target: TabWindowTarget, at?: ScreenPoint): void {
  window.kettu.tabWindows?.open(target, at)
}

/** This window's own entry in the list, in the window of a tab. */
export function useOwnTabWindow(): TabWindowState | null {
  return useTabWindows(ownWindowIn)
}

function ownWindowIn({ windows, own }: TabWindowsStore): TabWindowState | null {
  return windows.find((other) => other.kind === own?.kind && other.id === own.id) ?? null
}

/** Turns the pin of a tab's window on or off, which it has apart from the main window's. */
export function pinOwnTabWindow(): void {
  const own = ownWindowIn(useTabWindows.getState())
  if (own) window.kettu.tabWindows?.pin(tabWindowKey(own), !own.pinned)
}

/** What a tab's window asks a session's side panel for. */
export type PanelOpen =
  | ({ kind: 'file' } & TabWindowFile)
  | { kind: 'doc'; doc: DocTarget }
  | { kind: 'pane'; pane: SidePane }
  /** Git at a page of it, or with its commit box in use. */
  | { kind: 'git'; projectPath: string; request: OpenGitPane }
  | { kind: 'terminal' }
  /** A message of the session's thread. */
  | { kind: 'message'; entryId: string }
  /** Deletes a side chat, which can be undone there after the window it was in has closed. */
  | { kind: 'deleted-side'; id: string }

/**
 * From a tab's window: opens something in the side panel of `panel`'s session, by default the
 * tab's own, in the window that shows that session. False in every other window.
 */
export function openInSessionPanel(open: PanelOpen, panel?: string): boolean {
  const own = ownTab()
  const sessionId = panel === undefined ? own?.sessionId : panelSession(panel)
  if (!own || !sessionId || (own.kind === 'files' && open.kind === 'file')) return false
  window.kettu.sessionWindows?.showInMain({
    main: null,
    projectPath: own.projectPath,
    settings: null,
    panel: { sessionId, projectPath: own.projectPath ?? '', open },
  })
  return true
}

/** Whether tabs can have windows of their own, which only the desktop app gives them. */
export function canOpenTabWindows(): boolean {
  return !!window.kettu?.tabWindows && ownTab() === null
}
