import { EventEmitter } from 'node:events'
import type { MenuItemConstructorOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomShortcutOverrides } from '@shared/shortcuts'

type ExecFileCallback = (
  error: NodeJS.ErrnoException | null,
  stdout: string,
  stderr: string,
) => void

const execFileMock = vi.fn()
const warnMock = vi.fn()
const buildFromTemplateMock = vi.fn((template: MenuItemConstructorOptions[]) => ({ template }))

class FakeNativeTheme extends EventEmitter {
  shouldUseDarkColors = false
  shouldUseDarkColorsForSystemIntegratedUI = true
}

const fakeNativeTheme = new FakeNativeTheme()
const fakeSystemPreferences = new EventEmitter()

const trayInstances: FakeTray[] = []
let setImageError: Error | null = null

class FakeTray extends EventEmitter {
  readonly setImage = vi.fn((image: unknown) => {
    if (setImageError) throw setImageError
    this.lastImage = image
  })
  readonly setToolTip = vi.fn()
  readonly setContextMenu = vi.fn()
  readonly popUpContextMenu = vi.fn()
  lastImage: unknown
  private destroyed = false

  constructor(image: unknown) {
    super()
    this.lastImage = image
    trayInstances.push(this)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    this.destroyed = true
  }
}

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    name: 'Kettu',
    getAppPath: () => '/app',
  },
  Menu: {
    buildFromTemplate: buildFromTemplateMock,
  },
  nativeImage: {
    createFromPath: vi.fn((filePath: string) => ({
      path: filePath,
      isEmpty: () => false,
      setTemplateImage: vi.fn(),
    })),
    createEmpty: vi.fn(() => ({
      isEmpty: () => true,
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    })),
  },
  nativeTheme: fakeNativeTheme,
  systemPreferences: fakeSystemPreferences,
  Tray: FakeTray,
}))

vi.mock('./debug-mode', () => ({
  isDebugRun: () => false,
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warnMock(...args),
    error: vi.fn(),
  }),
}))

vi.mock('./tray-image', () => ({
  buildAppIconTrayImage: vi.fn(() => ({ isEmpty: () => false })),
  buildTintedNativeImage: vi.fn(() => ({ isEmpty: () => false })),
}))

const { KettuTray, queryWindowsRegistry, readWindowsTaskbarHint } = await import('./tray')

function spawnError(code: string, message = `spawn ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, syscall: 'spawn' })
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function makeDeps(platform: NodeJS.Platform) {
  return {
    platform,
    open: vi.fn(),
    quit: vi.fn(),
    newSession: vi.fn(),
    checkForUpdates: vi.fn(),
    openDebugMode: vi.fn(),
  }
}

afterEach(() => {
  for (const instance of trayInstances.splice(0)) {
    instance.destroy()
  }
  fakeNativeTheme.removeAllListeners()
  fakeSystemPreferences.removeAllListeners()
  fakeNativeTheme.shouldUseDarkColors = false
  fakeNativeTheme.shouldUseDarkColorsForSystemIntegratedUI = true
  setImageError = null
  execFileMock.mockReset()
  warnMock.mockReset()
  buildFromTemplateMock.mockClear()
  vi.unstubAllEnvs()
})

describe('queryWindowsRegistry and readWindowsTaskbarHint spawn error resilience', () => {
  it('queryWindowsRegistry returns null on synchronous spawn EPERM, other spawn errors, and callback errors', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')

    execFileMock.mockImplementationOnce(() => {
      throw spawnError('EPERM')
    })
    await expect(queryWindowsRegistry(['query', 'HKCU\\Test'])).resolves.toBeNull()

    execFileMock.mockImplementationOnce(() => {
      throw spawnError('EINVAL')
    })
    await expect(queryWindowsRegistry(['query', 'HKCU\\Test'])).resolves.toBeNull()

    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(spawnError('ENOENT'), '', '')
    })
    await expect(queryWindowsRegistry(['query', 'HKCU\\Test'])).resolves.toBeNull()

    const aborted = new AbortController()
    aborted.abort()
    await expect(queryWindowsRegistry(['query', 'HKCU\\Test'], aborted.signal)).resolves.toBeNull()
    expect(execFileMock).toHaveBeenCalledTimes(3)

    vi.stubEnv('SystemRoot', '')
    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(null, '    SystemUsesLightTheme    REG_DWORD    0x0\r\n', '')
    })
    await expect(queryWindowsRegistry(['query', 'HKCU\\Test'])).resolves.toContain(
      'SystemUsesLightTheme',
    )
    expect(execFileMock).toHaveBeenLastCalledWith(
      'reg.exe',
      ['query', 'HKCU\\Test'],
      expect.objectContaining({ windowsHide: true, encoding: 'utf8' }),
      expect.any(Function),
    )
  })

  it('readWindowsTaskbarHint returns null defaults when reg.exe throws spawn EPERM', async () => {
    execFileMock.mockImplementation(() => {
      throw spawnError('EPERM')
    })

    await expect(readWindowsTaskbarHint()).resolves.toEqual({
      systemDark: null,
      colorPrevalence: null,
      accentDark: null,
    })
    expect(execFileMock).toHaveBeenCalledTimes(1)
  })

  it('readWindowsTaskbarHint preserves personalize values if secondary DWM query throws spawn EPERM', async () => {
    execFileMock
      .mockImplementationOnce((_cmd, _args, _opts, cb: ExecFileCallback) => {
        cb(
          null,
          [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
            '    SystemUsesLightTheme    REG_DWORD    0x1',
            '    ColorPrevalence    REG_DWORD    0x1',
          ].join('\r\n'),
          '',
        )
      })
      .mockImplementationOnce(() => {
        throw spawnError('EPERM')
      })

    await expect(readWindowsTaskbarHint()).resolves.toEqual({
      systemDark: false,
      colorPrevalence: true,
      accentDark: null,
    })
    expect(execFileMock).toHaveBeenCalledTimes(2)
  })
})

describe('KettuTray startup and theme refresh resilience', () => {
  it('starts cleanly on Windows without unhandled rejection when reg.exe throws spawn EPERM', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const tray = new KettuTray(makeDeps('win32'))
    tray.setAppearance({
      trayIconStyle: 'auto',
      trayIconColor: '#FA5615',
      appIcon: 'kettu',
    })

    try {
      execFileMock.mockImplementation(() => {
        throw spawnError('EPERM')
      })

      tray.start()
      await flushMicrotasks()

      expect(tray.visible).toBe(true)
      expect(unhandled).toEqual([])
      expect(trayInstances).toHaveLength(1)
      expect((trayInstances[0]!.lastImage as { path?: string }).path).toMatch(/tray-white\.ico$/)

      // Falling back to Electron's nativeTheme hint still works on subsequent theme updates.
      fakeNativeTheme.shouldUseDarkColorsForSystemIntegratedUI = false
      fakeNativeTheme.emit('updated')
      await flushMicrotasks()

      expect(unhandled).toEqual([])
      expect((trayInstances[0]!.lastImage as { path?: string }).path).toMatch(/tray-black\.ico$/)

      fakeSystemPreferences.emit('accent-color-changed')
      await flushMicrotasks()
      expect(unhandled).toEqual([])
    } finally {
      tray.stop()
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('starts cleanly on Linux without unhandled rejection when gdbus throws spawn EPERM', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const tray = new KettuTray(makeDeps('linux'))
    try {
      execFileMock.mockImplementation(() => {
        throw spawnError('EPERM')
      })

      tray.start()
      await flushMicrotasks()

      expect(tray.visible).toBe(true)
      expect(unhandled).toEqual([])
    } finally {
      tray.stop()
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('catches unexpected errors in readTheme instead of surfacing unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const tray = new KettuTray(makeDeps('win32'))
    tray.setAppearance({
      trayIconStyle: 'auto',
      trayIconColor: '#FA5615',
      appIcon: 'kettu',
    })

    try {
      execFileMock.mockImplementation((_cmd, _args, _opts, cb: ExecFileCallback) => {
        cb(null, '    SystemUsesLightTheme    REG_DWORD    0x1\r\n', '')
      })
      setImageError = new Error('tray icon update failed')

      tray.start()
      await flushMicrotasks()

      expect(unhandled).toEqual([])
      expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('tray icon update failed'))
    } finally {
      tray.stop()
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('KettuTray macOS menu accelerators', () => {
  it('resolves customized shortcuts for New session and never labels Open Kettu with Cmd+O', () => {
    let overrides: CustomShortcutOverrides = {}
    let toggleWindow = ''
    const tray = new KettuTray({
      ...makeDeps('darwin'),
      shortcuts: () => ({ overrides, toggleWindow }),
    })

    try {
      tray.start()
      const popUp = () => {
        ;(tray as unknown as { popUpMenu(): void }).popUpMenu()
        return buildFromTemplateMock.mock.lastCall?.[0] ?? []
      }

      const initial = popUp()
      const openInitial = initial.find((item) => item.label === 'Open Kettu')
      const newSessionInitial = initial.find((item) => item.label === 'New session')
      const quitInitial = initial.find((item) => item.label === 'Quit Kettu')
      expect(openInitial?.accelerator).toBeUndefined()
      expect(newSessionInitial).toMatchObject({
        accelerator: 'Cmd+N',
        registerAccelerator: false,
      })
      expect(quitInitial).toMatchObject({
        accelerator: 'CmdOrCtrl+Q',
        registerAccelerator: false,
      })

      // Updating shortcut overrides and toggleWindow updates the tray menu labels.
      overrides = { newSession: 'Mod+Shift+T', openProject: 'Mod+P' }
      toggleWindow = 'Alt+Space'
      tray.updateMenu()

      const updated = popUp()
      const openUpdated = updated.find((item) => item.label === 'Open Kettu')
      const newSessionUpdated = updated.find((item) => item.label === 'New session')
      expect(openUpdated).toMatchObject({
        accelerator: 'Alt+Space',
        registerAccelerator: false,
      })
      expect(newSessionUpdated).toMatchObject({
        accelerator: 'Shift+Cmd+T',
        registerAccelerator: false,
      })

      // Clearing toggleWindow removes the Open Kettu accelerator again.
      toggleWindow = ''
      tray.updateMenu()
      expect(popUp().find((item) => item.label === 'Open Kettu')?.accelerator).toBeUndefined()
    } finally {
      tray.stop()
    }
  })
})

describe('KettuTray Windows context menu reliability (#13483)', () => {
  it('pops up the Windows tray menu on demand on right-click without static setContextMenu churn', async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(null, '    SystemUsesLightTheme    REG_DWORD    0x0\r\n', '')
    })
    const reloadWindow = vi.fn()
    const restart = vi.fn()
    const deps = { ...makeDeps('win32'), reloadWindow, restart }
    const tray = new KettuTray(deps)

    try {
      tray.start()
      await flushMicrotasks()
      const nativeTray = trayInstances[0]!
      expect(nativeTray.setContextMenu).not.toHaveBeenCalled()

      // Background busy/remote updates must not rebuild or replace a static Windows HMENU.
      const buildsBefore = buildFromTemplateMock.mock.calls.length
      tray.setBusy({ running: 2, waiting: 1 })
      tray.setRemote({ state: 'on', online: ['p1'] })
      expect(nativeTray.setContextMenu).not.toHaveBeenCalled()
      expect(buildFromTemplateMock.mock.calls.length).toBe(buildsBefore)

      // Right-clicking builds fresh state and pops up the menu on demand.
      nativeTray.emit('right-click')
      expect(nativeTray.popUpContextMenu).toHaveBeenCalledTimes(1)
      const template = buildFromTemplateMock.mock.lastCall?.[0] ?? []
      expect(template.some((item) => item.label === 'Reload window')).toBe(true)
      expect(template.some((item) => item.label === 'Restart Kettu')).toBe(true)
      expect(template.some((item) => item.label === 'Quit Kettu')).toBe(true)
    } finally {
      tray.stop()
    }
  })

  it('falls back to a minimal recovery menu when shortcut/menu building throws or popUpContextMenu fails', () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(null, '', '')
    })
    const deps = {
      ...makeDeps('win32'),
      reloadWindow: vi.fn(),
      restart: vi.fn(),
      shortcuts: () => {
        throw new Error('settings store locked')
      },
    }
    const tray = new KettuTray(deps)

    try {
      tray.start()
      const nativeTray = trayInstances[0]!
      nativeTray.popUpContextMenu.mockImplementationOnce(() => {
        throw new Error('primary HMENU rejected')
      })

      nativeTray.emit('right-click')

      // Primary popUpContextMenu failed, so KettuTray retried with the guaranteed recovery menu.
      expect(nativeTray.popUpContextMenu).toHaveBeenCalledTimes(2)
      const recoveryTemplate = buildFromTemplateMock.mock.lastCall?.[0] ?? []
      const labels = recoveryTemplate.map((item) => item.label).filter(Boolean)
      expect(labels).toEqual(['Open Kettu', 'Reload window', 'Restart Kettu', 'Quit Kettu'])

      // Clicking Quit in the recovery menu still executes cleanly.
      const quitItem = recoveryTemplate.find((item) => item.label === 'Quit Kettu')
      quitItem?.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent)
      expect(deps.quit).toHaveBeenCalledTimes(1)
    } finally {
      tray.stop()
    }
  })

  it('guards against re-entrant right-click popUpContextMenu calls while a modal menu is open', () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb: ExecFileCallback) => {
      cb(null, '', '')
    })
    const tray = new KettuTray(makeDeps('win32'))

    try {
      tray.start()
      const nativeTray = trayInstances[0]!
      nativeTray.popUpContextMenu.mockImplementationOnce(() => {
        // Simulate a re-entrant right-click arriving while the OS popup menu is modal.
        nativeTray.emit('right-click')
      })

      nativeTray.emit('right-click')
      expect(nativeTray.popUpContextMenu).toHaveBeenCalledTimes(1)

      // Once the modal popup unwinds, subsequent right-clicks work normally.
      nativeTray.emit('right-click')
      expect(nativeTray.popUpContextMenu).toHaveBeenCalledTimes(2)
    } finally {
      tray.stop()
    }
  })
})
