import { effectiveBrowserPanelEngine, hasOpenBrowserSurfaceTab } from '@shared/browser'
import { resolveSidePanelToggleAction, type SidePanelToggleTarget } from '@shared/side-panel-toggle'
import { allPanes, focusedPane, type Pane } from '@renderer/features/split/layout'
import { markSwarmAutoOpenDismissed } from '@renderer/features/swarm/swarm-store'
import { deepActiveElement } from '@renderer/lib/affect-popover'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import { openBotBrowser } from '@renderer/stores/bot-panel'
import { useBrowserStore } from '@renderer/stores/browser'
import { dockedDevices, selectDevice, useDevicesStore } from '@renderer/stores/devices'
import { allowsTerminal } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { hasSideChats } from '@renderer/stores/sides'
import {
  arrangeSurfaceKeys,
  isSurfaceKind,
  kindOfKey,
  surfaceKey,
  type SurfaceKind,
} from '@renderer/stores/surface-tabs'
import { dockedPages, isAwayTab, showTabWindow } from '@renderer/stores/tab-windows'
import {
  dockedTerminals,
  setTerminalOrders,
  showTerminal,
  terminalPanel,
  terminalsOf,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import { useNewTabStore } from '@renderer/stores/view-side-tabs'
import {
  botOfPanel,
  closeSidePanel,
  docKey,
  hasSessionSidePanel,
  isBoardFloatingNow,
  isDocKind,
  isNewSessionPanel,
  newSessionPanelHost,
  paneProjectPath,
  panelBrowserSession,
  panelOf,
  panelSession,
  selectDoc,
  sessionsShown,
  setBoardPlacement,
  setTerminalPlacement,
  taskPanel,
  toggleSidePane,
  toggleTerminal,
  useViewStore,
  visibleSidePane,
  type BoardPlacement,
  type SidePane,
  type SidePanelFallback,
  type TerminalPlacement,
} from '@renderer/stores/view'
import { requestSurfaceListFocus } from './surface-icons'

/**
 * Opens a closed side panel on the tab it showed last when the row still has it, else on any tab
 * the row has, else on the side panel's list. True when it opened on the list.
 */
export function reopenSidePanel(panel: string, projectPath: string | null): boolean {
  const view = useViewStore.getState()
  const sessionId = panelSession(panel)
  const isBotMain =
    botOfPanel(panel) !== null ||
    (sessionId ? useSessionsStore.getState().byId[sessionId]?.origin === 'bot_main' : false)
  const hostId =
    projectPath !== null
      ? hostOfPath(projectPath)
      : isNewSessionPanel(panel)
        ? newSessionPanelHost(panel)
        : null
  const remote = hostId !== null
  const terminalAllowed = projectPath !== null && allowsTerminal(hostId)
  const shown = visibleSidePane(view, panel, { remote, terminalAllowed, botMain: isBotMain })
  if (shown) return shown === 'surfaces'
  const browserSessionId = panelBrowserSession(panel)
  const browserState = browserSessionId ? useBrowserStore.getState() : null
  const externalBrowser = browserSessionId
    ? browserState?.externalBySession[browserSessionId]
    : undefined
  const order = (view.sideOrder[panel] ?? []).filter((key) => !isAwayTab(panel, key)).map(kindOfKey)
  const has: Record<SurfaceKind, boolean> = {
    terminal:
      projectPath !== null &&
      terminalAllowed &&
      view.terminalPlacement === 'side' &&
      dockedTerminals(panel).length > 0,
    // The row keeps the place of pages a restart is about to open again.
    browser:
      !isWeb &&
      !!browserSessionId &&
      (hasOpenBrowserSurfaceTab({
        builtinTabCount: dockedPages(browserState?.bySession[browserSessionId]).length,
        external: externalBrowser,
        externalTabOpen: browserState?.externalTabOpen[browserSessionId] === true,
      }) ||
        (effectiveBrowserPanelEngine(externalBrowser) === 'builtin' && order.includes('browser'))),
    devices:
      !remote &&
      !!sessionId &&
      dockedDevices(useDevicesStore.getState().devices, sessionId).length > 0,
  }
  const tabs = (view.sideTabs[panel] ?? []).filter((tab) => !isAwayTab(panel, `${tab}:`))
  const docs = (view.sideDocs[panel] ?? []).map(docKey).filter((key) => !isAwayTab(panel, key))
  const boardFloating = !isBotMain && isBoardFloatingNow(view, panel)
  const canShowKind = (kind: SidePane): boolean => {
    if (
      !projectPath &&
      (kind === 'terminal' ||
        kind === 'files' ||
        kind === 'file' ||
        kind === 'diff' ||
        kind === 'git')
    ) {
      return false
    }
    if (kind === 'board' && !sessionId && !projectPath) return false
    if (
      !sessionId &&
      (kind === 'devices' ||
        kind === 'requests' ||
        kind === 'computer' ||
        kind === 'swarm' ||
        kind === 'side')
    ) {
      return false
    }
    if (kind === 'side') {
      return sessionId !== null && hasSideChats(useSessionsStore.getState().byId[sessionId])
    }
    return true
  }
  // Whether the row still has the tab; a kind of one has an empty id.
  const held = (key: string): boolean => {
    const kind = kindOfKey(key)
    if (kind === 'surfaces' || !canShowKind(kind)) return false
    if (isDocKind(kind)) return docs.includes(key)
    if (kind === 'board' && boardFloating) return false
    return isSurfaceKind(kind) ? has[kind] : tabs.some((tab) => tab === kind)
  }
  const last =
    (view.terminalPlacement === 'bottom' && view.sideLast[panel] === 'terminal') ||
    (boardFloating && view.sideLast[panel] === 'board') ||
    (view.sideLast[panel] && !canShowKind(view.sideLast[panel]))
      ? undefined
      : view.sideLast[panel]
  const visibleTabs = tabs.filter((tab) => (!boardFloating || tab !== 'board') && canShowKind(tab))
  const visibleDocs = docs.filter((key) => canShowKind(kindOfKey(key)))
  const lastKey = last && (isDocKind(last) ? view.sideDoc[panel] : `${last}:`)
  const key =
    lastKey && kindOfKey(lastKey) === last && held(lastKey)
      ? lastKey
      : ((view.sideOrder[panel] ?? []).find(held) ??
        (visibleTabs[0] ? `${visibleTabs[0]}:` : visibleDocs[0]))
  const pane = key ? kindOfKey(key) : 'surfaces'
  // A file, diff or artifact tab is shown by its key, since its kind has several.
  if (key && isDocKind(pane)) selectDoc(panel, key)
  else toggleSidePane(panel, pane, true)
  return pane === 'surfaces'
}

/**
 * Toggles the active view's right side panel: closes it when visible, or reopens its last tab
 * (falling back to the panel list) when closed. No-op while Settings is open or on pages without
 * a side panel.
 */
export function toggleActiveSidePanel(): void {
  const view = useViewStore.getState()
  const projects = useProjectsStore.getState().projects
  const sessions = useSessionsStore.getState().byId
  const tasks = useTasksStore.getState().summaries

  const activeEl = deepActiveElement() as { closest?: (s: string) => Element | null } | null
  const focusedSidePanelKey =
    typeof activeEl?.closest === 'function'
      ? activeEl.closest('[data-side-panel]')?.getAttribute('data-side-panel') || null
      : null

  const targetForPane = (pane: Pane): SidePanelToggleTarget | null => {
    const panel = panelOf(pane.view, view.projectPath, projects)
    if (!panel) return null
    const summary = pane.view.kind === 'session' ? sessions[pane.view.sessionId] : undefined
    const folder = summary ? sessionFolder(summary) : null
    return {
      panel,
      projectPath: folder || paneProjectPath(pane.view, view.projectPath, projects),
    }
  }

  let focusedPaneTarget: SidePanelToggleTarget | null = null
  let sidePanelTarget: SidePanelToggleTarget | null = null
  if (sessionsShown(view.main)) {
    focusedPaneTarget = targetForPane(focusedPane(view.layout))
    if (focusedSidePanelKey) {
      const matched = allPanes(view.layout).find(
        (pane) => panelOf(pane.view, view.projectPath, projects) === focusedSidePanelKey,
      )
      sidePanelTarget = matched ? targetForPane(matched) : null
    }
  }

  let taskTarget: SidePanelToggleTarget | null = null
  if (view.main.kind === 'task') {
    const task = tasks[view.main.taskId]
    const taskFolder = task ? (task.worktreePath ?? task.projectPath) : null
    if (taskFolder) {
      taskTarget = { panel: taskPanel(view.main.taskId), projectPath: taskFolder }
    }
  }

  const action = resolveSidePanelToggleAction({
    settingsOpen: view.settings.open,
    mainKind: view.main.kind,
    focusedSidePanelKey,
    sidePanelTarget,
    focusedPaneTarget,
    taskTarget,
    visiblePaneFor: ({ panel, projectPath }) => {
      const sessionId = panelSession(panel)
      const remote =
        projectPath !== null
          ? hostOfPath(projectPath) !== null
          : isNewSessionPanel(panel) && newSessionPanelHost(panel) !== null
      const terminalAllowed = projectPath !== null && allowsTerminal(hostOfPath(projectPath))
      const isBotMain =
        botOfPanel(panel) !== null ||
        (sessionId ? sessions[sessionId]?.origin === 'bot_main' : false)
      return visibleSidePane(view, panel, {
        remote,
        terminalAllowed,
        botMain: isBotMain,
      })
    },
    sessionIdFor: panelSession,
  })

  if (action.kind === 'noop') return
  if (action.kind === 'close') {
    if (action.dismissSwarmSessionId) {
      markSwarmAutoOpenDismissed(action.dismissSwarmSessionId)
    }
    closeSidePanel(action.panel)
    return
  }
  if (reopenSidePanel(action.panel, action.projectPath)) {
    requestSurfaceListFocus(action.panel)
  }
}

/** Opens the row on one terminal, browser tab or device, such as a message's chip names. */
export function revealSurface(
  panel: string,
  kind: 'terminal' | 'page' | 'device',
  id: string,
): void {
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const tab = { terminal: 'terminal', page: 'browser', device: 'devices' } as const
  if (showTabWindow(tab[kind], id)) return
  if (kind === 'terminal') {
    toggleTerminal(panel, true)
    showTerminal(panel, id)
  } else if (kind === 'page') {
    if (!browserSessionId || isWeb) return
    const hasLocal = useBrowserStore
      .getState()
      .bySession[browserSessionId]?.tabs.some((tab) => tab.id === id)
    if (!hasLocal) return
    if (!hasSessionSidePanel(panel) && sessionId) openBotBrowser(sessionId)
    else toggleSidePane(panel, 'browser', true)
    void window.kettu.browser.selectTab(browserSessionId, id)
  } else if (sessionId && hasSessionSidePanel(panel)) {
    toggleSidePane(panel, 'devices', true)
    selectDevice(sessionId, id)
  }
}

/**
 * Picks the nearest live tab in `panel` other than `exclude` across single tabs, docs, terminals,
 * browser pages and devices so undocking or popping keeps other tabs open or collapses an empty panel.
 */
export function liveFallbackExcludingKey(
  panel: string,
  exclude: { kind?: 'terminal' | 'board'; key?: string },
): SidePanelFallback {
  const view = useViewStore.getState()
  const sessionId = panelSession(panel)
  const browserSessionId = panelBrowserSession(panel)
  const hasTerminal =
    exclude.kind !== 'terminal' &&
    view.terminalPlacement === 'side' &&
    dockedTerminals(panel).length > 0
  const browserState = browserSessionId ? useBrowserStore.getState() : null
  const hasBrowser =
    !isWeb &&
    !!browserSessionId &&
    hasOpenBrowserSurfaceTab({
      builtinTabCount: dockedPages(browserState?.bySession[browserSessionId]).length,
      external: browserState?.externalBySession[browserSessionId],
      externalTabOpen: browserState?.externalTabOpen[browserSessionId] === true,
    })
  const hasDevices =
    !!sessionId && dockedDevices(useDevicesStore.getState().devices, sessionId).length > 0
  const tabs = (view.sideTabs[panel] ?? []).filter((tab) => !isAwayTab(panel, `${tab}:`))
  const singleTabs = new Set<string>(tabs)
  const docs = (view.sideDocs[panel] ?? []).filter(
    (tab) => tab.kind !== 'file' && !isAwayTab(panel, docKey(tab)),
  )
  const docKeys = new Set(docs.map(docKey))
  const order = view.sideOrder[panel] ?? []
  const lastExcluded = exclude.key
    ? order.indexOf(exclude.key)
    : exclude.kind
      ? order.findLastIndex((key) => kindOfKey(key) === exclude.kind)
      : -1
  const hasNewTab = Boolean(exclude.key) && useNewTabStore.getState().byPanel[panel] === true
  const others = order
    .map((key, index) => ({ key, kind: kindOfKey(key), index }))
    .filter((other) => {
      if (exclude.key && other.key === exclude.key) return false
      if (exclude.kind && other.kind === exclude.kind) return false
      if (other.kind === 'surfaces') return hasNewTab
      if (isDocKind(other.kind)) return docKeys.has(other.key)
      if (other.kind === 'terminal') return hasTerminal
      if (other.kind === 'browser') return hasBrowser
      if (other.kind === 'devices') return hasDevices
      return singleTabs.has(other.kind)
    })
  const next = others.find((other) => other.index > lastExcluded) ?? others.at(-1)
  if (next) return isDocKind(next.kind) ? { docKey: next.key } : (next.kind as SidePane)
  const firstDoc = docs.find((tab) => docKey(tab) !== exclude.key)
  if (firstDoc) return { docKey: docKey(firstDoc) }
  const firstTab = tabs.find((tab) => tab !== exclude.kind)
  if (firstTab) return firstTab
  if (hasTerminal) return 'terminal'
  if (hasBrowser) return 'browser'
  if (hasDevices) return 'devices'
  if (hasNewTab) return 'surfaces'
  return null
}

function liveFallbackExcluding(panel: string, exclude: 'terminal' | 'board'): SidePanelFallback {
  return liveFallbackExcludingKey(panel, { kind: exclude })
}

/** Extracts each affected panel's current terminal order from the side panel before moving down. */
function sideTerminalOrders(): Record<string, string[]> {
  const view = useViewStore.getState()
  const terminals = useTerminalsStore.getState()
  const panels = new Set<string>()
  for (const terminal of Object.values(terminals.byId)) {
    panels.add(terminalPanel(terminal))
  }
  for (const [panelKey, keys] of Object.entries(view.sideOrder)) {
    if (keys.some((key) => kindOfKey(key) === 'terminal')) panels.add(panelKey)
  }
  const orders: Record<string, string[]> = {}
  for (const panelKey of panels) {
    const live = terminalsOf(terminals.byId, panelKey, terminals.order[panelKey])
    if (live.length > 0) {
      const arranged = arrangeSurfaceKeys(
        view.sideOrder[panelKey],
        live.map((terminal) => surfaceKey('terminal', terminal.id)),
      )
      orders[panelKey] = arranged.map((key) => key.slice('terminal:'.length))
      continue
    }
    const persisted = (view.sideOrder[panelKey] ?? [])
      .filter((key) => kindOfKey(key) === 'terminal')
      .map((key) => key.slice('terminal:'.length))
      .filter(Boolean)
    if (persisted.length > 0) orders[panelKey] = [...new Set(persisted)]
  }
  return orders
}

/** Extracts each affected panel's current terminal order from the bottom dock before moving right. */
function bottomTerminalOrders(): Record<string, string[]> {
  const terminals = useTerminalsStore.getState()
  const panels = new Set<string>()
  for (const terminal of Object.values(terminals.byId)) {
    panels.add(terminalPanel(terminal))
  }
  for (const [panelKey, ids] of Object.entries(terminals.order)) {
    if (ids.length > 0) panels.add(panelKey)
  }
  const orders: Record<string, string[]> = {}
  for (const panelKey of panels) {
    const live = terminalsOf(terminals.byId, panelKey, terminals.order[panelKey])
    const ids =
      live.length > 0
        ? live.map((terminal) => terminal.id)
        : [...new Set(terminals.order[panelKey] ?? [])]
    if (ids.length > 0) orders[panelKey] = ids
  }
  return orders
}

/**
 * Moves the terminal between the side panel and the bottom dock while preserving every live PTY
 * process, buffer and tab order, and focuses the active terminal in the target dock.
 */
export function moveTerminalPlacement(placement: TerminalPlacement, panel?: string | null): void {
  const previousPlacement = useViewStore.getState().terminalPlacement
  let terminalOrderByPanel: Record<string, string[]> | undefined
  if (previousPlacement !== placement) {
    if (placement === 'bottom') {
      setTerminalOrders(sideTerminalOrders())
    } else {
      terminalOrderByPanel = bottomTerminalOrders()
    }
  }
  setTerminalPlacement(placement, {
    panel,
    fallbackPane: (target) => liveFallbackExcluding(target, 'terminal'),
    terminalOrderByPanel,
  })
  if (!panel) return
  const terminals = useTerminalsStore.getState()
  const activeId = terminals.active[panel]
  const rightId = terminals.split[panel]
  const preferredId = terminals.focusedSide[panel] === 'right' ? rightId : activeId
  const focusedId =
    (preferredId && terminals.byId[preferredId] ? preferredId : null) ??
    (activeId && terminals.byId[activeId] ? activeId : null) ??
    terminalsOf(terminals.byId, panel, terminals.order[panel]).at(-1)?.id ??
    null
  if (focusedId) useTerminalsStore.setState({ focusing: focusedId })
}

/** Moves the session board between floating cards beside the thread and the side panel. */
export function moveBoardPlacement(placement: BoardPlacement, panel?: string | null): void {
  setBoardPlacement(placement, {
    panel,
    fallbackPane: (target) => liveFallbackExcluding(target, 'board'),
  })
}
