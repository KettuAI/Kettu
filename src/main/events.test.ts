import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  windows: [] as Electron.BrowserWindow[],
  sessionWindows: new Map<string, Electron.BrowserWindow>(),
  logWarnings: [] as Array<{ message: string; data?: Record<string, unknown> }>,
}))

class FakeWebContents extends EventEmitter {
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  destroyed = false
  loadingMainFrame = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoadingMainFrame(): boolean {
    return this.loadingMainFrame
  }

  isCrashed(): boolean {
    return false
  }

  send(channel: string, payload: unknown): void {
    if (this.destroyed) throw new TypeError('Object has been destroyed')
    this.sent.push({ channel, payload })
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly _contents = new FakeWebContents()
  destroyed = false

  constructor(readonly options: Record<string, unknown> = {}) {
    super()
  }

  get webContents(): FakeWebContents {
    if (this.destroyed) {
      throw new TypeError('Object has been destroyed')
    }
    return this._contents
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isMinimized(): boolean {
    return false
  }

  restore(): void {}

  show(): void {}

  focus(): void {}

  destroy(): void {
    this.destroyed = true
    this._contents.destroyed = true
    this._contents.emit('destroyed')
  }

  static getAllWindows(): Electron.BrowserWindow[] {
    return state.windows
  }

  static getFocusedWindow(): Electron.BrowserWindow | null {
    return null
  }
}

vi.mock('electron', () => ({
  BaseWindow: FakeBrowserWindow,
  BrowserWindow: FakeBrowserWindow,
  nativeTheme: Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
    themeSource: 'system',
    prefersReducedTransparency: false,
  }),
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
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
    warn: (message: string, data?: Record<string, unknown>) => {
      state.logWarnings.push({ message, data })
    },
    error: vi.fn(),
  }),
}))

vi.mock('./window', async (original) => ({
  ...(await original<typeof import('./window')>()),
  sessionWindowOf: (sessionId: string) => state.sessionWindows.get(sessionId) ?? null,
}))

const { broadcast, limitBroadcasts, sendCommand } = await import('./events')
const { createDevToolsWindow, createHiddenBrowserHostWindow, createOverlayWindow, markPanel } =
  await import('./window')

describe('broadcast() destroyed window and filtering guards (#8316)', () => {
  afterEach(() => {
    state.windows.length = 0
  })

  it('skips destroyed windows before accessing webContents so remaining live windows still receive broadcasts', () => {
    const destroyedWindow = new FakeBrowserWindow()
    destroyedWindow.destroy()

    const liveBefore = new FakeBrowserWindow()
    const liveAfter = new FakeBrowserWindow()

    state.windows.push(
      liveBefore as unknown as Electron.BrowserWindow,
      destroyedWindow as unknown as Electron.BrowserWindow,
      liveAfter as unknown as Electron.BrowserWindow,
    )

    expect(() => broadcast('power:changed', { onBattery: true, lowPower: false })).not.toThrow()
    expect(liveBefore._contents.sent).toEqual([
      { channel: 'power:changed', payload: { onBattery: true, lowPower: false } },
    ])
    expect(liveAfter._contents.sent).toEqual([
      { channel: 'power:changed', payload: { onBattery: true, lowPower: false } },
    ])
  })

  it('skips windows with destroyed webContents, auxiliary windows, and respects limitBroadcasts for tray panels', () => {
    const deadContentsWindow = new FakeBrowserWindow()
    deadContentsWindow._contents.destroyed = true

    const overlay = createOverlayWindow({})
    const hiddenHost = createHiddenBrowserHostWindow()
    const devTools = createDevToolsWindow('DevTools')

    const trayPanel = new FakeBrowserWindow()
    markPanel(trayPanel as unknown as Electron.BrowserWindow)
    limitBroadcasts(trayPanel.webContents as unknown as Electron.WebContents, ['window:focus'])

    const mainWindow = new FakeBrowserWindow()

    state.windows.push(
      deadContentsWindow as unknown as Electron.BrowserWindow,
      overlay,
      hiddenHost,
      devTools,
      trayPanel as unknown as Electron.BrowserWindow,
      mainWindow as unknown as Electron.BrowserWindow,
    )

    // Channel not allowed for trayPanel goes only to mainWindow.
    broadcast('power:changed', { onBattery: false, lowPower: false })
    expect(mainWindow._contents.sent).toHaveLength(1)
    expect(trayPanel._contents.sent).toEqual([])
    expect((overlay as unknown as FakeBrowserWindow)._contents.sent).toEqual([])
    expect((hiddenHost as unknown as FakeBrowserWindow)._contents.sent).toEqual([])
    expect((devTools as unknown as FakeBrowserWindow)._contents.sent).toEqual([])

    // Channel allowed for trayPanel reaches both mainWindow and trayPanel.
    broadcast('window:focus', true)
    expect(mainWindow._contents.sent).toHaveLength(2)
    expect(trayPanel._contents.sent).toEqual([{ channel: 'window:focus', payload: true }])
  })
})

describe('sendCommand() load lifecycle guards (#11933)', () => {
  const watchedEvents = [
    'did-finish-load',
    'did-fail-load',
    'did-fail-provisional-load',
    'render-process-gone',
    'destroyed',
  ] as const

  const listenerTotal = (contents: FakeWebContents): number =>
    watchedEvents.reduce((sum, name) => sum + contents.listenerCount(name), 0)

  afterEach(() => {
    state.windows.length = 0
    state.logWarnings.length = 0
  })

  it('delivers multiple commands queued during one load in order once and cleans up listeners', () => {
    const win = new FakeBrowserWindow()
    win._contents.loadingMainFrame = true
    state.windows.push(win as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'new-session' })
    sendCommand({ kind: 'open-settings', section: 'updates' })
    expect(win._contents.sent).toEqual([])

    win._contents.loadingMainFrame = false
    win._contents.emit('did-finish-load')

    expect(win._contents.sent).toEqual([
      { channel: 'app:command', payload: { kind: 'new-session' } },
      { channel: 'app:command', payload: { kind: 'open-settings', section: 'updates' } },
    ])
    expect(listenerTotal(win._contents)).toBe(0)

    // A later reload must not replay delivered commands.
    win._contents.emit('did-finish-load')
    expect(win._contents.sent).toHaveLength(2)
  })

  it('drops queued commands on main-frame load failure without logging command payload and ignores later reloads', () => {
    const win = new FakeBrowserWindow()
    win._contents.loadingMainFrame = true
    state.windows.push(win as unknown as Electron.BrowserWindow)

    const secretToken = 'fake-secret-value-never-log'
    sendCommand({
      kind: 'import-provider',
      draft: {
        id: 'acme',
        name: 'Acme',
        apiKey: secretToken,
      },
    } as unknown as Parameters<typeof sendCommand>[0])
    sendCommand({ kind: 'open-settings' })

    win._contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'app://index.html', true)
    expect(listenerTotal(win._contents)).toBe(0)
    expect(state.logWarnings).toHaveLength(1)
    expect(JSON.stringify(state.logWarnings)).not.toContain(secretToken)
    expect(JSON.stringify(state.logWarnings)).not.toContain('import-provider')

    // Unrelated future reload must not deliver dropped commands.
    win._contents.loadingMainFrame = false
    win._contents.emit('did-finish-load')
    expect(win._contents.sent).toEqual([])
  })

  it('ignores subframe load failures and still delivers once the main frame finishes', () => {
    const win = new FakeBrowserWindow()
    win._contents.loadingMainFrame = true
    state.windows.push(win as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'new-session' })
    win._contents.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'https://frame.example', false)
    win._contents.emit(
      'did-fail-provisional-load',
      {},
      -3,
      'ERR_ABORTED',
      'https://frame.example',
      false,
    )
    expect(state.logWarnings).toEqual([])

    win._contents.loadingMainFrame = false
    win._contents.emit('did-finish-load')
    expect(win._contents.sent).toEqual([
      { channel: 'app:command', payload: { kind: 'new-session' } },
    ])
    expect(listenerTotal(win._contents)).toBe(0)
  })

  it('drops queued commands on main-frame ERR_ABORTED and provisional load failure without stacking listeners across retries', () => {
    const win = new FakeBrowserWindow()
    win._contents.loadingMainFrame = true
    state.windows.push(win as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'new-session' })
    win._contents.emit('did-fail-provisional-load', {}, -3, 'ERR_ABORTED', 'app://index.html', true)
    expect(listenerTotal(win._contents)).toBe(0)
    expect(state.logWarnings).toHaveLength(1)

    // A second load starts, queues a fresh command, and succeeds cleanly.
    sendCommand({ kind: 'open-settings' })
    win._contents.loadingMainFrame = false
    win._contents.emit('did-finish-load')
    expect(win._contents.sent).toEqual([
      { channel: 'app:command', payload: { kind: 'open-settings' } },
    ])
    expect(listenerTotal(win._contents)).toBe(0)
  })

  it('drops queued commands and cleans up listeners on render-process-gone and window destroy', () => {
    const crashedWin = new FakeBrowserWindow()
    crashedWin._contents.loadingMainFrame = true
    state.windows.push(crashedWin as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'new-session' })
    crashedWin._contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(listenerTotal(crashedWin._contents)).toBe(0)
    crashedWin._contents.emit('did-finish-load')
    expect(crashedWin._contents.sent).toEqual([])
    expect(state.logWarnings).toHaveLength(1)

    state.windows.length = 0
    state.logWarnings.length = 0

    const closedWin = new FakeBrowserWindow()
    closedWin._contents.loadingMainFrame = true
    state.windows.push(closedWin as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'open-settings' })
    closedWin.destroy()
    expect(listenerTotal(closedWin._contents)).toBe(0)
    expect(closedWin._contents.sent).toEqual([])
    expect(state.logWarnings).toHaveLength(1)
  })
})

describe('sendCommand() to a session with a window of its own', () => {
  const host = 'a'.repeat(32)

  afterEach(() => {
    state.windows.length = 0
    state.sessionWindows.clear()
  })

  it('opens the session there, on whichever computer it is, and everything else in the main window', () => {
    const main = new FakeBrowserWindow()
    const here = new FakeBrowserWindow()
    const there = new FakeBrowserWindow()
    state.windows.push(main as unknown as Electron.BrowserWindow)
    state.sessionWindows.set('s1', here as unknown as Electron.BrowserWindow)
    state.sessionWindows.set(`kettu-host:${host}:s2`, there as unknown as Electron.BrowserWindow)

    sendCommand({ kind: 'open-session', sessionId: 's1' })
    sendCommand({ kind: 'open-session', sessionId: 's2', hostId: host })
    sendCommand({ kind: 'open-session', sessionId: 's2' })
    sendCommand({ kind: 'new-session' })

    const sent = (window: FakeBrowserWindow) =>
      window._contents.sent.map(({ payload }) => payload as { kind: string; sessionId?: string })
    expect(sent(here)).toEqual([{ kind: 'open-session', sessionId: 's1' }])
    expect(sent(there)).toEqual([{ kind: 'open-session', sessionId: 's2', hostId: host }])
    expect(sent(main)).toEqual([{ kind: 'open-session', sessionId: 's2' }, { kind: 'new-session' }])
  })
})
