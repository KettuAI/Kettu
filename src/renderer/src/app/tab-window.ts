import { isAgentId } from '@shared/agents'
import type { ComposerContent } from '@shared/composer-content'
import type { SessionWindowView } from '@shared/session-window'
import {
  tabWindowId,
  type TabWindowFile,
  type TabWindowState,
  type TabWindowTarget,
} from '@shared/tab-window'
import { leftElsewhere } from '@renderer/features/artifacts/positions'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import {
  attachArtifactToDraft,
  hydrateDraftArtifactAttachments,
  toAttachedArtifact,
} from '@renderer/features/session/composer/artifact-attachments'
import {
  attachMention,
  hydrateDraftAttachments,
} from '@renderer/features/session/composer/attachments'
import { surfaceMention } from '@renderer/features/session/composer/chips'
import { flushDraft, readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { appendComposerText } from '@renderer/features/session/composer/use-prompt-box'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { revealSurface } from '@renderer/features/shell/open-surfaces'
import {
  canAddFloat,
  leaveFloat,
  leftSide,
  openInFloat,
  openSideInPanel,
  quoteInto,
} from '@renderer/features/side-window/side-actions'
import { ownTab } from '@renderer/lib/window-role'
import { requestSwarmApprovalOpen } from '@renderer/features/swarm/swarm-store'
import { onHiddenArtifacts, useArtifactsStore } from '@renderer/stores/artifacts'
import { focusBoardSection } from '@renderer/stores/board'
import { leaveAwayDevices } from '@renderer/stores/devices'
import { notePanel, openFile, revealFolder } from '@renderer/stores/files'
import { onPaneAsk, type PaneAsk } from '@renderer/stores/pane-asks'
import { revealMessage } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { leaveShownChange, showChange } from '@renderer/stores/shown-change'
import { foldSurface, leaveAwayTab } from '@renderer/stores/surface-tabs'
import { composeInSession } from '@renderer/stores/tab-session'
import {
  awayTabs,
  openInSessionPanel,
  setTabWindows,
  tabWindowOf,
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
  toggleBoard,
  toggleSidePane,
  toggleTerminal,
  useViewStore,
  type MainView,
} from '@renderer/stores/view'
import { emitAppEvent, onAppEvent } from './events'
import { followFilesWindows, keepOwnFiles, leaveFiles } from './files-window'
import { isAutomaticNavigation } from './navigation-context'
import { shownView } from './session-window'

type ViewState = ReturnType<typeof useViewStore.getState>
type PaneOpen = Extract<PanelOpen, { kind: 'doc' | 'pane' }>

// In the window of a tab: it shows that tab and nothing else.

/** What the window's view holds once it has launched: no session, and no page that is drawn. */
const TAB_ALONE: MainView = { kind: 'artifacts' }

/** What a side panel would show after the change. */
function panelAsked(before: ViewState, next: ViewState): { panel: string; open: PaneOpen } | null {
  for (const [panel, pane] of Object.entries(next.sidePane)) {
    const key = next.sideDoc[panel]
    if (!pane || (pane === before.sidePane[panel] && key === before.sideDoc[panel])) continue
    const doc = isDocKind(pane) && next.sideDocs[panel]?.find((tab) => docKey(tab) === key)
    return { panel, open: doc ? { kind: 'doc', doc } : { kind: 'pane', pane } }
  }
  return null
}

/** Whether the panel's pane is the tab this window is for. */
function isOwnPane({ kind, id, sessionId }: TabWindowTarget, panel: string, open: PaneOpen) {
  if (panel !== sessionId) return false
  const pane = open.kind === 'doc' ? open.doc.kind : open.pane
  if (kind === 'files') return pane === 'files' || pane === 'file'
  if (open.kind === 'pane') return pane === kind
  return pane === kind && tabWindowId(kind, panel, open.doc.id) === id
}

/** Shows in this window what it has room for: a change opened from Git, in Git's place. */
function showsHere({ kind, sessionId }: TabWindowTarget, panel: string, open: PaneOpen): boolean {
  if (kind !== 'git' || panel !== sessionId || open.kind !== 'doc' || open.doc.kind !== 'diff') {
    return false
  }
  showChange({ ...open.doc, preview: true })
  return true
}

/** Whether the change closes the tab, as a side chat that is deleted does. */
function closesTab({ sessionId }: TabWindowTarget, before: ViewState, next: ViewState): boolean {
  if (sessionId === null || !before.sidePane[sessionId]) return false
  const pane = next.sidePane[sessionId]
  return pane === undefined || pane === 'surfaces'
}

/**
 * Keeps the window on its tab. Any other view it is asked for shows in the main window, and what
 * belongs in a session's side panel in the window that has the session.
 */
export function holdOwnTab(own: TabWindowTarget): void {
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
    if (closesTab(own, before, next)) return window.close()
    const asked = panelAsked(before, next)
    if (asked && !isOwnPane(own, asked.panel, asked.open)) {
      if (!showsHere(own, asked.panel, asked.open)) openInSessionPanel(asked.open, asked.panel)
    } else set({ ...changes, ...alone })
  }) as typeof useViewStore.setState
  set(alone)
  if (own.sessionId !== null && own.projectPath !== null) notePanel(own.sessionId, own.projectPath)
  if (own.kind === 'files' && own.sessionId !== null) keepOwnFiles(own.sessionId)
  // What a pane hands to its session's agent goes to the composer in the session's window.
  onAppEvent((event) => {
    if (event.kind !== 'insert-into-composer' || event.sessionId !== own.sessionId) return
    composeInSession({ kind: 'text', text: event.text })
  })
  onPaneAsk((ask) => showAsked(own, ask))
  window.kettu.tabWindows?.onPage((page) => {
    if (typeof page === 'object') openFileHere(page)
    else askPage(own.id, page)
  })
}

/** Shows what another window asks of the pane this one has to itself. */
function showAsked({ sessionId }: TabWindowTarget, ask: PaneAsk): void {
  if (sessionId === null) return
  if (ask.kind === 'board') return focusBoardSection(sessionId, ask.section, ask.options)
  if (ask.kind === 'swarm') {
    return requestSwarmApprovalOpen(ask.swarmId, ask.memberSessionId, ask.entryId)
  }
  leaveShownChange()
  openGitPane(ask.projectPath, { ...ask.request, panel: sessionId })
}

/** Opens a file, or shows a folder, where this window has its session's files. */
function openFileHere(asked: TabWindowFile): void {
  const { projectPath, path, line, root, preview, agent } = asked
  const from = root === undefined ? {} : { root }
  if (asked.folder) return revealFolder(projectPath, path, from)
  openFile(projectPath, path, line, {
    ...from,
    ...(preview && { preview }),
    ...(agent && isAgentId(agent.agentId) && { agent: { ...agent, agentId: agent.agentId } }),
  })
}

let pagesAsked = 0

/** Takes the window's artifact to the page another window asked for. */
function askPage(artifactId: string, page: string | number): void {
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
  switch (asked.kind) {
    case 'file':
      openFileHere(asked)
      return
    case 'doc':
      openDoc(sessionId, asked.doc)
      return
    case 'git':
      openGitPane(asked.projectPath, { ...asked.request, panel: sessionId })
      return
    case 'terminal':
      toggleTerminal(sessionId, true)
      return
    case 'message':
      revealMessage({ sessionId, entryId: asked.entryId, pos: null })
      return
    case 'deleted-side':
      void import('@renderer/features/side-window/side-window-actions').then(({ deleteSide }) =>
        deleteSide(sessionId, asked.id),
      )
      return
    case 'pane':
      toggleSidePane(sessionId, asked.pane, true)
  }
}

/** Shows the tab of a window that closed where it came from, in the session that shows here. */
export function showTabHere({ kind, id, sessionId, beside, diff, floated }: TabWindowTarget): void {
  if (sessionId === null) return openArtifact(id)
  switch (kind) {
    case 'artifact':
      openArtifactTab(sessionId, id)
      return
    case 'browser':
      revealSurface(sessionId, 'page', id)
      return
    case 'terminal':
      revealSurface(sessionId, 'terminal', id)
      if (beside !== undefined) showTerminalPair(sessionId, id, beside)
      return
    case 'devices':
      revealSurface(sessionId, 'device', id)
      return
    case 'side':
      if (floated && canAddFloat(sessionId, id)) openInFloat(sessionId, id)
      else openSideInPanel(sessionId, id)
      return
    case 'diff':
      if (diff) openDoc(sessionId, { kind, id: id.slice(sessionId.length + 1), ...diff })
      return
    case 'board':
      toggleBoard(sessionId, true)
      return
    default:
      toggleSidePane(sessionId, kind, true)
  }
}

/** Writes at the end of what the session's composer holds. */
function writeInComposer(sessionId: string, added: (before: string) => string): void {
  writeDraft(sessionId, added(readDraft(sessionId)))
  flushDraft(sessionId)
  emitAppEvent({ kind: 'draft-written', draft: sessionId })
}

/** `words` in the same line as what comes before them. */
const inLine =
  (words: string) =>
  (before: string): string =>
    `${before}${before === '' || /\s$/.test(before) ? '' : ' '}${words} `

/** Attaches the files as chosen mentions do, and names them, or the lines of them, in the text. */
function mentionFiles(
  sessionId: string,
  { projectPath, files, text }: Extract<ComposerContent, { kind: 'files' }>,
): void {
  hydrateDraftAttachments(sessionId)
  const names: string[] = []
  for (const { path, folder, name } of files) {
    if (attachMention(sessionId, projectPath, path, folder, name) > 0) break
    names.push(`@${name ?? path.slice(path.lastIndexOf('/') + 1)}${folder ? '/' : ''}`)
  }
  const words = text ?? names.join(' ')
  if (words !== '') writeInComposer(sessionId, inLine(words))
}

/** Puts `content`, or the tab itself without one, at the end of what its session's composer holds. */
export function composeTab(
  { kind, id, sessionId }: TabWindowTarget,
  content: ComposerContent | null,
): void {
  if (sessionId === null) return
  switch (content?.kind) {
    case 'text':
      writeInComposer(sessionId, (before) => appendComposerText(before, content.text))
      return
    case 'quote':
      // An empty line keeps what is written next out of the quote.
      writeInComposer(sessionId, (before) => `${appendComposerText(before, content.text)}\n\n`)
      return
    case 'files':
      mentionFiles(sessionId, content)
      return
    case 'side': {
      const { text, name, what, other } = content
      const side = { sessionId: id, name, what, ...(other !== undefined && { other }) }
      quoteInto(sessionId, { text, side }, true, false)
      flushDraft(sessionId)
      return
    }
    case 'artifact':
    case undefined:
  }
  if (kind === 'artifact' || content?.kind === 'artifact') {
    const artifactId = content?.kind === 'artifact' ? content.id : id
    const summary = useArtifactsStore
      .getState()
      .list?.find((artifact) => artifact.id === artifactId)
    if (!summary) return
    hydrateDraftArtifactAttachments(sessionId)
    attachArtifactToDraft(sessionId, toAttachedArtifact(summary))
  } else if (kind === 'terminal' || kind === 'browser' || kind === 'devices') {
    const mention = { terminal: 'terminal', browser: 'page', devices: 'device' } as const
    writeInComposer(sessionId, inLine(surfaceMention(mention[kind], id)))
  }
}

/** Takes a session's board from beside its thread: it is in a window of its own. */
function leaveFloatingBoard(sessionId: string): void {
  const state = useViewStore.getState()
  if (!state.floatingBoardOpen[sessionId] && !state.floatingBoardAutoHidden[sessionId]) return
  const floatingBoardOpen = { ...state.floatingBoardOpen }
  const floatingBoardAutoHidden = { ...state.floatingBoardAutoHidden }
  delete floatingBoardOpen[sessionId]
  delete floatingBoardAutoHidden[sessionId]
  useViewStore.setState({ floatingBoardOpen, floatingBoardAutoHidden })
}

/** What showed a tab here goes on with what is left once the tab is in a window of its own. */
function leaveAwayTabs(windows: readonly TabWindowState[]): void {
  const { byId } = useTerminalsStore.getState()
  leaveAwayTerminals()
  for (const id of awayTabs('terminal')) {
    const panel = byId[id] && terminalPanel(byId[id])
    if (panel && dockedTerminals(panel).length === 0) foldSurface(panel, 'terminal')
  }
  leaveAwayDevices()
  for (const { kind, id, sessionId, projectPath } of windows) {
    if (sessionId === null) continue
    if (kind === 'files') leaveFiles(sessionId, projectPath ?? '')
    else if (kind === 'board') leaveFloatingBoard(sessionId)
    else if (kind === 'side') leaveFloat(sessionId, id)
  }
  const { main, sidePane } = useViewStore.getState()
  for (const panel of Object.keys(sidePane)) leaveAwayTab(panel)
  if (main.kind === 'artifact' && tabWindowOf('artifact', main.id) !== null) closeArtifact()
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
  const settleFiles = own ? null : followFilesWindows()
  if (!own) {
    useTabWindows.subscribe(({ windows }, { windows: before }) => {
      if (windows === before) return
      for (const { kind, id, sessionId } of before) {
        if (tabWindowOf(kind, id) !== null) continue
        if (kind === 'artifact') leftElsewhere(id)
        else if (kind === 'side' && sessionId !== null) leftSide(sessionId, id)
      }
      settleFiles?.()
      if (windows.length > 0) leaveAwayTabs(windows)
    })
  }
  return api
    .list()
    .then((windows) => {
      setTabWindows(windows)
      // Files whose window was open when the app last quit, and is not now.
      settleFiles?.()
    })
    .catch((error: unknown) => console.warn('Could not list the windows of tabs', error))
}
