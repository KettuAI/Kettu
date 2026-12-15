// Runtime app icon management: updates the macOS Dock icon, Linux window icons, and Windows
// window/taskbar icons (including AppUserModel relaunch metadata and existing Windows shortcuts)
// without modifying signed application bundles on disk.

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  app,
  nativeImage,
  shell,
  type AppDetailsOptions,
  type BrowserWindow,
  type NativeImage,
  type ShortcutDetails,
} from 'electron'
import { DEFAULT_SETTINGS, normalizeAppIcon, type AppIcon } from '@shared/settings'
import { createLogger } from './log'

const log = createLogger('app-icon')

// Must match appId in electron-builder.yml so Windows groups taskbar entries and notifications.
export const APP_USER_MODEL_ID = 'sh.kettu.app'

export interface AppIconPaths {
  isPackaged: boolean
  resourcesPath: string
  appPath: string
}

/** Directory containing the runtime app icon assets in both dev and packaged builds. */
export function appIconsDir(paths?: Partial<AppIconPaths>): string {
  const isPackaged = paths?.isPackaged ?? app.isPackaged
  return isPackaged
    ? join(paths?.resourcesPath ?? process.resourcesPath, 'app-icons')
    : join(paths?.appPath ?? app.getAppPath(), 'resources', 'app-icons')
}

/** File name for `icon` on `platform`: multi-size `.ico` on Windows, 512 px PNG elsewhere. */
export function appIconFileName(icon: AppIcon, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `${icon}.ico` : `${icon}.png`
}

/** Full path on disk for `icon` on `platform`. */
export function appIconPath(
  icon: AppIcon,
  platform: NodeJS.Platform,
  paths?: Partial<AppIconPaths>,
): string {
  return join(appIconsDir(paths), appIconFileName(icon, platform))
}

/** Normalizes a Windows path for case- and separator-insensitive comparison. */
export function normalizeWindowsPath(filePath: string): string {
  const normalized = filePath.trim().replaceAll('/', '\\')
  // Keep root drive slashes such as `C:\`, strip redundant trailing slashes elsewhere.
  return normalized.replace(/(?<!^.:)\\+$/, '').toLowerCase()
}

/** Whether two Windows file paths refer to the same location. */
export function sameWindowsPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  return normalizeWindowsPath(a) === normalizeWindowsPath(b)
}

/** Quotes an executable path for Windows `PKEY_AppUserModel_RelaunchCommand`. */
export function quoteWindowsCommand(execPath: string): string {
  const trimmed = execPath.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed
  return `"${trimmed}"`
}

/**
 * Window-level AppUserModelID for Windows taskbar buttons.
 *
 * When Kettu is pinned to the taskbar, every window keeps the pinned shortcut's AppUserModelID so
 * Explorer groups it into that pinned button instead of creating a duplicate taskbar icon. When not
 * pinned, alternate icons use a per-icon AppUserModelID so Windows Explorer does not override the
 * live or relaunched taskbar icon with a cached or read-only Start Menu shortcut icon.
 */
export function windowsWindowAppId(
  icon: AppIcon,
  baseAppId: string,
  pinnedAppId: string | null,
): string {
  if (pinnedAppId) return pinnedAppId
  return icon === DEFAULT_SETTINGS.appearance.appIcon ? baseAppId : `${baseAppId}.${icon}`
}

export interface WindowsShortcutDirs {
  appData: string | null
  desktop: string | null
  programData: string | null
  publicDir: string | null
}

export interface WindowsShortcutCandidate {
  path: string
  pinned: boolean
}

export interface WindowsShortcutSyncDeps {
  execPath: string
  appName: string
  baseAppId: string
  dirs: WindowsShortcutDirs
  fileExists: (filePath: string) => boolean
  listDir: (dirPath: string) => readonly string[]
  readShortcutLink: (shortcutPath: string) => ShortcutDetails
  writeShortcutLink: (
    shortcutPath: string,
    operation: 'update',
    options: ShortcutDetails,
  ) => boolean
  warn: (message: string) => void
}

export interface WindowsShortcutSyncResult {
  pinnedAppId: string | null
  updated: string[]
}

/** Collects existing Windows `.lnk` paths that may point to Kettu. */
export function windowsShortcutCandidates(
  dirs: WindowsShortcutDirs,
  appName: string,
  fileExists: (filePath: string) => boolean,
  listDir: (dirPath: string) => readonly string[],
): WindowsShortcutCandidate[] {
  const linkName = `${appName}.lnk`
  const seen = new Map<string, WindowsShortcutCandidate>()
  const add = (candidatePath: string, pinned: boolean): void => {
    const key = normalizeWindowsPath(candidatePath)
    const existing = seen.get(key)
    if (existing) {
      if (pinned) existing.pinned = true
      return
    }
    seen.set(key, { path: candidatePath, pinned })
  }

  if (dirs.appData) {
    const pinnedDir = join(
      dirs.appData,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
    )
    for (const entry of listDir(pinnedDir)) {
      if (entry.toLowerCase().endsWith('.lnk')) {
        add(join(pinnedDir, entry), true)
      }
    }

    const userStartMenu = join(dirs.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
    for (const candidate of [
      join(userStartMenu, linkName),
      join(userStartMenu, appName, linkName),
    ]) {
      if (fileExists(candidate)) add(candidate, false)
    }
  }

  if (dirs.desktop) {
    const candidate = join(dirs.desktop, linkName)
    if (fileExists(candidate)) add(candidate, false)
  }

  if (dirs.programData) {
    const commonStartMenu = join(dirs.programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
    for (const candidate of [
      join(commonStartMenu, linkName),
      join(commonStartMenu, appName, linkName),
    ]) {
      if (fileExists(candidate)) add(candidate, false)
    }
  }

  if (dirs.publicDir) {
    const candidate = join(dirs.publicDir, 'Desktop', linkName)
    if (fileExists(candidate)) add(candidate, false)
  }

  return [...seen.values()]
}

/**
 * Updates existing Windows shortcuts targeting this Kettu executable so Start Menu, Desktop, and
 * pinned taskbar shortcuts reflect the chosen `.ico` without modifying their AppUserModelID.
 */
export function syncWindowsShortcuts(
  icon: AppIcon,
  icoPath: string | null,
  deps: WindowsShortcutSyncDeps,
): WindowsShortcutSyncResult {
  const isDefault = icon === DEFAULT_SETTINGS.appearance.appIcon
  const desiredIcon = isDefault ? deps.execPath : icoPath
  const candidates = windowsShortcutCandidates(
    deps.dirs,
    deps.appName,
    deps.fileExists,
    deps.listDir,
  )

  let pinnedAppId: string | null = null
  const updated: string[] = []

  for (const candidate of candidates) {
    let details: ShortcutDetails
    try {
      details = deps.readShortcutLink(candidate.path)
    } catch {
      continue
    }

    if (!sameWindowsPath(details.target, deps.execPath)) continue

    if (candidate.pinned && !pinnedAppId) {
      pinnedAppId = details.appUserModelId?.trim() || deps.baseAppId
    }

    if (!desiredIcon) continue

    const currentIndex = details.iconIndex ?? 0
    const alreadyMatches = isDefault
      ? (!details.icon || sameWindowsPath(details.icon, deps.execPath)) && currentIndex === 0
      : sameWindowsPath(details.icon, desiredIcon) && currentIndex === 0
    if (alreadyMatches) continue

    try {
      const ok = deps.writeShortcutLink(candidate.path, 'update', {
        target: details.target,
        icon: desiredIcon,
        iconIndex: 0,
      })
      if (ok) updated.push(candidate.path)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not update Windows shortcut icon at ${candidate.path}: ${message}`)
    }
  }

  return { pinnedAppId, updated }
}

export type WindowIconTarget = Pick<BrowserWindow, 'isDestroyed'> &
  Partial<Pick<BrowserWindow, 'setIcon' | 'setAppDetails'>>

export interface AppIconDeps {
  platform: NodeJS.Platform
  isPackaged: boolean
  resolvePath: (icon: AppIcon, platform: NodeJS.Platform) => string
  resolveFallbackPath?: (icon: AppIcon) => string
  fileExists?: (filePath: string) => boolean
  loadImage: (filePath: string) => NativeImage
  createEmptyImage: () => NativeImage
  setDockIcon: (image: NativeImage) => void
  getWindows: () => readonly WindowIconTarget[]
  appUserModelId?: string
  initialPinnedAppId?: string | null
  onPinnedAppIdChanged?: (pinnedAppId: string | null) => void
  appName?: string
  execPath?: string
  syncWindowsShortcuts?: (icon: AppIcon, icoPath: string | null) => WindowsShortcutSyncResult
  onWindowTaskbarChanged?: (window: WindowIconTarget) => void
  warn: (message: string) => void
}

interface LoadedAppIcon {
  icon: AppIcon
  image: NativeImage
}

/**
 * Applies the selected app icon to the macOS Dock or to every live Windows/Linux app window, keeps
 * Windows taskbar AppDetails and shortcuts in sync, and supplies the matching initial icon when
 * creating new windows.
 */
export class AppIconController {
  private selected: AppIcon = DEFAULT_SETTINGS.appearance.appIcon
  private themeIconPath: string | null = null
  private themeIconCache: { path: string; image: NativeImage } | null = null
  private appliedState: { icon: AppIcon; themeIconPath: string | null } | null = null
  private lastSyncedShortcut: { icon: AppIcon; icoPath: string | null } | null = null
  private dockCustomized = false
  private pinnedAppId: string | null
  private readonly cache = new Map<string, NativeImage>()
  private readonly loadedPaths = new Map<string, string>()

  constructor(private readonly deps: AppIconDeps) {
    const cached = deps.initialPinnedAppId?.trim()
    this.pinnedAppId = cached ? cached : null
  }

  current(): AppIcon {
    return this.selected
  }

  /** Applies an opt-in theme-supplied app icon file path, or null to restore the built-in icon. */
  setThemeIcon(filePath: string | null): void {
    if (filePath === this.themeIconPath) return
    this.themeIconPath = filePath
    this.themeIconCache = null
    this.apply(this.selected)
  }

  /** Icon image for a newly constructed BrowserWindow on Windows and Linux; null on macOS. */
  windowIcon(icon: AppIcon = this.selected): NativeImage | null {
    if (this.deps.platform === 'darwin') return null
    const themeImg = this.loadThemeIcon()
    if (themeImg) return themeImg
    return this.loadWithFallback(icon)?.image ?? null
  }

  /**
   * Applies runtime window icon metadata to a newly created window before it is shown.
   * On Windows this writes the window's AppUserModel relaunch icon and ID so the taskbar uses the
   * chosen icon from first paint (and after restart).
   */
  applyToWindow(window: WindowIconTarget, icon: AppIcon = this.selected): void {
    if (this.deps.platform !== 'win32' || window.isDestroyed()) return
    const loaded = this.loadWithFallback(icon)
    const effectiveIcon = loaded?.icon ?? icon
    const icoPath = this.resolveWindowsIcoPath(effectiveIcon)
    this.applyWindowsAppDetails(window, effectiveIcon, icoPath)
  }

  /** Updates the Dock icon on macOS, or every open app window's icon on Windows and Linux. */
  apply(raw: AppIcon | string, options?: { deferShortcutSync?: boolean }): void {
    const icon = normalizeAppIcon(raw) ?? DEFAULT_SETTINGS.appearance.appIcon
    this.selected = icon
    const deferShortcutSync = options?.deferShortcutSync === true
    const shortcutSyncPending =
      !deferShortcutSync &&
      this.deps.platform === 'win32' &&
      this.deps.isPackaged &&
      Boolean(this.deps.syncWindowsShortcuts) &&
      this.lastSyncedShortcut === null
    if (
      this.appliedState !== null &&
      this.appliedState.icon === icon &&
      this.appliedState.themeIconPath === this.themeIconPath &&
      !shortcutSyncPending
    ) {
      return
    }
    this.appliedState = { icon, themeIconPath: this.themeIconPath }
    const themeImage = this.loadThemeIcon()

    if (this.deps.platform === 'darwin') {
      if (themeImage) {
        this.deps.setDockIcon(themeImage)
        this.dockCustomized = true
        return
      }
      if (icon === 'kettu' && this.deps.isPackaged) {
        // Leave the signed bundle icon untouched at startup; clear any prior override when
        // returning to default so macOS restores the bundle's native icon (including Liquid Glass).
        if (this.dockCustomized) {
          this.deps.setDockIcon(this.deps.createEmptyImage())
          this.dockCustomized = false
        }
        return
      }
      const loaded = this.loadWithFallback(icon)
      if (!loaded) return
      this.deps.setDockIcon(loaded.image)
      this.dockCustomized = loaded.icon !== 'kettu' || !this.deps.isPackaged
      return
    }

    const loaded = themeImage ? { icon, image: themeImage } : this.loadWithFallback(icon)
    const effectiveIcon = loaded?.icon ?? icon
    const icoPath =
      this.deps.platform === 'win32' ? this.resolveWindowsIcoPath(effectiveIcon) : null

    if (
      !deferShortcutSync &&
      this.deps.platform === 'win32' &&
      this.deps.isPackaged &&
      this.deps.syncWindowsShortcuts
    ) {
      this.syncWindowsShortcutsIfNeeded(effectiveIcon, icoPath)
    }

    for (const window of this.deps.getWindows()) {
      if (window.isDestroyed()) continue
      let updated = false
      if (loaded && typeof window.setIcon === 'function') {
        try {
          window.setIcon(loaded.image)
          updated = true
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          this.deps.warn(`Could not set window icon: ${message}`)
        }
      }
      if (this.deps.platform === 'win32') {
        if (this.applyWindowsAppDetails(window, effectiveIcon, icoPath)) updated = true
        if (updated) this.deps.onWindowTaskbarChanged?.(window)
      }
    }
  }

  /** Runs deferred Windows shortcut sync after first paint, refreshing AppDetails if pinned id changed. */
  syncShortcuts(): void {
    if (
      this.deps.platform !== 'win32' ||
      !this.deps.isPackaged ||
      !this.deps.syncWindowsShortcuts
    ) {
      return
    }
    const loaded = this.loadThemeIcon()
      ? { icon: this.selected }
      : this.loadWithFallback(this.selected)
    const effectiveIcon = loaded?.icon ?? this.selected
    const icoPath = this.resolveWindowsIcoPath(effectiveIcon)
    const prevPinnedAppId = this.pinnedAppId
    if (!this.syncWindowsShortcutsIfNeeded(effectiveIcon, icoPath)) return
    if (this.pinnedAppId === prevPinnedAppId) return
    for (const window of this.deps.getWindows()) {
      if (window.isDestroyed()) continue
      if (this.applyWindowsAppDetails(window, effectiveIcon, icoPath)) {
        this.deps.onWindowTaskbarChanged?.(window)
      }
    }
  }

  private syncWindowsShortcutsIfNeeded(effectiveIcon: AppIcon, icoPath: string | null): boolean {
    if (!this.deps.syncWindowsShortcuts) return false
    if (
      this.lastSyncedShortcut !== null &&
      this.lastSyncedShortcut.icon === effectiveIcon &&
      this.lastSyncedShortcut.icoPath === icoPath
    ) {
      return false
    }
    const prevPinnedAppId = this.pinnedAppId
    const result = this.deps.syncWindowsShortcuts(effectiveIcon, icoPath)
    this.lastSyncedShortcut = { icon: effectiveIcon, icoPath }
    this.pinnedAppId = result.pinnedAppId
    if (result.pinnedAppId !== prevPinnedAppId) {
      this.deps.onPinnedAppIdChanged?.(result.pinnedAppId)
    }
    return true
  }

  private applyWindowsAppDetails(
    window: WindowIconTarget,
    effectiveIcon: AppIcon,
    icoPath: string | null,
  ): boolean {
    if (window.isDestroyed() || typeof window.setAppDetails !== 'function' || !icoPath) {
      return false
    }
    const baseAppId = this.deps.appUserModelId ?? APP_USER_MODEL_ID
    const appId = windowsWindowAppId(effectiveIcon, baseAppId, this.pinnedAppId)
    const relaunchDetails: AppDetailsOptions = {
      appIconPath: icoPath,
      appIconIndex: 0,
      ...(this.deps.isPackaged && this.deps.execPath && this.deps.appName
        ? {
            relaunchCommand: quoteWindowsCommand(this.deps.execPath),
            relaunchDisplayName: this.deps.appName,
          }
        : {}),
    }

    try {
      // Write relaunch properties before PKEY_AppUserModel_ID so Explorer reads the new icon when
      // re-evaluating the window's taskbar group on the second call.
      window.setAppDetails(relaunchDetails)
      window.setAppDetails({ appId, ...relaunchDetails })
      return true
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      this.deps.warn(`Could not update Windows taskbar app details: ${message}`)
      return false
    }
  }

  private resolveWindowsIcoPath(icon: AppIcon): string | null {
    const filePath = this.deps.resolvePath(icon, 'win32')
    if (this.deps.fileExists) {
      return this.deps.fileExists(filePath) ? filePath : null
    }
    return this.loadedPaths.get(`win32:${icon}`) === filePath ? filePath : null
  }

  private load(icon: AppIcon): NativeImage | null {
    const key = `${this.deps.platform}:${icon}`
    const cached = this.cache.get(key)
    if (cached) return cached

    const filePath = this.deps.resolvePath(icon, this.deps.platform)
    const image = this.deps.loadImage(filePath)
    if (!image.isEmpty()) {
      this.cache.set(key, image)
      this.loadedPaths.set(key, filePath)
      return image
    }

    this.deps.warn(`App icon image is missing or empty: ${filePath}`)

    if (this.deps.platform === 'win32' && this.deps.resolveFallbackPath) {
      const fallbackPath = this.deps.resolveFallbackPath(icon)
      if (fallbackPath !== filePath) {
        const fallbackImage = this.deps.loadImage(fallbackPath)
        if (!fallbackImage.isEmpty()) {
          this.cache.set(key, fallbackImage)
          this.loadedPaths.set(key, fallbackPath)
          return fallbackImage
        }
        this.deps.warn(`Fallback app icon image is missing or empty: ${fallbackPath}`)
      }
    }

    return null
  }

  private loadThemeIcon(): NativeImage | null {
    if (!this.themeIconPath) return null
    if (this.themeIconCache && this.themeIconCache.path === this.themeIconPath) {
      return this.themeIconCache.image
    }
    const image = this.deps.loadImage(this.themeIconPath)
    if (!image.isEmpty()) {
      this.themeIconCache = { path: this.themeIconPath, image }
      return image
    }
    this.deps.warn(`Theme app icon image is unreadable or unsupported: ${this.themeIconPath}`)
    return null
  }

  private loadWithFallback(icon: AppIcon): LoadedAppIcon | null {
    const image = this.load(icon)
    if (image) return { icon, image }
    if (icon === 'kettu') return null
    const fallback = this.load('kettu')
    return fallback ? { icon: 'kettu', image: fallback } : null
  }
}

function safeAppPath(name: 'appData' | 'desktop'): string | null {
  try {
    return app.getPath(name)
  } catch {
    return null
  }
}

function safeListDir(dirPath: string): readonly string[] {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}

function defaultWindowsShortcutDirs(): WindowsShortcutDirs {
  return {
    appData: safeAppPath('appData') ?? process.env['APPDATA'] ?? null,
    desktop: safeAppPath('desktop'),
    programData: process.env['ProgramData'] ?? process.env['ALLUSERSPROFILE'] ?? null,
    publicDir: process.env['PUBLIC'] ?? null,
  }
}

let controller: AppIconController | null = null

export interface InitAppIconOptions<T extends WindowIconTarget = WindowIconTarget> {
  appUserModelId?: string
  initialPinnedAppId?: string | null
  onPinnedAppIdChanged?: (pinnedAppId: string | null) => void
  onWindowTaskbarChanged?: (window: T) => void
}

export function initAppIcon<T extends WindowIconTarget>(
  getWindows: () => readonly T[],
  options?: InitAppIconOptions<T>,
): AppIconController {
  const baseAppId = options?.appUserModelId ?? APP_USER_MODEL_ID
  const onWindowTaskbarChanged = options?.onWindowTaskbarChanged
  controller = new AppIconController({
    platform: process.platform,
    isPackaged: app.isPackaged,
    resolvePath: (icon, platform) => appIconPath(icon, platform),
    resolveFallbackPath: (icon) => appIconPath(icon, 'linux'),
    fileExists: (filePath) => existsSync(filePath),
    loadImage: (filePath) => nativeImage.createFromPath(filePath),
    createEmptyImage: () => nativeImage.createEmpty(),
    setDockIcon: (image) => app.dock?.setIcon(image),
    getWindows,
    appUserModelId: baseAppId,
    initialPinnedAppId: options?.initialPinnedAppId,
    onPinnedAppIdChanged: options?.onPinnedAppIdChanged,
    appName: app.name,
    execPath: process.execPath,
    syncWindowsShortcuts: (icon, icoPath) =>
      syncWindowsShortcuts(icon, icoPath, {
        execPath: process.execPath,
        appName: app.name,
        baseAppId,
        dirs: defaultWindowsShortcutDirs(),
        fileExists: (filePath) => existsSync(filePath),
        listDir: safeListDir,
        readShortcutLink: (shortcutPath) => shell.readShortcutLink(shortcutPath),
        writeShortcutLink: (shortcutPath, operation, details) =>
          shell.writeShortcutLink(shortcutPath, operation, details),
        warn: (message) => log.warn(message),
      }),
    onWindowTaskbarChanged: onWindowTaskbarChanged
      ? (window) => onWindowTaskbarChanged(window as T)
      : undefined,
    warn: (message) => log.warn(message),
  })
  return controller
}

export function applyAppIcon(icon: AppIcon, options?: { deferShortcutSync?: boolean }): void {
  controller?.apply(icon, options)
}

export function syncAppIconShortcuts(): void {
  controller?.syncShortcuts()
}

export function applyThemeAppIcon(filePath: string | null): void {
  controller?.setThemeIcon(filePath)
}

export function currentWindowIcon(): NativeImage | null {
  return controller?.windowIcon() ?? null
}

export function applyWindowAppIcon(window: WindowIconTarget): void {
  controller?.applyToWindow(window)
}
