// The tray icon: Kettu's glyph in the macOS menu bar, the Windows notification area and the Linux
// tray, from launch until it quits. It looks the same in every state, which the menu, the panel,
// notifications and the island tell instead; on macOS a left click opens the menu bar panel and a
// right click the short menu.

import { execFile } from 'node:child_process'
import { join, win32 } from 'node:path'
import {
  app,
  Menu,
  nativeImage,
  nativeTheme,
  systemPreferences,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron'
import type { BusyCounts } from '@shared/host-control'
import { relaySummary, type RemoteStatus } from '@shared/remote/status'
import {
  DEFAULT_SETTINGS,
  DEFAULT_TRAY_ICON_COLOR,
  normalizeAppIcon,
  normalizeTrayIconColor,
  resolveTrayIconStyle,
  type AppIcon,
  type TrayIconStyle,
} from '@shared/settings'
import {
  resolveShortcut,
  sanitizeToggleWindowShortcut,
  toElectronAccelerator,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { appIconPath } from './app-icon'
import { isDebugRun } from './debug-mode'
import { t } from './i18n'
import { createLogger } from './log'
import { buildAppIconTrayImage, buildTintedNativeImage } from './tray-image'
import {
  isWindowsAccentDark,
  linuxTrayIsWhite,
  parseColorScheme,
  parseWindowsAccentColorRgb,
  parseWindowsAccentDark,
  parseWindowsPersonalize,
  parseWindowsSystemDark,
  trayImageName,
  windowsTrayIsWhite,
  type WindowsPersonalizeValues,
} from './tray-logic'

export {
  isWindowsAccentDark,
  linuxTrayIsWhite,
  parseColorScheme,
  parseWindowsAccentColorRgb,
  parseWindowsAccentDark,
  parseWindowsPersonalize,
  parseWindowsSystemDark,
  trayImageName,
  windowsTrayIsWhite,
  type WindowsPersonalizeValues,
}

const log = createLogger('tray')

const THEME_QUERY_TIMEOUT_MS = 2000
const MAX_CACHED_IMAGES = 32
const WINDOWS_PERSONALIZE_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
const WINDOWS_DWM_KEY = 'HKCU\\Software\\Microsoft\\Windows\\DWM'
const WINDOWS_ACCENT_COLOR_VALUE = 'AccentColor'

export interface TrayAppearance {
  trayIconStyle: TrayIconStyle | null
  trayIconColor: string
  appIcon: AppIcon
}

/** The menu's first line: how many sessions run and how many of them need approval. */
export function stateLine(counts: BusyCounts): string {
  const parts: string[] = []
  if (counts.running > 0) parts.push(t('tray.running', { count: counts.running }))
  if (counts.waiting > 0) parts.push(t('tray.waiting', { count: counts.waiting }))
  return parts.length > 0 ? parts.join(' · ') : t('tray.noneRunning')
}

/** Remote access's line while it is on: whether it runs and how many devices are online. */
export function remoteLine(status: Pick<RemoteStatus, 'state' | 'online'>): string | null {
  switch (status.state) {
    case 'off':
      return null
    case 'starting':
      return t('tray.remoteStarting')
    case 'failed':
      return t('tray.remoteFailed')
    case 'on':
      return t('tray.remoteOn', { count: status.online.length })
  }
}

/** The relay's line under remote access's, or null while it is off or remote access is. */
export function relayLine(status: Pick<RemoteStatus, 'state' | 'relay'>): string | null {
  if (status.state !== 'on') return null
  switch (relaySummary(status.relay)) {
    case 'connected':
      return t('tray.relayConnected')
    case 'connecting':
      return t('tray.relayConnecting')
    case 'failed':
      return t('tray.relayFailed')
    case 'conflict':
      return t('tray.relayConflict')
    case 'signed_out':
      return t('tray.relaySignedOut')
    default:
      return null
  }
}

function callPortal(method: 'ReadOne' | 'Read', signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null)
  const args = [
    'call',
    '--session',
    '--dest',
    'org.freedesktop.portal.Desktop',
    '--object-path',
    '/org/freedesktop/portal/desktop',
    '--method',
    `org.freedesktop.portal.Settings.${method}`,
    'org.freedesktop.appearance',
    'color-scheme',
  ]
  return new Promise((resolve) => {
    try {
      execFile(
        'gdbus',
        args,
        { timeout: THEME_QUERY_TIMEOUT_MS, maxBuffer: 64 * 1024, signal },
        (error, stdout) => resolve(error ? null : String(stdout)),
      )
    } catch {
      resolve(null)
    }
  })
}

/**
 * Kettu's own theme sets `nativeTheme.themeSource`, so `shouldUseDarkColors` cannot tell the
 * desktop's scheme; the portal can. Portals before version 2 have only the deprecated Read.
 */
async function readColorScheme(signal?: AbortSignal): Promise<number | null> {
  const reply = (await callPortal('ReadOne', signal)) ?? (await callPortal('Read', signal))
  return reply === null ? null : parseColorScheme(reply)
}

export function queryWindowsRegistry(args: string[], signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null)
  const root = process.env['SystemRoot']
  const regExe = root ? win32.join(root, 'System32', 'reg.exe') : 'reg.exe'
  return new Promise((resolve) => {
    try {
      execFile(
        regExe,
        args,
        {
          timeout: THEME_QUERY_TIMEOUT_MS,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 64 * 1024,
          signal,
        },
        (error, stdout) => resolve(error ? null : String(stdout)),
      )
    } catch {
      resolve(null)
    }
  })
}

/**
 * Reads Windows' taskbar theme and accent color prevalence directly from the registry so the tray
 * matches dark, light and colored-accent taskbars accurately on startup and after theme changes.
 */
export async function readWindowsTaskbarHint(signal?: AbortSignal): Promise<{
  systemDark: boolean | null
  colorPrevalence: boolean | null
  accentDark: boolean | null
}> {
  const personalizeOut = await queryWindowsRegistry(['query', WINDOWS_PERSONALIZE_KEY], signal)
  const parsed = personalizeOut
    ? parseWindowsPersonalize(personalizeOut)
    : { systemDark: null, colorPrevalence: null }
  let accentDark: boolean | null = null
  if (parsed.colorPrevalence === true) {
    const dwmOut = await queryWindowsRegistry(
      ['query', WINDOWS_DWM_KEY, '/v', WINDOWS_ACCENT_COLOR_VALUE],
      signal,
    )
    accentDark = dwmOut ? parseWindowsAccentDark(dwmOut) : null
  }
  return { ...parsed, accentDark }
}

interface SystemThemeHint {
  linuxScheme?: number | null
  windowsDark?: boolean | null
  windowsColorPrevalence?: boolean | null
  windowsAccentDark?: boolean | null
}

/**
 * Windows follows the taskbar's mode (`ColorPrevalence` + `AccentColor`, then `SystemUsesLightTheme`),
 * Linux reads the XDG desktop portal scheme, and macOS falls back to `nativeTheme.shouldUseDarkColors`
 * for adaptive app-icon edge outlines.
 */
function whiteGlyph(platform: NodeJS.Platform, hint: SystemThemeHint = {}): boolean {
  if (platform === 'win32') {
    return windowsTrayIsWhite(
      hint.windowsDark ?? null,
      nativeTheme.shouldUseDarkColorsForSystemIntegratedUI,
      hint.windowsColorPrevalence ?? null,
      hint.windowsAccentDark ?? null,
    )
  }
  if (platform === 'linux') {
    return linuxTrayIsWhite(process.env['XDG_CURRENT_DESKTOP'], hint.linuxScheme ?? null)
  }
  if (platform === 'darwin') {
    return nativeTheme.shouldUseDarkColors
  }
  return false
}

function imagesDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'tray')
    : join(app.getAppPath(), 'resources', 'tray')
}

export interface TrayShortcuts {
  overrides?: CustomShortcutOverrides
  toggleWindow?: string
}

export interface TrayDeps {
  platform?: NodeJS.Platform
  /** Shows the last window, or opens one when none is left. */
  open(): void
  /** Reloads the main window without restarting background hosts (recovery fallback). */
  reloadWindow?(): void
  /** Runs the restart flow through QuitFlow. */
  restart?(): void
  /** Runs the quit flow, as `Cmd+Q` does. */
  quit(): void
  /** Brings the window forward on New session. */
  newSession(): void
  /** Reads shortcut overrides and the optional toggle-window shortcut for tray menu labels. */
  shortcuts?(): TrayShortcuts
  checkForUpdates(): void
  /** Settings › Advanced, where a debug run lists its ports. */
  openDebugMode(): void
  /**
   * Opens or closes the menu bar panel under the icon, on macOS; false while it cannot open yet,
   * and the short menu opens instead.
   */
  togglePanel?(bounds: Electron.Rectangle): boolean
  /** Closes the panel, so the short menu never opens over it. */
  hidePanel?(): void
  /** Destroys any panel window when the tray icon itself is hidden. */
  disposePanel?(): void
}

export class KettuTray {
  private readonly platform: NodeJS.Platform
  private tray: Tray | null = null
  private counts: BusyCounts = { running: 0, waiting: 0 }
  private remote: Pick<RemoteStatus, 'state' | 'online' | 'relay'> = { state: 'off', online: [] }
  private white = false
  private style: TrayIconStyle
  private color: string = DEFAULT_TRAY_ICON_COLOR
  private appIcon: AppIcon = DEFAULT_SETTINGS.appearance.appIcon
  private themeIconPath: string | null = null
  // Cached rendered images keyed by style/color/appIcon/polarity, bounded for live color edits.
  private readonly images = new Map<string, Electron.NativeImage>()
  // Only the latest theme reading applies, since async OS queries can answer out of order.
  private reading = 0
  private themeAbort: AbortController | null = null
  private readonly onNativeThemeUpdated = (): void => {
    void this.readTheme()
  }
  /** Debounces static tray menu rebuilds on Linux SNI; macOS and Windows build menus on demand on right-click. */
  private menuTimer: ReturnType<typeof setTimeout> | null = null
  /** Guards against re-entrant `popUpContextMenu` while a modal OS popup menu is already open (#13483). */
  private popupInFlight = false

  constructor(private readonly deps: TrayDeps) {
    this.platform = deps.platform ?? process.platform
    this.style = resolveTrayIconStyle(null, this.platform)
  }

  get visible(): boolean {
    return this.tray !== null && !this.tray.isDestroyed()
  }

  setVisible(visible: boolean): void {
    if (visible) this.start()
    else this.stop()
  }

  /** Applies an opt-in theme-supplied menu bar / tray icon path, or null for the default style. */
  setThemeIcon(filePath: string | null): void {
    if (filePath === this.themeIconPath) return
    this.themeIconPath = filePath
    this.images.clear()
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.setImage(this.image())
    }
  }

  /** Applies tray icon style, custom tint color, and selected app icon immediately. */
  setAppearance(appearance: TrayAppearance): void {
    const nextStyle = resolveTrayIconStyle(appearance.trayIconStyle, this.platform)
    const nextColor = normalizeTrayIconColor(appearance.trayIconColor) ?? DEFAULT_TRAY_ICON_COLOR
    const nextAppIcon = normalizeAppIcon(appearance.appIcon) ?? DEFAULT_SETTINGS.appearance.appIcon
    if (nextStyle === this.style && nextColor === this.color && nextAppIcon === this.appIcon) {
      return
    }
    this.style = nextStyle
    this.color = nextColor
    this.appIcon = nextAppIcon
    if (this.tray && !this.tray.isDestroyed()) {
      this.tray.setImage(this.image())
    }
  }

  start(): void {
    if (this.tray && !this.tray.isDestroyed()) return
    // Until the async OS query answers, Linux defaults to white and Windows uses Electron's hint.
    this.white = whiteGlyph(this.platform)
    this.tray = new Tray(this.image())
    this.tray.setToolTip(app.name)
    if (this.platform === 'darwin') {
      // No context menu is set, since macOS would open it on a left click as well.
      this.tray.on('click', (event, bounds) => {
        if (event.altKey || event.ctrlKey || !this.deps.togglePanel?.(bounds)) this.popUpMenu()
      })
      this.tray.on('right-click', () => this.popUpMenu())
      nativeTheme.on('updated', this.onNativeThemeUpdated)
    } else if (this.platform === 'win32' || this.platform === 'linux') {
      this.tray.on('click', () => {
        try {
          this.deps.open()
        } catch (error) {
          log.error('Tray click handler failed', error)
        }
      })
      if (this.platform === 'win32') {
        // On Windows, pop up the context menu on demand via `right-click` instead of repeatedly
        // replacing a static `setContextMenu` HMENU on busy/remote updates, so the menu still opens
        // reliably even if a renderer hangs or closes (#13483).
        this.tray.on('right-click', () => this.popUpMenu())
        systemPreferences.on('accent-color-changed', this.onNativeThemeUpdated)
      }
      nativeTheme.on('updated', this.onNativeThemeUpdated)
      void this.readTheme()
    }
    this.updateMenu()
  }

  stop(): void {
    if (this.deps.disposePanel) this.deps.disposePanel()
    else this.deps.hidePanel?.()
    if (this.menuTimer !== null) {
      clearTimeout(this.menuTimer)
      this.menuTimer = null
    }
    this.reading++
    this.themeAbort?.abort()
    this.themeAbort = null
    nativeTheme.off('updated', this.onNativeThemeUpdated)
    if (this.platform === 'win32') {
      systemPreferences.off('accent-color-changed', this.onNativeThemeUpdated)
    }
    const tray = this.tray
    this.tray = null
    if (tray && !tray.isDestroyed()) tray.destroy()
  }

  setBusy(counts: BusyCounts): void {
    if (counts.running === this.counts.running && counts.waiting === this.counts.waiting) return
    this.counts = counts
    this.scheduleMenuUpdate()
  }

  setRemote(remote: Pick<RemoteStatus, 'state' | 'online' | 'relay'>): void {
    const same =
      remoteLine(remote) === remoteLine(this.remote) && relayLine(remote) === relayLine(this.remote)
    if (same) return
    this.remote = remote
    this.scheduleMenuUpdate()
  }

  private scheduleMenuUpdate(): void {
    // macOS and Windows build the menu on demand when right-clicked; only Linux SNI requires
    // eager `setContextMenu` updates.
    if (this.platform !== 'linux' || !this.visible) return
    if (this.menuTimer !== null) clearTimeout(this.menuTimer)
    this.menuTimer = setTimeout(() => {
      this.menuTimer = null
      this.applyStaticContextMenu()
    }, 300)
  }

  /** The menu's text follows a change of language. */
  updateMenu(): void {
    if (this.menuTimer !== null) {
      clearTimeout(this.menuTimer)
      this.menuTimer = null
    }
    if (!this.tray || this.tray.isDestroyed()) return
    if (this.platform === 'linux') {
      this.applyStaticContextMenu()
    } else if (this.platform === 'win32') {
      // Pre-validate the menu template eagerly without attaching a static HMENU via setContextMenu.
      this.buildMenuSafe()
    }
  }

  private applyStaticContextMenu(): void {
    if (!this.tray || this.tray.isDestroyed()) return
    try {
      this.tray.setContextMenu(this.buildMenuSafe())
    } catch (error) {
      log.error('Failed to update tray context menu; applying fallback menu', error)
      try {
        this.tray.setContextMenu(this.fallbackMenu())
      } catch {
        // Tray was destroyed concurrently.
      }
    }
  }

  private buildMenuSafe(): Menu {
    try {
      return this.menu()
    } catch (error) {
      log.error('Failed to build tray context menu; using minimal recovery menu', error)
      return this.fallbackMenu()
    }
  }

  /** Minimal recovery menu that never reads shortcuts, host status, or optional builders (#13483). */
  private fallbackMenu(): Menu {
    const safeLabel = (
      key: 'tray.open' | 'tray.reloadWindow' | 'tray.restart' | 'tray.quit',
      fallback: string,
    ): string => {
      try {
        return t(key, { name: app.name })
      } catch {
        return fallback
      }
    }
    return Menu.buildFromTemplate([
      {
        label: safeLabel('tray.open', `Open ${app.name}`),
        click: () => this.deps.open(),
      },
      ...(this.deps.reloadWindow
        ? [
            {
              label: safeLabel('tray.reloadWindow', 'Reload window'),
              click: () => this.deps.reloadWindow?.(),
            },
          ]
        : []),
      { type: 'separator' },
      ...(this.deps.restart
        ? [
            {
              id: 'tray.restart',
              label: safeLabel('tray.restart', `Restart ${app.name}`),
              click: () => this.deps.restart?.(),
            },
          ]
        : []),
      {
        label: safeLabel('tray.quit', `Quit ${app.name}`),
        click: () => this.deps.quit(),
      },
    ])
  }

  private menu(): Menu {
    const remote = remoteLine(this.remote)
    const relay = relayLine(this.remote)
    // Where no panel shows what goes on, the menu's first lines do; the relay's line shows in
    // every menu, since the panel names only the devices.
    const status: MenuItemConstructorOptions[] =
      this.platform === 'darwin'
        ? relay
          ? [{ label: relay, enabled: false }, { type: 'separator' }]
          : []
        : [
            { label: stateLine(this.counts), enabled: false },
            ...(remote ? [{ label: remote, enabled: false }] : []),
            ...(relay ? [{ label: relay, enabled: false }] : []),
            { type: 'separator' },
          ]
    // The panel's and the window's own keys, which only macOS has; a tray menu's accelerators
    // only label the items.
    const key = (accelerator: string) =>
      this.platform === 'darwin' ? { accelerator, registerAccelerator: false } : {}
    const shortcutConfig = this.deps.shortcuts?.()
    const openShortcut = sanitizeToggleWindowShortcut(shortcutConfig?.toggleWindow)
    const newSessionShortcut = toElectronAccelerator(
      resolveShortcut('newSession', shortcutConfig?.overrides),
      'darwin',
    )
    return Menu.buildFromTemplate([
      ...status,
      {
        label: t('tray.open', { name: app.name }),
        ...(openShortcut ? key(toElectronAccelerator(openShortcut, 'darwin')) : {}),
        click: () => this.deps.open(),
      },
      {
        label: t('tray.newSession'),
        ...key(newSessionShortcut),
        click: () => this.deps.newSession(),
      },
      ...(this.deps.reloadWindow
        ? [{ label: t('tray.reloadWindow'), click: () => this.deps.reloadWindow?.() }]
        : []),
      { type: 'separator' },
      ...(isDebugRun()
        ? [{ label: t('tray.debugMode'), click: () => this.deps.openDebugMode() }]
        : []),
      { label: t('tray.checkForUpdates'), click: () => this.deps.checkForUpdates() },
      ...(this.deps.restart
        ? [
            {
              id: 'tray.restart',
              label: t('tray.restart', { name: app.name }),
              click: () => this.deps.restart?.(),
            },
          ]
        : []),
      {
        label: t('tray.quit', { name: app.name }),
        ...key('CmdOrCtrl+Q'),
        click: () => this.deps.quit(),
      },
    ])
  }

  private popUpMenu(): void {
    if (!this.tray || this.tray.isDestroyed() || this.popupInFlight) return
    this.popupInFlight = true
    try {
      this.deps.hidePanel?.()
      const menu = this.buildMenuSafe()
      try {
        this.tray.popUpContextMenu(menu)
      } catch (error) {
        log.error('Failed to pop up tray context menu; retrying with recovery menu', error)
        if (!this.tray.isDestroyed()) {
          this.tray.popUpContextMenu(this.fallbackMenu())
        }
      }
    } finally {
      this.popupInFlight = false
    }
  }

  private cacheKey(): string {
    if (this.themeIconPath) return `${this.platform}:theme:${this.themeIconPath}`
    if (this.style === 'color') return `${this.platform}:color:${this.color}`
    if (this.style === 'app-icon')
      return `${this.platform}:app:${this.appIcon}:${this.white ? 1 : 0}`
    if (this.style === 'auto') return `${this.platform}:auto:${this.white ? 1 : 0}`
    return `${this.platform}:${this.style}`
  }

  private maskPath(): string {
    if (this.platform === 'darwin') return join(imagesDir(), 'tray-menubar.png')
    if (this.platform === 'win32') return join(imagesDir(), 'tray-mask.png')
    return join(imagesDir(), 'tray-white.png')
  }

  private image(): Electron.NativeImage {
    const key = this.cacheKey()
    const cached = this.images.get(key)
    if (cached) return cached

    let image: Electron.NativeImage
    if (this.themeIconPath) {
      const themeSource = nativeImage.createFromPath(this.themeIconPath)
      if (!themeSource.isEmpty()) {
        const dip = this.platform === 'darwin' ? 18 : this.platform === 'win32' ? 16 : 24
        const scales =
          this.platform === 'darwin' ? [1, 2] : this.platform === 'win32' ? [1, 1.5, 2] : [1, 2]
        const built = nativeImage.createEmpty()
        for (const scaleFactor of scales) {
          const phys = Math.round(dip * scaleFactor)
          const png = themeSource.resize({ width: phys, height: phys, quality: 'best' }).toPNG()
          built.addRepresentation({ scaleFactor, width: dip, height: dip, buffer: png })
        }
        if (this.platform === 'darwin') {
          built.setTemplateImage(/template/i.test(this.themeIconPath))
        }
        image = built.isEmpty() ? themeSource : built
      } else {
        log.warn(`Theme tray image is unreadable or unsupported: ${this.themeIconPath}`)
        image = this.builtinImage()
      }
    } else {
      image = this.builtinImage()
    }

    if (this.images.size >= MAX_CACHED_IMAGES) this.images.clear()
    this.images.set(key, image)
    return image
  }

  private builtinImage(): Electron.NativeImage {
    let image: Electron.NativeImage
    if (this.style === 'app-icon') {
      const pngPath = appIconPath(this.appIcon, 'linux')
      image = buildAppIconTrayImage(pngPath, this.platform, this.appIcon, this.white)
    } else if (
      this.style === 'color' ||
      (this.platform === 'darwin' && (this.style === 'white' || this.style === 'black'))
    ) {
      const hex =
        this.style === 'white' ? '#FFFFFF' : this.style === 'black' ? '#000000' : this.color
      const mask = nativeImage.createFromPath(this.maskPath())
      image = buildTintedNativeImage(mask, hex)
    } else {
      const name = trayImageName(this.platform, this.white, this.style)
      image = nativeImage.createFromPath(join(imagesDir(), name))
      if (image.isEmpty()) log.warn(`The tray image ${name} is missing`)
      if (this.platform === 'darwin') image.setTemplateImage(this.style === 'auto')
    }
    return image
  }

  private async readTheme(): Promise<void> {
    const reading = ++this.reading
    this.themeAbort?.abort()
    let controller: AbortController | null = null
    try {
      let hint: SystemThemeHint = {}
      if (this.platform === 'linux') {
        controller = new AbortController()
        this.themeAbort = controller
        hint = { linuxScheme: await readColorScheme(controller.signal) }
      } else if (this.platform === 'win32') {
        controller = new AbortController()
        this.themeAbort = controller
        const winHint = await readWindowsTaskbarHint(controller.signal)
        hint = {
          windowsDark: winHint.systemDark,
          windowsColorPrevalence: winHint.colorPrevalence,
          windowsAccentDark: winHint.accentDark,
        }
      }
      const white = whiteGlyph(this.platform, hint)
      if (
        reading !== this.reading ||
        !this.tray ||
        this.tray.isDestroyed() ||
        white === this.white
      ) {
        return
      }
      this.white = white
      if (this.style === 'auto' || this.style === 'app-icon') {
        this.tray.setImage(this.image())
      }
    } catch (error) {
      log.warn(
        `Failed to refresh tray theme: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      if (controller && this.themeAbort === controller) this.themeAbort = null
    }
  }
}
