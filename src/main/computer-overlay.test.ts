import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComputerOverlayState } from '@shared/computer-overlay'
import type { ComputerFrame, ComputerHold } from '@shared/computer-use'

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

const { ComputerOverlay, FOLLOW_MAX_BACKOFF_MS, FOLLOW_MS, fillsScreen, stopAccelerator } =
  await import('./computer-overlay')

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

function makeOverlay(
  appIcon: (path: string) => Promise<string | null>,
  frame: () => Promise<ComputerFrame | null> = vi.fn(async () => null),
) {
  return new ComputerOverlay({
    control: vi.fn(),
    frame,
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

afterEach(() => {
  vi.useRealTimers()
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

describe('ComputerOverlay frame polling stability', () => {
  it('backs off after null or failing frame polls instead of spinning at 0ms', async () => {
    vi.useFakeTimers()
    let calls = 0
    const frame = vi.fn(async (): Promise<ComputerFrame | null> => {
      calls += 1
      if (calls === 1) throw new Error('driver timed out')
      return null
    })
    const overlay = makeOverlay(async () => null, frame)

    overlay.setHold(makeHold({ window: { pid: 10, id: 1, title: 'WeChat' } }))

    // Initial read runs immediately (0ms).
    await vi.advanceTimersByTimeAsync(0)
    expect(frame).toHaveBeenCalledTimes(1)

    // After a failure/null read, must NOT re-poll at 0ms or before FOLLOW_MS * 2.
    await vi.advanceTimersByTimeAsync(FOLLOW_MS)
    expect(frame).toHaveBeenCalledTimes(1)

    // First backoff completes at FOLLOW_MS * 2 (600ms).
    await vi.advanceTimersByTimeAsync(FOLLOW_MS)
    expect(frame).toHaveBeenCalledTimes(2)

    // Second backoff completes at FOLLOW_MS * 4 (1200ms).
    await vi.advanceTimersByTimeAsync(FOLLOW_MS * 3)
    expect(frame).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(FOLLOW_MS)
    expect(frame).toHaveBeenCalledTimes(3)

    // Third backoff is capped at FOLLOW_MAX_BACKOFF_MS (2000ms).
    await vi.advanceTimersByTimeAsync(FOLLOW_MAX_BACKOFF_MS - 1)
    expect(frame).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(frame).toHaveBeenCalledTimes(4)

    overlay.setHold(null)
  })

  it('isolates display API errors while placing the light overlay', async () => {
    vi.useFakeTimers()
    const { screen } = await import('electron')
    vi.mocked(screen.getDisplayMatching).mockImplementationOnce(() => {
      throw new Error('display unavailable')
    })
    const frame = vi.fn(async (): Promise<ComputerFrame | null> => ({
      bounds: { x: 10.4, y: 20.6, width: 400.2, height: 300.8 },
      visible: true,
      title: 'WeChat',
    }))
    const overlay = makeOverlay(async () => null, frame)
    overlay.setHold(makeHold({ window: { pid: 10, id: 1, title: 'WeChat' } }))
    await expect(vi.advanceTimersByTimeAsync(0)).resolves.toBeDefined()
    overlay.setHold(null)
  })
})
