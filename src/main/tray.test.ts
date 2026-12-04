import type { EventEmitter } from 'node:events'
import type { MenuItemConstructorOptions, Rectangle } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeTrayInstance extends EventEmitter {
  image: { path: string; setTemplateImage: ReturnType<typeof vi.fn> }
  setToolTip: ReturnType<typeof vi.fn>
  setContextMenu: ReturnType<typeof vi.fn>
  popUpContextMenu: ReturnType<typeof vi.fn>
  setImage: ReturnType<typeof vi.fn>
}

interface BuiltMenu {
  template: MenuItemConstructorOptions[]
}

const state = vi.hoisted(() => ({
  trays: [] as FakeTrayInstance[],
  nativeThemeEmitter: null as EventEmitter | null,
  shouldUseDarkColorsForSystemIntegratedUI: false,
  appleInterfaceStyle: 'Dark',
  subscribeNotification: vi.fn(),
  subscribeWorkspaceNotification: vi.fn(),
  buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]): BuiltMenu => ({ template })),
  execFile: vi.fn(
    (
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      callback(new Error('portal unavailable'), '')
    },
  ),
}))

vi.mock('node:child_process', () => ({
  execFile: (...args: Parameters<typeof state.execFile>) => state.execFile(...args),
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')

  class FakeTray extends Emitter {
    setToolTip = vi.fn()
    setContextMenu = vi.fn()
    popUpContextMenu = vi.fn()
    setImage = vi.fn()

    constructor(public readonly image: FakeTrayInstance['image']) {
      super()
      state.trays.push(this as unknown as FakeTrayInstance)
    }
  }

  const nativeThemeEmitter = (state.nativeThemeEmitter ??= new Emitter())
  Object.defineProperty(nativeThemeEmitter, 'shouldUseDarkColorsForSystemIntegratedUI', {
    get: (): boolean => state.shouldUseDarkColorsForSystemIntegratedUI,
    enumerable: true,
    configurable: true,
  })
  const nativeTheme = nativeThemeEmitter

  return {
    app: {
      name: 'Kettu',
      isPackaged: false,
      getAppPath: () => '/app',
    },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]) =>
        state.buildFromTemplate(template),
    },
    nativeImage: {
      createFromPath: (path: string) => ({
        path,
        isEmpty: () => false,
        setTemplateImage: vi.fn(),
      }),
    },
    nativeTheme,
    systemPreferences: {
      getUserDefault: () => state.appleInterfaceStyle,
      subscribeNotification: (...args: unknown[]) => state.subscribeNotification(...args),
      subscribeWorkspaceNotification: (...args: unknown[]) =>
        state.subscribeWorkspaceNotification(...args),
    },
    Tray: FakeTray,
  }
})

vi.mock('./debug-mode', () => ({
  isDebugRun: () => false,
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

const { KettuTray, parseWindowsSystemDark, windowsTrayIsWhite } = await import('./tray')
type TrayDeps = import('./tray').TrayDeps

function makeDeps(overrides: Partial<TrayDeps> = {}) {
  const open = vi.fn()
  const quit = vi.fn()
  const newSession = vi.fn()
  const checkForUpdates = vi.fn()
  const openDebugMode = vi.fn()
  const setRemoteEnabled = vi.fn()
  const deps: TrayDeps = {
    open,
    quit,
    newSession,
    checkForUpdates,
    openDebugMode,
    setRemoteEnabled,
    ...overrides,
  }
  return { deps, open, quit, newSession, checkForUpdates, openDebugMode, setRemoteEnabled }
}

function findMenuItem(menu: BuiltMenu, label: string): MenuItemConstructorOptions | undefined {
  return menu.template.find((item) => item.label === label)
}

describe('KettuTray click and menu behavior', () => {
  beforeEach(() => {
    state.trays.length = 0
    state.nativeThemeEmitter?.removeAllListeners()
    state.shouldUseDarkColorsForSystemIntegratedUI = false
    state.appleInterfaceStyle = 'Dark'
    state.subscribeNotification.mockReset()
    state.subscribeWorkspaceNotification.mockReset()
    state.buildFromTemplate.mockClear()
    state.execFile.mockReset()
    state.execFile.mockImplementation(
      (
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string) => void,
      ) => {
        callback(new Error('portal unavailable'), '')
      },
    )
  })

  it('opens the window on left click and keeps the Open item in the context menu on Linux', () => {
    const { deps, open } = makeDeps({ platform: 'linux' })
    const tray = new KettuTray(deps)

    tray.start()

    const nativeTray = state.trays[0]
    expect(nativeTray).toBeDefined()
    expect(nativeTray!.setContextMenu).toHaveBeenCalledTimes(1)
    expect(nativeTray!.popUpContextMenu).not.toHaveBeenCalled()
    expect(state.subscribeNotification).not.toHaveBeenCalled()

    nativeTray!.emit('click')
    expect(open).toHaveBeenCalledTimes(1)

    const contextMenu = nativeTray!.setContextMenu.mock.calls[0]![0] as BuiltMenu
    const openItem = findMenuItem(contextMenu, 'Open Kettu')
    expect(openItem).toBeDefined()
    openItem!.click?.(undefined as never, undefined as never, undefined as never)
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('opens the window on click and sets the context menu on Windows', () => {
    const { deps, open } = makeDeps({ platform: 'win32' })
    const tray = new KettuTray(deps)

    tray.start()

    const nativeTray = state.trays[0]
    expect(nativeTray).toBeDefined()
    expect(nativeTray!.setContextMenu).toHaveBeenCalledTimes(1)

    nativeTray!.emit('click')
    expect(open).toHaveBeenCalledTimes(1)

    const contextMenu = nativeTray!.setContextMenu.mock.calls[0]![0] as BuiltMenu
    expect(findMenuItem(contextMenu, 'Open Kettu')).toBeDefined()
  })

  it('toggles the panel on left click and pops up the menu on right click or modifier click on macOS', () => {
    const togglePanel = vi.fn(() => true)
    const hidePanel = vi.fn()
    const { deps, open } = makeDeps({ platform: 'darwin', togglePanel, hidePanel })
    const tray = new KettuTray(deps)

    tray.start()

    const nativeTray = state.trays[0]
    expect(nativeTray).toBeDefined()
    expect(nativeTray!.setContextMenu).not.toHaveBeenCalled()

    const bounds: Rectangle = { x: 100, y: 0, width: 22, height: 22 }
    nativeTray!.emit('click', { altKey: false, ctrlKey: false }, bounds)
    expect(togglePanel).toHaveBeenCalledWith(bounds)
    expect(open).not.toHaveBeenCalled()
    expect(nativeTray!.popUpContextMenu).not.toHaveBeenCalled()

    nativeTray!.emit('click', { altKey: true, ctrlKey: false }, bounds)
    expect(hidePanel).toHaveBeenCalledTimes(1)
    expect(nativeTray!.popUpContextMenu).toHaveBeenCalledTimes(1)

    nativeTray!.emit('right-click')
    expect(hidePanel).toHaveBeenCalledTimes(2)
    expect(nativeTray!.popUpContextMenu).toHaveBeenCalledTimes(2)

    togglePanel.mockReturnValueOnce(false)
    nativeTray!.emit('click', { altKey: false, ctrlKey: false }, bounds)
    expect(hidePanel).toHaveBeenCalledTimes(3)
    expect(nativeTray!.popUpContextMenu).toHaveBeenCalledTimes(3)
  })

  it('shows one template image on macOS whatever the system appearance', () => {
    for (const style of ['', 'Dark']) {
      state.trays.length = 0
      state.appleInterfaceStyle = style
      const { deps } = makeDeps({ platform: 'darwin', togglePanel: vi.fn(() => true) })
      new KettuTray(deps).start()
      expect(state.trays[0]!.image.path).toMatch(/tray-menubar\.png$/)
    }
    // The menu bar's ink follows the wallpaper, so the appearance has nothing to switch.
    expect(state.subscribeNotification).not.toHaveBeenCalled()
  })
})

const WIN_PERSONALIZE_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'

function winRegOutput(value: string): string {
  return [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
    `    SystemUsesLightTheme    REG_DWORD    ${value}`,
    '',
  ].join('\r\n')
}

async function flushAsync(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('Windows tray system theme detection', () => {
  beforeEach(() => {
    state.trays.length = 0
    state.nativeThemeEmitter?.removeAllListeners()
    state.shouldUseDarkColorsForSystemIntegratedUI = false
    state.appleInterfaceStyle = 'Dark'
    state.subscribeNotification.mockReset()
    state.subscribeWorkspaceNotification.mockReset()
    state.buildFromTemplate.mockClear()
    state.execFile.mockReset()
    state.execFile.mockImplementation(
      (
        _file: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string) => void,
      ) => {
        callback(new Error('reg query unavailable'), '')
      },
    )
  })

  it('parses SystemUsesLightTheme REG_DWORD values and ignores missing or malformed output', () => {
    expect(parseWindowsSystemDark(winRegOutput('0x0'))).toBe(true)
    expect(parseWindowsSystemDark(winRegOutput('0x00000000'))).toBe(true)
    expect(parseWindowsSystemDark(winRegOutput('0'))).toBe(true)

    expect(parseWindowsSystemDark(winRegOutput('0x1'))).toBe(false)
    expect(parseWindowsSystemDark(winRegOutput('0x00000001'))).toBe(false)
    expect(parseWindowsSystemDark(winRegOutput('1'))).toBe(false)

    expect(parseWindowsSystemDark('')).toBeNull()
    expect(
      parseWindowsSystemDark(
        'ERROR: The system was unable to find the specified registry key or value.\r\n',
      ),
    ).toBeNull()
    expect(parseWindowsSystemDark('    AppsUseLightTheme    REG_DWORD    0x0\r\n')).toBeNull()
    expect(parseWindowsSystemDark('    SystemUsesLightTheme    REG_SZ    0x0\r\n')).toBeNull()
    expect(parseWindowsSystemDark(winRegOutput('0x2'))).toBeNull()
    expect(parseWindowsSystemDark(winRegOutput('0x0invalid'))).toBeNull()
  })

  it('prefers the registry system theme and falls back to nativeTheme when absent', () => {
    expect(windowsTrayIsWhite(true, false)).toBe(true)
    expect(windowsTrayIsWhite(true, true)).toBe(true)
    expect(windowsTrayIsWhite(false, true)).toBe(false)
    expect(windowsTrayIsWhite(false, false)).toBe(false)
    expect(windowsTrayIsWhite(null, true)).toBe(true)
    expect(windowsTrayIsWhite(null, false)).toBe(false)
  })

  it('switches to the white tray icon on Windows startup when app is light but taskbar is dark', async () => {
    state.shouldUseDarkColorsForSystemIntegratedUI = false
    state.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(null, winRegOutput('0x0'))
    })

    const { deps } = makeDeps({ platform: 'win32' })
    const tray = new KettuTray(deps)
    tray.start()
    await flushAsync()

    const nativeTray = state.trays[0]!
    expect(nativeTray.image.path).toMatch(/tray-black\.ico$/)
    expect(state.execFile).toHaveBeenCalledTimes(1)
    expect(state.execFile.mock.calls[0]![1]).toEqual([
      'query',
      WIN_PERSONALIZE_KEY,
      '/v',
      'SystemUsesLightTheme',
    ])
    expect(state.execFile.mock.calls[0]![2]).toMatchObject({
      windowsHide: true,
      timeout: 2000,
    })

    expect(nativeTray.setImage).toHaveBeenCalledTimes(1)
    expect(nativeTray.setImage.mock.calls[0]![0].path).toMatch(/tray-white\.ico$/)
  })

  it('switches to the black tray icon on Windows when SystemUsesLightTheme is 0x1 despite dark fallback', async () => {
    state.shouldUseDarkColorsForSystemIntegratedUI = true
    state.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(null, winRegOutput('0x1'))
    })

    const { deps } = makeDeps({ platform: 'win32' })
    const tray = new KettuTray(deps)
    tray.start()
    await flushAsync()

    const nativeTray = state.trays[0]!
    expect(nativeTray.image.path).toMatch(/tray-white\.ico$/)
    expect(nativeTray.setImage).toHaveBeenCalledTimes(1)
    expect(nativeTray.setImage.mock.calls[0]![0].path).toMatch(/tray-black\.ico$/)
  })

  it('falls back to shouldUseDarkColorsForSystemIntegratedUI when reg.exe fails or value is missing', async () => {
    state.shouldUseDarkColorsForSystemIntegratedUI = true
    state.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(new Error('ENOENT'), '')
    })

    const { deps } = makeDeps({ platform: 'win32' })
    const tray = new KettuTray(deps)
    tray.start()
    await flushAsync()

    const nativeTray = state.trays[0]!
    expect(nativeTray.image.path).toMatch(/tray-white\.ico$/)
    expect(nativeTray.setImage).not.toHaveBeenCalled()

    // Missing value output also falls back cleanly on subsequent nativeTheme updates.
    state.shouldUseDarkColorsForSystemIntegratedUI = false
    state.execFile.mockImplementation((_file, _args, _options, callback) => {
      callback(null, '')
    })
    state.nativeThemeEmitter!.emit('updated')
    await flushAsync()

    expect(nativeTray.setImage).toHaveBeenCalledTimes(1)
    expect(nativeTray.setImage.mock.calls[0]![0].path).toMatch(/tray-black\.ico$/)
  })

  it('re-reads SystemUsesLightTheme on nativeTheme updated and aborts stale in-flight queries', async () => {
    state.shouldUseDarkColorsForSystemIntegratedUI = false
    const pending: Array<{
      signal?: AbortSignal
      callback: (error: Error | null, stdout: string) => void
    }> = []
    state.execFile.mockImplementation((_file, _args, options, callback) => {
      pending.push({ signal: (options as { signal?: AbortSignal }).signal, callback })
    })

    const { deps } = makeDeps({ platform: 'win32' })
    const tray = new KettuTray(deps)
    tray.start()
    expect(pending).toHaveLength(1)
    expect(pending[0]!.signal?.aborted).toBe(false)

    // A theme update arrives before the first query finishes: the first query is aborted.
    state.nativeThemeEmitter!.emit('updated')
    expect(pending).toHaveLength(2)
    expect(pending[0]!.signal?.aborted).toBe(true)
    expect(pending[1]!.signal?.aborted).toBe(false)

    // The newer query answers dark taskbar -> white icon.
    pending[1]!.callback(null, winRegOutput('0x0'))
    await flushAsync()

    const nativeTray = state.trays[0]!
    expect(nativeTray.setImage).toHaveBeenCalledTimes(1)
    expect(nativeTray.setImage.mock.calls[0]![0].path).toMatch(/tray-white\.ico$/)

    // A late answer from the stale first query must not revert the icon.
    pending[0]!.callback(null, winRegOutput('0x1'))
    await flushAsync()
    expect(nativeTray.setImage).toHaveBeenCalledTimes(1)

    // Switching Windows mode to light later updates the icon back to black.
    state.nativeThemeEmitter!.emit('updated')
    expect(pending).toHaveLength(3)
    pending[2]!.callback(null, winRegOutput('0x1'))
    await flushAsync()

    expect(nativeTray.setImage).toHaveBeenCalledTimes(2)
    expect(nativeTray.setImage.mock.calls[1]![0].path).toMatch(/tray-black\.ico$/)
  })
})
