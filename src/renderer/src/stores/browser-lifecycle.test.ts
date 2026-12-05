import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BrowserState } from '@shared/browser'
import { IDLE_CONTROL } from '@shared/control'

function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  const { id, ...rest } = overrides
  return {
    id,
    agentId: 'codex',
    projectPath: '/work/app',
    scratch: false,
    title: id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...rest,
  }
}

function makeBrowserState(sessionId: string, withTab = true): BrowserState {
  return {
    sessionId,
    tabs: withTab
      ? [
          {
            id: `tab-${sessionId}`,
            url: `http://localhost:3000/${sessionId}`,
            title: 'Preview',
            loading: false,
            released: false,
            opener: null,
            by: 'agent',
            allowed: false,
          },
        ]
      : [],
    selected: withTab ? `tab-${sessionId}` : null,
    agentTab: withTab ? `tab-${sessionId}` : null,
    url: withTab ? `http://localhost:3000/${sessionId}` : null,
    page: withTab,
    viewport: null,
    agentUsed: withTab,
    title: withTab ? 'Preview' : null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    notice: null,
    control: IDLE_CONTROL,
    originRequest: null,
    annotating: false,
    devtoolsMode: 'closed',
    consoleErrorCount: 0,
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

describe('browser store session archive cleanup (#3326)', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  const originalLocalStorage = (globalThis as { localStorage?: Storage }).localStorage
  const originalSessionStorage = (globalThis as { sessionStorage?: Storage }).sessionStorage

  let onStateListener: ((state: BrowserState) => void) | null = null
  let onOpenedListener: ((event: { sessionId: string }) => void) | null = null
  let setSessionsMock: ReturnType<typeof vi.fn>
  let newTabMock: ReturnType<typeof vi.fn>
  let localStorageMock: Storage
  let sessionStorageMock: Storage

  beforeEach(() => {
    vi.resetModules()
    onStateListener = null
    onOpenedListener = null
    setSessionsMock = vi.fn()
    newTabMock = vi.fn(async () => 'reopened-tab')
    localStorageMock = createMemoryStorage()
    sessionStorageMock = createMemoryStorage()

    ;(globalThis as { localStorage?: Storage }).localStorage = localStorageMock
    ;(globalThis as { sessionStorage?: Storage }).sessionStorage = sessionStorageMock
    ;(globalThis as { window?: unknown }).window = {
      kettu: {
        platform: 'win32',
        client: 'desktop',
        hostPlatform: () => 'win32',
        systemLocale: 'en',
        browser: {
          onState: (listener: (state: BrowserState) => void) => {
            onStateListener = listener
            return () => {}
          },
          onAnnotated: () => () => {},
          onConsoleErrors: () => () => {},
          onExternalState: () => () => {},
          onOpened: (listener: (event: { sessionId: string }) => void) => {
            onOpenedListener = listener
            return () => {}
          },
          setSessions: setSessionsMock,
          releaseTakeover: vi.fn(async () => {}),
          newTab: newTabMock,
          navigate: vi.fn(async () => {}),
          selectTab: vi.fn(async () => {}),
        },
      },
    }
  })

  afterEach(() => {
    ;(globalThis as { window?: unknown }).window = originalWindow
    ;(globalThis as { localStorage?: Storage }).localStorage = originalLocalStorage
    ;(globalThis as { sessionStorage?: Storage }).sessionStorage = originalSessionStorage
  })

  it('excludes archived sessions and children of archived parents from activeBrowserSessionIds', async () => {
    const { activeBrowserSessionIds } = await import('./browser')
    const byId: Record<string, SessionSummary> = {
      parent: makeSummary({ id: 'parent' }),
      'child-active': makeSummary({ id: 'child-active', parentId: 'parent' }),
      'child-archived': makeSummary({ id: 'child-archived', parentId: 'parent', archivedAt: 100 }),
      'archived-parent': makeSummary({ id: 'archived-parent', archivedAt: 200 }),
      'inherited-archived-child': makeSummary({
        id: 'inherited-archived-child',
        parentId: 'archived-parent',
      }),
    }

    expect(activeBrowserSessionIds(byId)).toEqual(['parent', 'child-active'])
  })

  it('forgets browser state, drops saved pages, and omits archived sessions from setSessions', async () => {
    const { useSessionsStore } = await import('./sessions')
    const { initBrowser, useBrowserStore } = await import('./browser')
    const { useViewStore } = await import('./view')

    initBrowser()

    useSessionsStore.setState({
      loaded: true,
      byId: {
        parent: makeSummary({ id: 'parent' }),
        child: makeSummary({ id: 'child', parentId: 'parent' }),
      },
    })
    onStateListener?.(makeBrowserState('parent', true))
    onStateListener?.(makeBrowserState('child', true))

    expect(useBrowserStore.getState().bySession.child?.tabs).toHaveLength(1)
    expect(JSON.parse(localStorageMock.getItem('browser-pages:v1') ?? '{}')).toHaveProperty('child')

    setSessionsMock.mockClear()

    // Archive the dispatched child session: sessions store keeps it in byId with archivedAt set.
    useSessionsStore.setState({
      loaded: true,
      byId: {
        parent: makeSummary({ id: 'parent' }),
        child: makeSummary({ id: 'child', parentId: 'parent', archivedAt: 500 }),
      },
    })

    expect(useBrowserStore.getState().bySession.child).toBeUndefined()
    expect(useBrowserStore.getState().bySession.parent?.tabs).toHaveLength(1)
    expect(JSON.parse(localStorageMock.getItem('browser-pages:v1') ?? '{}')).not.toHaveProperty(
      'child',
    )
    expect(setSessionsMock).toHaveBeenCalledWith(['parent'])

    // Empty state emitted by main while tearing down the archived session must not re-add it.
    onStateListener?.(makeBrowserState('child', false))
    expect(useBrowserStore.getState().bySession.child).toBeUndefined()

    // Late opened events for archived sessions must not flip their side pane to browser.
    onOpenedListener?.({ sessionId: 'child' })
    expect(useViewStore.getState().sidePane.child).toBeUndefined()
  })

  it('skips restoring saved pages for a session that is already archived', async () => {
    localStorageMock.setItem(
      'browser-pages:v1',
      JSON.stringify({
        archived: {
          pages: [{ id: 'old-tab', url: 'http://localhost:3000/stale' }],
          selected: 0,
        },
      }),
    )

    const { useSessionsStore } = await import('./sessions')
    const { restorePages } = await import('./browser')

    useSessionsStore.setState({
      loaded: true,
      byId: {
        archived: makeSummary({ id: 'archived', archivedAt: 999 }),
      },
    })

    await restorePages('archived')

    expect(newTabMock).not.toHaveBeenCalled()
    expect(JSON.parse(localStorageMock.getItem('browser-pages:v1') ?? '{}')).not.toHaveProperty(
      'archived',
    )
  })
})
