import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'

const PANEL = 'sess-1'
const OTHER_PANEL = 'sess-2'
const PROJECT = '/work/repo'

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  }
}

const originalWindow = globalThis.window
const originalLocalStorage = globalThis.localStorage

function restoreGlobals() {
  Object.defineProperty(globalThis, 'window', {
    value: originalWindow,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  })
}

async function setupEnv(
  initialStorage: Record<string, string> = {},
  phone = false,
  client: 'desktop' | 'web' = phone ? 'web' : 'desktop',
  windowWidth: number | null = phone ? 390 : 1280,
  wideMediaMatch = false,
) {
  vi.resetModules()
  const storage = memoryStorage(initialStorage)
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      ...(windowWidth !== null ? { innerWidth: windowWidth } : {}),
      kettu: {
        platform: 'darwin',
        client,
        systemLocale: 'en',
        browser: { selectTab: vi.fn() },
      },
      matchMedia: (query: string) => ({
        matches: query.includes('min-width')
          ? windowWidth !== null
            ? windowWidth >= 1100
            : wideMediaMatch
          : phone,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    },
    configurable: true,
  })

  const view = await import('./view')
  const board = await import('./board')
  const settings = await import('./settings-store')
  const openSurfaces = await import('@renderer/features/shell/open-surfaces')
  const layout = await import('@renderer/features/split/layout')

  settings.useSettingsStore.setState({
    settings: structuredClone(DEFAULT_SETTINGS),
    loaded: true,
  })

  return { storage, view, board, openSurfaces, layout }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetModules()
  restoreGlobals()
})

describe('board placement defaults, persistence and switching (#3094, #3349)', () => {
  it('defaults to floating with new sessions closed and validates persisted boardPlacement values', async () => {
    const fresh = await setupEnv()
    expect(fresh.view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(fresh.view.useViewStore.getState().floatingBoardOpen).toEqual({})
    expect(fresh.view.isFloatingBoardOpen(fresh.view.useViewStore.getState(), PANEL)).toBe(false)
    expect(fresh.view.isFloatingBoardOpen(fresh.view.useViewStore.getState(), null)).toBe(false)

    expect(fresh.view.readBoardPlacement('floating')).toBe('floating')
    expect(fresh.view.readBoardPlacement('side')).toBe('side')
    for (const bad of [undefined, null, '', 'bottom', 123, {}, []]) {
      expect(fresh.view.readBoardPlacement(bad)).toBe('floating')
    }
  })

  it('toggles floatingBoardOpen per session without modifying sidePane or other sessions', async () => {
    const { view, board } = await setupEnv()
    view.toggleSidePane(PANEL, 'git', true)

    // Closed by default; closing an already-closed floating board is a no-op with no stale key.
    view.toggleBoard(PANEL, false)
    expect(view.useViewStore.getState().floatingBoardOpen).toEqual({})
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)

    // Explicit toggle opens only the target session without touching sidePane or other sessions.
    view.toggleBoard(PANEL)
    expect(view.useViewStore.getState().floatingBoardOpen[PANEL]).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), OTHER_PANEL)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Toggling again closes the floating board and removes the key cleanly.
    view.toggleBoard(PANEL)
    expect(PANEL in view.useViewStore.getState().floatingBoardOpen).toBe(false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Opening a specific board section from elsewhere explicitly opens the floating board.
    board.openBoardSection(OTHER_PANEL, PROJECT, 'status', { expandDrawer: true })
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), OTHER_PANEL)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)
  })

  it('persists floatingBoardOpen and ignores legacy floatingBoardClosed entries on restore', async () => {
    vi.useFakeTimers()
    const legacy = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'floating',
        floatingBoardClosed: { [PANEL]: true },
      }),
    })
    expect(legacy.view.useViewStore.getState().floatingBoardOpen).toEqual({})
    expect(legacy.view.isFloatingBoardOpen(legacy.view.useViewStore.getState(), PANEL)).toBe(false)
    expect(legacy.view.isFloatingBoardOpen(legacy.view.useViewStore.getState(), OTHER_PANEL)).toBe(
      false,
    )

    // Explicitly opening one session persists floatingBoardOpen and drops legacy floatingBoardClosed.
    legacy.view.toggleBoard(PANEL, true)
    vi.advanceTimersByTime(350)
    const savedRaw = legacy.storage.store.get('view:v1')
    expect(savedRaw).toBeTruthy()
    const saved = JSON.parse(savedRaw!) as Record<string, unknown>
    expect(saved.floatingBoardOpen).toEqual({ [PANEL]: true })
    expect('floatingBoardClosed' in saved).toBe(false)

    // Reloading restores only explicitly opened sessions and keeps untouched sessions closed.
    const reloaded = await setupEnv({ 'view:v1': savedRaw! })
    expect(reloaded.view.isFloatingBoardOpen(reloaded.view.useViewStore.getState(), PANEL)).toBe(
      true,
    )
    expect(
      reloaded.view.isFloatingBoardOpen(reloaded.view.useViewStore.getState(), OTHER_PANEL),
    ).toBe(false)

    // Sanitizes invalid entries and clears stale floatingBoardOpen keys when restored in side mode.
    const sanitized = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'floating',
        floatingBoardOpen: { [PANEL]: true, badFalse: false, badStr: 'yes' },
      }),
    })
    expect(sanitized.view.useViewStore.getState().floatingBoardOpen).toEqual({ [PANEL]: true })

    const sideRestored = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'side',
        floatingBoardOpen: { [PANEL]: true },
      }),
    })
    expect(sideRestored.view.useViewStore.getState().boardPlacement).toBe('side')
    expect(sideRestored.view.useViewStore.getState().floatingBoardOpen).toEqual({})
  })

  it('preserves explicit open state across draft-to-session handoff while keeping untouched drafts closed', async () => {
    const { view, layout } = await setupEnv()
    const draftPanel = view.newSessionPanel(PROJECT)

    // Untouched draft creates a session with floating board closed.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    const untouchedPane = view.newSessionAt()!
    expect(view.showCreatedSession(untouchedPane, 'sess-untouched', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-untouched')).toBe(false)
    expect(view.useViewStore.getState().floatingBoardOpen).toEqual({})

    // Explicitly opened draft hands open state to the created session and clears the draft key.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    view.toggleBoard(draftPanel, true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), draftPanel)).toBe(true)
    const openedPane = view.newSessionAt()!
    expect(view.showCreatedSession(openedPane, 'sess-opened', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-opened')).toBe(true)
    expect(draftPanel in view.useViewStore.getState().floatingBoardOpen).toBe(false)
  })

  it('preserves per-panel open state when switching between side and floating without force-opening closed boards', async () => {
    const { view, openSurfaces } = await setupEnv()
    view.openSession(PANEL, PROJECT)

    // Closed floating board stays closed when switching to side and back to floating.
    openSurfaces.moveBoardPlacement('side', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('side')
    expect(view.useViewStore.getState().sidePane[PANEL]).toBeUndefined()

    openSurfaces.moveBoardPlacement('floating', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)
    expect(view.useViewStore.getState().floatingBoardOpen).toEqual({})

    // Open board on PANEL while OTHER_PANEL stays closed; switching without panel arg preserves both.
    view.toggleBoard(PANEL, true)
    openSurfaces.moveBoardPlacement('side')
    expect(view.useViewStore.getState().boardPlacement).toBe('side')
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('board')
    expect(view.useViewStore.getState().sidePane[OTHER_PANEL]).toBeUndefined()
    expect(view.useViewStore.getState().floatingBoardOpen).toEqual({})

    openSurfaces.moveBoardPlacement('floating')
    expect(view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), OTHER_PANEL)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBeUndefined()

    // Preserves another active side tab (git) when moving to side and falls back to it when undocking.
    view.toggleSidePane(PANEL, 'git', true)
    openSurfaces.moveBoardPlacement('side', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('side')
    // Already showing git in sidePane, so moving to side keeps git active without disrupting it.
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Moving back to floating while git (not board) is shown keeps the floating board closed.
    openSurfaces.moveBoardPlacement('floating', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)

    // Opening board in side mode and moving back to floating falls back to git and opens the rail.
    openSurfaces.moveBoardPlacement('side', PANEL)
    view.toggleBoard(PANEL, true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('board')

    openSurfaces.moveBoardPlacement('floating', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(true)
  })

  it('reconciles stale side board panes on restore when boardPlacement is floating', async () => {
    const { view } = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'floating',
        sidePanes: { [PANEL]: 'board' },
        sideLast: { [PANEL]: 'board' },
        sideTabs: { [PANEL]: ['board', 'files'] },
        sideOrder: { [PANEL]: ['board:', 'files:'] },
      }),
    })

    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('files')
    expect(view.useViewStore.getState().sideLast[PANEL]).toBeUndefined()
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), OTHER_PANEL)).toBe(false)
  })

  it('keeps floating active as an overlay over the thread when stage shrinks narrow instead of docking to side', async () => {
    const { view } = await setupEnv()
    view.toggleSidePane(PANEL, 'git', true)

    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(false)

    // Shrinking narrow keeps a closed floating board closed while marking narrow overlay mode.
    view.setPanelBoardNarrow(PANEL, true)
    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Toggling board while narrow opens and closes floatingBoardOpen instead of mutating sidePane.
    view.toggleBoard(PANEL, true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    view.toggleBoard(PANEL, false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    view.toggleBoard(PANEL)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)

    // Widening back leaves overlay mode while keeping floating board open.
    view.setPanelBoardNarrow(PANEL, false)
    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')
  })

  it('falls back to sidePane on web phone viewports while keeping desktop narrow windows floating', async () => {
    const webPhone = await setupEnv({}, true, 'web')
    expect(webPhone.view.isBoardFloatingNow(webPhone.view.useViewStore.getState(), PANEL)).toBe(
      false,
    )
    expect(webPhone.view.isFloatingBoardOpen(webPhone.view.useViewStore.getState(), PANEL)).toBe(
      false,
    )

    webPhone.view.toggleBoard(PANEL, true)
    expect(webPhone.view.useViewStore.getState().sidePane[PANEL]).toBe('board')
    expect(webPhone.view.useViewStore.getState().floatingBoardOpen).toEqual({})

    const desktopNarrow = await setupEnv({}, true, 'desktop')
    expect(
      desktopNarrow.view.isBoardFloatingNow(desktopNarrow.view.useViewStore.getState(), PANEL),
    ).toBe(true)
    desktopNarrow.view.toggleBoard(PANEL, true)
    expect(
      desktopNarrow.view.isFloatingBoardOpen(desktopNarrow.view.useViewStore.getState(), PANEL),
    ).toBe(true)
    expect(desktopNarrow.view.useViewStore.getState().sidePane[PANEL]).toBeUndefined()
  })
})

describe('new session default board setting (#3499)', () => {
  it('defaults to off, validates persisted modes, and round-trips newSessionBoardMode and boardLastOpen', async () => {
    vi.useFakeTimers()
    const fresh = await setupEnv()
    expect(fresh.view.useViewStore.getState().newSessionBoardMode).toBe('off')
    expect(fresh.view.useViewStore.getState().boardLastOpen).toBe(false)

    expect(fresh.view.readNewSessionBoardMode('off')).toBe('off')
    expect(fresh.view.readNewSessionBoardMode('wide')).toBe('wide')
    expect(fresh.view.readNewSessionBoardMode('last')).toBe('last')
    for (const bad of [undefined, null, '', 'always', 'on', true, 123, {}, []]) {
      expect(fresh.view.readNewSessionBoardMode(bad)).toBe('off')
    }

    fresh.view.setNewSessionBoardMode('wide')
    expect(fresh.view.useViewStore.getState().newSessionBoardMode).toBe('wide')
    fresh.view.toggleBoard(PANEL, true)
    expect(fresh.view.useViewStore.getState().boardLastOpen).toBe(true)

    vi.advanceTimersByTime(350)
    const savedRaw = fresh.storage.store.get('view:v1')
    expect(savedRaw).toBeTruthy()
    const saved = JSON.parse(savedRaw!) as Record<string, unknown>
    expect(saved.newSessionBoardMode).toBe('wide')
    expect(saved.boardLastOpen).toBe(true)

    const reloaded = await setupEnv({ 'view:v1': savedRaw! })
    expect(reloaded.view.useViewStore.getState().newSessionBoardMode).toBe('wide')
    expect(reloaded.view.useViewStore.getState().boardLastOpen).toBe(true)

    const invalidRestored = await setupEnv({
      'view:v1': JSON.stringify({
        newSessionBoardMode: 'always',
        boardLastOpen: 'yes',
      }),
    })
    expect(invalidRestored.view.useViewStore.getState().newSessionBoardMode).toBe('off')
    expect(invalidRestored.view.useViewStore.getState().boardLastOpen).toBe(false)
  })

  it('resolves wide-screen protection (>= 1100px, non-phone) across off, wide, and last modes', async () => {
    const exactWide = await setupEnv({}, false, 'desktop', 1100)
    expect(exactWide.view.isWideBoardViewport()).toBe(true)
    expect(
      exactWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'off',
        boardLastOpen: true,
      }),
    ).toBe(false)
    expect(
      exactWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'wide',
        boardLastOpen: false,
      }),
    ).toBe(true)
    expect(
      exactWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'last',
        boardLastOpen: false,
      }),
    ).toBe(false)
    expect(
      exactWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'last',
        boardLastOpen: true,
      }),
    ).toBe(true)

    const justBelowWide = await setupEnv({}, false, 'desktop', 1099)
    expect(justBelowWide.view.isWideBoardViewport()).toBe(false)
    expect(
      justBelowWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
      }),
    ).toBe(false)
    expect(
      justBelowWide.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'last',
        boardLastOpen: true,
      }),
    ).toBe(false)

    const webPhone = await setupEnv({}, true, 'web', 390)
    expect(webPhone.view.isWideBoardViewport()).toBe(false)
    expect(
      webPhone.view.shouldAutoOpenNewSessionBoard({
        newSessionBoardMode: 'wide',
        boardLastOpen: true,
      }),
    ).toBe(false)
    expect(
      webPhone.view.shouldAutoOpenNewSessionBoard(
        { newSessionBoardMode: 'wide', boardLastOpen: true },
        { wide: true, phone: true },
      ),
    ).toBe(false)

    // Falls back to matchMedia when innerWidth is unavailable.
    const matchMediaNarrow = await setupEnv({}, false, 'desktop', null, false)
    expect(matchMediaNarrow.view.isWideBoardViewport()).toBe(false)
    const matchMediaWide = await setupEnv({}, false, 'desktop', null, true)
    expect(matchMediaWide.view.isWideBoardViewport()).toBe(true)
  })

  it('auto-opens floating board on wide screens in wide mode, protects narrow/mobile viewports, and preserves per-session manual close', async () => {
    vi.useFakeTimers()
    const { storage, view, layout } = await setupEnv({}, false, 'desktop', 1440)
    view.setNewSessionBoardMode('wide')

    // Regular project new session opens floating board automatically on wide viewport.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    const pane1 = view.newSessionAt()!
    expect(view.showCreatedSession(pane1, 'sess-w1', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-w1')).toBe(true)

    // No-project new session also opens floating board automatically on wide viewport.
    view.restoreLayout(
      layout.createLayout({ kind: 'new', agentId: null, projectPath: null, noProject: true }),
    )
    const paneNoProject = view.newSessionAt()!
    expect(view.showCreatedSession(paneNoProject, 'sess-noproj', '/scratch/s1')).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-noproj')).toBe(true)

    // Fallback created-session open (e.g., fork or switched pane) also honors the setting.
    view.openSession('sess-forked', PROJECT, { created: true })
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-forked')).toBe(true)

    // Manually closing sess-w1 must persist when switching away and coming back, even in wide mode.
    view.toggleBoard('sess-w1')
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-w1')).toBe(false)

    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    const pane2 = view.newSessionAt()!
    expect(view.showCreatedSession(pane2, 'sess-w2', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-w2')).toBe(true)

    // Switching back to sess-w1 respects its explicit manual close.
    view.openSession('sess-w1', PROJECT)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-w1')).toBe(false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-w2')).toBe(true)

    // Explicit draft close overrides wide auto-open for that draft, without affecting the next draft.
    const draftPanel = view.newSessionPanel(PROJECT)
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    view.toggleBoard(draftPanel, false)
    const paneExplicitClosed = view.newSessionAt()!
    expect(view.showCreatedSession(paneExplicitClosed, 'sess-draft-closed', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-draft-closed')).toBe(false)

    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    const paneAfterDraft = view.newSessionAt()!
    expect(view.showCreatedSession(paneAfterDraft, 'sess-after-draft', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-after-draft')).toBe(true)

    // Persisted state survives reload without reopening manually closed sessions.
    vi.advanceTimersByTime(350)
    const reloaded = await setupEnv(
      { 'view:v1': storage.store.get('view:v1')! },
      false,
      'desktop',
      1440,
    )
    expect(reloaded.view.useViewStore.getState().newSessionBoardMode).toBe('wide')
    expect(
      reloaded.view.isFloatingBoardOpen(reloaded.view.useViewStore.getState(), 'sess-w1'),
    ).toBe(false)
    expect(
      reloaded.view.isFloatingBoardOpen(reloaded.view.useViewStore.getState(), 'sess-w2'),
    ).toBe(true)

    // Narrow desktop (< 1100px) and web phone keep new sessions closed even in wide mode.
    const narrow = await setupEnv({}, false, 'desktop', 960)
    narrow.view.setNewSessionBoardMode('wide')
    narrow.view.restoreLayout(
      narrow.layout.createLayout({ ...narrow.layout.newSessionView(), projectPath: PROJECT }),
    )
    expect(
      narrow.view.showCreatedSession(narrow.view.newSessionAt()!, 'sess-narrow', PROJECT),
    ).toBe(true)
    expect(
      narrow.view.isFloatingBoardOpen(narrow.view.useViewStore.getState(), 'sess-narrow'),
    ).toBe(false)

    const phone = await setupEnv({}, true, 'web', 390)
    phone.view.setNewSessionBoardMode('wide')
    phone.view.restoreLayout(
      phone.layout.createLayout({ ...phone.layout.newSessionView(), projectPath: PROJECT }),
    )
    expect(phone.view.showCreatedSession(phone.view.newSessionAt()!, 'sess-phone', PROJECT)).toBe(
      true,
    )
    expect(phone.view.isFloatingBoardOpen(phone.view.useViewStore.getState(), 'sess-phone')).toBe(
      false,
    )
    expect(phone.view.useViewStore.getState().sidePane['sess-phone']).toBeUndefined()
  })

  it('tracks the last manual open/close state in last mode while protecting narrow viewports and per-session overrides', async () => {
    const { view, layout } = await setupEnv({}, false, 'desktop', 1280)
    view.setNewSessionBoardMode('last')

    // Before any manual open, new sessions start closed.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-l1', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l1')).toBe(false)

    // Manually opening sess-l1 remembers last open = true, so sess-l2 auto-opens.
    view.toggleBoard('sess-l1', true)
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-l2', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l2')).toBe(true)

    // Manually closing sess-l2 updates last open = false without affecting sess-l1.
    view.toggleBoard('sess-l2', false)
    expect(view.useViewStore.getState().boardLastOpen).toBe(false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l1')).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l2')).toBe(false)

    // Next new session sess-l3 starts closed.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-l3', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l3')).toBe(false)

    // Manually opening sess-l3 sets last open = true; shrinking below 1100px still protects sess-l4
    // without overwriting the saved last-open preference.
    view.toggleBoard('sess-l3', true)
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)

    ;(window as { innerWidth: number }).innerWidth = 900
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-l4', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l4')).toBe(false)
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)

    // Widening back above 1100px restores auto-open for sess-l5, while sess-l2 remains closed.
    ;(window as { innerWidth: number }).innerWidth = 1280
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-l5', PROJECT)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l5')).toBe(true)
    view.openSession('sess-l2', PROJECT)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-l2')).toBe(false)
  })

  it('behaves consistently in docked side placement mode without clobbering existing draft tabs', async () => {
    const { view, layout, openSurfaces } = await setupEnv({}, false, 'desktop', 1280)
    openSurfaces.moveBoardPlacement('side')
    view.setNewSessionBoardMode('wide')
    view.useViewStore.setState({ sidePaneMaximized: true })

    // Wide screen new session opens docked board tab and clears maximized side pane.
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-s1', PROJECT)).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s1']).toBe('board')
    expect(view.useViewStore.getState().sideTabs['sess-s1']).toContain('board')
    expect(view.useViewStore.getState().sidePaneMaximized).toBe(false)

    // Closing the docked board via closeSidePanel updates boardLastOpen and persists per session.
    view.closeSidePanel('sess-s1')
    expect(view.useViewStore.getState().sidePane['sess-s1']).toBeUndefined()
    expect(view.useViewStore.getState().boardLastOpen).toBe(false)

    // Draft with another side tab (files) already open keeps files instead of forcing board over it.
    const draftPanel = view.newSessionPanel(PROJECT)
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    view.toggleSidePane(draftPanel, 'files', true)
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-s-files', PROJECT)).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s-files']).toBe('files')

    // Returning to sess-s1 keeps its docked board closed.
    view.openSession('sess-s1', PROJECT)
    expect(view.useViewStore.getState().sidePane['sess-s1']).toBeUndefined()

    // Last mode in docked placement tracks openSingleTab / toggleSidePane / removeSideTab cleanly.
    view.setNewSessionBoardMode('last')
    view.openSingleTab('sess-s1', 'board')
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)

    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-s2', PROJECT)).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s2']).toBe('board')

    // Switching placement floating <-> side preserves boardLastOpen and per-session open state.
    openSurfaces.moveBoardPlacement('floating')
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), 'sess-s2')).toBe(true)
    openSurfaces.moveBoardPlacement('side')
    expect(view.useViewStore.getState().boardLastOpen).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s2']).toBe('board')

    // Removing the board tab marks last manual state closed so sess-s3 stays closed.
    view.removeSideTab('sess-s2', 'board')
    expect(view.useViewStore.getState().boardLastOpen).toBe(false)
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-s3', PROJECT)).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s3']).toBeUndefined()

    // Narrow viewport (< 1100px) protects docked side mode as well.
    view.setNewSessionBoardMode('wide')
    ;(window as { innerWidth: number }).innerWidth = 980
    view.restoreLayout(layout.createLayout({ ...layout.newSessionView(), projectPath: PROJECT }))
    expect(view.showCreatedSession(view.newSessionAt()!, 'sess-s-narrow', PROJECT)).toBe(true)
    expect(view.useViewStore.getState().sidePane['sess-s-narrow']).toBeUndefined()
  })

  it('disables floating board for bot_main panels, routes board actions to the side panel, and cleans stale persisted state', async () => {
    const botMainPanel = 'sess-bot-main'
    const legacyBotPanel = 'sess-bot-legacy'

    // 模拟旧版本遗留数据：全局为 floating，但 Bot 主对话已残留 floatingBoardOpen 记录。
    const env = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'floating',
        seededBotPanels: { [botMainPanel]: true },
        sideTabs: { [botMainPanel]: ['botWork', 'botMemory'] },
        floatingBoardOpen: {
          [PANEL]: true,
          [botMainPanel]: true,
          [legacyBotPanel]: true,
        },
      }),
    })

    const initial = env.view.useViewStore.getState()
    // Work and memory left the side panel for the Bot panel: their saved tabs are dropped.
    expect(initial.sideTabs[botMainPanel]).toBeUndefined()
    // 普通会话恢复正常；已识别的 Bot 主面板直接丢弃残留的悬浮看板状态。
    expect(initial.floatingBoardOpen[PANEL]).toBe(true)
    expect(initial.floatingBoardOpen[botMainPanel]).toBeUndefined()
    expect(env.view.isBoardFloatingNow(initial, botMainPanel)).toBe(false)
    expect(env.view.isFloatingBoardOpen(initial, botMainPanel)).toBe(false)

    // 即使旧用户曾删光 botWork/botMemory 且没有 seededBotPanels，进入 Bot 页 seed 时也会彻底清理残留悬浮状态且不自动弹出侧边栏。
    expect(initial.floatingBoardOpen[legacyBotPanel]).toBe(true)
    env.view.seedBotSidePanel('bot-legacy', legacyBotPanel)
    const afterLegacySeed = env.view.useViewStore.getState()
    expect(afterLegacySeed.floatingBoardOpen[legacyBotPanel]).toBeUndefined()
    expect(afterLegacySeed.sidePane[legacyBotPanel]).toBeUndefined()
    expect(afterLegacySeed.sideTabs[legacyBotPanel]).toBeUndefined()

    // 全局保持 floating 时，Bot 主对话调用 toggleBoard 会打开可关闭的侧边面板 board 标签，且不污染 boardLastOpen。
    expect(afterLegacySeed.boardLastOpen).toBe(false)
    env.view.toggleBoard(botMainPanel, true)
    const afterOpen = env.view.useViewStore.getState()
    expect(afterOpen.floatingBoardOpen[botMainPanel]).toBeUndefined()
    expect(afterOpen.sidePane[botMainPanel]).toBe('board')
    expect(afterOpen.sideTabs[botMainPanel]).toContain('board')
    expect(env.view.visibleSidePane(afterOpen, botMainPanel)).toBe('board')
    expect(afterOpen.boardLastOpen).toBe(false)

    // 侧边面板里的 board 标签可以正常收起和移除。
    env.view.closeSidePanel(botMainPanel)
    expect(env.view.useViewStore.getState().sidePane[botMainPanel]).toBeUndefined()
    env.view.toggleBoard(botMainPanel, true)
    env.view.removeSideTab(botMainPanel, 'board')
    expect(env.view.useViewStore.getState().sideTabs[botMainPanel] ?? []).not.toContain('board')

    // 切换设置 side -> floating 时，Bot 主对话停靠在侧边栏的 board 标签不会被拆到 floatingBoardOpen。
    env.openSurfaces.moveBoardPlacement('side')
    env.view.toggleBoard(botMainPanel, true)
    env.view.toggleBoard(OTHER_PANEL, true)
    env.openSurfaces.moveBoardPlacement('floating')
    const afterSwitch = env.view.useViewStore.getState()
    expect(afterSwitch.floatingBoardOpen[OTHER_PANEL]).toBe(true)
    expect(afterSwitch.floatingBoardOpen[botMainPanel]).toBeUndefined()
    expect(afterSwitch.sidePane[botMainPanel]).toBe('board')
    expect(env.view.visibleSidePane(afterSwitch, botMainPanel)).toBe('board')

    // 未 seeded 的归档 bot_main 显式传 allowFloating: false 时也强制打开侧边面板标签。
    const archivedBotMain = 'sess-bot-archived'
    env.view.toggleBoard(archivedBotMain, true, { allowFloating: false })
    const afterArchived = env.view.useViewStore.getState()
    expect(afterArchived.floatingBoardOpen[archivedBotMain]).toBeUndefined()
    expect(afterArchived.sidePane[archivedBotMain]).toBe('board')
    expect(env.view.visibleSidePane(afterArchived, archivedBotMain, { botMain: true })).toBe(
      'board',
    )
  })

  it('preserves a docked board tab on a Bot panel across persisted restore in floating mode', async () => {
    const botMainPanel = 'sess-bot-docked'
    const env = await setupEnv({
      'view:v1': JSON.stringify({
        boardPlacement: 'floating',
        seededBotPanels: { [botMainPanel]: true },
        sidePanes: { [botMainPanel]: 'board', [PANEL]: 'board', [OTHER_PANEL]: 'botWork' },
        sideLast: { [OTHER_PANEL]: 'botMemory' },
        sideOrder: { [botMainPanel]: ['botWork', 'board', 'botMemory'] },
        sideTabs: {
          [botMainPanel]: ['botWork', 'botMemory', 'board'],
          [PANEL]: ['board'],
        },
      }),
    })
    const state = env.view.useViewStore.getState()
    expect(state.sideTabs[botMainPanel]).toEqual(['board'])
    expect(state.sideOrder[botMainPanel]).toEqual(['board'])
    expect(state.sidePane[OTHER_PANEL]).toBeUndefined()
    expect(state.sideLast[OTHER_PANEL]).toBeUndefined()
    // 普通会话的 board 按 floating 规则迁出侧边面板，Bot 主对话的 board 保持留在侧边面板。
    expect(state.floatingBoardOpen[PANEL]).toBe(true)
    expect(state.sidePane[PANEL]).toBeUndefined()
    expect(state.floatingBoardOpen[botMainPanel]).toBeUndefined()
    expect(state.sidePane[botMainPanel]).toBe('board')
    expect(env.view.visibleSidePane(state, botMainPanel)).toBe('board')
  })
})
