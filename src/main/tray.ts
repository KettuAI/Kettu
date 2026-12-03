// The tray icon: Kettu's glyph in the macOS menu bar, the Windows notification area and the Linux
// tray, from launch until it quits. It shows whether agents run, a request waits or the host is
// down; on macOS a left click opens the menu bar panel and a right click the short menu.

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
import { isDebugRun } from './debug-mode'
import { t } from './i18n'
import { createLogger } from './log'

const log = createLogger('tray')

const THEME_QUERY_TIMEOUT_MS = 2000
const WINDOWS_PERSONALIZE_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'
const WINDOWS_SYSTEM_LIGHT_VALUE = 'SystemUsesLightTheme'
// The light value of the XDG desktop portal's org.freedesktop.appearance color-scheme.
const PREFERS_LIGHT = 2
// The running dot's opacity steps in resources/tray, from full to faintest, and how long each shows.
const BREATH_STEPS = 6
const BREATH_MS = 160
// One breath: down through the steps and back up.
const BREATH = [
  ...Array.from({ length: BREATH_STEPS }, (_, i) => i),
  ...Array.from({ length: BREATH_STEPS - 2 }, (_, i) => BREATH_STEPS - 2 - i),
]

/**
 * What the icon says: nothing going on, agents running, a request waiting for the user, or the
 * agent host down.
 */
export type TrayIconState = 'idle' | 'running' | 'waiting' | 'off'

export function iconState(connected: boolean, counts: BusyCounts): TrayIconState {
  if (!connected) return 'off'
  if (counts.waiting > 0) return 'waiting'
  return counts.running > 0 ? 'running' : 'idle'
}

/**
 * Which of resources/tray's images the icon shows, `step` the running dot's step on macOS. There
 * it is a template image the system tints for each menu bar; a template carries one opacity map,
 * and the shading that reads right in white turns a murky black, so the map follows the system
 * appearance, the nearest guess at the bar's color. A template cannot carry the waiting dot's
 * fox orange, so that one image is drawn in the bar's ink for the same guess.
 */
export function trayImageName(
  platform: NodeJS.Platform,
  white: boolean,
  state: TrayIconState,
  step = 0,
): string {
  if (platform === 'darwin') {
    const ground = `tray-menubar-on-${white ? 'dark' : 'light'}`
    if (state === 'running') return `${ground}-running-${step}.png`
    if (state === 'waiting') return `${ground}-attention.png`
    return state === 'off' ? `${ground}-off.png` : `${ground}.png`
  }
  const name = `tray-${white ? 'white' : 'black'}${state === 'waiting' ? '-dot' : ''}`
  return platform === 'win32' ? `${name}.ico` : `${name}.png`
}

/** Whether `trayImageName`'s image is a template, which macOS tints for the menu bar. */
export function isTemplateImage(platform: NodeJS.Platform, state: TrayIconState): boolean {
  return platform === 'darwin' && state !== 'waiting'
}

/** The color scheme in gdbus's reply to the portal, or null when it holds none. */
export function parseColorScheme(reply: string): number | null {
  const match = /uint32 (\d+)/.exec(reply)
  return match ? Number(match[1]) : null
}

/**
 * Linux trays tint nothing, so the glyph is black only where the desktop prefers light and is not
 * GNOME, whose top bar is dark in both schemes.
 */
export function linuxTrayIsWhite(
  currentDesktop: string | undefined,
  scheme: number | null,
): boolean {
  const gnome = (currentDesktop ?? '').split(':').some((name) => name.toUpperCase() === 'GNOME')
  return gnome || scheme !== PREFERS_LIGHT
}

/**
 * Parses `reg.exe query ... /v SystemUsesLightTheme` output. Returns `true` when the Windows
 * taskbar/system UI uses the dark theme (`0x0`, needing a white tray glyph), `false` when it uses
 * the light theme (`0x1`), or `null` when the value is absent or malformed.
 */
export function parseWindowsSystemDark(output: string): boolean | null {
  const match = /^\s*SystemUsesLightTheme\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)\s*$/im.exec(output)
  if (!match) return null
  const raw = match[1]!
  const value = raw.toLowerCase().startsWith('0x') ? Number.parseInt(raw, 16) : Number(raw)
  if (value === 0) return true
  if (value === 1) return false
  return null
}

/**
 * Windows trays follow the taskbar's system theme (`SystemUsesLightTheme`) rather than the app's
 * theme, falling back to Electron's `shouldUseDarkColorsForSystemIntegratedUI` when the registry
 * value cannot be read.
 */
export function windowsTrayIsWhite(systemDark: boolean | null, fallbackDark: boolean): boolean {
  return systemDark ?? fallbackDark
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
    execFile(
      'gdbus',
      args,
      { timeout: THEME_QUERY_TIMEOUT_MS, maxBuffer: 64 * 1024, signal },
      (error, stdout) => resolve(error ? null : String(stdout)),
    )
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

/**
 * Reads Windows' `SystemUsesLightTheme` registry value directly so the tray matches the taskbar
 * theme on startup even when the app uses a light theme (Electron's
 * `shouldUseDarkColorsForSystemIntegratedUI` falls back to the app theme before the first native
 * theme update).
 */
function readWindowsSystemDark(signal?: AbortSignal): Promise<boolean | null> {
  if (signal?.aborted) return Promise.resolve(null)
  const root = process.env['SystemRoot']
  const regExe = root ? win32.join(root, 'System32', 'reg.exe') : 'reg.exe'
  const args = ['query', WINDOWS_PERSONALIZE_KEY, '/v', WINDOWS_SYSTEM_LIGHT_VALUE]
  return new Promise((resolve) => {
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
      (error, stdout) => resolve(error ? null : parseWindowsSystemDark(String(stdout))),
    )
  })
}

interface SystemThemeHint {
  linuxScheme?: number | null
  windowsDark?: boolean | null
}

/**
 * Windows follows the taskbar's mode (`SystemUsesLightTheme`), falling back to Electron's system
 * UI hint when the registry cannot be read. Linux reads the XDG desktop portal scheme, and macOS
 * reads the system's appearance directly, since Kettu's own theme hides it from `nativeTheme`.
 */
function whiteGlyph(platform: NodeJS.Platform, hint: SystemThemeHint = {}): boolean {
  if (platform === 'win32') {
    return windowsTrayIsWhite(
      hint.windowsDark ?? null,
      nativeTheme.shouldUseDarkColorsForSystemIntegratedUI,
    )
  }
  if (platform === 'linux') {
    return linuxTrayIsWhite(process.env['XDG_CURRENT_DESKTOP'], hint.linuxScheme ?? null)
  }
  if (platform === 'darwin')
    return systemPreferences.getUserDefault('AppleInterfaceStyle', 'string') === 'Dark'
  return false
}

function imagesDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'tray')
    : join(app.getAppPath(), 'resources', 'tray')
}

export interface TrayDeps {
  platform?: NodeJS.Platform
  /** Shows the last window, or opens one when none is left. */
  open(): void
  /** Runs the quit flow, as `Cmd+Q` does. */
  quit(): void
  /** Brings the window forward on New session. */
  newSession(): void
  checkForUpdates(): void
  /** Settings › Advanced, where a debug run lists its ports. */
  openDebugMode(): void
  setRemoteEnabled(enabled: boolean): void
  /** Whether motion is reduced, by the setting or the system; the running dot then holds still. */
  reducedMotion(): boolean
  /**
   * Opens or closes the menu bar panel under the icon, on macOS; false while it cannot open yet,
   * and the short menu opens instead.
   */
  togglePanel?(bounds: Electron.Rectangle): boolean
  /** Closes the panel, so the short menu never opens over it. */
  hidePanel?(): void
}

export class KettuTray {
  private readonly platform: NodeJS.Platform
  private tray: Tray | null = null
  private counts: BusyCounts = { running: 0, waiting: 0 }
  private remote: Pick<RemoteStatus, 'state' | 'online' | 'relay'> = { state: 'off', online: [] }
  private connected = false
  private white = false
  private breath = 0
  private breathing: ReturnType<typeof setInterval> | null = null
  // Read once each: an image comes from disk, which the running dot would read several times a second.
  private readonly images = new Map<string, Electron.NativeImage>()
  // Only the latest theme reading applies, since async OS queries can answer out of order.
  private reading = 0
  private themeAbort: AbortController | null = null

  constructor(private readonly deps: TrayDeps) {
    this.platform = deps.platform ?? process.platform
  }

  start(): void {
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
      systemPreferences.subscribeNotification(
        'AppleInterfaceThemeChangedNotification',
        () => void this.readTheme(),
      )
      systemPreferences.subscribeWorkspaceNotification(
        'NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification',
        () => this.motionChanged(),
      )
    } else if (this.platform === 'win32' || this.platform === 'linux') {
      this.tray.on('click', () => this.deps.open())
    }
    this.updateMenu()
    nativeTheme.on('updated', () => void this.readTheme())
    void this.readTheme()
  }

  setBusy(counts: BusyCounts): void {
    if (counts.running === this.counts.running && counts.waiting === this.counts.waiting) return
    this.counts = counts
    this.updateMenu()
    this.showState()
  }

  setRemote(remote: Pick<RemoteStatus, 'state' | 'online' | 'relay'>): void {
    const same =
      remoteLine(remote) === remoteLine(this.remote) && relayLine(remote) === relayLine(this.remote)
    if (same) return
    this.remote = remote
    this.updateMenu()
  }

  /** Whether the agent host runs; while it does not, the icon fades. */
  setConnected(connected: boolean): void {
    if (connected === this.connected) return
    this.connected = connected
    this.showState()
  }

  /** The Reduce motion setting or the system's changed. */
  motionChanged(): void {
    this.showState()
  }

  /** The menu's text follows a change of language. */
  updateMenu(): void {
    if (this.platform !== 'darwin') this.tray?.setContextMenu(this.menu())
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
    return Menu.buildFromTemplate([
      ...status,
      {
        label: t('tray.open', { name: app.name }),
        ...key('CmdOrCtrl+O'),
        click: () => this.deps.open(),
      },
      { label: t('tray.newSession'), ...key('CmdOrCtrl+N'), click: () => this.deps.newSession() },
      { type: 'separator' },
      {
        label: t('tray.remoteAccess'),
        type: 'checkbox',
        checked: remote !== null,
        click: () => this.deps.setRemoteEnabled(remote === null),
      },
      { type: 'separator' },
      ...(isDebugRun()
        ? [{ label: t('tray.debugMode'), click: () => this.deps.openDebugMode() }]
        : []),
      { label: t('tray.checkForUpdates'), click: () => this.deps.checkForUpdates() },
      {
        label: t('tray.quit', { name: app.name }),
        ...key('CmdOrCtrl+Q'),
        click: () => this.deps.quit(),
      },
    ])
  }

  private popUpMenu(): void {
    this.deps.hidePanel?.()
    this.tray?.popUpContextMenu(this.menu())
  }

  private state(): TrayIconState {
    return iconState(this.connected, this.counts)
  }

  /** Shows the state's image, and breathes the running dot unless motion is reduced. */
  private showState(): void {
    const breathe =
      this.platform === 'darwin' && this.state() === 'running' && !this.deps.reducedMotion()
    if (breathe && !this.breathing) {
      this.breathing = setInterval(() => {
        this.breath = (this.breath + 1) % BREATH.length
        this.tray?.setImage(this.image())
      }, BREATH_MS)
    } else if (!breathe && this.breathing) {
      clearInterval(this.breathing)
      this.breathing = null
      this.breath = 0
    }
    this.tray?.setImage(this.image())
  }

  private image(): Electron.NativeImage {
    const state = this.state()
    const name = trayImageName(this.platform, this.white, state, BREATH[this.breath])
    const cached = this.images.get(name)
    if (cached) return cached
    const image = nativeImage.createFromPath(join(imagesDir(), name))
    if (image.isEmpty()) log.warn(`The tray image ${name} is missing`)
    if (isTemplateImage(this.platform, state)) image.setTemplateImage(true)
    this.images.set(name, image)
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
        hint = { windowsDark: await readWindowsSystemDark(controller.signal) }
      }
      const white = whiteGlyph(this.platform, hint)
      if (reading !== this.reading || white === this.white) return
      this.white = white
      this.tray?.setImage(this.image())
    } finally {
      if (controller && this.themeAbort === controller) this.themeAbort = null
    }
  }
}
