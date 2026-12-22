// Runtime app icon management: updates the macOS Dock icon (and optional opt-in macOS .app bundle
// icon), Linux window icons and user .desktop launchers, and Windows window/taskbar icons
// (including AppUserModel relaunch metadata and existing Windows shortcuts).

import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import {
  app,
  nativeImage,
  shell,
  systemPreferences,
  type AppDetailsOptions,
  type BrowserWindow,
  type NativeImage,
  type ShortcutDetails,
} from 'electron'
import type { AppIconBundleStatus } from '@shared/ipc'
import { DEFAULT_SETTINGS, normalizeAppIcon, type AppIcon } from '@shared/settings'
import { createLinuxDesktopIconSync, type LinuxDesktopIconSyncRequest } from './linux-desktop-icon'
import { createLogger } from './log'
import {
  createMacBundleIconSync,
  MAC_BUNDLE_ICON_STAMP_FILE,
  type MacBundleIconSyncRequest,
} from './mac-bundle-icon'
import {
  createWindowsThemeIconStore,
  isWindowsThemeIcon,
  WINDOWS_THEME_ICON_DIR,
  type WindowsThemeIcon,
} from './windows-theme-icon'

const log = createLogger('app-icon')

// Must match appId in electron-builder.yml so Windows groups taskbar entries and notifications.
export const APP_USER_MODEL_ID = 'sh.kettu.app'

// State file and distributed notification shared with Contents/PlugIns/KettuDockTile.docktileplugin.
export const MAC_DOCK_ICON_FILE = 'dock-icon.json'
export const MAC_DOCK_ICON_CHANGED_NOTIFICATION = 'sh.kettu.app.dock-icon-changed'

export interface MacDockIconState {
  icon: AppIcon
  themeIconPath: string | null
}

/** Serializes the persisted macOS Dock tile state read by KettuDockTile.docktileplugin. */
export function serializeMacDockIconState(state: MacDockIconState): string {
  return state.themeIconPath
    ? `${JSON.stringify({ icon: state.icon, themeIconPath: state.themeIconPath })}\n`
    : `${JSON.stringify({ icon: state.icon })}\n`
}

interface MacDockIconSyncHandle {
  sync: (state: MacDockIconState) => void
  flush: () => Promise<void>
}

function createMacDockIconSync(
  filePath: string,
  notify: () => void,
  warn: (message: string) => void,
): MacDockIconSyncHandle {
  let pending: MacDockIconState | null = null
  let inFlight: Promise<void> | null = null
  let writeSeq = 0

  const writeOne = async (state: MacDockIconState): Promise<void> => {
    const payload = serializeMacDockIconState(state)
    let existing: string | null = null
    try {
      existing = await readFile(filePath, 'utf8')
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        const message = error instanceof Error ? error.message : String(error)
        warn(`Could not read macOS Dock icon state at ${filePath}: ${message}`)
      }
    }

    const isDefault =
      state.icon === DEFAULT_SETTINGS.appearance.appIcon && state.themeIconPath === null
    if (existing === null && isDefault) return
    if (existing === payload) return

    const dir = dirname(filePath)
    const tempPath = join(dir, `.${MAC_DOCK_ICON_FILE}.tmp.${process.pid}.${++writeSeq}`)
    try {
      await mkdir(dir, { recursive: true })
      await writeFile(tempPath, payload, 'utf8')
      await rename(tempPath, filePath)
      notify()
    } catch (error: unknown) {
      await unlink(tempPath).catch(() => {})
      const message = error instanceof Error ? error.message : String(error)
      warn(`Could not persist macOS Dock icon state to ${filePath}: ${message}`)
    }
  }

  const drain = async (): Promise<void> => {
    while (pending !== null) {
      const next = pending
      pending = null
      await writeOne(next)
    }
  }

  return {
    sync: (state) => {
      pending = state
      if (inFlight !== null) return
      inFlight = drain().finally(() => {
        inFlight = null
      })
    },
    flush: async () => {
      while (inFlight !== null) {
        await inFlight
      }
    },
  }
}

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
  icon: string,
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
  /** Icon files Kettu's shortcuts still point to, such as one that could not be rewritten. */
  iconsInUse: string[]
}

/**
 * Whether Kettu may change a shortcut's icon. One with arguments or with an icon from elsewhere was
 * made or changed by the user.
 */
function isOwnWindowsShortcut(details: ShortcutDetails, execPath: string): boolean {
  if (details.args?.trim()) return false
  if (!details.icon?.trim()) return true
  const icon = normalizeWindowsPath(details.icon)
  return (
    win32.basename(icon) === win32.basename(normalizeWindowsPath(execPath)) ||
    /\\resources\\app-icons\\[^\\]+\.ico$/.test(icon) ||
    isWindowsThemeIcon(icon)
  )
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
  icon: string,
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
  const iconsInUse: string[] = []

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

    if (!desiredIcon || !isOwnWindowsShortcut(details, deps.execPath)) {
      if (details.icon) iconsInUse.push(details.icon)
      continue
    }

    const currentIndex = details.iconIndex ?? 0
    const alreadyMatches = isDefault
      ? (!details.icon || sameWindowsPath(details.icon, deps.execPath)) && currentIndex === 0
      : sameWindowsPath(details.icon, desiredIcon) && currentIndex === 0
    if (alreadyMatches) continue

    let written = false
    try {
      written = deps.writeShortcutLink(candidate.path, 'update', {
        target: details.target,
        icon: desiredIcon,
        iconIndex: 0,
      })
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not update Windows shortcut icon at ${candidate.path}: ${message}`)
    }
    if (written) updated.push(candidate.path)
    else if (details.icon) iconsInUse.push(details.icon)
  }

  return { pinnedAppId, updated, iconsInUse }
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
  syncWindowsShortcuts?: (icon: string, icoPath: string | null) => WindowsShortcutSyncResult
  prepareWindowsThemeIcon?: (sourcePath: string) => Promise<WindowsThemeIcon | null>
  pruneWindowsThemeIcons?: (keep: readonly string[]) => Promise<void>
  flushWindowsThemeIcons?: () => Promise<void>
  syncMacDockPlugin?: (state: MacDockIconState) => void
  flushMacDockPlugin?: () => Promise<void>
  initialMacSyncAppBundleIcon?: boolean
  syncMacBundleIcon?: (request: MacBundleIconSyncRequest) => void
  flushMacBundleIcon?: () => Promise<void>
  macBundleIconStatus?: () => AppIconBundleStatus
  syncLinuxDesktopIcon?: (request: LinuxDesktopIconSyncRequest) => void
  flushLinuxDesktopIcon?: () => Promise<void>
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
  private requestedThemeIconPath: string | null = null
  private windowsThemeIcon: WindowsThemeIcon | null = null
  private windowsThemeIconPending = false
  private lastSyncedShortcut: {
    icon: string
    icoPath: string | null
    iconsInUse: readonly string[]
  } | null = null
  private lastSyncedMacDock: MacDockIconState | null = null
  private macBundleIconEnabled: boolean
  private macBundleWasEverEnabled: boolean
  private lastSyncedMacBundle: { enabled: boolean; imagePath: string | null } | null = null
  private lastSyncedLinuxDesktop: {
    icon: AppIcon
    sourcePath: string | null
    isThemeIcon: boolean
  } | null = null
  private dockCustomized = false
  private pinnedAppId: string | null
  private readonly cache = new Map<string, NativeImage>()
  private readonly loadedPaths = new Map<string, string>()

  constructor(private readonly deps: AppIconDeps) {
    const cached = deps.initialPinnedAppId?.trim()
    this.pinnedAppId = cached ? cached : null
    this.macBundleIconEnabled = deps.initialMacSyncAppBundleIcon === true
    this.macBundleWasEverEnabled = this.macBundleIconEnabled
  }

  current(): AppIcon {
    return this.selected
  }

  /** Applies an opt-in theme-supplied app icon file path, or null to restore the built-in icon. */
  setThemeIcon(filePath: string | null): void {
    if (filePath === this.requestedThemeIconPath) return
    this.requestedThemeIconPath = filePath
    const prepare = this.deps.prepareWindowsThemeIcon
    if (this.deps.platform !== 'win32' || !prepare) {
      this.useThemeIcon(filePath)
      return
    }
    if (filePath === null) {
      this.useWindowsThemeIcon(null, null)
      return
    }
    // The current icon stays until the `.ico` is ready, so windows, taskbar and shortcuts change
    // together; without one they all show the built-in icon.
    this.windowsThemeIconPending = true
    void prepare(filePath).then((icon) => {
      if (this.requestedThemeIconPath !== filePath) return
      this.useWindowsThemeIcon(icon ? filePath : null, icon)
    })
  }

  private useThemeIcon(filePath: string | null): void {
    this.themeIconPath = filePath
    this.themeIconCache = null
    this.apply(this.selected)
  }

  private useWindowsThemeIcon(filePath: string | null, icon: WindowsThemeIcon | null): void {
    this.windowsThemeIconPending = false
    this.windowsThemeIcon = icon
    this.useThemeIcon(filePath)
    this.pruneWindowsThemeIcons()
  }

  /** Removes the icons of earlier themes once no shortcut of Kettu's points to them. */
  private pruneWindowsThemeIcons(): void {
    if (this.windowsThemeIconPending || !this.deps.pruneWindowsThemeIcons) return
    if (this.deps.isPackaged && this.lastSyncedShortcut === null) return
    void this.deps.pruneWindowsThemeIcons([
      ...(this.windowsThemeIcon ? [this.windowsThemeIcon.path] : []),
      ...(this.lastSyncedShortcut?.iconsInUse ?? []),
    ])
  }

  /** The icon for the Windows taskbar and shortcuts: the theme's, or else the built-in one. */
  private windowsShellIcon(icon: AppIcon): { icon: string; icoPath: string | null } {
    if (this.windowsThemeIcon && this.loadThemeIcon()) {
      return { icon: this.windowsThemeIcon.id, icoPath: this.windowsThemeIcon.path }
    }
    const effectiveIcon = this.loadWithFallback(icon)?.icon ?? icon
    return { icon: effectiveIcon, icoPath: this.resolveWindowsIcoPath(effectiveIcon) }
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
    const shellIcon = this.windowsShellIcon(icon)
    this.applyWindowsAppDetails(window, shellIcon.icon, shellIcon.icoPath)
  }

  /** Updates the Dock icon on macOS, or every open app window's icon on Windows and Linux. */
  apply(
    raw: AppIcon | string,
    options?: { deferShortcutSync?: boolean; macSyncAppBundleIcon?: boolean },
  ): void {
    const icon = normalizeAppIcon(raw) ?? DEFAULT_SETTINGS.appearance.appIcon
    this.selected = icon
    const deferShortcutSync = options?.deferShortcutSync === true
    const prevBundleEnabled = this.macBundleIconEnabled
    if (options?.macSyncAppBundleIcon !== undefined) {
      this.macBundleIconEnabled = options.macSyncAppBundleIcon
      if (this.macBundleIconEnabled) this.macBundleWasEverEnabled = true
    }
    const bundleEnabledChanged = this.macBundleIconEnabled !== prevBundleEnabled
    const shortcutSyncPending =
      !deferShortcutSync &&
      this.deps.platform === 'win32' &&
      this.deps.isPackaged &&
      Boolean(this.deps.syncWindowsShortcuts) &&
      this.lastSyncedShortcut === null
    const macBundleSyncPending =
      !deferShortcutSync &&
      this.deps.platform === 'darwin' &&
      this.deps.isPackaged &&
      Boolean(this.deps.syncMacBundleIcon) &&
      this.macBundleIconEnabled &&
      this.lastSyncedMacBundle === null
    const linuxDesktopSyncPending =
      !deferShortcutSync &&
      this.deps.platform === 'linux' &&
      this.deps.isPackaged &&
      Boolean(this.deps.syncLinuxDesktopIcon) &&
      this.lastSyncedLinuxDesktop === null
    if (
      this.appliedState !== null &&
      this.appliedState.icon === icon &&
      this.appliedState.themeIconPath === this.themeIconPath &&
      !shortcutSyncPending &&
      !bundleEnabledChanged &&
      !macBundleSyncPending &&
      !linuxDesktopSyncPending
    ) {
      return
    }
    this.appliedState = { icon, themeIconPath: this.themeIconPath }
    const themeImage = this.loadThemeIcon()

    if (this.deps.platform === 'darwin') {
      if (themeImage) {
        this.deps.setDockIcon(themeImage)
        this.dockCustomized = true
        this.syncMacDockPluginIfNeeded({ icon, themeIconPath: this.themeIconPath })
        this.syncMacBundleIconIfNeeded(this.themeIconPath, deferShortcutSync)
        return
      }
      if (icon === 'kettu' && this.deps.isPackaged) {
        // Leave the signed bundle icon untouched at startup; clear any prior override when
        // returning to default so macOS restores the bundle's native icon (including Liquid Glass).
        if (this.dockCustomized) {
          this.deps.setDockIcon(this.deps.createEmptyImage())
          this.dockCustomized = false
        }
        this.syncMacDockPluginIfNeeded({ icon: 'kettu', themeIconPath: null })
        this.syncMacBundleIconIfNeeded(null, deferShortcutSync)
        return
      }
      const loaded = this.loadWithFallback(icon)
      if (!loaded) return
      this.deps.setDockIcon(loaded.image)
      this.dockCustomized = loaded.icon !== 'kettu' || !this.deps.isPackaged
      this.syncMacDockPluginIfNeeded({ icon: loaded.icon, themeIconPath: null })
      const bundleImagePath =
        loaded.icon === 'kettu' ? null : this.deps.resolvePath(loaded.icon, 'darwin')
      this.syncMacBundleIconIfNeeded(bundleImagePath, deferShortcutSync)
      return
    }

    const loaded = themeImage ? { icon, image: themeImage } : this.loadWithFallback(icon)
    const effectiveIcon = loaded?.icon ?? icon
    const shellIcon = this.deps.platform === 'win32' ? this.windowsShellIcon(icon) : null

    if (!deferShortcutSync && shellIcon && this.deps.isPackaged && this.deps.syncWindowsShortcuts) {
      this.syncWindowsShortcutsIfNeeded(shellIcon.icon, shellIcon.icoPath)
    }

    if (
      !deferShortcutSync &&
      this.deps.platform === 'linux' &&
      this.deps.isPackaged &&
      this.deps.syncLinuxDesktopIcon
    ) {
      this.syncLinuxDesktopIconIfNeeded(
        this.buildLinuxDesktopSyncRequest(effectiveIcon, themeImage !== null),
      )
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
      if (shellIcon) {
        if (this.applyWindowsAppDetails(window, shellIcon.icon, shellIcon.icoPath)) updated = true
        if (updated) this.deps.onWindowTaskbarChanged?.(window)
      }
    }
  }

  /**
   * Runs deferred Windows shortcut sync or opt-in macOS `.app` bundle icon sync after first paint.
   */
  syncShortcuts(): void {
    if (this.deps.platform === 'darwin') {
      if (
        !this.deps.isPackaged ||
        !this.deps.syncMacBundleIcon ||
        !this.macBundleIconEnabled ||
        this.lastSyncedMacBundle !== null
      ) {
        return
      }
      const themeImg = this.loadThemeIcon()
      let bundleImagePath: string | null
      if (themeImg && this.themeIconPath) {
        bundleImagePath = this.themeIconPath
      } else {
        const loaded = this.selected === 'kettu' ? null : this.loadWithFallback(this.selected)
        const effectiveIcon = loaded?.icon ?? this.selected
        bundleImagePath =
          effectiveIcon === 'kettu' ? null : this.deps.resolvePath(effectiveIcon, 'darwin')
      }
      this.lastSyncedMacBundle = { enabled: true, imagePath: bundleImagePath }
      this.deps.syncMacBundleIcon({
        enabled: true,
        imagePath: bundleImagePath,
        startupCheck: true,
      })
      return
    }
    if (this.deps.platform === 'linux') {
      if (
        !this.deps.isPackaged ||
        !this.deps.syncLinuxDesktopIcon ||
        this.lastSyncedLinuxDesktop !== null
      ) {
        return
      }
      const themeImg = this.loadThemeIcon()
      const loaded = themeImg ? { icon: this.selected } : this.loadWithFallback(this.selected)
      const effectiveIcon = loaded?.icon ?? this.selected
      this.syncLinuxDesktopIconIfNeeded(
        this.buildLinuxDesktopSyncRequest(effectiveIcon, themeImg !== null),
      )
      return
    }
    if (
      this.deps.platform !== 'win32' ||
      !this.deps.isPackaged ||
      !this.deps.syncWindowsShortcuts
    ) {
      return
    }
    // The theme's icon syncs them itself once it is ready.
    if (this.windowsThemeIconPending) return
    const shellIcon = this.windowsShellIcon(this.selected)
    const prevPinnedAppId = this.pinnedAppId
    this.syncWindowsShortcutsIfNeeded(shellIcon.icon, shellIcon.icoPath)
    this.pruneWindowsThemeIcons()
    if (this.pinnedAppId === prevPinnedAppId) return
    for (const window of this.deps.getWindows()) {
      if (window.isDestroyed()) continue
      if (this.applyWindowsAppDetails(window, shellIcon.icon, shellIcon.icoPath)) {
        this.deps.onWindowTaskbarChanged?.(window)
      }
    }
  }

  /** Latest status of the opt-in macOS `.app` bundle icon sync. */
  bundleIconStatus(): AppIconBundleStatus {
    if (this.deps.platform !== 'darwin') return 'unsupported'
    if (!this.deps.isPackaged) return 'not-packaged'
    return this.deps.macBundleIconStatus?.() ?? 'idle'
  }

  /** Waits for any in-flight macOS, Linux or Windows icon write to finish before quitting. */
  flush(): Promise<void> {
    return Promise.all([
      this.deps.flushMacDockPlugin?.() ?? Promise.resolve(),
      this.deps.flushMacBundleIcon?.() ?? Promise.resolve(),
      this.deps.flushLinuxDesktopIcon?.() ?? Promise.resolve(),
      this.deps.flushWindowsThemeIcons?.() ?? Promise.resolve(),
    ]).then(() => undefined)
  }

  private buildLinuxDesktopSyncRequest(
    effectiveIcon: AppIcon,
    useThemeIcon: boolean,
  ): LinuxDesktopIconSyncRequest {
    const defaultSourcePath = this.deps.resolvePath(DEFAULT_SETTINGS.appearance.appIcon, 'linux')
    if (useThemeIcon && this.themeIconPath) {
      return {
        icon: effectiveIcon,
        sourcePath: this.themeIconPath,
        isThemeIcon: true,
        defaultSourcePath,
      }
    }
    return {
      icon: effectiveIcon,
      sourcePath: this.deps.resolvePath(effectiveIcon, 'linux'),
      isThemeIcon: false,
      defaultSourcePath,
    }
  }

  private syncLinuxDesktopIconIfNeeded(request: LinuxDesktopIconSyncRequest): void {
    if (!this.deps.isPackaged || !this.deps.syncLinuxDesktopIcon) return
    if (
      this.lastSyncedLinuxDesktop !== null &&
      this.lastSyncedLinuxDesktop.icon === request.icon &&
      this.lastSyncedLinuxDesktop.sourcePath === request.sourcePath &&
      this.lastSyncedLinuxDesktop.isThemeIcon === request.isThemeIcon
    ) {
      return
    }
    this.lastSyncedLinuxDesktop = {
      icon: request.icon,
      sourcePath: request.sourcePath,
      isThemeIcon: request.isThemeIcon,
    }
    this.deps.syncLinuxDesktopIcon(request)
  }

  private syncMacBundleIconIfNeeded(imagePath: string | null, defer: boolean): void {
    if (!this.deps.isPackaged || !this.deps.syncMacBundleIcon) return
    if (defer) return
    if (!this.macBundleIconEnabled && !this.macBundleWasEverEnabled) return
    const nextImagePath = this.macBundleIconEnabled ? imagePath : null
    if (
      this.lastSyncedMacBundle !== null &&
      this.lastSyncedMacBundle.enabled === this.macBundleIconEnabled &&
      this.lastSyncedMacBundle.imagePath === nextImagePath
    ) {
      return
    }
    this.lastSyncedMacBundle = {
      enabled: this.macBundleIconEnabled,
      imagePath: nextImagePath,
    }
    this.deps.syncMacBundleIcon({
      enabled: this.macBundleIconEnabled,
      imagePath: nextImagePath,
    })
  }

  private syncMacDockPluginIfNeeded(state: MacDockIconState): void {
    if (!this.deps.isPackaged || !this.deps.syncMacDockPlugin) return
    if (
      this.lastSyncedMacDock !== null &&
      this.lastSyncedMacDock.icon === state.icon &&
      this.lastSyncedMacDock.themeIconPath === state.themeIconPath
    ) {
      return
    }
    this.lastSyncedMacDock = state
    this.deps.syncMacDockPlugin(state)
  }

  private syncWindowsShortcutsIfNeeded(effectiveIcon: string, icoPath: string | null): void {
    if (!this.deps.syncWindowsShortcuts) return
    if (
      this.lastSyncedShortcut !== null &&
      this.lastSyncedShortcut.icon === effectiveIcon &&
      this.lastSyncedShortcut.icoPath === icoPath
    ) {
      return
    }
    const prevPinnedAppId = this.pinnedAppId
    const result = this.deps.syncWindowsShortcuts(effectiveIcon, icoPath)
    this.lastSyncedShortcut = { icon: effectiveIcon, icoPath, iconsInUse: result.iconsInUse }
    this.pinnedAppId = result.pinnedAppId
    if (result.pinnedAppId !== prevPinnedAppId) {
      this.deps.onPinnedAppIdChanged?.(result.pinnedAppId)
    }
  }

  private applyWindowsAppDetails(
    window: WindowIconTarget,
    effectiveIcon: string,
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

function safeAppPath(name: 'appData' | 'desktop' | 'home'): string | null {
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
  initialMacSyncAppBundleIcon?: boolean
  onPinnedAppIdChanged?: (pinnedAppId: string | null) => void
  onWindowTaskbarChanged?: (window: T) => void
}

export function initAppIcon<T extends WindowIconTarget>(
  getWindows: () => readonly T[],
  options?: InitAppIconOptions<T>,
): AppIconController {
  const baseAppId = options?.appUserModelId ?? APP_USER_MODEL_ID
  const onWindowTaskbarChanged = options?.onWindowTaskbarChanged
  const macDockSync =
    process.platform === 'darwin' && app.isPackaged
      ? createMacDockIconSync(
          join(app.getPath('userData'), MAC_DOCK_ICON_FILE),
          () => {
            try {
              systemPreferences.postNotification(MAC_DOCK_ICON_CHANGED_NOTIFICATION, {}, true)
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : String(error)
              log.warn(`Could not notify macOS Dock tile plug-in: ${message}`)
            }
          },
          (message) => log.warn(message),
        )
      : null
  const macBundleSync =
    process.platform === 'darwin'
      ? createMacBundleIconSync({
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          appVersion: app.getVersion(),
          stampPath: join(app.getPath('userData'), MAC_BUNDLE_ICON_STAMP_FILE),
          warn: (message) => log.warn(message),
        })
      : null
  const linuxDesktopSync =
    process.platform === 'linux'
      ? createLinuxDesktopIconSync({
          isPackaged: app.isPackaged,
          execPath: process.execPath,
          appImage: process.env['APPIMAGE'],
          env: process.env,
          home: safeAppPath('home') ?? process.env['HOME'] ?? '',
          convertToPng: (filePath) => {
            const image = nativeImage.createFromPath(filePath)
            return image.isEmpty() ? null : image.toPNG()
          },
          warn: (message) => log.warn(message),
        })
      : null
  const windowsThemeIcons =
    process.platform === 'win32'
      ? createWindowsThemeIconStore({
          dir: join(app.getPath('userData'), WINDOWS_THEME_ICON_DIR),
          warn: (message) => log.warn(message),
        })
      : null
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
    initialMacSyncAppBundleIcon: options?.initialMacSyncAppBundleIcon,
    onPinnedAppIdChanged: options?.onPinnedAppIdChanged,
    appName: app.name,
    execPath: process.execPath,
    syncMacDockPlugin: macDockSync ? (state) => macDockSync.sync(state) : undefined,
    flushMacDockPlugin: macDockSync ? () => macDockSync.flush() : undefined,
    syncMacBundleIcon: macBundleSync ? (request) => macBundleSync.sync(request) : undefined,
    flushMacBundleIcon: macBundleSync ? () => macBundleSync.flush() : undefined,
    macBundleIconStatus: macBundleSync ? () => macBundleSync.status() : undefined,
    syncLinuxDesktopIcon: linuxDesktopSync
      ? (request) => linuxDesktopSync.sync(request)
      : undefined,
    flushLinuxDesktopIcon: linuxDesktopSync ? () => linuxDesktopSync.flush() : undefined,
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
    prepareWindowsThemeIcon: windowsThemeIcons?.prepare,
    pruneWindowsThemeIcons: windowsThemeIcons?.prune,
    flushWindowsThemeIcons: windowsThemeIcons?.flush,
    onWindowTaskbarChanged: onWindowTaskbarChanged
      ? (window) => onWindowTaskbarChanged(window as T)
      : undefined,
    warn: (message) => log.warn(message),
  })
  return controller
}

export function applyAppIcon(
  icon: AppIcon,
  options?: { deferShortcutSync?: boolean; macSyncAppBundleIcon?: boolean },
): void {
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

export function getMacBundleIconStatus(): AppIconBundleStatus {
  if (process.platform !== 'darwin') return 'unsupported'
  return controller?.bundleIconStatus() ?? (app.isPackaged ? 'idle' : 'not-packaged')
}

export function flushAppIconSync(): Promise<void> {
  return controller?.flush() ?? Promise.resolve()
}
