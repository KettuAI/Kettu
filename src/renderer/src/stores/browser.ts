import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import {
  shouldAutoCloseBotBrowserOnState,
  shouldAutoOpenBotBrowserOnState,
} from '@shared/bot-open-targets'
import { isSummaryBotWorkReadOnly, useBotsStore } from '@renderer/stores/bots'
import {
  activeBrowserControl,
  isDraftBrowserSession,
  MAX_BROWSER_ANNOTATIONS,
  reconcileDraftBrowserSessions,
  type BrowserConsoleError,
  type BrowserAnnotatedEvent,
  type BrowserState,
  type ExternalActiveSession,
  type ExternalBrowserNotice,
  type ExternalBrowserSessionState,
} from '@shared/browser'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import {
  attachBrowserRegion,
  attachmentsOverMessage,
} from '@renderer/features/session/composer/attachments'
import { addDraftBrowserAnnotation } from '@renderer/features/session/composer/browser-annotations'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { allPanes, focusedPane } from '@renderer/features/split/layout'
import { hostOfPath } from '@renderer/lib/host-paths'
import { sessionHost } from '@renderer/lib/host'
import { ensureSessionStorageMigrated } from '@renderer/lib/session-storage-migration'
import { i18n } from '@renderer/lib/i18n'
import { readJson, writeRaw } from '@renderer/lib/storage'
import { agentName } from '@renderer/stores/agents'
import { usePendingSession } from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { activeBrowserIdsOf, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  awaitSurfaceKeys,
  finishSurfaceRestore,
  isSurfaceKind,
  replaceSurfaceKey,
  stageSurfaceKeys,
  surfaceKey,
} from '@renderer/stores/surface-tabs'
import {
  clearDraftBrowserPanel,
  closeSidePanel,
  isNewSessionPanel,
  newSessionNoProjectPanel,
  newSessionPanel,
  newSessionPanelHost,
  newSessionPanelPath,
  panelOf,
  panelSession,
  sessionsShown,
  shownPanel,
  showPanelSidePane,
  useViewStore,
  type SidePane,
} from '@renderer/stores/view'

interface BrowserStore {
  /** What main last said about each session's page. */
  bySession: Record<string, BrowserState>
  /** What main last said about each session's external Chrome state. */
  externalBySession: Record<string, ExternalBrowserSessionState>
  /** Sessions whose external browser tab is currently open in the side-panel tab strip. */
  externalTabOpen: Record<string, true>
  /** A still of the page, shown in its place while an overlay would cover the view. */
  stills: Record<string, string>
  /** A still of the docked DevTools view, shown while an overlay covers the dock slot. */
  devtoolsStills: Record<string, string>
  /** Sessions whose page an agent opened while the pane showed something else. */
  unseen: Record<string, true>
  /** Captured console errors for each session's selected browser tab. */
  consoleErrors: Record<string, { tabId: string | null; items: BrowserConsoleError[] }>
  receive(state: BrowserState): void
  receiveExternal(state: ExternalBrowserSessionState): void
  setExternalTabOpen(sessionId: string, open: boolean): void
  setConsoleErrors(sessionId: string, tabId: string | null, items: BrowserConsoleError[]): void
  setStill(sessionId: string, still: string | null): void
  setDevToolsStill(sessionId: string, still: string | null): void
  /** The pane shows the page now, so the toggle's dot is no longer needed. */
  seen(sessionId: string): void
  forget(sessionId: string): void
}

export const useBrowserStore = create<BrowserStore>()((set) => ({
  bySession: {},
  externalBySession: {},
  externalTabOpen: {},
  stills: {},
  devtoolsStills: {},
  unseen: {},
  consoleErrors: {},
  receive(state) {
    set((s) => ({ bySession: { ...s.bySession, [state.sessionId]: state } }))
  },
  receiveExternal(state) {
    set((s) => {
      const externalBySession = { ...s.externalBySession, [state.sessionId]: state }
      const wasOpen = s.externalTabOpen[state.sessionId] === true
      let externalTabOpen = s.externalTabOpen
      if (state.engine === 'builtin') {
        if (wasOpen) {
          externalTabOpen = { ...s.externalTabOpen }
          delete externalTabOpen[state.sessionId]
        }
      } else if (!wasOpen && useViewStore.getState().sidePane[state.sessionId] === 'browser') {
        externalTabOpen = { ...s.externalTabOpen, [state.sessionId]: true }
      }
      return { externalBySession, externalTabOpen }
    })
  },
  setExternalTabOpen(sessionId, open) {
    set((s) => {
      const has = s.externalTabOpen[sessionId] === true
      if (has === open) return s
      const externalTabOpen = { ...s.externalTabOpen }
      if (open) externalTabOpen[sessionId] = true
      else delete externalTabOpen[sessionId]
      return { externalTabOpen }
    })
  },
  setConsoleErrors(sessionId, tabId, items) {
    set((s) => ({
      consoleErrors: { ...s.consoleErrors, [sessionId]: { tabId, items } },
    }))
  },
  setStill(sessionId, still) {
    set((s) => {
      const stills = { ...s.stills }
      if (still) stills[sessionId] = still
      else delete stills[sessionId]
      return { stills }
    })
  },
  setDevToolsStill(sessionId, still) {
    set((s) => {
      if (!still && !(sessionId in s.devtoolsStills)) return s
      if (still && s.devtoolsStills[sessionId] === still) return s
      const devtoolsStills = { ...s.devtoolsStills }
      if (still) devtoolsStills[sessionId] = still
      else delete devtoolsStills[sessionId]
      return { devtoolsStills }
    })
  },
  seen(sessionId) {
    set((s) => {
      if (!s.unseen[sessionId]) return s
      const unseen = { ...s.unseen }
      delete unseen[sessionId]
      return { unseen }
    })
  },
  forget(sessionId) {
    dismissBrowserNote(sessionId)
    set((s) => {
      const bySession = { ...s.bySession }
      const externalBySession = { ...s.externalBySession }
      const externalTabOpen = { ...s.externalTabOpen }
      const stills = { ...s.stills }
      const devtoolsStills = { ...s.devtoolsStills }
      const unseen = { ...s.unseen }
      const consoleErrors = { ...s.consoleErrors }
      delete bySession[sessionId]
      delete externalBySession[sessionId]
      delete externalTabOpen[sessionId]
      delete stills[sessionId]
      delete devtoolsStills[sessionId]
      delete unseen[sessionId]
      delete consoleErrors[sessionId]
      return {
        bySession,
        externalBySession,
        externalTabOpen,
        stills,
        devtoolsStills,
        unseen,
        consoleErrors,
      }
    })
  },
}))

// The pages each session had open, which a restart opens again at their addresses.
const PAGES_KEY = 'browser-pages:v1'
const REMEMBERED_SESSIONS = 200

interface SavedPage {
  id: string
  url: string
}
interface SavedPages {
  pages: SavedPage[]
  /** The tab that was selected, by its place among `pages`. */
  selected: number
}

/** What is still to open of a session's saved pages. */
interface PendingPages {
  pages: SavedPage[]
  /** The page that was selected, until it is open. */
  selected: SavedPage | null
  /** The pages' places in the row, set once restoring began. */
  stagedKeys: string[] | null
  /** The tab the browser selected by itself as its first; another one selected is the user's. */
  autoSelected: string | null
}

ensureSessionStorageMigrated()
const savedPages = readJson<Record<string, SavedPages>>(PAGES_KEY, {})
// Sessions whose pages an earlier run left, until this run opens them again. A page that only
// loads again in a running app finds main still holding its pages, so it restores none.
const toRestore = new Map<string, PendingPages>(
  (firstLoad() ? Object.entries(savedPages) : []).map(([sessionId, { pages, selected }]) => [
    sessionId,
    { pages, selected: pages[selected] ?? null, stagedKeys: null, autoSelected: null },
  ]),
)
/** Sessions whose pages are being opened again now. */
const restoring = new Set<string>()
for (const [sessionId, saved] of toRestore) {
  awaitSurfaceKeys(
    sessionId,
    saved.pages.map((page) => surfaceKey('browser', page.id)),
  )
}

/** Whether the app's page loads for the first time in this run of the app. */
function firstLoad(): boolean {
  const LOADED = 'browser-pages:loaded'
  try {
    if (sessionStorage.getItem(LOADED)) return false
    sessionStorage.setItem(LOADED, '1')
    return true
  } catch {
    return false
  }
}

let lastSavedPagesJson = ''

function persistSavedPages(): void {
  const json = JSON.stringify(savedPages)
  if (json === lastSavedPagesJson) return
  if (writeRaw(PAGES_KEY, json)) lastSavedPagesJson = json
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function rememberPages(state: BrowserState): void {
  if (isDraftBrowserSession(state.sessionId)) return
  if (restoring.has(state.sessionId)) return
  const pending = toRestore.get(state.sessionId)
  if (pending && !pending.stagedKeys) return
  const open = state.tabs.flatMap((tab) => (tab.url ? [{ id: tab.id, url: tab.url }] : []))
  // Pages a restore could not open yet stay saved beside the open ones.
  const pages = pending ? [...open, ...pending.pages] : open
  const before = savedPages[state.sessionId]
  if (pages.length === 0 && !before) return
  delete savedPages[state.sessionId]
  if (pages.length > 0) {
    const keepsSelected =
      pending?.selected && (open.length === 0 || state.selected === pending.autoSelected)
    const selectedId = keepsSelected ? pending.selected?.id : state.selected
    const selected = pages.findIndex((page) => page.id === selectedId)
    savedPages[state.sessionId] = { pages, selected: Math.max(selected, 0) }
  }
  for (const id of Object.keys(savedPages).slice(0, -REMEMBERED_SESSIONS)) delete savedPages[id]
  persistSavedPages()
}

function forgetSavedPages(sessionId: string): void {
  toRestore.delete(sessionId)
  awaitSurfaceKeys(sessionId, [])
  if (sessionId in savedPages) {
    delete savedPages[sessionId]
    persistSavedPages()
  }
}

/** Sessions that remain active (present and not archived) and may keep open browser tabs. */
export function activeBrowserSessionIds(byId: Record<string, SessionSummary>): string[] {
  return [...activeBrowserIdsOf(byId)]
}

/** Active New session draft browser panels currently mounted or waiting on session creation. */
function activeDraftBrowserPanels(): string[] {
  const view = useViewStore.getState()
  const projectsState = useProjectsStore.getState()
  const pendingById = usePendingSession.getState().byId
  const active = new Set<string>()
  if (sessionsShown(view.main)) {
    for (const pane of allPanes(view.layout)) {
      if (pane.view.kind !== 'new') continue
      const panel = projectsState.loaded
        ? panelOf(pane.view, view.projectPath, projectsState.projects)
        : (panelOf(pane.view) ?? (view.projectPath ? newSessionPanel(view.projectPath) : null))
      if (panel && isDraftBrowserSession(panel)) active.add(panel)
    }
  }
  for (const pending of Object.values(pendingById)) {
    active.add(
      pending.projectPath !== null
        ? newSessionPanel(pending.projectPath)
        : newSessionNoProjectPanel(pending.hostId ?? null),
    )
  }
  return [...active].sort()
}

function isActiveDraftBrowserPanel(id: string): boolean {
  return isDraftBrowserSession(id) && activeDraftBrowserPanels().includes(id)
}

/** Whether a draft New session panel currently holds built-in tabs or an external browser binding. */
export function hasDraftBrowser(panel: string): boolean {
  if (!isDraftBrowserSession(panel)) return false
  const { bySession, externalBySession } = useBrowserStore.getState()
  if ((bySession[panel]?.tabs.length ?? 0) > 0) return true
  const external = externalBySession[panel]
  return Boolean(external && (external.engine !== 'builtin' || external.tabs.length > 0))
}

/**
 * Transfers a draft New session browser instance in main onto a newly created persisted session.
 * Returns true when main held and transferred a built-in or external draft browser.
 */
export async function transferDraftBrowserToSession(
  fromPanel: string,
  toSessionId: string,
  projectPath: string | null = null,
): Promise<boolean> {
  if (!isDraftBrowserSession(fromPanel)) return false
  try {
    return await window.kettu.browser.transfer(fromPanel, toSessionId, projectPath)
  } catch (error) {
    console.error('Could not transfer draft browser to created session', error)
    return false
  }
}

/**
 * Atomically moves renderer-side browser store state from a draft New session panel to the newly
 * created persisted session so the pane switches without flashing empty or folding its tab.
 */
export function commitDraftBrowserTransfer(fromPanel: string, toSessionId: string): void {
  if (!isDraftBrowserSession(fromPanel) || fromPanel === toSessionId) return
  // The first send owns the old draft's annotations; do not reopen its note editor.
  dismissBrowserNote(fromPanel)
  useBrowserStore.setState((s) => {
    const bySession = { ...s.bySession }
    const externalBySession = { ...s.externalBySession }
    const externalTabOpen = { ...s.externalTabOpen }
    const stills = { ...s.stills }
    const devtoolsStills = { ...s.devtoolsStills }
    const unseen = { ...s.unseen }
    const consoleErrors = { ...s.consoleErrors }

    const movedState = bySession[fromPanel]
    if (movedState && !bySession[toSessionId]) {
      bySession[toSessionId] = { ...movedState, sessionId: toSessionId }
    }
    delete bySession[fromPanel]

    const movedExternal = externalBySession[fromPanel]
    if (movedExternal && !externalBySession[toSessionId]) {
      externalBySession[toSessionId] = { ...movedExternal, sessionId: toSessionId }
    }
    delete externalBySession[fromPanel]

    if (externalTabOpen[fromPanel]) {
      externalTabOpen[toSessionId] = true
    }
    delete externalTabOpen[fromPanel]

    if (stills[fromPanel] && !stills[toSessionId]) {
      stills[toSessionId] = stills[fromPanel]
    }
    delete stills[fromPanel]

    if (devtoolsStills[fromPanel] && !devtoolsStills[toSessionId]) {
      devtoolsStills[toSessionId] = devtoolsStills[fromPanel]
    }
    delete devtoolsStills[fromPanel]

    if (unseen[fromPanel]) {
      unseen[toSessionId] = true
    }
    delete unseen[fromPanel]

    if (consoleErrors[fromPanel] && !consoleErrors[toSessionId]) {
      consoleErrors[toSessionId] = consoleErrors[fromPanel]
    }
    delete consoleErrors[fromPanel]

    return {
      bySession,
      externalBySession,
      externalTabOpen,
      stills,
      devtoolsStills,
      unseen,
      consoleErrors,
    }
  })
}

/**
 * Opens the pages a session had when the app last ran, each at its address and in its place in
 * the row, once its side panel shows. A session that already has pages keeps those. Pages that
 * could not be opened stay saved, and the next call opens only them.
 */
export async function restorePages(sessionId: string): Promise<void> {
  const { byId } = useSessionsStore.getState()
  if (sessionId in byId && sessionArchived(byId, sessionId)) {
    forgetSavedPages(sessionId)
    return
  }
  const pending = toRestore.get(sessionId)
  if (!pending || restoring.has(sessionId)) return
  if (!pending.stagedKeys) {
    if (useBrowserStore.getState().bySession[sessionId]?.tabs.length) {
      toRestore.delete(sessionId)
      awaitSurfaceKeys(sessionId, [])
      return
    }
    const stagedKeys = stageSurfaceKeys(
      sessionId,
      pending.pages.map((page) => surfaceKey('browser', page.id)),
    )
    // Pages left for a later try keep their staged ids, which no open tab can have.
    const staged = pending.pages.map((page, index) => ({
      id: stagedKeys[index]!.slice(surfaceKey('browser').length),
      url: page.url,
    }))
    pending.selected = pending.selected && staged[pending.pages.indexOf(pending.selected)]!
    pending.pages = staged
    pending.stagedKeys = stagedKeys
  }
  const forgotten = (): boolean => toRestore.get(sessionId) !== pending
  restoring.add(sessionId)
  try {
    let select: string | null = null
    for (const page of pending.pages) {
      // Main opens no other address, so trying again would never succeed.
      if (/^https?:/i.test(page.url)) {
        let id: string | null
        try {
          id = await window.kettu.browser.restoreTab(sessionId, page.url)
        } catch (error) {
          console.error('Could not reopen a page', error)
          if (forgotten()) return
          continue
        }
        if (forgotten()) return
        if (!id) break
        replaceSurfaceKey(sessionId, surfaceKey('browser', page.id), surfaceKey('browser', id))
        pending.autoSelected ??= id
        if (page === pending.selected) select = id
      }
      pending.pages = pending.pages.filter((other) => other !== page)
      if (page === pending.selected) pending.selected = null
    }
    const shown = useBrowserStore.getState().bySession[sessionId]?.selected
    if (select && select !== shown && shown === pending.autoSelected) {
      await window.kettu.browser.selectTab(sessionId, select)
    }
  } catch (error) {
    console.error('Could not reopen the pages', error)
  } finally {
    restoring.delete(sessionId)
    if (forgotten() || pending.pages.length === 0) {
      finishSurfaceRestore(sessionId, pending.stagedKeys)
    }
    if (!forgotten()) {
      if (pending.pages.length === 0) toRestore.delete(sessionId)
      const state = useBrowserStore.getState().bySession[sessionId]
      if (state) rememberPages(state)
    }
  }
}

/**
 * Sessions whose browser side panel just collapsed (not switched to another tab or session) while
 * the user held takeover control of the browser.
 */
export function closedTakeoverBrowserPanels(
  prevSidePane: Record<string, SidePane>,
  nextSidePane: Record<string, SidePane>,
  bySession: Record<string, BrowserState>,
): string[] {
  const closed: string[] = []
  for (const [panel, prev] of Object.entries(prevSidePane)) {
    if (prev !== 'browser' || nextSidePane[panel] !== undefined) continue
    const sessionId = panelSession(panel)
    if (!sessionId) continue
    if (activeBrowserControl(bySession[sessionId])?.kind === 'you') {
      closed.push(sessionId)
    }
  }
  return closed
}

// Sessions whose taken-over browser tab is closing in the current turn so closing the last tab
// with `closeSidePanelWithLastTab` does not also emit a duplicate "panel closed" toast.
const closingTakenOverTabs = new Set<string>()

/** Marks a session's taken-over tab as closing so panel-collapse notifications do not double up. */
export function markTakenOverBrowserTabClosing(sessionId: string): void {
  closingTakenOverTabs.add(sessionId)
  queueMicrotask(() => closingTakenOverTabs.delete(sessionId))
}

/** Resolves the composer draft key and pane id backing a draft New session browser panel. */
function resolveDraftComposerForBrowser(
  panel: string,
):
  | { status: 'ready'; draft: string; paneId: string; hostId: string | null }
  | { status: 'starting' }
  | null {
  const view = useViewStore.getState()
  if (!sessionsShown(view.main)) return null
  const projectsState = useProjectsStore.getState()
  const pendingByPane = usePendingSession.getState().byPane
  const focused = focusedPane(view.layout)
  const candidates = [focused, ...allPanes(view.layout).filter((p) => p.id !== focused.id)]
  const pane = candidates.find((candidate) => {
    if (candidate.view.kind !== 'new') return false
    const resolved = projectsState.loaded
      ? panelOf(candidate.view, view.projectPath, projectsState.projects)
      : (panelOf(candidate.view) ?? (view.projectPath ? newSessionPanel(view.projectPath) : null))
    return resolved === panel
  })
  if (!pane || pane.view.kind !== 'new') return null
  if (pane.id in pendingByPane) return { status: 'starting' }
  const parent = pane.view.parentId
    ? useSessionsStore.getState().byId[pane.view.parentId]
    : undefined
  const startPath = parent?.projectPath ?? newSessionPanelPath(panel)
  const hostId =
    startPath === null ? (pane.view.hostId ?? newSessionPanelHost(panel)) : hostOfPath(startPath)
  return {
    status: 'ready',
    paneId: pane.id,
    hostId,
    draft: newSessionDraftId({
      projectPath: startPath,
      noProject: pane.view.noProject || !!parent?.scratch,
      scratchFolder: pane.view.scratchFolder,
      hostId,
      parentId: pane.view.parentId ?? null,
    }),
  }
}

export interface BrowserNoteTarget {
  draft: string
  tabId: string
  id: string
  kind: 'element' | 'region'
}

export const useBrowserNoteTarget = create<{ bySession: Record<string, BrowserNoteTarget> }>()(
  () => ({ bySession: {} }),
)

export function dismissBrowserNote(sessionId: string): void {
  useBrowserNoteTarget.setState(({ bySession }) => {
    if (!(sessionId in bySession)) return { bySession }
    const next = { ...bySession }
    delete next[sessionId]
    return { bySession: next }
  })
}

function addBrowserPick(
  event: BrowserAnnotatedEvent,
  draft: string,
  hostId: string | null,
): boolean {
  let target: BrowserNoteTarget
  if ('annotation' in event) {
    const result = addDraftBrowserAnnotation(draft, event.annotation)
    if (!result.id) {
      toast(
        i18n.t('composer:browserAnnotations.limit', { count: MAX_BROWSER_ANNOTATIONS }),
        undefined,
        {
          tone: 'warning',
        },
      )
      return false
    }
    target = { draft, tabId: event.tabId, id: result.id, kind: 'element' }
  } else {
    const item = attachBrowserRegion(draft, event.url, event.bytes, hostId)
    if (!item) {
      toast(attachmentsOverMessage(1), undefined, { tone: 'warning' })
      return false
    }
    target = { draft, tabId: event.tabId, id: item.key, kind: 'region' }
  }
  useBrowserNoteTarget.setState(({ bySession }) => ({
    bySession: { ...bySession, [event.sessionId]: target },
  }))
  return true
}

/** Routes each picker result to the composer that owns the browser. */
export function handleBrowserAnnotatedEvent(event: BrowserAnnotatedEvent): boolean {
  if (isDraftBrowserSession(event.sessionId)) {
    const target = resolveDraftComposerForBrowser(event.sessionId)
    if (!target) {
      toast(i18n.t('composer:browserAnnotations.noActiveSession'), undefined, { tone: 'warning' })
      return false
    }
    if (target.status === 'starting') {
      toast(i18n.t('composer:browserAnnotations.sessionStarting'), undefined, { tone: 'info' })
      return false
    }
    return addBrowserPick(event, target.draft, target.hostId)
  }
  const session = useSessionsStore.getState().byId[event.sessionId]
  const threadSession = useThreadsStore.getState().replicas[event.sessionId]?.state?.session
  const origin = threadSession?.origin ?? session?.origin
  if (!session || session.archivedAt !== null || origin === 'subagent') {
    toast(i18n.t('composer:browserAnnotations.noActiveSession'), undefined, { tone: 'warning' })
    return false
  }
  if (threadSession?.heldOutside === true) {
    toast(i18n.t('composer:browserAnnotations.sessionHeldOutside'), undefined, { tone: 'warning' })
    return false
  }
  const status = threadSession?.status ?? session.status
  if (status === 'starting') {
    toast(i18n.t('composer:browserAnnotations.sessionStarting'), undefined, { tone: 'info' })
    return false
  }
  return addBrowserPick(event, event.sessionId, sessionHost(event.sessionId))
}

/** Returns to the original composer when the user finishes annotating. */
export function focusBrowserComposer(sessionId: string): void {
  if (isDraftBrowserSession(sessionId)) {
    const target = resolveDraftComposerForBrowser(sessionId)
    if (target?.status === 'ready') emitAppEvent({ kind: 'focus-composer', paneId: target.paneId })
  } else {
    emitAppEvent({ kind: 'focus-composer', sessionId })
  }
}

export { shouldAutoCloseBotBrowserOnState, shouldAutoOpenBotBrowserOnState }

/**
 * Follows the page state main sends, and tells main which sessions still exist, so a page closes
 * once its session leaves the host's memory. The first navigation of a session shows its tab when
 * its side panel is closed or shows the list; one showing another tab keeps it, and the side
 * panel's button gets a dot.
 */
export function initBrowser(): void {
  window.kettu.browser.onState((state) => {
    const target = useBrowserNoteTarget.getState().bySession[state.sessionId]
    if (target && (!state.annotating || state.selected !== target.tabId)) {
      dismissBrowserNote(state.sessionId)
    }
    if (isDraftBrowserSession(state.sessionId)) {
      if (!isActiveDraftBrowserPanel(state.sessionId)) {
        useBrowserStore.getState().forget(state.sessionId)
        return
      }
      useBrowserStore.getState().receive(state)
      return
    }
    const sessions = useSessionsStore.getState()
    const ended =
      sessions.loaded &&
      (!(state.sessionId in sessions.byId) || sessionArchived(sessions.byId, state.sessionId))
    if (ended) {
      forgetSavedPages(state.sessionId)
      useBrowserStore.getState().forget(state.sessionId)
      return
    }
    const prev = useBrowserStore.getState().bySession[state.sessionId]
    useBrowserStore.getState().receive(state)
    rememberPages(state)
    const origin = sessions.byId[state.sessionId]?.origin
    const ext = useBrowserStore.getState().externalBySession[state.sessionId]
    if (
      (!ext || ext.engine === 'builtin') &&
      shouldAutoOpenBotBrowserOnState(prev, state, origin)
    ) {
      if (useViewStore.getState().sidePane[state.sessionId] !== 'browser') {
        showPanelSidePane(state.sessionId, 'browser')
      }
    } else if (shouldAutoCloseBotBrowserOnState(prev, state, origin, ext?.engine)) {
      if (useViewStore.getState().sidePane[state.sessionId] === 'browser') {
        closeSidePanel(state.sessionId)
      }
    }
  })
  window.kettu.browser.onExternalState((state) => {
    if (isDraftBrowserSession(state.sessionId)) {
      if (!isActiveDraftBrowserPanel(state.sessionId)) {
        useBrowserStore.getState().forget(state.sessionId)
        return
      }
      useBrowserStore.getState().receiveExternal(state)
      return
    }
    const sessions = useSessionsStore.getState()
    const ended =
      sessions.loaded &&
      (!(state.sessionId in sessions.byId) || sessionArchived(sessions.byId, state.sessionId))
    if (ended) {
      useBrowserStore.getState().forget(state.sessionId)
      return
    }
    useBrowserStore.getState().receiveExternal(state)
  })
  window.kettu.browser.onExternalNotice((notice: ExternalBrowserNotice) => {
    const title = notice.tabTitle || i18n.t('browser:tabs.blank')
    if (notice.kind === 'shared') {
      toast(i18n.t('browser:external.noticeShared', { title }), undefined, { tone: 'success' })
    } else if (notice.kind === 'pending-shared') {
      toast(i18n.t('browser:external.noticePendingShared', { title }), undefined, { tone: 'info' })
    } else if (notice.kind === 'rejected' && notice.reason === 'bot-isolated') {
      toast(i18n.t('browser:external.noticeBotIsolated'), undefined, { tone: 'warning' })
    }
  })
  window.kettu.browser.onAnnotated(handleBrowserAnnotatedEvent)
  window.kettu.browser.onConsoleErrors((event) => {
    if (isDraftBrowserSession(event.sessionId) && !isActiveDraftBrowserPanel(event.sessionId)) {
      return
    }
    useBrowserStore.getState().setConsoleErrors(event.sessionId, event.tabId, event.errors)
  })
  window.kettu.browser.onOpened(({ sessionId }) => {
    const { byId } = useSessionsStore.getState()
    if (!(sessionId in byId) || sessionArchived(byId, sessionId)) return
    const ext = useBrowserStore.getState().externalBySession[sessionId]
    if (ext && ext.engine !== 'builtin') return
    if (byId[sessionId]?.origin === 'bot_main') {
      // Bot workbench does not mount SidePanelArea; opening the browser drawer directly reveals the
      // live page so the user can inspect it or take over manual sign-in (#4751).
      showPanelSidePane(sessionId, 'browser')
      return
    }
    const shown = useViewStore.getState().sidePane[sessionId]
    if (shown === undefined || shown === 'surfaces') {
      // Nothing else in the session's panel: show the browser, without taking the focus.
      showPanelSidePane(sessionId, 'browser')
      return
    }
    // A terminal or a device showing has the page's tab beside its own in the row.
    if (!isSurfaceKind(shown)) {
      useBrowserStore.setState((s) => ({ unseen: { ...s.unseen, [sessionId]: true } }))
    }
  })
  let prevSidePane = useViewStore.getState().sidePane
  useViewStore.subscribe((state) => {
    const nextSidePane = state.sidePane
    if (nextSidePane === prevSidePane) return
    const closed = closedTakeoverBrowserPanels(
      prevSidePane,
      nextSidePane,
      useBrowserStore.getState().bySession,
    )
    prevSidePane = nextSidePane
    for (const sessionId of closed) {
      if (closingTakenOverTabs.has(sessionId)) continue
      void window.kettu.browser
        .releaseTakeover(sessionId)
        .catch((error: unknown) => console.error('Could not release browser takeover', error))
      toast(i18n.t('control:note.closed.browserPanel'), undefined, { tone: 'info' })
    }
  })
  let known = new Set(activeBrowserIdsOf(useSessionsStore.getState().byId))
  let knownDrafts = new Set(activeDraftBrowserPanels())
  let lastSyncedIds: readonly string[] | null = null
  let syncedLoaded = false
  const syncSessions = (): void => {
    const state = useSessionsStore.getState()
    const persistedIds = activeBrowserIdsOf(state.byId)
    const browserState = useBrowserStore.getState()
    const trackedDrafts = new Set<string>(knownDrafts)
    for (const id of Object.keys(browserState.bySession)) {
      if (isDraftBrowserSession(id)) trackedDrafts.add(id)
    }
    for (const id of Object.keys(browserState.externalBySession)) {
      if (isDraftBrowserSession(id)) trackedDrafts.add(id)
    }
    const { active: activeDraftIds, stale: staleDrafts } = reconcileDraftBrowserSessions(
      trackedDrafts,
      activeDraftBrowserPanels(),
    )
    for (const draftId of staleDrafts) {
      useBrowserStore.getState().forget(draftId)
      clearDraftBrowserPanel(draftId)
      if (!state.loaded) {
        void window.kettu.browser.close(draftId).catch(() => {})
      }
    }
    knownDrafts = new Set(activeDraftIds)
    const ids = activeDraftIds.length > 0 ? [...persistedIds, ...activeDraftIds] : persistedIds
    // 活跃会话与草稿集合及加载态均未变化时直接跳过清理和 IPC，避免每次流式心跳重发全量 ID 列表。
    if (
      state.loaded === syncedLoaded &&
      lastSyncedIds !== null &&
      sameStringList(ids, lastSyncedIds)
    ) {
      return
    }
    const active = new Set(persistedIds)
    for (const id of known) {
      if (!active.has(id)) {
        useBrowserStore.getState().forget(id)
        forgetSavedPages(id)
      }
    }
    if (state.loaded) {
      // 只检查已持有的非草稿浏览器会话与待恢复缓存，不再二次扫描全表 state.byId。
      for (const id of Object.keys(useBrowserStore.getState().bySession)) {
        if (!isDraftBrowserSession(id) && !active.has(id)) {
          useBrowserStore.getState().forget(id)
          forgetSavedPages(id)
        }
      }
      for (const id of Object.keys(useBrowserStore.getState().externalBySession)) {
        if (!isDraftBrowserSession(id) && !active.has(id)) {
          useBrowserStore.getState().forget(id)
        }
      }
      for (const id of Object.keys(savedPages)) {
        if (!active.has(id)) forgetSavedPages(id)
      }
      for (const id of [...toRestore.keys()]) {
        if (!active.has(id)) forgetSavedPages(id)
      }
    }
    known = active
    lastSyncedIds = [...ids]
    syncedLoaded = state.loaded
    if (state.loaded) window.kettu.browser.setSessions([...ids])
  }
  // Until this computer's sessions are read the store is empty, which would close every page.
  useSessionsStore.subscribe((state, prev) => {
    if (state.byId === prev.byId && state.loaded === prev.loaded) return
    syncSessions()
  })
  useViewStore.subscribe((state, prev) => {
    if (
      state.main === prev.main &&
      state.layout === prev.layout &&
      state.projectPath === prev.projectPath
    ) {
      return
    }
    syncSessions()
  })
  useProjectsStore.subscribe((state, prev) => {
    if (state.projects === prev.projects && state.loaded === prev.loaded) return
    syncSessions()
  })
  usePendingSession.subscribe((state, prev) => {
    if (state.byId === prev.byId) return
    syncSessions()
  })
  if (useSessionsStore.getState().loaded) syncSessions()

  // 向主进程同步当前聚焦会话摘要，使浏览器扩展点击「共享此标签给 Kettu」时总能精准绑定当前对话。
  let lastActiveKey = '__init__'
  const resolveFocusedSession = (): ExternalActiveSession | null => {
    const view = useViewStore.getState()
    let sessionId: string | null = null
    if (view.main.kind === 'session') {
      sessionId = view.main.sessionId
    } else if (view.main.kind === 'artifact' && view.main.back.kind === 'session') {
      sessionId = view.main.back.sessionId
    } else if (view.main.kind === 'bot') {
      const panel = shownPanel(view)
      sessionId = panel ? panelSession(panel) : null
    } else if (view.main.kind === 'new') {
      const panel = shownPanel(view, useProjectsStore.getState().projects)
      if (
        panel &&
        isNewSessionPanel(panel) &&
        (view.sidePane[panel] === 'browser' ||
          useBrowserStore.getState().externalBySession[panel]?.engine === 'extension')
      ) {
        const hostId = newSessionPanelHost(panel)
        const focusedView = focusedPane(view.layout).view
        const draftAgent = focusedView.kind === 'new' ? focusedView.agentId : null
        return {
          sessionId: panel,
          title: i18n.t('session:newSession.title'),
          agentName: draftAgent ? agentName(draftAgent, hostId) : null,
          readOnly: false,
        }
      }
    }
    if (!sessionId) return null
    const sessions = useSessionsStore.getState()
    const summary = sessions.byId[sessionId]
    if (sessions.loaded && (!summary || sessionArchived(sessions.byId, sessionId))) {
      return null
    }
    const hostId = summary?.projectPath ? hostOfPath(summary.projectPath) : null
    const resolvedAgent = summary?.agentId ? agentName(summary.agentId, hostId) : null
    const title = summary?.title?.trim() || null
    return {
      sessionId,
      title,
      agentName: resolvedAgent,
      readOnly: isSummaryBotWorkReadOnly(summary),
    }
  }
  const syncActiveSession = (force = false): void => {
    const next = resolveFocusedSession()
    const key = next
      ? `${next.sessionId}\0${next.title ?? ''}\0${next.agentName ?? ''}\0${next.readOnly ? '1' : '0'}`
      : ''
    if (!force && key === lastActiveKey) return
    lastActiveKey = key
    window.kettu.browser.setActiveSession(next)
  }
  useViewStore.subscribe(() => syncActiveSession())
  useSessionsStore.subscribe(() => syncActiveSession())
  useBotsStore.subscribe(() => syncActiveSession())
  window.addEventListener('focus', () => syncActiveSession(true))
  syncActiveSession(true)
}
