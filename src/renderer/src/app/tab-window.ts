import type { SessionWindowView } from '@shared/session-window'
import { tabWindowKey, type TabWindowPage, type TabWindowTarget } from '@shared/tab-window'
import { leftElsewhere } from '@renderer/features/artifacts/positions'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import {
  attachArtifactToDraft,
  hydrateDraftArtifactAttachments,
  toAttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import { surfaceMention } from '@renderer/features/session/composer/chips'
import { flushDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { appendComposerText } from '@renderer/features/session/composer/use-prompt-box'
import { revealSurface } from '@renderer/features/shell/open-surfaces'
import { ownTab } from '@renderer/lib/window-role'
import { onHiddenArtifacts, useArtifactsStore } from '@renderer/stores/artifacts'
import { openFile } from '@renderer/stores/files'
import { useSessionsStore } from '@renderer/stores/sessions'
import { foldSurface, leaveAwayDoc } from '@renderer/stores/surface-tabs'
import {
  isAwayTab,
  openInSessionPanel,
  setTabWindows,
  useTabWindows,
  type PanelOpen,
} from '@renderer/stores/tab-windows'
import {
  dockedTerminals,
  leaveAwayTerminals,
  showTerminalPair,
  terminalPanel,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import {
  closeArtifact,
  docKey,
  isDocKind,
  MAIN_ARTIFACT_PANEL,
  openArtifact,
  openArtifactTab,
  openDoc,
  openSession,
  toggleSidePane,
  useViewStore,
  type MainView,
} from '@renderer/stores/view'
import { emitAppEvent } from './events'
import { isAutomaticNavigation } from './navigation-context'
import { shownView } from './session-window'

type ViewState = ReturnType<typeof useViewStore.getState>

// In the window of a tab: it shows that tab and nothing else.

/** What the window's view holds once it has launched: no session, and no page that is drawn. */
const TAB_ALONE: MainView = { kind: 'artifacts' }

/** What a side panel would show after the change, which this window has no panel for. */
function panelAsked(before: ViewState, next: ViewState): { panel: string; open: PanelOpen } | null {
  for (const [panel, pane] of Object.entries(next.sidePane)) {
    const key = next.sideDoc[panel]
    if (!pane || (pane === before.sidePane[panel] && key === before.sideDoc[panel])) continue
    const doc = isDocKind(pane) && next.sideDocs[panel]?.find((tab) => docKey(tab) === key)
    return { panel, open: doc ? { kind: 'doc', doc } : { kind: 'pane', pane } }
  }
  return null
}

/**
 * Keeps the window on its tab. Any other view it is asked for shows in the main window, and what
 * belongs in a session's side panel in the window that has the session.
 */
export function holdOwnTab({ id }: TabWindowTarget): void {
  const set = useViewStore.setState
  const alone = { sidebarCollapsed: true, sidebarDrawer: false, sidebarPeek: null }
  useViewStore.setState = ((change) => {
    const before = useViewStore.getState()
    const changes = typeof change === 'function' ? change(before) : change
    if (changes === before) return
    const next = { ...before, ...changes }
    if (next.settings.open || (next.main !== before.main && next.main !== TAB_ALONE)) {
      const view = isAutomaticNavigation() ? null : shownView(next)
      if (view) window.kettu.sessionWindows?.showInMain(view)
      return
    }
    const asked = panelAsked(before, next)
    if (asked) openInSessionPanel(asked.open, asked.panel)
    else set({ ...changes, ...alone })
  }) as typeof useViewStore.setState
  set(alone)
  window.kettu.tabWindows?.onPage((page) => askPage(id, page))
}

let pagesAsked = 0

/** Takes the window's artifact to the page another window asked for. */
function askPage(artifactId: string, page: TabWindowPage): void {
  const at = typeof page === 'number' ? { pageId: '', slide: page } : { pageId: page }
  useViewStore.setState((s) => ({
    sideArtifactPage: {
      ...s.sideArtifactPage,
      [MAIN_ARTIFACT_PANEL]: { artifactId, ...at, seq: ++pagesAsked },
    },
  }))
}

/** Leaves the launch view for the window's tab. */
export function showOwnTab(): void {
  useViewStore.setState({ main: TAB_ALONE })
}

// In the window a tab came from: the main one, or its session's own.

function openSessionHere(sessionId: string, projectPath: string): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (summary) openSessionHome(summary)
  else openSession(sessionId, projectPath)
}

/** Opens in the session's side panel what the window of one of its tabs was asked for. */
export function openPanelHere({
  sessionId,
  projectPath,
  open,
}: NonNullable<SessionWindowView['panel']>): void {
  openSessionHere(sessionId, projectPath)
  const asked = open as PanelOpen
  if (asked.kind === 'file') {
    const { root } = asked
    openFile(asked.projectPath, asked.path, asked.line, root === undefined ? {} : { root })
  } else if (asked.kind === 'doc') openDoc(sessionId, asked.doc)
  else toggleSidePane(sessionId, asked.pane, true)
}

/** Shows the tab of a window that closed where it came from, in the session that shows here. */
export function showTabHere({ kind, id, sessionId, beside }: TabWindowTarget): void {
  if (sessionId === null) openArtifact(id)
  else if (kind === 'artifact') openArtifactTab(sessionId, id)
  else if (kind === 'browser') revealSurface(sessionId, 'page', id)
  else {
    revealSurface(sessionId, 'terminal', id)
    if (beside !== undefined) showTerminalPair(sessionId, id, beside)
  }
}

/** Puts `text`, or the tab itself without one, at the end of what its session's composer holds. */
export function composeTab({ kind, id, sessionId }: TabWindowTarget, text: string | null): void {
  if (sessionId === null) return
  if (kind === 'artifact' && text === null) {
    const summary = useArtifactsStore.getState().list?.find((artifact) => artifact.id === id)
    if (!summary) return
    hydrateDraftArtifactAttachments(sessionId)
    attachArtifactToDraft(sessionId, toAttachedArtifact(summary))
    return
  }
  const before = readDraft(sessionId)
  if (text !== null) writeDraft(sessionId, appendComposerText(before, text))
  else {
    const mention = surfaceMention(kind === 'terminal' ? 'terminal' : 'page', id)
    const gap = before === '' || /\s$/.test(before) ? '' : ' '
    writeDraft(sessionId, `${before}${gap}${mention} `)
  }
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId })
}

/** What showed a tab here goes on with what is left once the tab is in a window of its own. */
function leaveAwayTabs(): void {
  const { byId } = useTerminalsStore.getState()
  leaveAwayTerminals()
  for (const panel of new Set(
    Object.values(byId).flatMap((terminal) =>
      isAwayTab(`terminal:${terminal.id}`) ? [terminalPanel(terminal)] : [],
    ),
  )) {
    if (dockedTerminals(panel).length === 0) foldSurface(panel, 'terminal')
  }
  const { main, sideDoc } = useViewStore.getState()
  for (const panel of Object.keys(sideDoc)) leaveAwayDoc(panel)
  if (main.kind === 'artifact' && isAwayTab(tabWindowKey({ kind: 'artifact', id: main.id }))) {
    closeArtifact()
  }
}

/**
 * Follows which tabs are in windows of their own, so that no panel here shows one of them too.
 * Resolves once the windows open at the start are known.
 */
export function followTabWindows(): Promise<void> {
  const api = window.kettu.tabWindows
  if (!api) return Promise.resolve()
  api.onChanged(setTabWindows)
  const own = ownTab()
  if (own?.kind === 'artifact') {
    onHiddenArtifacts((hidden) => {
      if (hidden.has(own.id)) window.close()
    })
  }
  if (!own) {
    useTabWindows.subscribe(({ windows }, { windows: before }) => {
      if (windows === before) return
      for (const { kind, id } of before) {
        if (kind === 'artifact' && !isAwayTab(tabWindowKey({ kind, id }))) leftElsewhere(id)
      }
      if (windows.length > 0) leaveAwayTabs()
    })
  }
  return api
    .list()
    .then(setTabWindows)
    .catch((error: unknown) => console.warn('Could not list the windows of tabs', error))
}
