import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import {
  shouldAutoCloseBotBrowserOnState,
  shouldAutoOpenBotBrowserOnState,
} from '@shared/bot-open-targets'
import { isBotWorkSession } from '@shared/bots'
import {
  activeBrowserControl,
  MAX_BROWSER_ANNOTATIONS,
  type BrowserConsoleError,
  type BrowserElementAnnotatedEvent,
  type BrowserState,
  type ExternalActiveSession,
  type ExternalBrowserNotice,
  type ExternalBrowserSessionState,
} from '@shared/browser'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { addDraftBrowserAnnotation } from '@renderer/features/session/composer/browser-annotations'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { readJson, writeRaw } from '@renderer/lib/storage'
import { agentName } from '@renderer/stores/agents'
import { activeBrowserIdsOf, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  awaitSurfaceKeys,
  isSurfaceKind,
  replaceSurfaceKey,
  surfaceKey,
} from '@renderer/stores/surface-tabs'
import {
  closeSidePanel,
  panelSession,
  shownPanel,
  toggleSidePane,
  useViewStore,
  type SidePane,
} from '@renderer/stores/view'

interface BrowserStore {
  /** What main last said about each session's page. */
  bySession: Record<string, BrowserState>
  /** What main last said about each session's external Chrome state. */
  externalBySession: Record<string, ExternalBrowserSessionState>
  /** A still of the page, shown in its place while an overlay would cover the view. */
  stills: Record<string, string>
  /** Sessions whose page an agent opened while the pane showed something else. */
  unseen: Record<string, true>
  /** Captured console errors for each session's selected browser tab. */
  consoleErrors: Record<string, { tabId: string | null; items: BrowserConsoleError[] }>
  receive(state: BrowserState): void
  receiveExternal(state: ExternalBrowserSessionState): void
  setConsoleErrors(sessionId: string, tabId: string | null, items: BrowserConsoleError[]): void
  setStill(sessionId: string, still: string | null): void
  /** The pane shows the page now, so the toggle's dot is no longer needed. */
  seen(sessionId: string): void
  forget(sessionId: string): void
}

export const useBrowserStore = create<BrowserStore>()((set) => ({
  bySession: {},
  externalBySession: {},
  stills: {},
  unseen: {},
  consoleErrors: {},
  receive(state) {
    set((s) => ({ bySession: { ...s.bySession, [state.sessionId]: state } }))
  },
  receiveExternal(state) {
    set((s) => ({
      externalBySession: { ...s.externalBySession, [state.sessionId]: state },
    }))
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
  seen(sessionId) {
    set((s) => {
      if (!s.unseen[sessionId]) return s
      const unseen = { ...s.unseen }
      delete unseen[sessionId]
      return { unseen }
    })
  },
  forget(sessionId) {
    set((s) => {
      const bySession = { ...s.bySession }
      const externalBySession = { ...s.externalBySession }
      const stills = { ...s.stills }
      const unseen = { ...s.unseen }
      const consoleErrors = { ...s.consoleErrors }
      delete bySession[sessionId]
      delete externalBySession[sessionId]
      delete stills[sessionId]
      delete unseen[sessionId]
      delete consoleErrors[sessionId]
      return { bySession, externalBySession, stills, unseen, consoleErrors }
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

const savedPages = readJson<Record<string, SavedPages>>(PAGES_KEY, {})
// Sessions whose pages an earlier run left, until this run opens them again. A page that only
// loads again in a running app finds main still holding its pages, so it restores none.
const toRestore = new Map(firstLoad() ? Object.entries(savedPages) : [])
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
  if (toRestore.has(state.sessionId)) return
  const pages = state.tabs.flatMap((tab) => (tab.url ? [{ id: tab.id, url: tab.url }] : []))
  const before = savedPages[state.sessionId]
  if (pages.length === 0 && !before) return
  delete savedPages[state.sessionId]
  if (pages.length > 0) {
    const selected = pages.findIndex((page) => page.id === state.selected)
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

/**
 * Opens the pages a session had when the app last ran, each at its address and in its place in
 * the row, once its side panel shows. A session that already has pages keeps those.
 */
export async function restorePages(sessionId: string): Promise<void> {
  const { byId } = useSessionsStore.getState()
  if (sessionId in byId && sessionArchived(byId, sessionId)) {
    forgetSavedPages(sessionId)
    return
  }
  const saved = toRestore.get(sessionId)
  if (!saved) return
  toRestore.delete(sessionId)
  if (useBrowserStore.getState().bySession[sessionId]?.tabs.length) {
    awaitSurfaceKeys(sessionId, [])
    return
  }
  const shown = useViewStore.getState().sidePane[sessionId]
  const opened: string[] = []
  try {
    for (const page of saved.pages) {
      const id = await window.kettu.browser.newTab(sessionId)
      if (!id) break
      replaceSurfaceKey(sessionId, surfaceKey('browser', page.id), surfaceKey('browser', id))
      await window.kettu.browser.navigate(sessionId, page.url)
      opened.push(id)
    }
    const selected = opened[saved.selected] ?? opened[0]
    if (selected) await window.kettu.browser.selectTab(sessionId, selected)
  } catch (error) {
    console.error('Could not reopen the pages', error)
  }
  awaitSurfaceKeys(sessionId, [])
  // Opening them is no reason to leave what the panel showed.
  const now = useViewStore.getState().sidePane[sessionId]
  if (shown && now && now !== shown) toggleSidePane(sessionId, shown, true)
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

/**
 * Handles a picked page element from the built-in browser: attaches it to the active session's
 * composer draft and focuses the composer, or shows a clear non-crashing notice when the target
 * session cannot accept composer references.
 */
export function handleBrowserAnnotatedEvent(event: BrowserElementAnnotatedEvent): boolean {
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
  const result = addDraftBrowserAnnotation(event.sessionId, event.annotation)
  if (result.limitReached) {
    toast(
      i18n.t('composer:browserAnnotations.limit', { count: MAX_BROWSER_ANNOTATIONS }),
      undefined,
      {
        tone: 'warning',
      },
    )
    return false
  }
  emitAppEvent({ kind: 'focus-composer', sessionId: event.sessionId })
  return true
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
        useViewStore.setState((s) => ({
          sidePane: { ...s.sidePane, [state.sessionId]: 'browser' },
        }))
      }
    } else if (shouldAutoCloseBotBrowserOnState(prev, state, origin, ext?.engine)) {
      if (useViewStore.getState().sidePane[state.sessionId] === 'browser') {
        closeSidePanel(state.sessionId)
      }
    }
  })
  window.kettu.browser.onExternalState((state) => {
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
      useViewStore.setState((s) =>
        s.sidePane[sessionId] === 'browser'
          ? s
          : { sidePane: { ...s.sidePane, [sessionId]: 'browser' } },
      )
      return
    }
    const shown = useViewStore.getState().sidePane[sessionId]
    if (shown === undefined || shown === 'surfaces') {
      // Nothing else in the session's panel: show the browser, without taking the focus.
      useViewStore.setState((s) => ({ sidePane: { ...s.sidePane, [sessionId]: 'browser' } }))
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
  let lastSyncedIds: readonly string[] | null = null
  let syncedLoaded = false
  const syncSessions = (
    state: Pick<ReturnType<typeof useSessionsStore.getState>, 'byId' | 'loaded'>,
    prev?: Pick<ReturnType<typeof useSessionsStore.getState>, 'byId' | 'loaded'>,
  ): void => {
    if (prev && state.byId === prev.byId && state.loaded === prev.loaded) return
    const ids = activeBrowserIdsOf(state.byId)
    // 活跃会话集合与加载态均未变化时直接跳过清理和 IPC，避免每次流式心跳重发全量 ID 列表。
    if (
      state.loaded === syncedLoaded &&
      lastSyncedIds !== null &&
      sameStringList(ids, lastSyncedIds)
    ) {
      lastSyncedIds = ids
      return
    }
    const active = new Set(ids)
    for (const id of known) {
      if (!active.has(id)) {
        useBrowserStore.getState().forget(id)
        forgetSavedPages(id)
      }
    }
    if (state.loaded) {
      // 只检查已持有的浏览器会话与待恢复缓存，不再二次扫描全表 state.byId。
      for (const id of Object.keys(useBrowserStore.getState().bySession)) {
        if (!active.has(id)) {
          useBrowserStore.getState().forget(id)
          forgetSavedPages(id)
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
    lastSyncedIds = ids
    syncedLoaded = state.loaded
    if (state.loaded) window.kettu.browser.setSessions([...ids])
  }
  // Until this computer's sessions are read the store is empty, which would close every page.
  useSessionsStore.subscribe(syncSessions)
  if (useSessionsStore.getState().loaded) syncSessions(useSessionsStore.getState())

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
      readOnly: isBotWorkSession(summary),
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
  window.addEventListener('focus', () => syncActiveSession(true))
  syncActiveSession(true)
}
