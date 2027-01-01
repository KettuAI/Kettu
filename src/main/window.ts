import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BaseWindow, BrowserWindow, nativeTheme, screen, shell, type WebContents } from 'electron'
import type { AppCommand } from '@shared/ipc'
import type { Locale } from '@shared/locale'
import { PAGE_RECOVERY_HASH } from '@shared/page-recovery'
import { DEFAULT_SETTINGS, type SettingsFile, type ZoomLevel } from '@shared/settings'
import { themeVariant, type Theme } from '@shared/themes'
import { mayOpenWindow } from './artifacts/guards'
import { applyWindowAppIcon, currentWindowIcon } from './app-icon'
import { attachContextMenu } from './context-menu'
import { isHardwareAccelerationActive } from './graphics'
import { JsonFileWriter, readJsonFile, type JsonFileFlushOptions } from './json-file'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { markStartupStage, recordWindowUnresponsive } from './perf'
import { holdUnread } from './unread-files'
import type { StartMode } from './login-item'
import { revivePage, watchPage } from './page-recovery'
import { loadRenderer, rendererPage } from './renderer'
import { isSafeThemeInput } from './theme-safe-mode'
import {
  resolveWindowMaterial,
  windowColors,
  type ResolvedWindowMaterial,
  type WindowColors,
} from './theme-window'
import {
  boundsNeedReapply,
  captureWindowState,
  DEFAULT_WINDOW_SIZE,
  MIN_WINDOW_SIZE,
  parseWindowState,
  placeWindow,
  roundRect,
  type Rect,
  type SavedWindowState,
  type Size,
  type WindowPlacement,
} from './window-bounds'
import {
  buildTitleBarOverlay,
  trafficLightPosition,
  type TitleBarOverlayOptions,
} from './window-controls'
import { attachWindowHistoryNavigation, type HistoryDirection } from './window-navigation'
import { openingSteps, WindowOpening, type OpeningStep } from './window-opening'
import {
  isWindowFocusActive,
  setWindowChildFocusHooks,
  WindowFocusTracker,
  type FocusableWindow,
} from './window-focus'
import {
  attachAppVisibilityListeners,
  WindowVisibilityTracker,
  type AppVisibilitySource,
  type MacLocalNotificationSource,
} from './window-visibility'

const log = createLogger('window')

// 全平台（含 macOS）均须与渲染器 tokens.css 的 --bg-sidebar 保持一致，防止启动或切主题时白闪/黑闪。
const BACKGROUND_COLOR = { light: '#f8f8f8', dark: '#0e0e10' }

// The symbols of the Windows and Linux window controls: --text-primary of each theme.
const SYMBOL_COLOR = { light: '#10161e', dark: '#e8ecf1' }

// The chosen theme, whose colors replace the two above; null for the built-in theme.
let chosen: Theme | null = null

const DEFAULT_SIZE = DEFAULT_WINDOW_SIZE
const MIN_SIZE = MIN_WINDOW_SIZE

let zoom: ZoomLevel = DEFAULT_SETTINGS.appearance.zoom
let alwaysOnTop: boolean = DEFAULT_SETTINGS.appearance.alwaysOnTop

// The menu bar panel's window: never the one to talk to, transparent over the system's material,
// and sized for the menu bar rather than the app's zoom.
const panels = new WeakSet<BrowserWindow>()
const trayPanels = new WeakSet<BrowserWindow>()
let creatingPanel = false

export function markPanel(window: BrowserWindow): void {
  trayPanels.add(window)
  panels.add(window)
}

/**
 * Creates the menu bar panel's window. Tracked while under construction so `browser-window-created`
 * skips it before `new BrowserWindow(...)` returns.
 */
export function createPanelWindow(
  options: Electron.BrowserWindowConstructorOptions,
): BrowserWindow {
  creatingPanel = true
  try {
    const window = new BrowserWindow(options)
    markPanel(window)
    return window
  } finally {
    creatingPanel = false
  }
}

/** Whether `window` is the menu bar panel's window, or one being created. */
export function isPanelWindow(window: BrowserWindow): boolean {
  return creatingPanel || trayPanels.has(window)
}

/** Whether `contents` is the menu bar panel's page. */
export function isPanel(contents: WebContents): boolean {
  const window = BrowserWindow.fromWebContents(contents)
  return window !== null && panels.has(window) && !computerOverlays.has(window)
}

// The windows drawn over the desktop, computer use's and the outline of a tab that is dragged out:
// never the one to talk to, and none of the app's.
const computerOverlays = new WeakSet<BrowserWindow>()
let creatingOverlay = false

/**
 * Creates a window that is drawn over the desktop. Each is a panel to the rest of the app, and the
 * hooks every new window gets, which run while it is being created, can tell it apart.
 */
export function createOverlayWindow(
  options: Electron.BrowserWindowConstructorOptions,
): BrowserWindow {
  creatingOverlay = true
  try {
    const window = new BrowserWindow(options)
    computerOverlays.add(window)
    panels.add(window)
    return window
  } finally {
    creatingOverlay = false
  }
}

/** Whether `window` is one drawn over the desktop, or one being created. */
export function isOverlayWindow(window: BrowserWindow): boolean {
  return creatingOverlay || computerOverlays.has(window)
}

/** Whether `contents` is the page of one of computer use's windows. */
export function isComputerOverlay(contents: WebContents): boolean {
  const window = BrowserWindow.fromWebContents(contents)
  return window !== null && computerOverlays.has(window)
}

// 无可见主窗口时按需承载后台内置浏览器的隐藏宿主窗口：不计入 appWindows，不抢焦点也不展示在任务栏
const hiddenBrowserHosts = new WeakSet<BrowserWindow>()
let creatingHiddenBrowserHost = false

/**
 * 创建隐藏宿主窗口以在桌面应用退居后台无可见窗口时继续承载内置浏览器 `WebContentsView`。
 * 同步加入 `panels` 集合以确保 `appWindows()`、`appFocused()`、`currentWindow()` 等自动忽略它。
 */
export function createHiddenBrowserHostWindow(): BrowserWindow {
  creatingHiddenBrowserHost = true
  try {
    const window = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      frame: false,
      width: 1280,
      height: 800,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    hiddenBrowserHosts.add(window)
    panels.add(window)
    return window
  } finally {
    creatingHiddenBrowserHost = false
  }
}

/** 判断窗口是否为后台内置浏览器的隐藏宿主窗口（含正在创建瞬间）。 */
export function isHiddenBrowserHostWindow(window: BrowserWindow): boolean {
  return creatingHiddenBrowserHost || hiddenBrowserHosts.has(window)
}

// Standalone DevTools windows popped out from the built-in browser: tracked outside appWindows()
// so main-window focus, zoom, quit-flow, and event broadcast never treat them as primary windows.
const devtoolsWindows = new WeakSet<BaseWindow>()
let creatingDevToolsWindow = false

/** Creates a standalone window hosting popped-out built-in browser DevTools. */
export function createDevToolsWindow(title: string): BrowserWindow {
  creatingDevToolsWindow = true
  try {
    const window = new BrowserWindow({
      title,
      show: false,
      width: 960,
      height: 680,
      minWidth: 420,
      minHeight: 300,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        focusOnNavigation: false,
      },
    })
    devtoolsWindows.add(window)
    panels.add(window)
    return window
  } finally {
    creatingDevToolsWindow = false
  }
}

/** Whether `window` is a popped-out built-in browser DevTools window (including during construction). */
export function isDevToolsWindow(window: BaseWindow): boolean {
  return creatingDevToolsWindow || devtoolsWindows.has(window)
}

/** Whether `contents` belongs to a popped-out built-in browser DevTools window. */
export function isDevToolsContents(contents: WebContents): boolean {
  const window = BrowserWindow.fromWebContents(contents)
  return window !== null && devtoolsWindows.has(window)
}

// Windows that show another computer's screen: the user's to move and close, but none of the main
// windows, so quitting, sessions and the app's zoom pass over them.
const screenWindows = new WeakSet<BaseWindow>()
let creatingScreenWindow = false

/** Creates a window for another computer's screen, in the main window's colors. */
export function createScreenWindow(
  windowOptions: Electron.BrowserWindowConstructorOptions,
): BrowserWindow {
  creatingScreenWindow = true
  try {
    const mode = effectiveColorMode()
    const icon = process.platform === 'darwin' ? null : currentWindowIcon()
    const window = new BrowserWindow({
      show: false,
      backgroundColor: colors(mode).background,
      autoHideMenuBar: true,
      ...(icon ? { icon } : {}),
      titleBarStyle: 'hidden',
      ...(process.platform === 'darwin'
        ? { trafficLightPosition: trafficLightPosition(zoom) }
        : { titleBarOverlay: titleBarOverlay(mode) }),
      ...windowOptions,
    })
    screenWindows.add(window)
    window.webContents.on('did-navigate', () => liveContents(window)?.setZoomFactor(zoom))
    const syncFullScreen = (): void =>
      liveContents(window)?.send('window:fullscreen', window.isFullScreen())
    window.on('enter-full-screen', syncFullScreen)
    window.on('leave-full-screen', syncFullScreen)
    const followColors = (): void => {
      if (window.isDestroyed()) return
      const next = effectiveColorMode()
      window.setBackgroundColor(colors(next).background)
      if (process.platform !== 'darwin') window.setTitleBarOverlay(titleBarOverlay(next))
    }
    nativeTheme.on('updated', followColors)
    window.once('closed', () => nativeTheme.off('updated', followColors))
    return window
  } finally {
    creatingScreenWindow = false
  }
}

/** Whether `window` shows another computer's screen, or is being created to. */
export function isScreenWindow(window: BaseWindow): boolean {
  return creatingScreenWindow || screenWindows.has(window)
}

/** Whether `contents` is the page of such a window. */
export function isScreenContents(contents: WebContents): boolean {
  const window = BrowserWindow.fromWebContents(contents)
  return window !== null && screenWindows.has(window)
}

// Windows that each show one session, by its key, or one tab of a side panel. They are the app's own
// windows, so the theme, the zoom and the pace of updates reach them, but none is the main one: it
// alone has the session list.
const ownWindows = new WeakSet<BaseWindow>()
const tabWindows = new WeakSet<BaseWindow>()
const windowsBySession = new Map<string, BrowserWindow>()
// The windows there were when one is being created, which the hooks a new window gets run beside.
let besideNewOwnWindow: ReadonlySet<BaseWindow> | null = null

/** Whether `window` shows one session or one tab, or is being created to. */
export function isOwnWindow(window: BaseWindow): boolean {
  return ownWindows.has(window) || besideNewOwnWindow?.has(window) === false
}

/** Whether `window` shows one tab, once it is created. */
export function isTabWindow(window: BaseWindow): boolean {
  return tabWindows.has(window)
}

/** The window a session has to itself, or null while the main window shows it. */
export function sessionWindowOf(sessionId: string): BrowserWindow | null {
  const window = windowsBySession.get(sessionId)
  return window && !window.isDestroyed() ? window : null
}

/** The window that shows a session, or would. */
export function windowForSession(sessionId?: string): BrowserWindow | null {
  return (sessionId !== undefined ? sessionWindowOf(sessionId) : null) ?? mainWindow()
}

/**
 * Whether `window` is a secondary window (menu bar tray panel, computer-use overlay, hidden browser
 * host, detached DevTools, another computer's screen, or offscreen renderer) rather than an
 * interactive main window.
 */
export function isAuxiliaryWindow(window: BrowserWindow): boolean {
  return (
    window.isDestroyed() ||
    isPanelWindow(window) ||
    isOverlayWindow(window) ||
    isHiddenBrowserHostWindow(window) ||
    isDevToolsWindow(window) ||
    isScreenWindow(window) ||
    liveContents(window)?.isOffscreen?.() === true
  )
}

/** Whether one of the app's own windows, not a panel or overlay, has the focus. */
export function appFocused(): boolean {
  const focused = BrowserWindow.getFocusedWindow()
  return focused !== null && !focused.isDestroyed() && !panels.has(focused)
}

// The overlays over the browser's pages: the app's own page in a view, which may call main only
// over its own channel.
const overlays = new WeakSet<WebContents>()

export function markOverlay(contents: WebContents): void {
  overlays.add(contents)
}

/** Whether `contents` is a page overlay's, whatever URL its page shows. */
export function isOverlay(contents: WebContents): boolean {
  return overlays.has(contents)
}

/**
 * The app's own windows, without the menu bar panel or offscreen renderers. One whose page is gone
 * is closing, so it is none of them.
 */
export function appWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((window) => {
    const contents = liveContents(window)
    return (
      contents !== null &&
      !panels.has(window) &&
      !screenWindows.has(window) &&
      !contents.isOffscreen?.()
    )
  })
}

/** The app's windows that hold the session list, of which there is one at most in practice. */
export function mainWindows(): BrowserWindow[] {
  return appWindows().filter((window) => !isOwnWindow(window))
}

/** The main window, whichever window has the focus. */
export function mainWindow(): BrowserWindow | null {
  return mainWindows()[0] ?? null
}

let lastFocused: BrowserWindow | null = null

/**
 * Whether `window` is the one of the app's windows the user looks at: the one that had the focus
 * last, of those they can see.
 */
export function isFrontWindow(window: BrowserWindow): boolean {
  const seen = appWindows().filter((other) => other.isVisible() && !other.isMinimized())
  const front = lastFocused && seen.includes(lastFocused) ? lastFocused : seen[0]
  return front === window
}

export type WindowColorMode = 'light' | 'dark'

/** Windows 主题翻转同步兜底超时（毫秒）：避免页面异常或未回调时窗口控制图标停留在旧色调。 */
export const WIN32_THEME_OVERLAY_FALLBACK_MS = 800

// 记录每个主窗口当前已应用的明暗模式，确保 Windows 等待渲染端翻转帧期间不被缩放或自定义主题提前泄露新色调。
const windowColorModes = new WeakMap<BrowserWindow, WindowColorMode>()
// 记录 Windows 主窗口等待渲染端主题翻转帧的兜底定时器。
const pendingThemeSyncTimers = new Map<BrowserWindow, ReturnType<typeof setTimeout>>()

function effectiveColorMode(): WindowColorMode {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

function colors(mode: WindowColorMode = effectiveColorMode()): WindowColors {
  const fallback = { background: BACKGROUND_COLOR[mode], symbol: SYMBOL_COLOR[mode] }
  return chosen ? windowColors(themeVariant(chosen, mode)?.colors ?? {}, mode, fallback) : fallback
}

export function backgroundColor(): string {
  return colors().background
}

function titleBarOverlay(mode: WindowColorMode = effectiveColorMode()): TitleBarOverlayOptions {
  const { background, symbol } = colors(mode)
  return buildTitleBarOverlay({
    platform: process.platform,
    background,
    symbol,
    zoom,
  })
}

function clearPendingThemeSync(window: BrowserWindow): void {
  const timer = pendingThemeSyncTimers.get(window)
  if (timer !== undefined) {
    clearTimeout(timer)
    pendingThemeSyncTimers.delete(window)
  }
}

function windowMaterial(mode: WindowColorMode = effectiveColorMode()): ResolvedWindowMaterial {
  return resolveWindowMaterial(
    chosen,
    mode,
    process.platform,
    nativeTheme.prefersReducedTransparency === true,
    isHardwareAccelerationActive(),
  )
}

function applyMaterialToWindow(window: BrowserWindow, mode: WindowColorMode): boolean {
  const resolved = windowMaterial(mode)
  if (process.platform === 'darwin') {
    if (resolved.kind === 'vibrancy') {
      window.setBackgroundColor('#00000000')
      window.setVibrancy(resolved.vibrancy)
      return true
    }
    window.setVibrancy(null)
    window.setBackgroundColor(colors(mode).background)
    return false
  }
  if (process.platform === 'win32') {
    if (resolved.kind === 'material') {
      try {
        window.setBackgroundColor('#00000000')
        window.setBackgroundMaterial(resolved.material)
        return true
      } catch {
        // Older Windows 10 builds without Mica fall back to Acrylic, then opaque.
        if (resolved.material === 'mica') {
          try {
            window.setBackgroundMaterial('acrylic')
            return true
          } catch {
            // Fall through to opaque below.
          }
        }
      }
    }
    try {
      window.setBackgroundMaterial('none')
    } catch {
      // Ignore on unsupported Windows builds.
    }
    window.setBackgroundColor(colors(mode).background)
    return false
  }
  window.setBackgroundColor(colors(mode).background)
  return false
}

function paintWindow(window: BrowserWindow, mode: WindowColorMode): void {
  if (window.isDestroyed()) return
  windowColorModes.set(window, mode)
  applyMaterialToWindow(window, mode)
  if (process.platform !== 'darwin') window.setTitleBarOverlay(titleBarOverlay(mode))
}

function windowModeForUpdate(window: BrowserWindow): WindowColorMode {
  if (process.platform === 'win32' && pendingThemeSyncTimers.has(window)) {
    return windowColorModes.get(window) ?? effectiveColorMode()
  }
  return effectiveColorMode()
}

function shouldDeferWin32ThemeOverlay(window: BrowserWindow): boolean {
  if (process.platform !== 'win32') return false
  if (window.isDestroyed() || !window.isVisible() || window.isMinimized()) return false
  const contents = liveContents(window)
  return contents !== null && !contents.isLoading?.()
}

/** Zooms every window and keeps its window controls centred on the title row. */
export function applyZoom(factor: ZoomLevel): void {
  if (factor === zoom) return
  zoom = factor
  for (const window of appWindows()) {
    liveContents(window)?.setZoomFactor(zoom)
    if (process.platform === 'darwin') {
      window.setWindowButtonPosition(trafficLightPosition(zoom))
    } else {
      window.setTitleBarOverlay(titleBarOverlay(windowModeForUpdate(window)))
    }
  }
}

/** 将指定主窗口的置顶状态同步到系统层级（开启时使用 floating 级，避免压盖托盘面板与系统弹窗）。 */
function applyAlwaysOnTopToWindow(window: BrowserWindow, enabled: boolean): void {
  if (window.isDestroyed()) return
  if (typeof window.isAlwaysOnTop === 'function' && window.isAlwaysOnTop() === enabled) return
  if (enabled) window.setAlwaysOnTop(true, 'floating')
  else window.setAlwaysOnTop(false)
}

/** 切换所有主窗口的置顶状态，并保留供新建或重新显示的主窗口复用。 */
export function applyAlwaysOnTop(enabled: boolean): void {
  if (enabled === alwaysOnTop) return
  alwaysOnTop = enabled
  for (const window of mainWindows()) {
    applyAlwaysOnTopToWindow(window, enabled)
  }
}

/** Keeps a session's or a tab's window above other apps' windows, or stops to. */
export function pinOwnWindow(window: BrowserWindow, pinned: boolean): void {
  if (isOwnWindow(window)) applyAlwaysOnTopToWindow(window, pinned)
}

export function applyTheme(theme: SettingsFile['appearance']['theme']): void {
  if (nativeTheme.themeSource !== theme) nativeTheme.themeSource = theme
}

function onNativeThemeUpdated(): void {
  const target = effectiveColorMode()
  for (const window of appWindows()) {
    if (process.platform !== 'win32') {
      paintWindow(window, target)
      continue
    }
    if (windowColorModes.get(window) === target) {
      clearPendingThemeSync(window)
      continue
    }
    if (!shouldDeferWin32ThemeOverlay(window)) {
      clearPendingThemeSync(window)
      paintWindow(window, target)
      continue
    }
    // Windows 可见主窗口不在此刻抢跑刷 titleBarOverlay，等待渲染端主题翻转帧通知；超时后兜底同步。
    clearPendingThemeSync(window)
    const timer = setTimeout(() => {
      pendingThemeSyncTimers.delete(window)
      if (!window.isDestroyed() && !panels.has(window)) {
        paintWindow(window, effectiveColorMode())
      }
    }, WIN32_THEME_OVERLAY_FALLBACK_MS)
    pendingThemeSyncTimers.set(window, timer)
  }
}

/**
 * 渲染端在主题翻转帧（View Transition `ready` 或同步切换落定）上报生效明暗模式，
 * 用于对齐 Windows 原生 `titleBarOverlay` 符号色与窗口底色；非 Windows 平台无副作用。
 */
export function syncWindowColorMode(window: BrowserWindow, mode: WindowColorMode): void {
  if (process.platform !== 'win32') return
  if (window.isDestroyed() || panels.has(window)) return
  if (mode === effectiveColorMode()) clearPendingThemeSync(window)
  paintWindow(window, mode)
}

/** Gives every window the chosen theme's background and window controls. */
export function applyWindowTheme(next: Theme | null): void {
  chosen = next
  for (const window of appWindows()) {
    paintWindow(window, windowModeForUpdate(window))
  }
}

/** Keeps each window's background and window controls in step with the effective theme. */
export function watchTheme(): void {
  nativeTheme.on('updated', onNativeThemeUpdated)
}

const CAPTURE_THROTTLE_MS = 100

/**
 * Keeps a window's size, position and maximized state: the main window's in window-state.json, a
 * session window's where its writer puts it.
 */
export class WindowStateStore {
  private readonly tracked = new Set<BrowserWindow>()
  private readonly lastNormal = new WeakMap<BrowserWindow, Rect>()
  private readonly restoring = new WeakSet<BrowserWindow>()
  private readonly pendingCapture = new Map<BrowserWindow, ReturnType<typeof setTimeout>>()

  constructor(
    private saved: SavedWindowState | null,
    private readonly writer: Pick<JsonFileWriter, 'schedule' | 'flush'>,
    private readonly sizes: { size: Size; min: Size } = { size: DEFAULT_SIZE, min: MIN_SIZE },
  ) {}

  private canCapture(window: BrowserWindow): boolean {
    return !(
      window.isDestroyed() ||
      !window.isVisible() ||
      window.isMinimized() ||
      isHiddenOnClose(window) ||
      this.restoring.has(window)
    )
  }

  private refreshLastNormal(window: BrowserWindow): void {
    if (!this.canCapture(window) || window.isMaximized() || window.isFullScreen()) return
    this.lastNormal.set(window, roundRect(window.getBounds()))
  }

  private cancelPendingCapture(window: BrowserWindow): boolean {
    const timer = this.pendingCapture.get(window)
    if (!timer) return false
    clearTimeout(timer)
    this.pendingCapture.delete(window)
    return true
  }

  private scheduleCapture(window: BrowserWindow): void {
    // Keep lastNormal fresh on macOS so maximizing within CAPTURE_THROTTLE_MS never saves stale bounds.
    if (process.platform === 'darwin') {
      this.refreshLastNormal(window)
    }
    if (this.pendingCapture.has(window)) return
    const timer = setTimeout(() => {
      this.pendingCapture.delete(window)
      this.capture(window)
    }, CAPTURE_THROTTLE_MS)
    this.pendingCapture.set(window, timer)
  }

  static async load(userDataPath: string): Promise<WindowStateStore> {
    const path = join(userDataPath, 'window-state.json')
    const read = await readJsonFile(path)
    let saved: SavedWindowState | null = null
    if (read.kind === 'ok') saved = parseWindowState(read.value)
    if (read.kind === 'unreadable' || (read.kind === 'ok' && !saved)) {
      log.warn('window-state.json is invalid; opening at the default size')
    }
    const writer = new JsonFileWriter(path, log)
    const store = new WindowStateStore(saved, writer)
    if (read.kind === 'failed') {
      holdUnread(path, read.reason, {
        writer,
        log,
        take: (value) => {
          store.saved = parseWindowState(value)
        },
      })
    }
    return store
  }

  placement(): ReturnType<typeof placeWindow> {
    const workAreas = screen.getAllDisplays().map((display) => display.workArea)
    return placeWindow(
      this.saved,
      workAreas,
      screen.getPrimaryDisplay().workArea,
      this.sizes.size,
      this.sizes.min,
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
    )
  }

  beginRestore(window: BrowserWindow, initialBounds?: WindowPlacement['bounds']): void {
    this.restoring.add(window)
    if (initialBounds && initialBounds.x !== undefined && initialBounds.y !== undefined) {
      this.lastNormal.set(window, {
        x: initialBounds.x,
        y: initialBounds.y,
        width: initialBounds.width,
        height: initialBounds.height,
      })
    }
  }

  finishRestore(window: BrowserWindow): void {
    this.restoring.delete(window)
  }

  capture(window: BrowserWindow): void {
    const hadPending = this.cancelPendingCapture(window)
    if (!this.canCapture(window)) {
      return
    }
    const fullScreen = window.isFullScreen()
    if (hadPending && !window.isMaximized() && !fullScreen) {
      this.lastNormal.set(window, roundRect(window.getBounds()))
    }
    const workAreas = screen.getAllDisplays().map((display) => display.workArea)
    const { state, nextLastNormalBounds } = captureWindowState({
      currentBounds: window.getBounds(),
      normalBounds: window.getNormalBounds(),
      lastNormalBounds: this.lastNormal.get(window) ?? null,
      maximized: window.isMaximized(),
      fullScreen,
      workAreas,
      platform: process.platform,
      min: this.sizes.min,
    })
    this.lastNormal.set(window, nextLastNormalBounds)
    this.saved = state
    this.writer.schedule({ version: 1, ...this.saved })
  }

  captureAll(): void {
    for (const window of this.tracked) {
      this.capture(window)
    }
  }

  track(window: BrowserWindow): void {
    this.tracked.add(window)
    const saveNow = (): void => this.capture(window)
    const saveThrottled = (): void => this.scheduleCapture(window)
    window.on('resize', saveThrottled)
    window.on('move', saveThrottled)
    window.on('maximize', saveNow)
    window.on('unmaximize', saveNow)
    window.on('enter-full-screen', saveNow)
    window.on('leave-full-screen', saveNow)
    // Capture visible bounds before QuitFlow's close listener hides the window on exit.
    window.prependListener('close', saveNow)
    window.once('closed', () => {
      this.cancelPendingCapture(window)
      this.tracked.delete(window)
      this.restoring.delete(window)
    })
  }

  flush(options?: JsonFileFlushOptions): Promise<void> {
    for (const window of Array.from(this.pendingCapture.keys())) {
      this.capture(window)
    }
    return this.writer.flush(options)
  }
}

export interface WindowOptions {
  state: WindowStateStore
  systemLocale: Locale
  consumeInitialPageRecovery?: () => boolean
  onThemeSafeShortcut?: () => void
  onWindowThemeIncident?: (kind: 'crash' | 'hang', window: BrowserWindow) => void
  onWindowThemeLoaded?: (window: BrowserWindow) => void
}

let options: WindowOptions | null = null

export function configureWindows(windowOptions: WindowOptions): void {
  options = windowOptions
}

// How each main window comes up the first time.
const openings = new WeakMap<BrowserWindow, WindowOpening>()

/** How one of the app's windows differs from another. */
interface AppWindowKind {
  state: WindowStateStore
  min: Size
  /** What its preload is told beside the system's language. */
  args: string[]
  onTop(): boolean
  /** Comes up without taking the focus, as one a launch brings back does. */
  quiet: boolean
}

export function createMainWindow(start: StartMode = 'window'): BrowserWindow {
  if (!options) throw new Error('configureWindows must run before a window is created')
  return createAppWindow(start, {
    state: options.state,
    min: MIN_SIZE,
    args: [],
    onTop: () => alwaysOnTop,
    quiet: false,
  })
}

/** Creates a window that loads the app's page for one session or one tab alone. */
function createOwnWindow(kind: AppWindowKind): BrowserWindow {
  besideNewOwnWindow = new Set(BrowserWindow.getAllWindows())
  try {
    const window = createAppWindow('window', kind)
    ownWindows.add(window)
    return window
  } finally {
    besideNewOwnWindow = null
  }
}

/** Creates the window of one tab of a side panel. */
export function createTabWindow(kind: AppWindowKind): BrowserWindow {
  const window = createOwnWindow(kind)
  tabWindows.add(window)
  return window
}

/** Creates the window of one session. */
export function createSessionWindow(sessionId: string, kind: AppWindowKind): BrowserWindow {
  const window = createOwnWindow(kind)
  windowsBySession.set(sessionId, window)
  window.once('closed', () => {
    if (windowsBySession.get(sessionId) === window) windowsBySession.delete(sessionId)
  })
  return window
}

function createAppWindow(start: StartMode, kind: AppWindowKind): BrowserWindow {
  if (!options) throw new Error('configureWindows must run before a window is created')
  const isMac = process.platform === 'darwin'
  const placement = kind.state.placement()
  // On macOS the Dock carries the icon, updated by src/main/app-icon.ts.
  const icon = isMac ? null : currentWindowIcon()

  const initialMode = effectiveColorMode()
  const initialMaterial = windowMaterial(initialMode)
  const initialBg = initialMaterial.kind === 'opaque' ? colors(initialMode).background : '#00000000'
  const window = new BrowserWindow({
    ...placement.bounds,
    minWidth: kind.min.width,
    minHeight: kind.min.height,
    show: false,
    alwaysOnTop: kind.onTop(),
    backgroundColor: initialBg,
    ...(initialMaterial.kind === 'vibrancy'
      ? { vibrancy: initialMaterial.vibrancy, visualEffectState: 'active' as const }
      : {}),
    ...(initialMaterial.kind === 'material'
      ? { backgroundMaterial: initialMaterial.material }
      : {}),
    autoHideMenuBar: true,
    ...(icon ? { icon } : {}),
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: trafficLightPosition(zoom) }
      : { titleBarOverlay: titleBarOverlay(initialMode) }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Over the app's scheme, keeps the compiled code from a version's first load on, not its second.
      v8CacheOptions: 'bypassHeatCheck',
      // The page resolves Settings › General › Language itself; only the system's choice is
      // main's to know.
      additionalArguments: [`--kettu-system-locale=${options.systemLocale}`, ...kind.args],
    },
  })
  windowColorModes.set(window, initialMode)
  window.webContents.on('before-input-event', (event, input) => {
    if (!isSafeThemeInput(input, process.platform)) return
    event.preventDefault()
    options?.onThemeSafeShortcut?.()
  })
  markStartupStage('windowCreated')
  let unresponsiveSince: number | null = null
  const flushUnresponsive = (): void => {
    if (unresponsiveSince === null) return
    const durationMs = performance.now() - unresponsiveSince
    unresponsiveSince = null
    recordWindowUnresponsive(window.id, durationMs)
  }
  window.on('unresponsive', () => {
    if (unresponsiveSince === null) unresponsiveSince = performance.now()
    if (!window.isDestroyed()) options?.onWindowThemeIncident?.('hang', window)
  })
  window.on('responsive', flushUnresponsive)
  window.once('closed', flushUnresponsive)
  window.webContents.on('render-process-gone', () => {
    flushUnresponsive()
    if (!window.isDestroyed()) options?.onWindowThemeIncident?.('crash', window)
  })
  window.webContents.on('did-finish-load', () => {
    markStartupStage('didFinishLoad')
    if (!window.isDestroyed()) options?.onWindowThemeLoaded?.(window)
  })

  applyWindowAppIcon(window)
  if (kind.onTop()) applyAlwaysOnTopToWindow(window, true)
  // 窗口从隐藏、最小化或全屏恢复显示时重申置顶层级，避免部分系统恢复后丢失置顶状态。
  const reapplyAlwaysOnTop = (): void => {
    if (kind.onTop()) applyAlwaysOnTopToWindow(window, true)
  }
  window.on('show', reapplyAlwaysOnTop)
  window.on('restore', reapplyAlwaysOnTop)
  window.on('leave-full-screen', reapplyAlwaysOnTop)
  if (isMac) {
    // 同步 macOS 原生全屏态至渲染进程，系统隐藏交通灯时收回顶栏左侧占位。
    const syncFullScreen = (fullScreen: boolean): void => {
      liveContents(window)?.send('window:fullscreen', fullScreen)
    }
    window.on('enter-full-screen', () => syncFullScreen(true))
    window.on('leave-full-screen', () => {
      syncFullScreen(false)
      if (!window.isDestroyed()) {
        window.setWindowButtonPosition(trafficLightPosition(zoom))
      }
    })
    window.webContents.on('did-finish-load', () => syncFullScreen(window.isFullScreen()))
  }
  // 统一同步主窗口的隐藏/最小化/恢复态到渲染进程，确保 ⌘+M、⌘+H 与红叉关闭隐藏行为一致。
  visibilityTracker.registerWindow(window, { awaitingFirstShow: start !== 'hidden' })
  focusTracker.registerWindow(window)
  window.on('hide', () => visibilityTracker.onWindowHide(window))
  window.on('minimize', () => visibilityTracker.onWindowMinimize(window))
  window.on('show', () => {
    hiddenOnClose.delete(window)
    visibilityTracker.onWindowShow(window)
    focusTracker.onWindowShow(window)
  })
  window.on('restore', () => {
    visibilityTracker.onWindowRestore(window)
    focusTracker.onWindowRestore(window)
  })
  window.on('focus', () => {
    lastFocused = window
    visibilityTracker.onWindowFocus(window)
    focusTracker.onWindowFocus(window)
  })
  window.on('blur', () => {
    visibilityTracker.onWindowBlur(window)
    focusTracker.onWindowBlur(window)
  })
  // The page holds its looping animations while another app has the focus.
  window.webContents.on('focus', () => focusTracker.onWebContentsFocus(window))
  window.webContents.on('did-finish-load', () => focusTracker.onWindowLoaded(window))
  attachWindowHistoryNavigation(window, (direction) => {
    if (window.isDestroyed() || panels.has(window)) return
    if (windowHistoryHandler?.(window, direction)) return
    tell(window, { kind: direction === 'back' ? 'go-back' : 'go-forward' })
  })
  window.on('closed', () => {
    clearPendingThemeSync(window)
    windowColorModes.delete(window)
    hiddenOnClose.delete(window)
    visibilityTracker.onWindowClosed(window)
    focusTracker.onWindowClosed(window)
  })
  window.webContents.on('did-finish-load', () => visibilityTracker.onWindowLoaded(window))
  const state = kind.state
  state.beginRestore(window, placement.bounds)
  state.track(window)
  watchPage(window, start !== 'hidden')
  // Set on every load: webPreferences.zoomFactor would come back on a reload after the user
  // chose 100%. Set here, it applies before the page's first script runs.
  window.webContents.on('did-navigate', () => liveContents(window)?.setZoomFactor(zoom))
  let { bounds, maximized, fullScreen } = placement
  let restoreFullScreenTimer: ReturnType<typeof setTimeout> | null = null
  const finishRestoreAfterFullScreen = (): void => {
    // Entering native full screen on macOS is asynchronous: hold restoring until the transition
    // completes (with a bounded fallback) so intermediate resize events do not overwrite normal bounds.
    const finish = (): void => {
      if (restoreFullScreenTimer !== null) {
        clearTimeout(restoreFullScreenTimer)
        restoreFullScreenTimer = null
      }
      if (!window.isDestroyed()) {
        window.off('enter-full-screen', finish)
        window.off('closed', finish)
      }
      state.finishRestore(window)
    }
    window.prependOnceListener('enter-full-screen', finish)
    window.once('closed', finish)
    restoreFullScreenTimer = setTimeout(finish, 2_000)
  }
  const place = (): void => {
    if (bounds.x === undefined || bounds.y === undefined) return
    const workAreas = screen.getAllDisplays().map((display) => display.workArea)
    if (!boundsNeedReapply(window.getBounds(), bounds, workAreas)) return
    window.setBounds(bounds, false)
  }
  // The displays may have changed while the window waited in the background.
  const refreshPlacement = (): void => {
    const next = state.placement()
    if (isDeepStrictEqual(next, { bounds, maximized, fullScreen })) return
    ;({ bounds, maximized, fullScreen } = next)
    state.beginRestore(window, bounds)
    window.setBounds(bounds, false)
  }
  const steps: Record<OpeningStep, () => void> = {
    place,
    show: () => (kind.quiet ? window.showInactive() : window.show()),
    maximize: () => window.maximize(),
    fullScreen: () => window.setFullScreen(true),
    minimize: () => window.minimize(),
    focus: () => {
      if (!kind.quiet) window.focus()
    },
  }
  const opening = new WindowOpening(start, (look) => {
    refreshPlacement()
    const plan = openingSteps(process.platform, {
      ...look,
      maximized,
      fullScreen,
    })
    // Arm the restore guard before running steps so synchronous and asynchronous transitions both
    // finish cleanly without letting intermediate events overwrite the saved full-screen state.
    const enteringFullScreen = plan.includes('fullScreen')
    if (enteringFullScreen) finishRestoreAfterFullScreen()
    for (const step of plan) steps[step]()
    if (!enteringFullScreen) state.finishRestore(window)
  })
  openings.set(window, opening)
  // Shown some other way, such as from the taskbar, it still takes its place.
  window.once('show', () => {
    if (window.isDestroyed() || !opening.shown()) return
    refreshPlacement()
    place()
    if (fullScreen && !window.isFullScreen()) {
      finishRestoreAfterFullScreen()
      window.setFullScreen(true)
    } else {
      if (maximized && !window.isMaximized()) window.maximize()
      state.finishRestore(window)
    }
  })
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) opening.pageDrawn()
  })

  const contents = window.webContents
  contents.setWindowOpenHandler(({ url }) => {
    if (mayOpenWindow(contents, url)) openIfExternal(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (rendererPage(url) === 'index') return
    event.preventDefault()
    openIfExternal(url)
  })

  attachContextMenu(contents)

  const recoveryHash = options.consumeInitialPageRecovery?.() ? PAGE_RECOVERY_HASH : undefined
  void loadRenderer(window, 'index', recoveryHash).catch((error: unknown) =>
    log.error('Could not load the renderer', error),
  )
  return window
}

/** The window to talk to: the focused one, else the first open one. */
export function currentWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && liveContents(focused) && !panels.has(focused) && !screenWindows.has(focused)) {
    return focused
  }
  return mainWindow() ?? appWindows()[0] ?? null
}

// macOS: windows that closing hid, their pages kept as they were.
const hiddenOnClose = new WeakSet<BrowserWindow>()

/**
 * Whether closing `window` hides it: on macOS, the last main window, so reopening it is instant. A
 * session's or tab's window closes for good, which leaves what it showed to the main window.
 */
export function hidesOnClose(window: BrowserWindow): boolean {
  return (
    process.platform === 'darwin' &&
    !panels.has(window) &&
    !isOwnWindow(window) &&
    mainWindows().every((other) => other === window || !other.isVisible())
  )
}

/** Whether `window` is hidden because it was closed, which no menu command reaches. */
export function isHiddenOnClose(window: BrowserWindow): boolean {
  return hiddenOnClose.has(window)
}

/**
 * 关闭隐藏主窗口（全屏时先退出全屏再隐藏，避免 macOS 遗留空白空间），
 * 并通过统一可见性追踪器同步 `window-hidden` / `window-shown` 防止与窗口事件重复发送。
 */
export function hideOnClose(window: BrowserWindow): void {
  if (hiddenOnClose.has(window)) return
  hiddenOnClose.add(window)
  visibilityTracker.onWindowHideOnClose(window)
  window.once('show', () => {
    hiddenOnClose.delete(window)
    visibilityTracker.onWindowShow(window)
  })
  if (window.isFullScreen()) {
    window.once('leave-full-screen', () => {
      if (hiddenOnClose.has(window)) window.hide()
    })
    window.setFullScreen(false)
  } else {
    window.hide()
  }
}

// events.ts's sendEvent, which imports this module.
function tell(window: BrowserWindow, command: AppCommand): void {
  liveContents(window)?.send('app:command', command)
}

let appHiddenReader: () => boolean = () => false
let visibilityChangedListener: (() => void) | null = null

const visibilityTracker = new WindowVisibilityTracker<BrowserWindow>({
  getWindows: appWindows,
  isHiddenOnClose,
  isAppHidden: () => appHiddenReader(),
  isWindowFocused: (window) => isWindowFocusActive(window),
  sendCommand: (window, kind, detail) =>
    tell(
      window,
      kind === 'window-hidden' && detail?.blurredOnly ? { kind, blurredOnly: true } : { kind },
    ),
  onOscillationDetected: (window) => {
    log.warn(`Damping rapid hide/show oscillation on window ${window.id}`)
  },
  onVisibilityChanged: () => visibilityChangedListener?.(),
})

const focusTracker = new WindowFocusTracker<BrowserWindow>({
  getWindows: appWindows,
  sendFocus: (window, focused) => {
    liveContents(window)?.send('window:focus', focused)
  },
})

setWindowChildFocusHooks({
  onChildFocus: (window: FocusableWindow) => {
    visibilityTracker.onChildViewFocus(window as BrowserWindow)
    focusTracker.onChildViewFocus(window as BrowserWindow)
  },
  onChildBlur: (window: FocusableWindow) => {
    visibilityTracker.onChildViewBlur(window as BrowserWindow)
    focusTracker.onChildViewBlur(window as BrowserWindow)
  },
})

/** 当前应用是否处于整体隐藏态（例如 macOS ⌘+H 或「隐藏其他」）。 */
export function isAppHidden(): boolean {
  return visibilityTracker.isAppHidden()
}

/** 聚合判断当前是否存在至少一个可见主窗口。 */
export function hasVisibleAppWindow(): boolean {
  return visibilityTracker.hasVisibleWindow()
}

export interface WatchWindowVisibilityOptions {
  app: AppVisibilitySource
  systemPreferences?: MacLocalNotificationSource
  onChange?: () => void
  platform?: NodeJS.Platform
}

/**
 * 挂载应用级隐藏/恢复监听（macOS ⌘+H / Hide Others / Show All），
 * 同步主窗口 `window-hidden` / `window-shown` 状态并触发外部可见性回调。
 */
export function watchWindowVisibility({
  app,
  systemPreferences,
  onChange,
  platform = process.platform,
}: WatchWindowVisibilityOptions): () => void {
  const reader = (): boolean => platform === 'darwin' && app.isHidden?.() === true
  appHiddenReader = reader
  visibilityChangedListener = onChange ?? null
  const detach = attachAppVisibilityListeners({
    platform,
    app,
    systemPreferences,
    tracker: visibilityTracker,
  })
  const onBecomeActive = (): void => focusTracker.onAppBecomeActive()
  const onResignActive = (): void => focusTracker.onAppResignActive()
  if (platform === 'darwin') {
    app.on('did-become-active', onBecomeActive)
    app.on('did-resign-active', onResignActive)
  }
  return () => {
    detach()
    if (platform === 'darwin') {
      app.off('did-become-active', onBecomeActive)
      app.off('did-resign-active', onResignActive)
    }
    if (appHiddenReader === reader) appHiddenReader = () => false
    if (visibilityChangedListener === (onChange ?? null)) visibilityChangedListener = null
    visibilityTracker.resetAppHidden()
    focusTracker.dispose()
  }
}

let beforeShowWindowListener: ((window: BrowserWindow) => void) | null = null
let windowHistoryHandler: ((window: BrowserWindow, direction: HistoryDirection) => boolean) | null =
  null

/** 注册主窗口恢复显示前的回调，用于在展示前提前冲刷隐藏态积压的流式补丁。 */
export function setBeforeShowWindow(listener: ((window: BrowserWindow) => void) | null): void {
  beforeShowWindowListener = listener
}

/**
 * Registers a handler invoked before forwarding window-level back/forward navigation (`swipe` /
 * `app-command`) to the renderer. Returning `true` marks the event handled (e.g. focused built-in
 * browser `WebContentsView`).
 */
export function setWindowHistoryHandler(
  handler: ((window: BrowserWindow, direction: HistoryDirection) => boolean) | null,
): void {
  windowHistoryHandler = handler
}

/**
 * Brings the main window forward, creating it if every window was closed. One that has not been up
 * yet shows once its page has drawn, never empty.
 */
export function showMainWindow(): BrowserWindow {
  return bringForward(mainWindow() ?? createMainWindow())
}

/**
 * What a click on the Dock icon shows. macOS brings the app's windows forward by itself, so a
 * session's or tab's window the user was in stays in front, unless the main one is out of sight.
 */
export function showOnActivate(): void {
  const main = mainWindow()
  const seen = main !== null && main.isVisible() && !main.isMinimized()
  if (seen && lastFocused && isOwnWindow(lastFocused) && isFrontWindow(lastFocused)) return
  showMainWindow()
}

/** Shows one of the app's windows and gives it the focus. */
export function bringForward(window: BrowserWindow): BrowserWindow {
  const opening = openings.get(window)
  if (revivePage(window, opening && (() => opening.showNow()))) return window
  beforeShowWindowListener?.(window)
  if (opening?.request()) return window
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
  return window
}

/**
 * Puts a window that only the tray icon could bring back on the taskbar, once that icon is gone.
 * The macOS Dock brings one back by itself.
 */
function showHiddenInTaskbar(): void {
  if (process.platform === 'darwin') return
  const window = currentWindow()
  if (!window) createMainWindow('minimized')
  else if (!window.isVisible()) window.minimize()
}

/** Shows or removes the tray icon as the setting says, and keeps a hidden window within reach. */
export function setTrayIcon(
  tray: { readonly visible: boolean; setVisible(visible: boolean): void },
  shown: boolean,
  quitting: boolean,
): void {
  const had = tray.visible
  tray.setVisible(shown)
  if (had && !shown && !quitting) showHiddenInTaskbar()
}

/**
 * Reloads an app main window's own index page without restarting background hosts. Runs
 * `onBeforeReload` first (for example, to hide covering native browser views).
 */
export function reloadMainWindow(
  window: BrowserWindow | null,
  onBeforeReload?: (window: BrowserWindow) => void,
): boolean {
  if (!window || !liveContents(window) || panels.has(window)) return false
  onBeforeReload?.(window)
  // Read after the callback, which may do anything to the window.
  const contents = liveContents(window)
  if (!contents) return false
  const url = typeof contents.getURL === 'function' ? contents.getURL() : ''
  const crashed = typeof contents.isCrashed === 'function' && contents.isCrashed()
  if (rendererPage(url) === 'index' && !crashed) {
    contents.reload()
  } else {
    void loadRenderer(window, 'index', crashed ? PAGE_RECOVERY_HASH : undefined).catch(
      (error: unknown) => log.error('Could not reload the renderer', error),
    )
  }
  return true
}

export function openIfExternal(url: string): void {
  const protocol = URL.parse(url)?.protocol
  if (protocol === 'https:' || protocol === 'http:') void shell.openExternal(url)
}
