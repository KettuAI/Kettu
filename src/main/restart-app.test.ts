import { EventEmitter } from 'node:events'
import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'

const electronState = {
  appEmitter: new EventEmitter(),
  appMenuTemplate: null as MenuItemConstructorOptions[] | null,
  lastTrayTemplate: null as MenuItemConstructorOptions[] | null,
  relaunch: vi.fn(),
  quit: vi.fn(),
  showMessageBox: vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(async () => ({
    response: 0,
  })),
  sendEvent: vi.fn(),
  windows: [] as FakeWindow[],
  currentWindow: null as FakeWindow | null,
}

class FakeContents extends EventEmitter {
  readonly id: number
  readonly send = vi.fn()
  destroyed = false
  loading = false
  crashed = false

  constructor(id = 1) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoadingMainFrame(): boolean {
    return this.loading
  }

  isCrashed(): boolean {
    return this.crashed
  }
}

class FakeWindow extends EventEmitter {
  readonly webContents: FakeContents
  destroyed = false
  visible = true
  minimized = false
  fullScreen = false
  readonly show = vi.fn(() => {
    this.visible = true
  })
  readonly hide = vi.fn(() => {
    this.visible = false
  })
  readonly focus = vi.fn()
  readonly restore = vi.fn(() => {
    this.minimized = false
  })
  readonly close = vi.fn()

  constructor(id = 1) {
    super()
    this.webContents = new FakeContents(id)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible && !this.destroyed
  }

  isMinimized(): boolean {
    return this.minimized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }
}

class FakeTray extends EventEmitter {
  readonly setImage = vi.fn()
  readonly setToolTip = vi.fn()
  readonly setContextMenu = vi.fn()
  readonly popUpContextMenu = vi.fn()
  private destroyed = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    this.destroyed = true
  }
}

vi.mock('electron', () => {
  const app = Object.assign(electronState.appEmitter, {
    name: 'Kettu',
    isPackaged: false,
    getAppPath: () => '/app',
    relaunch: (...args: unknown[]) => electronState.relaunch(...args),
    quit: (...args: unknown[]) => electronState.quit(...args),
  })
  return {
    app,
    BrowserWindow: class {
      static getAllWindows() {
        return electronState.windows
      }
      static getFocusedWindow() {
        return electronState.currentWindow
      }
    },
    dialog: {
      showMessageBox: (...args: unknown[]) => electronState.showMessageBox(...args),
    },
    Menu: {
      buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
        electronState.lastTrayTemplate = template
        return { template }
      }),
      setApplicationMenu: vi.fn((menu: { template?: MenuItemConstructorOptions[] } | null) => {
        electronState.appMenuTemplate = menu?.template ?? null
      }),
      getApplicationMenu: vi.fn(() => null),
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({ isEmpty: () => false, setTemplateImage: vi.fn() })),
      createEmpty: vi.fn(() => ({
        isEmpty: () => true,
        addRepresentation: vi.fn(),
        setTemplateImage: vi.fn(),
      })),
    },
    nativeTheme: Object.assign(new EventEmitter(), {
      shouldUseDarkColors: false,
      shouldUseDarkColorsForSystemIntegratedUI: false,
    }),
    systemPreferences: new EventEmitter(),
    Tray: FakeTray,
  }
})

vi.mock('./debug-mode', () => ({
  isDebugRun: () => false,
}))

vi.mock('./events', () => ({
  sendCommand: vi.fn(),
  sendEvent: (...args: unknown[]) => electronState.sendEvent(...args),
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('./tray-image', () => ({
  buildAppIconTrayImage: vi.fn(() => ({ isEmpty: () => false })),
  buildTintedNativeImage: vi.fn(() => ({ isEmpty: () => false })),
}))

vi.mock('./window', () => ({
  appWindows: () => electronState.windows,
  currentWindow: () => electronState.currentWindow,
  hideOnClose: vi.fn(),
  hidesOnClose: () => false,
  isDevToolsWindow: () => false,
  isHiddenOnClose: () => false,
  isScreenWindow: () => false,
}))

const { setLocale } = await import('./i18n')
const { installMenu } = await import('./menu')
const { KettuTray } = await import('./tray')
const { QuitFlow } = await import('./quit')

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function makeQuitFlow(overrides: Partial<ConstructorParameters<typeof QuitFlow>[0]> = {}) {
  const shutDown = vi.fn(async () => {})
  const onCleanExit = vi.fn()
  const quit = new QuitFlow({
    settings: () => DEFAULT_SETTINGS,
    busySessions: async () => [],
    busyTerminals: async () => [],
    shutDown,
    onCleanExit,
    installUpdate: async () => {},
    moveApp: async () => false,
    restartWhenIdle: vi.fn(),
    ...overrides,
  })
  return { quit, shutDown, onCleanExit }
}

afterEach(() => {
  setLocale('en')
  electronState.appEmitter.removeAllListeners()
  electronState.appMenuTemplate = null
  electronState.lastTrayTemplate = null
  electronState.relaunch.mockReset()
  electronState.quit.mockReset()
  electronState.showMessageBox.mockReset()
  electronState.showMessageBox.mockResolvedValue({ response: 0 })
  electronState.sendEvent.mockReset()
  electronState.windows = []
  electronState.currentWindow = null
  vi.restoreAllMocks()
})

describe('Restart Kettu entry points and QuitFlow integration', () => {
  it('places Restart Kettu beside Quit Kettu in the macOS app menu and routes clicks through QuitFlow.restart', async () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const { quit } = makeQuitFlow()
      const relaunchOpts = { args: ['--user-data-dir=/tmp/u'] }
      const restartSpy = vi.spyOn(quit, 'restart')

      const deps = {
        checkForUpdates: vi.fn(),
        browserFocused: () => false,
        zoom: () => 1 as const,
        alwaysOnTop: () => false,
        toggleAlwaysOnTop: vi.fn(),
        reportProblem: vi.fn(),
        restart: () => {
          quit.restart(() => relaunchOpts)
        },
      }

      setLocale('en')
      installMenu(deps)
      const appSubmenuEn = electronState.appMenuTemplate?.[0]
        ?.submenu as MenuItemConstructorOptions[]
      const labelsEn = appSubmenuEn.map((item) => item.label)
      const restartIndexEn = labelsEn.indexOf('Restart Kettu')
      const quitIndexEn = labelsEn.indexOf('Quit Kettu')
      expect(restartIndexEn).toBeGreaterThan(-1)
      expect(restartIndexEn).toBe(quitIndexEn - 1)

      setLocale('zh-CN')
      installMenu(deps)
      const appSubmenuZh = electronState.appMenuTemplate?.[0]
        ?.submenu as MenuItemConstructorOptions[]
      const labelsZh = appSubmenuZh.map((item) => item.label)
      const restartIndexZh = labelsZh.indexOf('重启 Kettu')
      const quitIndexZh = labelsZh.indexOf('退出 Kettu')
      expect(restartIndexZh).toBeGreaterThan(-1)
      expect(restartIndexZh).toBe(quitIndexZh - 1)

      appSubmenuZh[restartIndexZh]?.click?.(
        {} as Electron.MenuItem,
        undefined,
        {} as Electron.KeyboardEvent,
      )
      await flush()

      expect(restartSpy).toHaveBeenCalledTimes(1)
      expect(electronState.relaunch).toHaveBeenCalledWith(relaunchOpts)
      expect(electronState.quit).toHaveBeenCalledTimes(1)
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('places Restart Kettu beside Quit Kettu in tray menus on macOS, Windows, and Linux', async () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const { quit } = makeQuitFlow()
      const restartSpy = vi.spyOn(quit, 'restart')
      const tray = new KettuTray({
        platform,
        open: vi.fn(),
        quit: vi.fn(),
        restart: () => {
          quit.restart(() => ({ args: ['--use-mock-keychain'] }))
        },
        newSession: vi.fn(),
        checkForUpdates: vi.fn(),
        openDebugMode: vi.fn(),
      })

      setLocale('en')
      tray.start()
      if (platform === 'darwin') {
        // Trigger macOS right-click menu build.
        ;(tray as unknown as { popUpMenu(): void }).popUpMenu()
      }
      const itemsEn = electronState.lastTrayTemplate ?? []
      const restartIdxEn = itemsEn.findIndex((item) => item.label === 'Restart Kettu')
      const quitIdxEn = itemsEn.findIndex((item) => item.label === 'Quit Kettu')
      expect(restartIdxEn, platform).toBeGreaterThan(-1)
      expect(restartIdxEn, platform).toBe(quitIdxEn - 1)

      setLocale('zh-CN')
      tray.updateMenu()
      if (platform === 'darwin') {
        ;(tray as unknown as { popUpMenu(): void }).popUpMenu()
      }
      const itemsZh = electronState.lastTrayTemplate ?? []
      const restartIdxZh = itemsZh.findIndex((item) => item.label === '重启 Kettu')
      const quitIdxZh = itemsZh.findIndex((item) => item.label === '退出 Kettu')
      expect(restartIdxZh, platform).toBeGreaterThan(-1)
      expect(restartIdxZh, platform).toBe(quitIdxZh - 1)

      itemsZh[restartIdxZh]?.click?.(
        {} as Electron.MenuItem,
        undefined,
        {} as Electron.KeyboardEvent,
      )
      await flush()

      expect(restartSpy).toHaveBeenCalledTimes(1)
      expect(electronState.relaunch).toHaveBeenLastCalledWith({ args: ['--use-mock-keychain'] })
      tray.stop()
    }
  })

  it('asks before restarting when a session is running, returns to idle on Cancel, and prompts again on retry', async () => {
    const win = new FakeWindow(1)
    electronState.windows = [win]
    electronState.currentWindow = win

    const { quit, onCleanExit } = makeQuitFlow({
      busySessions: async () => [
        {
          sessionId: 'sess-1',
          title: 'Active task',
          agentId: 'fake-agent',
          projectPath: '/tmp/p',
          turnStartedAt: Date.now(),
          background: { commands: [], tasks: [], subagents: [], scheduled: 0, unnamed: false },
        },
      ],
    })

    const relaunch = vi.fn(() => ({ args: ['--user-data-dir=/tmp/u'] }))
    expect(quit.restart(relaunch)).toBe(true)
    await flush()

    expect(electronState.sendEvent).toHaveBeenCalledTimes(1)
    const firstReq = electronState.sendEvent.mock.calls[0]?.[2] as {
      id: number
      reason: string
      keepRunning: boolean
      whenIdle: boolean
    }
    expect(firstReq).toMatchObject({
      reason: 'restart',
      keepRunning: false,
      whenIdle: false,
    })

    // Cancel must not relaunch or quit.
    quit.respond(firstReq.id, false)
    await flush()
    expect(electronState.relaunch).not.toHaveBeenCalled()
    expect(electronState.quit).not.toHaveBeenCalled()
    expect(onCleanExit).not.toHaveBeenCalled()

    // Trying again asks cleanly and confirming executes relaunch + quit.
    expect(quit.restart(relaunch)).toBe(true)
    await flush()
    expect(electronState.sendEvent).toHaveBeenCalledTimes(2)
    const secondReq = electronState.sendEvent.mock.calls[1]?.[2] as { id: number }
    quit.respond(secondReq.id, true)
    await flush()

    expect(relaunch).toHaveBeenCalledTimes(1)
    expect(onCleanExit).toHaveBeenCalledWith('restart')
    expect(electronState.relaunch).toHaveBeenCalledWith({ args: ['--user-data-dir=/tmp/u'] })
    expect(electronState.quit).toHaveBeenCalledTimes(1)
  })

  it('uses a native restart dialog when triggered from tray with no open window (Windows/Linux background mode)', async () => {
    electronState.windows = []
    electronState.currentWindow = null
    electronState.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({
      response: 1,
    })

    const { quit } = makeQuitFlow({
      busySessions: async () => [
        {
          sessionId: 'sess-bg',
          title: 'Background session',
          agentId: 'fake-agent',
          projectPath: '/tmp/p',
          turnStartedAt: Date.now(),
          background: { commands: [], tasks: [], subagents: [], scheduled: 0, unnamed: false },
        },
      ],
    })

    expect(quit.restart(() => ({ args: [] }))).toBe(true)
    await flush()

    expect(electronState.showMessageBox).toHaveBeenCalledTimes(1)
    const options = electronState.showMessageBox.mock.calls[0]?.[0] as
      Electron.MessageBoxOptions | undefined
    expect(options?.message).toBe('Restart Kettu?')
    expect(options?.detail).toContain('Your sessions and drafts come back after it.')
    expect(options?.buttons).toEqual(['Cancel', 'Restart'])
    expect(electronState.relaunch).not.toHaveBeenCalled()

    // Confirm on second attempt.
    expect(quit.restart(() => ({ args: ['--use-mock-keychain'] }))).toBe(true)
    await flush()
    expect(electronState.relaunch).toHaveBeenCalledWith({ args: ['--use-mock-keychain'] })
    expect(electronState.quit).toHaveBeenCalledTimes(1)
  })

  it('asks before restarting when a window has unsaved files', async () => {
    const win = new FakeWindow(7)
    electronState.windows = [win]
    electronState.currentWindow = win

    const { quit } = makeQuitFlow()
    quit.setUnsaved(win.webContents as unknown as Electron.WebContents, [
      { projectPath: '/tmp/p', path: '/tmp/p/notes.md' },
    ])

    expect(quit.restart(() => ({ args: [] }))).toBe(true)
    await flush()

    const req = electronState.sendEvent.mock.calls[0]?.[2] as {
      id: number
      reason: string
      unsaved: unknown[]
    }
    expect(req.reason).toBe('restart')
    expect(req.unsaved).toHaveLength(1)

    quit.respond(req.id, false)
    await flush()
    expect(electronState.relaunch).not.toHaveBeenCalled()
    expect(electronState.quit).not.toHaveBeenCalled()
  })

  it('passes the restart reason to onCleanExit when idle so quit-install can be skipped for plain restarts', async () => {
    const { quit, onCleanExit } = makeQuitFlow()
    expect(quit.restart(() => ({ args: ['--user-data-dir=/tmp/u'] }))).toBe(true)
    await flush()

    expect(onCleanExit).toHaveBeenCalledWith('restart')
    expect(electronState.relaunch).toHaveBeenCalledWith({ args: ['--user-data-dir=/tmp/u'] })
    expect(electronState.quit).toHaveBeenCalledTimes(1)
  })
})
