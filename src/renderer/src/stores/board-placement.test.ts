import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'

const PANEL = 'sess-1'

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

async function setupEnv(initialStorage: Record<string, string> = {}, phone = false) {
  vi.resetModules()
  const storage = memoryStorage(initialStorage)
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      kettu: {
        platform: 'darwin',
        client: 'desktop',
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
  const settings = await import('./settings-store')
  const openSurfaces = await import('@renderer/features/shell/open-surfaces')

  settings.useSettingsStore.setState({
    settings: structuredClone(DEFAULT_SETTINGS),
    loaded: true,
  })

  return { storage, view, openSurfaces }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetModules()
  restoreGlobals()
})

describe('board placement defaults, persistence and switching (#3094)', () => {
  it('defaults to floating and validates persisted boardPlacement values', async () => {
    const fresh = await setupEnv()
    expect(fresh.view.useViewStore.getState().boardPlacement).toBe('floating')
    expect(fresh.view.isFloatingBoardOpen(fresh.view.useViewStore.getState(), PANEL)).toBe(true)

    expect(fresh.view.readBoardPlacement('floating')).toBe('floating')
    expect(fresh.view.readBoardPlacement('side')).toBe('side')
    for (const bad of [undefined, null, '', 'bottom', 123, {}, []]) {
      expect(fresh.view.readBoardPlacement(bad)).toBe('floating')
    }
  })

  it('toggles floatingBoardClosed without modifying sidePane when boardPlacement is floating', async () => {
    const { view } = await setupEnv()
    view.toggleSidePane(PANEL, 'git', true)

    view.toggleBoard(PANEL, false)
    expect(view.useViewStore.getState().floatingBoardClosed[PANEL]).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    view.toggleBoard(PANEL)
    expect(view.useViewStore.getState().floatingBoardClosed[PANEL]).toBeUndefined()
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL)).toBe(true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')
  })

  it('docks into sidePane and undocks back to floating while preserving other side tabs', async () => {
    const { view, openSurfaces } = await setupEnv()
    view.toggleSidePane(PANEL, 'git', true)

    openSurfaces.moveBoardPlacement('side', PANEL)
    expect(view.useViewStore.getState().boardPlacement).toBe('side')
    // Already showing git in sidePane, so moving to side keeps git active without disrupting it.
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Opening board in side mode shows board inside the side panel.
    view.toggleBoard(PANEL, true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('board')

    // Moving back to floating falls back to git and re-opens the floating board rail.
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
  })

  it('keeps floating active as an overlay over the thread when stage shrinks narrow instead of docking to side', async () => {
    const { view } = await setupEnv()
    view.toggleSidePane(PANEL, 'git', true)

    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(false)

    view.setPanelBoardNarrow(PANEL, true)
    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Toggling board while narrow still toggles floatingBoardClosed instead of mutating sidePane.
    view.toggleBoard(PANEL, false)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    view.toggleBoard(PANEL, true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')

    // Widening back leaves overlay mode while keeping floating board open.
    view.setPanelBoardNarrow(PANEL, false)
    expect(view.isBoardFloatingNow(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isFloatingBoardOpen(view.useViewStore.getState(), PANEL, false)).toBe(true)
    expect(view.isBoardOverlayNow(view.useViewStore.getState(), PANEL, false)).toBe(false)
    expect(view.useViewStore.getState().sidePane[PANEL]).toBe('git')
  })
})
