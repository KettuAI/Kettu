import type { SessionSummary } from '@shared/agent-host'
import type { SessionWindowView } from '@shared/session-window'
import { toast } from '@renderer/components/ui/toast'
import { flushDraft } from '@renderer/features/session/composer/drafts'
import { rereadDraftAttachments } from '@renderer/features/session/composer/attachments'
import { currentReading, leaveThread } from '@renderer/features/session/reading-position'
import { focusedPane, isSplit, paneWithSession } from '@renderer/features/split/layout'
import { i18n } from '@renderer/lib/i18n'
import { ownSession, ownTab } from '@renderer/lib/window-role'
import { autoSaveFile, saveFile, unsavedFiles } from '@renderer/stores/files'
import {
  handToOwnWindow,
  leftBehind,
  readOwnReading,
  saveOwnReading,
  sessionOfViewKey,
  takeFromOwnWindow,
} from '@renderer/stores/session-window-view'
import { inOwnWindow, setSessionWindows, useSessionWindows } from '@renderer/stores/session-windows'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  adoptPanel,
  closeSplitPane,
  flushPersistedView,
  guardViewChange,
  openArtifact,
  openSession,
  openSettingsItem,
  openSettingsRow,
  setPaneView,
  showMainView,
  useViewStore,
  type MainView,
  type SettingsSection,
} from '@renderer/stores/view'
import { leaveSession } from './actions'

type ViewState = ReturnType<typeof useViewStore.getState>

// In a session's window: it shows that session and nothing else.

/** What `state` shows, as another window is asked for it; null before the launch chose a view. */
export function shownView(state: ViewState): SessionWindowView | null {
  const { main, settings, layout, projectPath } = state
  if (settings.open) {
    const { section, item, row } = settings
    return {
      main: null,
      projectPath: null,
      settings: { section, item, ...(row ? { row } : {}) },
    }
  }
  if (main.kind === 'launch') return null
  if (main.kind !== 'session' && main.kind !== 'new') {
    return { main, projectPath, settings: null }
  }
  const { view } = focusedPane(layout)
  return { main: view, projectPath: view.projectPath, settings: null }
}

/** What `state` would show in place of the window's session, or null while it shows that one. */
export function viewElsewhere(state: ViewState, sessionId: string): SessionWindowView | null {
  const shown = shownView(state)
  const view = shown?.main as MainView | null | undefined
  return view?.kind === 'session' && view.sessionId === sessionId ? null : shown
}

/** Keeps the window on its session: any other view it is asked for shows in the main window. */
export function holdOwnSession(sessionId: string): void {
  const set = useViewStore.setState
  const alone = { sidebarCollapsed: true, sidebarDrawer: false, sidebarPeek: null }
  useViewStore.setState = ((change) => {
    const before = useViewStore.getState()
    const changes = typeof change === 'function' ? change(before) : change
    if (changes === before) return
    const next = { ...before, ...changes }
    const elsewhere = viewElsewhere(next, sessionId)
    if (elsewhere) window.kettu.sessionWindows?.showInMain(elsewhere)
    // One session is all it holds, so a split of it with another is not taken either.
    else if (!isSplit(next.layout)) set({ ...changes, ...alone })
  }) as typeof useViewStore.setState
  set(alone)
  leaveThread(sessionId, readOwnReading(sessionId))
  window.addEventListener('pagehide', () => {
    flushDraft(sessionId)
    saveOwnReading(sessionId, currentReading(sessionId))
  })
}

// In the main window.

/** Shows a view that a session's window has no place for. */
export function showViewHere({ main, projectPath, settings }: SessionWindowView): void {
  if (settings) {
    const section = (settings.section ?? 'general') as SettingsSection
    if (settings.row) openSettingsRow(section, settings.item, settings.row)
    else openSettingsItem(section, settings.item)
    return
  }
  const view = main as MainView | null
  if (!view || view.kind === 'launch') return
  if (view.kind === 'session') {
    const summary = useSessionsStore.getState().byId[view.sessionId]
    openSession(view.sessionId, summary?.projectPath ?? projectPath ?? '')
  } else if (view.kind === 'artifact') {
    openArtifact(view.id, view.history ? { history: true } : {})
  } else {
    guardViewChange(() => showMainView(view))
  }
}

/** Takes the session out of this window's panes, which then show what is left or New session. */
function leaveHere(sessionId: string): void {
  const { main, layout } = useViewStore.getState()
  const pane = paneWithSession(layout, sessionId)
  if (!pane) return
  const summary = useSessionsStore.getState().byId[sessionId]
  if (isSplit(layout)) closeSplitPane(pane.id)
  else if (main.kind === 'session') leaveSession(summary)
  else {
    setPaneView(pane.id, {
      kind: 'new',
      agentId: null,
      projectPath: summary?.scratch ? null : pane.view.projectPath,
      noProject: summary?.scratch === true,
    })
  }
}

function unsavedInPanel(sessionId: string): ReturnType<typeof unsavedFiles> {
  const docs = useViewStore.getState().sideDocs[sessionId] ?? []
  return unsavedFiles().filter(({ path }) =>
    docs.some((tab) => tab.kind === 'file' && tab.id === path),
  )
}

/** Saves the files edited in the session's side panel with `save`; false when one could not be. */
export async function savePanel(sessionId: string, save: typeof saveFile): Promise<boolean> {
  const saved = await Promise.all(
    unsavedInPanel(sessionId).map((file) => save(file.projectPath, file.path)),
  )
  return saved.every(Boolean)
}

/**
 * Moves the session to a window of its own, with its draft, its place in the thread and the tabs
 * of its side panel. Files edited there are saved first, as they are whenever the editor is left,
 * since the edits live in this window; one that changed on disk meanwhile is the user's to save.
 */
export async function openInOwnWindow(
  summary: SessionSummary,
  save: typeof saveFile = autoSaveFile,
): Promise<void> {
  const { id: sessionId, projectPath } = summary
  if (!(await savePanel(sessionId, save))) {
    toast(i18n.t('sidebar:row.windowUnsaved'), {
      label: i18n.t('sidebar:row.windowSave'),
      onClick: () => void openInOwnWindow(summary, saveFile),
    })
    return
  }
  flushDraft(sessionId)
  flushPersistedView()
  handToOwnWindow(sessionId, currentReading(sessionId))
  leaveHere(sessionId)
  flushPersistedView()
  window.kettu.sessionWindows?.open({ sessionId, projectPath })
}

/**
 * Brings the session back to the main window. Files edited in its window are saved first; for one
 * that could not be, the closing window asks.
 */
export async function putBack(sessionId: string): Promise<void> {
  await savePanel(sessionId, autoSaveFile)
  window.kettu.sessionWindows?.putBack(sessionId)
}

/** Shows the session here with `show`, once the window it had to itself has closed. */
export async function bringHere(sessionId: string, show: () => void): Promise<void> {
  if (inOwnWindow(sessionId)) {
    if (!(await window.kettu.sessionWindows?.close(sessionId))) return
    const byId = { ...useSessionWindows.getState().byId }
    delete byId[sessionId]
    useSessionWindows.setState({ byId })
    takeBack(sessionId)
  }
  show()
}

/** Takes over what a session's window left as it closed. */
function takeBack(sessionId: string): void {
  const left = takeFromOwnWindow(sessionId)
  if (!left) return
  adoptPanel(sessionId, left.view)
  leaveThread(sessionId, left.reading)
  rereadDraftAttachments(sessionId)
}

/**
 * Follows which sessions have windows of their own, so that this window shows none of them and
 * takes each back as its window closes. Resolves once the windows open at the start are known.
 */
export function followSessionWindows(): Promise<void> {
  const api = window.kettu.sessionWindows
  if (!api) return Promise.resolve()
  const own = ownSession()
  api.onChanged(setSessionWindows)
  const listed = api
    .list()
    .then(setSessionWindows)
    .catch((error: unknown) => console.warn('Could not list the session windows', error))
  if (own || ownTab()) return listed
  const takeAllBack = (): void => {
    for (const sessionId of leftBehind()) if (!inOwnWindow(sessionId)) takeBack(sessionId)
  }
  return listed.then(() => {
    const settle = (): void => {
      leaveSessionsElsewhere()
      takeAllBack()
    }
    settle()
    useSessionWindows.subscribe(settle)
    // A closing window's last save may arrive after the news that it closed.
    window.addEventListener('storage', ({ key, newValue }) => {
      const sessionId = newValue === null ? null : sessionOfViewKey(key)
      if (sessionId && !inOwnWindow(sessionId)) takeBack(sessionId)
    })
  })
}

/** Leaves every session here that has a window of its own. */
export function leaveSessionsElsewhere(): void {
  for (const sessionId of Object.keys(useSessionWindows.getState().byId)) leaveHere(sessionId)
}
