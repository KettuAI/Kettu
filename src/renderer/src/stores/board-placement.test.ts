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
) {
  vi.resetModules()
  const storage = memoryStorage(initialStorage)
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      kettu: {
        platform: 'darwin',
        client,
        systemLocale: 'en',
        browser: { selectTab: vi.fn() },
      },
      matchMedia: () => ({
        matches: phone,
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
