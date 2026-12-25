import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 }

interface FakeWindowBehavior {
  syncFullScreen: boolean
}

const harness = vi.hoisted(() => ({
  windows: [] as FakeBrowserWindow[],
  focused: null as FakeBrowserWindow | null,
  behavior: { syncFullScreen: false } as FakeWindowBehavior,
}))

class FakeWebContents extends EventEmitter {
  readonly id: number
  readonly send = vi.fn()
  readonly setZoomFactor = vi.fn()
  readonly setWindowOpenHandler = vi.fn()
  private destroyed = false

  constructor(id: number) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return false
  }

  getURL(): string {
    return 'kettu-app://index.html'
  }

  destroy(): void {
    this.destroyed = true
  }
}

let nextWebContentsId = 1

class FakeBrowserWindow extends EventEmitter {
  readonly webContents = new FakeWebContents(nextWebContentsId++)
  readonly setBounds = vi.fn((rect: { x: number; y: number; width: number; height: number }) => {
    this.bounds = { ...rect }
  })
  readonly setWindowButtonPosition = vi.fn()
  readonly setBackgroundColor = vi.fn()
  readonly setAlwaysOnTop = vi.fn()
  readonly setVisibleOnAllWorkspaces = vi.fn()
  readonly setTitleBarOverlay = vi.fn()
  readonly maximize = vi.fn(() => {
    this.maximized = true
    this.emit('maximize')
  })
  readonly minimize = vi.fn(() => {
    this.minimized = true
    this.emit('minimize')
  })
  readonly restore = vi.fn(() => {
    this.minimized = false
    this.emit('restore')
  })
  readonly focus = vi.fn(() => {
    harness.focused = this
    this.emit('focus')
  })
  readonly show = vi.fn(() => {
    this.visible = true
    this.emit('show')
  })
  readonly hide = vi.fn(() => {
    this.visible = false
    this.emit('hide')
  })
  readonly setFullScreen = vi.fn((flag: boolean) => {
    if (harness.behavior.syncFullScreen) {
      this.completeFullScreen(flag)
    }
  })

  bounds: { x: number; y: number; width: number; height: number }
  normalBounds: { x: number; y: number; width: number; height: number }
  visible = false
  maximized = false
  minimized = false
  fullScreen = false
  destroyed = false

  constructor(options: {
    x?: number
    y?: number
    width?: number
    height?: number
    show?: boolean
  }) {
    super()
    this.bounds = {
      x: options.x ?? 100,
      y: options.y ?? 100,
      width: options.width ?? 1280,
      height: options.height ?? 820,
    }
    this.normalBounds = { ...this.bounds }
    this.visible = options.show ?? false
    harness.windows.push(this)
  }

  static getAllWindows(): FakeBrowserWindow[] {
    return harness.windows.filter((w) => !w.destroyed)
  }

  static getFocusedWindow(): FakeBrowserWindow | null {
    return harness.focused && !harness.focused.destroyed ? harness.focused : null
  }

  static fromWebContents(contents: FakeWebContents): FakeBrowserWindow | null {
    return harness.windows.find((w) => w.webContents === contents) ?? null
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible
  }

  isMaximized(): boolean {
    return this.maximized
  }

  isMinimized(): boolean {
    return this.minimized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }

  isFocused(): boolean {
    return harness.focused === this
  }

  getBounds() {
    return { ...this.bounds }
  }

  getNormalBounds() {
    return { ...this.normalBounds }
  }

  completeFullScreen(flag: boolean): void {
    this.fullScreen = flag
    if (flag) {
      this.bounds = { x: 0, y: 0, width: 1440, height: 900 }
      this.emit('enter-full-screen')
    } else {
      this.bounds = { ...this.normalBounds }
      this.emit('leave-full-screen')
    }
  }

  closeWindow(): void {
    this.emit('close')
    this.destroyed = true
    this.webContents.destroy()
    if (harness.focused === this) harness.focused = null
    this.emit('closed')
  }
}

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    BaseWindow: FakeBrowserWindow,
    BrowserWindow: FakeBrowserWindow,
    nativeTheme: Object.assign(new Emitter(), {
      shouldUseDarkColors: false,
      themeSource: 'system',
    }),
    screen: {
      getAllDisplays: () => [{ workArea: WORK_AREA }],
      getPrimaryDisplay: () => ({ workArea: WORK_AREA }),
      getDisplayNearestPoint: () => ({ workArea: WORK_AREA }),
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    },
    shell: {
      openExternal: vi.fn(),
    },
  }
})

vi.mock('./app-icon', () => ({
  applyWindowAppIcon: vi.fn(),
  currentWindowIcon: () => null,
}))

vi.mock('./context-menu', () => ({
  attachContextMenu: vi.fn(),
}))

vi.mock('./renderer', () => ({
  loadRenderer: vi.fn(async () => {}),
  rendererPage: () => 'index',
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

const { configureWindows, createMainWindow, showMainWindow, WindowStateStore } =
  await import('./window')

const tempDirs: string[] = []

function makeStateDir(saved: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'kettu-win-fs-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'window-state.json'), JSON.stringify(saved), 'utf8')
  return dir
}

function readSavedState(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'window-state.json'), 'utf8')) as Record<string, unknown>
}

async function onPlatform(platform: NodeJS.Platform, run: () => Promise<void>): Promise<void> {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    await run()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

beforeEach(() => {
  harness.windows = []
  harness.focused = null
  harness.behavior.syncFullScreen = false
  vi.clearAllMocks()
})

afterEach(() => {
  for (const w of [...harness.windows]) {
    if (!w.isDestroyed()) w.closeWindow()
  }
  harness.windows = []
  harness.focused = null
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const SAVED_FULLSCREEN = {
  version: 1,
  bounds: { x: 120, y: 80, width: 1200, height: 760 },
  maximized: false,
  fullScreen: true,
}

describe.each(['darwin', 'win32', 'linux'] as const)(
  'full-screen restore after hidden start on %s (#11758)',
  (platform) => {
    it('stays hidden at login and restores full screen on first user open without overwriting saved state during transition', () =>
      onPlatform(platform, async () => {
        const dir = makeStateDir(SAVED_FULLSCREEN)
        const state = await WindowStateStore.load(dir)
        configureWindows({ state, systemLocale: 'en' })

        const win = createMainWindow('hidden') as unknown as FakeBrowserWindow
        win.emit('ready-to-show')

        // Hidden launch must neither show, enter full screen, nor steal focus.
        expect(win.show).not.toHaveBeenCalled()
        expect(win.setFullScreen).not.toHaveBeenCalled()
        expect(win.focus).not.toHaveBeenCalled()

        // First user open (Dock, tray, notification, shortcut, or second instance).
        showMainWindow()
        expect(win.show).toHaveBeenCalledTimes(1)
        expect(win.setFullScreen).toHaveBeenCalledWith(true)
        expect(win.focus).toHaveBeenCalledTimes(1)

        // Intermediate resize/move before native full screen completes must not persist fullScreen: false.
        win.bounds = { x: 120, y: 80, width: 1210, height: 770 }
        win.emit('resize')
        win.emit('move')
        state.capture(win as never)
        await state.flush()
        expect(readSavedState(dir)).toMatchObject({
          fullScreen: true,
          bounds: SAVED_FULLSCREEN.bounds,
        })

        // Completing the transition finishes restoring and preserves normal bounds + fullScreen: true.
        win.completeFullScreen(true)
        await state.flush()
        expect(readSavedState(dir)).toMatchObject({
          fullScreen: true,
          bounds: SAVED_FULLSCREEN.bounds,
        })

        // Later exiting full screen updates persisted state normally.
        win.completeFullScreen(false)
        await state.flush()
        expect(readSavedState(dir)).toMatchObject({
          fullScreen: false,
          bounds: SAVED_FULLSCREEN.bounds,
        })
      }))

    it('restores full screen when opened before ready-to-show and finishes immediately on synchronous enter-full-screen', () =>
      onPlatform(platform, async () => {
        harness.behavior.syncFullScreen = true
        const dir = makeStateDir(SAVED_FULLSCREEN)
        const state = await WindowStateStore.load(dir)
        configureWindows({ state, systemLocale: 'en' })

        const win = createMainWindow('hidden') as unknown as FakeBrowserWindow
        showMainWindow()
        expect(win.show).not.toHaveBeenCalled()
        expect(win.setFullScreen).not.toHaveBeenCalled()

        win.emit('ready-to-show')
        expect(win.show).toHaveBeenCalledTimes(1)
        expect(win.setFullScreen).toHaveBeenCalledWith(true)
        expect(win.focus).toHaveBeenCalledTimes(1)

        // Because synchronous enter-full-screen already completed restore, leaving full screen saves immediately.
        win.completeFullScreen(false)
        await state.flush()
        expect(readSavedState(dir)).toMatchObject({ fullScreen: false })
      }))

    it('restores full screen through the once(show) fallback path too', () =>
      onPlatform(platform, async () => {
        const dir = makeStateDir(SAVED_FULLSCREEN)
        const state = await WindowStateStore.load(dir)
        configureWindows({ state, systemLocale: 'en' })

        const win = createMainWindow('hidden') as unknown as FakeBrowserWindow
        // Shown directly by OS (e.g., taskbar / Dock) without going through showMainWindow().
        win.visible = true
        win.emit('show')

        expect(win.setFullScreen).toHaveBeenCalledWith(true)

        // Closing before full-screen transition completes must not overwrite fullScreen: true.
        win.closeWindow()
        await state.flush()
        expect(readSavedState(dir)).toMatchObject({
          fullScreen: true,
          bounds: SAVED_FULLSCREEN.bounds,
        })
      }))

    it('keeps saved fullScreen: true intact when quitting without ever opening the hidden window', () =>
      onPlatform(platform, async () => {
        const dir = makeStateDir(SAVED_FULLSCREEN)
        const state = await WindowStateStore.load(dir)
        configureWindows({ state, systemLocale: 'en' })

        const win = createMainWindow('hidden') as unknown as FakeBrowserWindow
        win.emit('ready-to-show')
        state.captureAll()
        win.closeWindow()
        await state.flush()

        expect(win.setFullScreen).not.toHaveBeenCalled()
        expect(readSavedState(dir)).toMatchObject({
          fullScreen: true,
          bounds: SAVED_FULLSCREEN.bounds,
        })
      }))
  },
)
