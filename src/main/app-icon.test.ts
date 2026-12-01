import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDetailsOptions, NativeImage, ShortcutDetails } from 'electron'
import { APP_ICONS, type AppIcon } from '@shared/settings'
import {
  APP_USER_MODEL_ID,
  AppIconController,
  appIconFileName,
  appIconPath,
  appIconsDir,
  normalizeWindowsPath,
  quoteWindowsCommand,
  sameWindowsPath,
  syncWindowsShortcuts,
  windowsShortcutCandidates,
  windowsWindowAppId,
  type AppIconDeps,
  type WindowIconTarget,
  type WindowsShortcutSyncResult,
} from './app-icon'

function fakeImage(label: string, empty = false): NativeImage {
  return {
    isEmpty: () => empty,
    label,
  } as unknown as NativeImage
}

function makeDeps(
  overrides: Partial<AppIconDeps> & {
    missing?: readonly AppIcon[]
    missingFiles?: readonly string[]
    windows?: readonly WindowIconTarget[]
  } = {},
) {
  const missing = new Set(overrides.missing ?? [])
  const missingFiles = new Set(overrides.missingFiles ?? [])
  const setDockIcon = vi.fn<(image: NativeImage) => void>()
  const warn = vi.fn<(message: string) => void>()
  const onWindowTaskbarChanged = vi.fn<(window: WindowIconTarget) => void>()
  const syncShortcuts = vi.fn<(icon: AppIcon, icoPath: string | null) => WindowsShortcutSyncResult>(
    () => ({ pinnedAppId: null, updated: [] }),
  )
  const isMissingFile = (filePath: string): boolean =>
    missingFiles.has(filePath) ||
    [...missing].some((id) => filePath.endsWith(`/${id}.png`) || filePath.endsWith(`/${id}.ico`))

  const loadImage = vi.fn<(filePath: string) => NativeImage>((filePath) =>
    fakeImage(filePath, isMissingFile(filePath)),
  )
  const fileExists = vi.fn<(filePath: string) => boolean>((filePath) => !isMissingFile(filePath))
  const emptyImage = fakeImage('empty', true)
  const createEmptyImage = vi.fn(() => emptyImage)
  const windows = overrides.windows ?? []
  const deps: AppIconDeps = {
    platform: overrides.platform ?? 'darwin',
    isPackaged: overrides.isPackaged ?? true,
    resolvePath:
      overrides.resolvePath ?? ((icon, platform) => `/icons/${appIconFileName(icon, platform)}`),
    resolveFallbackPath:
      overrides.resolveFallbackPath ?? ((icon) => `/icons/${appIconFileName(icon, 'linux')}`),
    fileExists: overrides.fileExists ?? fileExists,
    loadImage: overrides.loadImage ?? loadImage,
    createEmptyImage: overrides.createEmptyImage ?? createEmptyImage,
    setDockIcon: overrides.setDockIcon ?? setDockIcon,
    getWindows: overrides.getWindows ?? (() => windows),
    appUserModelId: overrides.appUserModelId ?? APP_USER_MODEL_ID,
    appName: overrides.appName ?? 'Kettu',
    execPath: overrides.execPath ?? 'C:\\Program Files\\Kettu\\Kettu.exe',
    syncWindowsShortcuts: overrides.syncWindowsShortcuts ?? syncShortcuts,
    onWindowTaskbarChanged: overrides.onWindowTaskbarChanged ?? onWindowTaskbarChanged,
    warn: overrides.warn ?? warn,
  }
  return {
    deps,
    setDockIcon,
    warn,
    loadImage,
    fileExists,
    createEmptyImage,
    emptyImage,
    syncShortcuts,
    onWindowTaskbarChanged,
  }
}

function fakeWindow(
  destroyed = false,
  options: { omitSetAppDetails?: boolean; omitSetIcon?: boolean } = {},
) {
  const setIcon = vi.fn<(icon: string | NativeImage) => void>()
  const setAppDetails = vi.fn<(details: AppDetailsOptions) => void>()
  return {
    isDestroyed: () => destroyed,
    ...(options.omitSetIcon ? {} : { setIcon }),
    ...(options.omitSetAppDetails ? {} : { setAppDetails }),
    setIconSpy: setIcon,
    setAppDetailsSpy: setAppDetails,
  }
}

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('app icon resource paths', () => {
  it('resolves dev and packaged directories and platform-specific extensions', () => {
    expect(
      appIconsDir({ isPackaged: false, appPath: '/repo', resourcesPath: '/app/Resources' }),
    ).toBe(join('/repo', 'resources', 'app-icons'))
    expect(
      appIconsDir({ isPackaged: true, appPath: '/repo', resourcesPath: '/app/Resources' }),
    ).toBe(join('/app/Resources', 'app-icons'))

    expect(appIconFileName('ink-sheets', 'darwin')).toBe('ink-sheets.png')
    expect(appIconFileName('ink-sheets', 'linux')).toBe('ink-sheets.png')
    expect(appIconFileName('ink-sheets', 'win32')).toBe('ink-sheets.ico')

    expect(
      appIconPath('paper', 'win32', {
        isPackaged: true,
        appPath: '/repo',
        resourcesPath: '/app/Resources',
      }),
    ).toBe(join('/app/Resources', 'app-icons', 'paper.ico'))
  })

  it('ships non-empty PNG and ICO assets for all six app icons', () => {
    const repoRoot = resolve(import.meta.dirname, '../..')
    for (const icon of APP_ICONS) {
      for (const platform of ['darwin', 'win32'] as const) {
        const file = appIconPath(icon, platform, {
          isPackaged: false,
          appPath: repoRoot,
          resourcesPath: repoRoot,
        })
        expect(existsSync(file), `missing ${file}`).toBe(true)
        expect(statSync(file).size).toBeGreaterThan(0)
      }
    }
  })
})

describe('Windows path and AppUserModel helpers', () => {
  it('normalizes Windows paths regardless of case, separators, or trailing slashes', () => {
    expect(normalizeWindowsPath('C:/Program Files/Kettu/Kettu.exe')).toBe(
      'c:\\program files\\kettu\\kettu.exe',
    )
    expect(normalizeWindowsPath('C:\\')).toBe('c:\\')
    expect(
      sameWindowsPath('C:/Users/Alice/AppData/Kettu.exe/', 'c:\\users\\alice\\appdata\\kettu.exe'),
    ).toBe(true)
    expect(sameWindowsPath('C:\\Kettu.exe', undefined)).toBe(false)
  })

  it('quotes executable paths for Windows relaunchCommand without double-quoting', () => {
    expect(quoteWindowsCommand('C:\\Program Files\\Kettu\\Kettu.exe')).toBe(
      '"C:\\Program Files\\Kettu\\Kettu.exe"',
    )
    expect(quoteWindowsCommand('"C:\\Program Files\\Kettu\\Kettu.exe"')).toBe(
      '"C:\\Program Files\\Kettu\\Kettu.exe"',
    )
  })

  it('selects per-icon AppUserModelID when unpinned and preserves pinned shortcut AppUserModelID', () => {
    expect(windowsWindowAppId('kettu', APP_USER_MODEL_ID, null)).toBe('sh.kettu.app')
    expect(windowsWindowAppId('ink', APP_USER_MODEL_ID, null)).toBe('sh.kettu.app.ink')
    expect(windowsWindowAppId('paper-sheets', APP_USER_MODEL_ID, null)).toBe(
      'sh.kettu.app.paper-sheets',
    )
    expect(windowsWindowAppId('ink', APP_USER_MODEL_ID, 'sh.kettu.app')).toBe('sh.kettu.app')
    expect(windowsWindowAppId('paper', APP_USER_MODEL_ID, 'sh.kettu.app.ink')).toBe(
      'sh.kettu.app.ink',
    )
  })
})

describe('Windows shortcut discovery and sync', () => {
  it('discovers existing Start Menu, Desktop, and pinned TaskBar shortcuts', () => {
    const root = mkdtempSync(join(tmpdir(), 'kettu-win-shortcuts-'))
    tempDirs.push(root)

    const appData = join(root, 'AppData')
    const desktop = join(root, 'Desktop')
    const programData = join(root, 'ProgramData')
    const publicDir = join(root, 'Public')

    const pinnedDir = join(
      appData,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    )
    const userStartMenu = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
    const commonStartMenu = join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')

    mkdirSync(pinnedDir, { recursive: true })
    mkdirSync(userStartMenu, { recursive: true })
    mkdirSync(desktop, { recursive: true })
    mkdirSync(commonStartMenu, { recursive: true })
    mkdirSync(join(publicDir, 'Desktop'), { recursive: true })

    const pinnedKettu = join(pinnedDir, 'Kettu (2).lnk')
    const pinnedOther = join(pinnedDir, 'Notepad.lnk')
    const pinnedNonLink = join(pinnedDir, 'desktop.ini')
    const startMenuKettu = join(userStartMenu, 'Kettu.lnk')
    const desktopKettu = join(desktop, 'Kettu.lnk')
    const commonStartMenuKettu = join(commonStartMenu, 'Kettu.lnk')

    for (const file of [
      pinnedKettu,
      pinnedOther,
      pinnedNonLink,
      startMenuKettu,
      desktopKettu,
      commonStartMenuKettu,
    ]) {
      writeFileSync(file, '')
    }

    const candidates = windowsShortcutCandidates(
      { appData, desktop, programData, publicDir },
      'Kettu',
      (p) => existsSync(p),
      (dir) => (existsSync(dir) ? ['Kettu (2).lnk', 'Notepad.lnk', 'desktop.ini'] : []),
    )

    expect(candidates).toEqual([
      { path: pinnedKettu, pinned: true },
      { path: pinnedOther, pinned: true },
      { path: startMenuKettu, pinned: false },
      { path: desktopKettu, pinned: false },
      { path: commonStartMenuKettu, pinned: false },
    ])
  })

  it('updates matching Kettu shortcuts, skips unrelated apps, preserves AUMID, and handles read-only errors', () => {
    const execPath = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Kettu\\Kettu.exe'
    const inkIco =
      'C:\\Users\\Alice\\AppData\\Local\\Programs\\Kettu\\resources\\app-icons\\ink.ico'
    const dirs = {
      appData: '/win/AppData',
      desktop: '/win/Desktop',
      programData: '/win/ProgramData',
      publicDir: null,
    }
    const pinnedDir = join(
      dirs.appData,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    )
    const pinnedKettu = join(pinnedDir, 'Kettu.lnk')
    const pinnedOther = join(pinnedDir, 'Other.lnk')
    const startMenuKettu = join(
      dirs.appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Kettu.lnk',
    )
    const desktopKettu = join(dirs.desktop, 'Kettu.lnk')
    const readOnlyCommon = join(
      dirs.programData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Kettu.lnk',
    )

    const links = new Map<string, ShortcutDetails>([
      [
        pinnedKettu,
        {
          target: execPath,
          icon: execPath,
          iconIndex: 0,
          appUserModelId: 'sh.kettu.app',
        },
      ],
      [
        pinnedOther,
        {
          target: 'C:\\Windows\\notepad.exe',
          icon: 'C:\\Windows\\notepad.exe',
          iconIndex: 0,
          appUserModelId: 'notepad',
        },
      ],
      [
        startMenuKettu,
        {
          target: execPath,
          icon: inkIco,
          iconIndex: 0,
          appUserModelId: 'sh.kettu.app',
        },
      ],
      [
        desktopKettu,
        {
          target: execPath.toUpperCase(),
          icon: '',
          iconIndex: 0,
        },
      ],
      [
        readOnlyCommon,
        {
          target: execPath,
          icon: execPath,
          iconIndex: 0,
          appUserModelId: 'sh.kettu.app',
        },
      ],
    ])

    const writeShortcutLink = vi.fn(
      (shortcutPath: string, _operation: 'update', options: ShortcutDetails) => {
        if (shortcutPath === readOnlyCommon) throw new Error('EACCES: permission denied')
        const existing = links.get(shortcutPath)
        if (existing) links.set(shortcutPath, { ...existing, ...options })
        return true
      },
    )
    const warn = vi.fn<(message: string) => void>()

    const result = syncWindowsShortcuts('ink', inkIco, {
      execPath,
      appName: 'Kettu',
      baseAppId: APP_USER_MODEL_ID,
      dirs,
      fileExists: (p) => links.has(p),
      listDir: (dir) => (dir === pinnedDir ? ['Kettu.lnk', 'Other.lnk'] : []),
      readShortcutLink: (p) => {
        const entry = links.get(p)
        if (!entry) throw new Error('ENOENT')
        return entry
      },
      writeShortcutLink,
      warn,
    })

    expect(result.pinnedAppId).toBe('sh.kettu.app')
    // Start Menu already pointed to ink.ico; read-only ProgramData failed gracefully; Other ignored.
    expect(result.updated).toEqual([pinnedKettu, desktopKettu])
    expect(writeShortcutLink).toHaveBeenCalledTimes(3)
    expect(writeShortcutLink).toHaveBeenCalledWith(pinnedKettu, 'update', {
      target: execPath,
      icon: inkIco,
      iconIndex: 0,
    })
    expect(writeShortcutLink).toHaveBeenCalledWith(desktopKettu, 'update', {
      target: execPath.toUpperCase(),
      icon: inkIco,
      iconIndex: 0,
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(links.get(pinnedKettu)?.appUserModelId).toBe('sh.kettu.app')

    // Switching back to default `kettu` restores executable icon and skips shortcuts already default.
    writeShortcutLink.mockClear()
    warn.mockClear()
    const reset = syncWindowsShortcuts('kettu', null, {
      execPath,
      appName: 'Kettu',
      baseAppId: APP_USER_MODEL_ID,
      dirs,
      fileExists: (p) => links.has(p),
      listDir: (dir) => (dir === pinnedDir ? ['Kettu.lnk', 'Other.lnk'] : []),
      readShortcutLink: (p) => links.get(p)!,
      writeShortcutLink,
      warn,
    })

    expect(reset.pinnedAppId).toBe('sh.kettu.app')
    expect(reset.updated).toEqual([pinnedKettu, startMenuKettu, desktopKettu])
    expect(writeShortcutLink).toHaveBeenCalledWith(pinnedKettu, 'update', {
      target: execPath,
      icon: execPath,
      iconIndex: 0,
    })
    // readOnlyCommon already had execPath as its icon, so restoring default does not write to it.
    expect(warn).not.toHaveBeenCalled()
  })

  it('falls back to baseAppId when a pinned shortcut has no explicit AppUserModelId', () => {
    const execPath = 'C:\\Kettu\\Kettu.exe'
    const dirs = { appData: '/win/AppData', desktop: null, programData: null, publicDir: null }
    const pinnedDir = join(
      dirs.appData,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    )
    const pinnedKettu = join(pinnedDir, 'Kettu.lnk')
    const writeShortcutLink = vi.fn(() => true)

    const result = syncWindowsShortcuts('paper', 'C:\\Kettu\\resources\\app-icons\\paper.ico', {
      execPath,
      appName: 'Kettu',
      baseAppId: APP_USER_MODEL_ID,
      dirs,
      fileExists: () => false,
      listDir: (dir) => (dir === pinnedDir ? ['Kettu.lnk'] : []),
      readShortcutLink: () => ({ target: execPath, icon: '', iconIndex: 0 }),
      writeShortcutLink,
      warn: vi.fn(),
    })

    expect(result.pinnedAppId).toBe(APP_USER_MODEL_ID)
    expect(result.updated).toEqual([pinnedKettu])
  })
})

describe('AppIconController on macOS', () => {
  it('keeps the signed bundle icon on packaged startup with kettu and restores it on reset', () => {
    const { deps, setDockIcon, emptyImage, loadImage, syncShortcuts } = makeDeps({
      platform: 'darwin',
      isPackaged: true,
    })
    const controller = new AppIconController(deps)

    controller.apply('kettu')
    expect(setDockIcon).not.toHaveBeenCalled()
    expect(controller.windowIcon()).toBeNull()
    expect(syncShortcuts).not.toHaveBeenCalled()

    controller.apply('ink')
    expect(setDockIcon).toHaveBeenCalledTimes(1)
    expect((setDockIcon.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/ink.png',
    )

    controller.apply('kettu')
    expect(setDockIcon).toHaveBeenCalledTimes(2)
    expect(setDockIcon.mock.calls[1]![0]).toBe(emptyImage)

    // Already restored to default: no redundant reset call.
    controller.apply('default')
    expect(setDockIcon).toHaveBeenCalledTimes(2)
    expect(loadImage).toHaveBeenCalledTimes(1)
  })

  it('applies a persisted non-default icon on packaged startup and caches loaded images', () => {
    const { deps, setDockIcon, loadImage } = makeDeps({
      platform: 'darwin',
      isPackaged: true,
    })
    const controller = new AppIconController(deps)

    controller.apply('paper-sheets')
    controller.apply('orange-flat')
    controller.apply('paper-sheets')

    expect(setDockIcon).toHaveBeenCalledTimes(3)
    expect(loadImage).toHaveBeenCalledTimes(2)
  })

  it('always sets the kettu Dock icon in unpackaged dev builds and ignores applyToWindow', () => {
    const win = fakeWindow(false)
    const { deps, setDockIcon } = makeDeps({
      platform: 'darwin',
      isPackaged: false,
    })
    const controller = new AppIconController(deps)

    controller.apply('kettu')
    controller.applyToWindow(win)
    expect(win.setIconSpy).not.toHaveBeenCalled()
    expect(win.setAppDetailsSpy).not.toHaveBeenCalled()
    expect(setDockIcon).toHaveBeenCalledTimes(1)
    expect((setDockIcon.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/kettu.png',
    )

    controller.apply('ink')
    controller.apply('kettu')
    expect(setDockIcon).toHaveBeenCalledTimes(3)
    expect((setDockIcon.mock.calls[2]![0] as unknown as { label: string }).label).toBe(
      '/icons/kettu.png',
    )
  })
})

describe('AppIconController on Windows', () => {
  it('updates live windows with .ico, taskbar AppDetails, shortcuts, and badge refresh hook', () => {
    const liveA = fakeWindow(false)
    const dead = fakeWindow(true)
    const liveB = fakeWindow(false)
    const { deps, setDockIcon, syncShortcuts, onWindowTaskbarChanged } = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [liveA, dead, liveB],
    })
    const controller = new AppIconController(deps)

    controller.apply('ink-sheets')
    expect(setDockIcon).not.toHaveBeenCalled()
    expect(syncShortcuts).toHaveBeenCalledWith('ink-sheets', '/icons/ink-sheets.ico')
    expect(liveA.setIconSpy).toHaveBeenCalledTimes(1)
    expect(liveB.setIconSpy).toHaveBeenCalledTimes(1)
    expect(dead.setIconSpy).not.toHaveBeenCalled()
    expect((liveA.setIconSpy.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/ink-sheets.ico',
    )
    expect(liveA.setAppDetailsSpy.mock.calls).toEqual([
      [
        {
          appIconPath: '/icons/ink-sheets.ico',
          appIconIndex: 0,
          relaunchCommand: '"C:\\Program Files\\Kettu\\Kettu.exe"',
          relaunchDisplayName: 'Kettu',
        },
      ],
      [
        {
          appId: 'sh.kettu.app.ink-sheets',
          appIconPath: '/icons/ink-sheets.ico',
          appIconIndex: 0,
          relaunchCommand: '"C:\\Program Files\\Kettu\\Kettu.exe"',
          relaunchDisplayName: 'Kettu',
        },
      ],
    ])
    expect(dead.setAppDetailsSpy).not.toHaveBeenCalled()
    expect(onWindowTaskbarChanged).toHaveBeenCalledTimes(2)

    // Newly constructed windows created after startup inherit both BrowserWindow icon and AppDetails.
    const initial = controller.windowIcon()
    expect((initial as unknown as { label: string }).label).toBe('/icons/ink-sheets.ico')

    const startupWin = fakeWindow(false)
    controller.applyToWindow(startupWin)
    expect(startupWin.setAppDetailsSpy.mock.calls).toEqual([
      [
        {
          appIconPath: '/icons/ink-sheets.ico',
          appIconIndex: 0,
          relaunchCommand: '"C:\\Program Files\\Kettu\\Kettu.exe"',
          relaunchDisplayName: 'Kettu',
        },
      ],
      [
        {
          appId: 'sh.kettu.app.ink-sheets',
          appIconPath: '/icons/ink-sheets.ico',
          appIconIndex: 0,
          relaunchCommand: '"C:\\Program Files\\Kettu\\Kettu.exe"',
          relaunchDisplayName: 'Kettu',
        },
      ],
    ])

    controller.apply('kettu')
    expect(liveA.setIconSpy).toHaveBeenCalledTimes(2)
    expect((liveA.setIconSpy.mock.calls[1]![0] as unknown as { label: string }).label).toBe(
      '/icons/kettu.ico',
    )
    expect(liveA.setAppDetailsSpy.mock.calls.at(-1)?.[0]).toEqual({
      appId: 'sh.kettu.app',
      appIconPath: '/icons/kettu.ico',
      appIconIndex: 0,
      relaunchCommand: '"C:\\Program Files\\Kettu\\Kettu.exe"',
      relaunchDisplayName: 'Kettu',
    })
  })

  it('persists a chosen icon across restart before any window exists', () => {
    const startupWin = fakeWindow(false)
    const { deps, syncShortcuts } = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [],
    })
    const controller = new AppIconController(deps)

    // Mirrors startup in src/main/index.ts: applyAppIcon runs before createMainWindow.
    controller.apply('paper')
    expect(syncShortcuts).toHaveBeenCalledWith('paper', '/icons/paper.ico')

    const initialIcon = controller.windowIcon()
    expect((initialIcon as unknown as { label: string }).label).toBe('/icons/paper.ico')

    controller.applyToWindow(startupWin)
    expect(startupWin.setAppDetailsSpy).toHaveBeenCalledTimes(2)
    expect(startupWin.setAppDetailsSpy.mock.calls[1]?.[0]).toMatchObject({
      appId: 'sh.kettu.app.paper',
      appIconPath: '/icons/paper.ico',
      appIconIndex: 0,
    })
  })

  it('keeps the pinned shortcut AppUserModelID when Kettu is pinned to the taskbar', () => {
    const win = fakeWindow(false)
    const { deps } = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [win],
      syncWindowsShortcuts: vi.fn(() => ({
        pinnedAppId: 'sh.kettu.app',
        updated: ['C:\\Users\\Alice\\AppData\\Roaming\\...\\Kettu.lnk'],
      })),
    })
    const controller = new AppIconController(deps)

    controller.apply('orange-flat')
    expect(win.setAppDetailsSpy.mock.calls[1]?.[0]).toMatchObject({
      appId: 'sh.kettu.app',
      appIconPath: '/icons/orange-flat.ico',
      appIconIndex: 0,
    })
  })

  it('skips shortcut writes and relaunchCommand in unpackaged dev builds', () => {
    const win = fakeWindow(false)
    const { deps, syncShortcuts } = makeDeps({
      platform: 'win32',
      isPackaged: false,
      windows: [win],
    })
    const controller = new AppIconController(deps)

    controller.apply('ink')
    expect(syncShortcuts).not.toHaveBeenCalled()
    expect(win.setAppDetailsSpy.mock.calls).toEqual([
      [{ appIconPath: '/icons/ink.ico', appIconIndex: 0 }],
      [{ appId: 'sh.kettu.app.ink', appIconPath: '/icons/ink.ico', appIconIndex: 0 }],
    ])
  })

  it('falls back to PNG when .ico fails to load, and to kettu when both assets are missing', () => {
    const win = fakeWindow(false)
    const { deps, warn } = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [win],
      missingFiles: ['/icons/paper.ico'],
    })
    const controller = new AppIconController(deps)

    controller.apply('paper')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(win.setIconSpy).toHaveBeenCalledTimes(1)
    expect((win.setIconSpy.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/paper.png',
    )
    // Missing .ico file is not passed as PKEY_AppUserModel_RelaunchIconResource.
    expect(win.setAppDetailsSpy).not.toHaveBeenCalled()

    const win2 = fakeWindow(false)
    const fallbackCase = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [win2],
      missing: ['paper'],
    })
    const controller2 = new AppIconController(fallbackCase.deps)
    controller2.apply('paper')
    expect((win2.setIconSpy.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/kettu.ico',
    )
    expect(win2.setAppDetailsSpy.mock.calls[1]?.[0]).toMatchObject({
      appId: 'sh.kettu.app',
      appIconPath: '/icons/kettu.ico',
    })
  })

  it('handles unsupported window APIs, missing icons, and thrown errors without crashing', () => {
    const partialWin = fakeWindow(false, { omitSetAppDetails: true })
    const throwingWin = fakeWindow(false)
    throwingWin.setIconSpy.mockImplementation(() => {
      throw new Error('setIcon failed')
    })
    throwingWin.setAppDetailsSpy.mockImplementation(() => {
      throw new Error('setAppDetails failed')
    })
    const healthyWin = fakeWindow(false)

    const { deps, warn, onWindowTaskbarChanged } = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [partialWin, throwingWin, healthyWin],
    })
    const controller = new AppIconController(deps)

    expect(() => controller.apply('ink')).not.toThrow()
    expect(partialWin.setIconSpy).toHaveBeenCalledTimes(1)
    expect(healthyWin.setIconSpy).toHaveBeenCalledTimes(1)
    expect(healthyWin.setAppDetailsSpy).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(2)
    // Only windows where at least one update succeeded notify the taskbar hook.
    expect(onWindowTaskbarChanged).toHaveBeenCalledTimes(2)

    const emptyWin = fakeWindow(false)
    const allMissing = makeDeps({
      platform: 'win32',
      isPackaged: true,
      windows: [emptyWin],
      missing: ['paper', 'kettu'],
    })
    const controllerMissing = new AppIconController(allMissing.deps)
    expect(() => controllerMissing.apply('paper')).not.toThrow()
    expect(emptyWin.setIconSpy).not.toHaveBeenCalled()
    expect(emptyWin.setAppDetailsSpy).not.toHaveBeenCalled()
    expect(allMissing.onWindowTaskbarChanged).not.toHaveBeenCalled()
  })
})

describe('AppIconController on Linux', () => {
  it('uses PNG icons on Linux, falls back to kettu if missing, and never touches Windows APIs', () => {
    const win = fakeWindow(false)
    const dead = fakeWindow(true)
    const { deps, warn, setDockIcon, syncShortcuts, onWindowTaskbarChanged } = makeDeps({
      platform: 'linux',
      isPackaged: true,
      windows: [win, dead],
      missing: ['paper'],
    })
    const controller = new AppIconController(deps)

    controller.apply('paper')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(setDockIcon).not.toHaveBeenCalled()
    expect(syncShortcuts).not.toHaveBeenCalled()
    expect(onWindowTaskbarChanged).not.toHaveBeenCalled()
    expect(win.setIconSpy).toHaveBeenCalledTimes(1)
    expect(dead.setIconSpy).not.toHaveBeenCalled()
    expect(win.setAppDetailsSpy).not.toHaveBeenCalled()
    expect((win.setIconSpy.mock.calls[0]![0] as unknown as { label: string }).label).toBe(
      '/icons/kettu.png',
    )
  })
})
