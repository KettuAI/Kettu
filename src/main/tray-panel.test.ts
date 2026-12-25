import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = {
  appEmitter: new EventEmitter(),
  throwOnConstruct: false,
  windows: [] as FakeBrowserWindow[],
}

class FakeWebContents extends EventEmitter {
  readonly send = vi.fn()
  readonly setWindowOpenHandler = vi.fn()
  readonly loadURL = vi.fn(async () => {})
  readonly loadFile = vi.fn(async () => {})
  destroyed = false
  offscreen = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  isOffscreen(): boolean {
    return this.offscreen
  }

  isLoadingMainFrame(): boolean {
    return false
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  readonly setAlwaysOnTop = vi.fn()
  readonly setVisibleOnAllWorkspaces = vi.fn()
  readonly setVibrancy = vi.fn()
  readonly setBounds = vi.fn()
  readonly show = vi.fn()
  readonly hide = vi.fn()
  readonly focus = vi.fn()
  destroyed = false
  visible = false

  constructor(readonly options: Record<string, unknown> = {}) {
    super()
    if (state.throwOnConstruct) {
      throw new Error('BrowserWindow construction failed')
    }
    state.windows.push(this)
    // Electron emits browser-window-created synchronously during `new BrowserWindow(...)`.
    state.appEmitter.emit('browser-window-created', {}, this)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMinimized(): boolean {
    return false
  }

  restore = vi.fn()

  isVisible(): boolean {
    return this.visible && !this.destroyed
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.webContents.destroyed = true
    this.emit('closed')
  }

  static getAllWindows(): FakeBrowserWindow[] {
    return state.windows
  }

  static getFocusedWindow(): FakeBrowserWindow | null {
    return null
  }

  static fromWebContents(contents: FakeWebContents): FakeBrowserWindow | null {
    return state.windows.find((w) => w.webContents === contents) ?? null
  }
}

vi.mock('electron', () => ({
  BaseWindow: FakeBrowserWindow,
  BrowserWindow: FakeBrowserWindow,
  app: state.appEmitter,
  nativeTheme: Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
    themeSource: 'system',
    prefersReducedTransparency: false,
  }),
  screen: {
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 24, width: 1440, height: 876 },
    }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 24, width: 1440, height: 876 } }],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 24, width: 1440, height: 876 } }),
  },
  shell: {
    openExternal: vi.fn(async () => {}),
  },
}))

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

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
  rendererPage: () => 'tray',
}))

const { openIslandTarget, openTrayTarget, TrayPanel } = await import('./tray-panel')
const { createPanelWindow, isAuxiliaryWindow, isPanel, isPanelWindow } = await import('./window')

describe('TrayPanel window creation and browser-window-created exclusion (#8302)', () => {
  afterEach(() => {
    state.appEmitter.removeAllListeners()
    state.throwOnConstruct = false
    for (const win of state.windows.splice(0)) win.destroy()
  })

  it('marks TrayPanel windows before browser-window-created fires so main-window hooks skip them', () => {
    const observedDuringCreated: Array<{
      isPanelWindow: boolean
      isAuxiliaryWindow: boolean
    }> = []

    state.appEmitter.on('browser-window-created', (_event, window: FakeBrowserWindow) => {
      observedDuringCreated.push({
        isPanelWindow: isPanelWindow(window as unknown as Electron.BrowserWindow),
        isAuxiliaryWindow: isAuxiliaryWindow(window as unknown as Electron.BrowserWindow),
      })
    })

    const panel = new TrayPanel({
      systemLocale: 'en',
      open: vi.fn(),
      quit: vi.fn(),
      toggle: vi.fn(),
    })

    panel.toggle({ x: 800, y: 0, width: 24, height: 22 })

    expect(state.windows).toHaveLength(1)
    const trayWindow = state.windows[0]!

    // Inside synchronous browser-window-created, both guards already identify the tray panel.
    expect(observedDuringCreated).toEqual([{ isPanelWindow: true, isAuxiliaryWindow: true }])

    // After construction completes, the tray window stays marked as a panel/auxiliary window.
    expect(isPanelWindow(trayWindow as unknown as Electron.BrowserWindow)).toBe(true)
    expect(isAuxiliaryWindow(trayWindow as unknown as Electron.BrowserWindow)).toBe(true)
    expect(isPanel(trayWindow.webContents as unknown as Electron.WebContents)).toBe(true)

    // Subsequent ordinary main windows are NOT misclassified as tray panels.
    const mainWindow = new FakeBrowserWindow()
    expect(observedDuringCreated[1]).toEqual({ isPanelWindow: false, isAuxiliaryWindow: false })
    expect(isPanelWindow(mainWindow as unknown as Electron.BrowserWindow)).toBe(false)
    expect(isAuxiliaryWindow(mainWindow as unknown as Electron.BrowserWindow)).toBe(false)

    panel.dispose()
  })

  it('resets the creatingPanel guard when BrowserWindow construction throws', () => {
    state.throwOnConstruct = true
    expect(() => createPanelWindow({})).toThrow('BrowserWindow construction failed')

    state.throwOnConstruct = false
    const mainWindow = new FakeBrowserWindow()
    expect(isPanelWindow(mainWindow as unknown as Electron.BrowserWindow)).toBe(false)
    expect(isAuxiliaryWindow(mainWindow as unknown as Electron.BrowserWindow)).toBe(false)
  })

  it('hides the panel and delegates restart() to deps.restart', () => {
    const restart = vi.fn()
    const panel = new TrayPanel({
      systemLocale: 'en',
      open: vi.fn(),
      restart,
      quit: vi.fn(),
      toggle: vi.fn(),
    })

    panel.toggle({ x: 800, y: 0, width: 24, height: 22 })
    const trayWindow = state.windows[0]!
    trayWindow.visible = true

    panel.restart()

    expect(trayWindow.hide).toHaveBeenCalledTimes(1)
    expect(restart).toHaveBeenCalledTimes(1)
    panel.dispose()
  })

  it('forwards hostId when opening a session target from tray or island', () => {
    const mainWindow = new FakeBrowserWindow()
    const hostA = 'a'.repeat(32)
    openTrayTarget({ kind: 'session', sessionId: 'same-uuid', hostId: hostA, entryId: 'e-1' })
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'open-session',
      sessionId: 'same-uuid',
      hostId: hostA,
      entryId: 'e-1',
    })

    mainWindow.webContents.send.mockClear()
    openIslandTarget({ kind: 'session', hostKey: 'local', sessionId: 'same-uuid' })
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'open-session',
      sessionId: 'same-uuid',
      hostId: 'self',
    })

    mainWindow.webContents.send.mockClear()
    openIslandTarget({
      kind: 'overview-request',
      hostKey: hostA,
      sessionId: 'same-uuid',
      entryId: 'dec-1',
    })
    expect(mainWindow.webContents.send).toHaveBeenCalledWith('app:command', {
      kind: 'open-overview-request',
      sessionId: 'same-uuid',
      hostId: hostA,
      entryId: 'dec-1',
    })
  })

  it('replaces a timed-out panel window without resetting shown state or firing onHidden', () => {
    vi.useFakeTimers()
    try {
      const onHidden = vi.fn()
      const panel = new TrayPanel({
        systemLocale: 'en',
        open: vi.fn(),
        quit: vi.fn(),
        toggle: vi.fn(),
        onHidden,
      })
      const icon = { x: 800, y: 0, width: 24, height: 22 }

      panel.toggle(icon)
      const firstWindow = state.windows[0]!

      // Let the initial height wait time out so the panel marks itself failed and shows anyway.
      vi.advanceTimersByTime(3_000)
      expect(firstWindow.show).toHaveBeenCalledTimes(1)
      firstWindow.visible = true

      // Blur hides the panel while keeping the failed window alive for the keep-after-hide period.
      firstWindow.emit('blur')
      firstWindow.visible = false
      expect(onHidden).toHaveBeenCalledTimes(1)

      // Reopen after the blur debounce: destroying the failed window must not poison the new show.
      vi.advanceTimersByTime(400)
      panel.toggle(icon)

      expect(firstWindow.isDestroyed()).toBe(true)
      expect(state.windows).toHaveLength(2)
      expect(onHidden).toHaveBeenCalledTimes(1)

      const secondWindow = state.windows[1]!
      panel.resize(260)
      expect(secondWindow.show).toHaveBeenCalledTimes(1)
      expect(secondWindow.focus).toHaveBeenCalledTimes(1)
      secondWindow.visible = true

      // Clicking the icon again hides the shown replacement instead of leaking it and opening a 3rd.
      panel.toggle(icon)
      expect(state.windows).toHaveLength(2)
      expect(secondWindow.hide).toHaveBeenCalledTimes(1)
      expect(onHidden).toHaveBeenCalledTimes(2)

      panel.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('replaces a panel window whose webContents is destroyed without resetting shown state', () => {
    vi.useFakeTimers()
    try {
      const onHidden = vi.fn()
      const panel = new TrayPanel({
        systemLocale: 'en',
        open: vi.fn(),
        quit: vi.fn(),
        toggle: vi.fn(),
        onHidden,
      })
      const icon = { x: 800, y: 0, width: 24, height: 22 }

      panel.toggle(icon)
      const firstWindow = state.windows[0]!
      panel.resize(240)
      expect(firstWindow.show).toHaveBeenCalledTimes(1)
      firstWindow.visible = true

      panel.hide()
      firstWindow.visible = false
      expect(onHidden).toHaveBeenCalledTimes(1)

      // Simulate a stale window whose webContents died before the window itself closed.
      firstWindow.webContents.destroyed = true
      vi.advanceTimersByTime(400)
      panel.toggle(icon)

      expect(firstWindow.isDestroyed()).toBe(true)
      expect(state.windows).toHaveLength(2)
      expect(onHidden).toHaveBeenCalledTimes(1)

      const secondWindow = state.windows[1]!
      panel.resize(260)
      expect(secondWindow.show).toHaveBeenCalledTimes(1)
      expect(secondWindow.focus).toHaveBeenCalledTimes(1)

      panel.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
