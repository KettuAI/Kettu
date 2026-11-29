import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerOverlayState } from '@shared/computer-overlay'
import type { ComputerHold } from '@shared/computer-use'

const sentStates: ComputerOverlayState[] = []
let finishLoad: (() => void) | null = null

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
  },
  BrowserWindow: vi.fn(),
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  ipcMain: {
    on: vi.fn(),
    handle: vi.fn(),
  },
  screen: {
    getDisplayMatching: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
    getDisplayNearestPoint: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
    getCursorScreenPoint: vi.fn(() => ({ x: 100, y: 100 })),
    screenToDipRect: vi.fn((_win, rect) => rect),
  },
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('./renderer', () => ({
  loadRenderer: vi.fn(async () => {}),
  rendererPage: vi.fn(() => 'computer-overlay'),
}))

vi.mock('./window', () => ({
  appFocused: vi.fn(() => false),
  createOverlayWindow: vi.fn(() => ({
    isDestroyed: () => false,
    isVisible: () => false,
    hide: vi.fn(),
    destroy: vi.fn(),
    showInactive: vi.fn(),
    setBounds: vi.fn(),
    moveAbove: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    on: vi.fn(),
    webContents: {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((event: string, listener: () => void) => {
        if (event === 'did-finish-load') finishLoad = listener
      }),
      send: vi.fn((_channel: string, payload: unknown) => {
        if (payload && typeof payload === 'object' && 'appIcon' in payload) {
          sentStates.push(payload as ComputerOverlayState)
        }
      }),
    },
  })),
}))

const { ComputerOverlay, fillsScreen, stopAccelerator } = await import('./computer-overlay')

function makeHold(overrides: Partial<ComputerHold> = {}): ComputerHold {
  return {
    sessionId: 'sess-1',
    agentId: 'codex',
    agentName: 'Codex',
    app: 'WeChat',
    appPath: '/Applications/WeChat.app',
    window: null,
    control: 'agent',
    act: null,
    ...overrides,
  }
}

function makeOverlay(appIcon: (path: string) => Promise<string | null>) {
  return new ComputerOverlay({
    control: vi.fn(),
    frame: vi.fn(async () => null),
    appIcon,
    settings: () => ({ computerUse: { stopShortcut: '' } }) as never,
    themes: () => ({}) as never,
    systemLocale: 'en',
  })
}

beforeEach(() => {
  sentStates.length = 0
  finishLoad = null
})

describe('ComputerOverlay helpers', () => {
  it('resolves default stop accelerator and detects full-work-area bounds', () => {
    expect(stopAccelerator('', 'darwin')).toBeTruthy()
    expect(stopAccelerator('CommandOrControl+Shift+X', 'darwin')).toBe('CommandOrControl+Shift+X')
    expect(
      fillsScreen(
        { x: 1, y: 1, width: 1438, height: 898 },
        { x: 0, y: 0, width: 1440, height: 900 },
      ),
    ).toBe(true)
    expect(
      fillsScreen(
        { x: 50, y: 50, width: 800, height: 600 },
        { x: 0, y: 0, width: 1440, height: 900 },
      ),
    ).toBe(false)
  })
})

describe('ComputerOverlay app icon loading', () => {
  it('retries after a failed or null icon lookup instead of caching null forever', async () => {
    let calls = 0
    const appIcon = vi.fn(async () => {
      calls += 1
      if (calls === 1) return null
      if (calls === 2) throw new Error('transient')
      return 'data:image/png;base64,wechat'
    })
    const overlay = makeOverlay(appIcon)

    overlay.setHold(makeHold())
    finishLoad?.()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(appIcon).toHaveBeenCalledTimes(1)

    overlay.setHold(makeHold())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(appIcon).toHaveBeenCalledTimes(2)

    overlay.setHold(makeHold())
    await vi.waitFor(() => expect(sentStates.at(-1)?.appIcon).toBe('data:image/png;base64,wechat'))
    expect(appIcon).toHaveBeenCalledTimes(3)

    // Subsequent hold for the same app reuses the cached icon without another lookup.
    overlay.setHold(makeHold())
    expect(appIcon).toHaveBeenCalledTimes(3)
  })

  it('deduplicates in-flight icon lookups for repeated hold updates', async () => {
    let resolveIcon!: (value: string | null) => void
    const appIcon = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveIcon = resolve
        }),
    )
    const overlay = makeOverlay(appIcon)

    overlay.setHold(makeHold())
    finishLoad?.()
    overlay.setHold(makeHold())
    overlay.setHold(makeHold())
    expect(appIcon).toHaveBeenCalledTimes(1)

    resolveIcon('data:image/png;base64,wechat')
    await vi.waitFor(() => expect(sentStates.at(-1)?.appIcon).toBe('data:image/png;base64,wechat'))
  })
})
