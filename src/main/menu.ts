import { app, BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron'
import type { AppCommand } from '@shared/ipc'
import type { ZoomLevel, ZoomStep } from '@shared/settings'
import {
  menuRegistersAcceleratorOnMac,
  resolveShortcut,
  toElectronAccelerator,
  type CustomizableShortcutId,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { isDebugRun } from './debug-mode'
import { sendCommand, sendEvent } from './events'
import { buildGitMenuItem, takeGitMenuStateForInstall } from './git-menu'
import { t } from './i18n'
import { liveContents } from './live-contents'
import {
  currentWindow,
  isDevToolsWindow,
  isHiddenOnClose,
  isPanelWindow,
  isScreenWindow,
} from './window'

export interface MenuDeps {
  checkForUpdates(): void
  /** Whether a session's page holds the keyboard focus, which the renderer cannot see. */
  browserFocused(): boolean
  /** Toggles DevTools for a focused built-in browser view; returns true when handled. */
  toggleBrowserDevTools?(): boolean
  /** Zooms every window a step and returns the zoom now set. */
  zoom(step: ZoomStep): ZoomLevel
  /** 读取当前主窗口是否处于置顶状态，用于渲染窗口菜单勾选态。 */
  alwaysOnTop(): boolean
  /** 切换主窗口置顶状态。 */
  toggleAlwaysOnTop(): void
  /** 读取当前自定义快捷键覆写表，用于动态同步 macOS 菜单加速器。 */
  shortcuts?(): CustomShortcutOverrides
  enterThemeSafeMode?(): void
  /** Reloads the target main window without restarting background hosts. */
  reloadWindow?(window: BrowserWindow | null): void
  /** Restarts Kettu through the main quit/restart flow. */
  restart?(): void
  /** Hides the focused menu bar panel (macOS Cmd+W while the panel has focus). */
  hidePanel?(): void
  reportProblem(): void
}

// A second Mod+Q within this long quits; the first only shows a hint.
export const QUIT_PRESS_MS = 2000
let quitHintExpiresAt = 0
let quitHintWindow: BrowserWindow | null = null

export interface QuitByShortcutOptions {
  /** 是否由键盘快捷键触发（菜单点击直接退出，不弹二次按键提示）。 */
  triggeredByAccelerator?: boolean
  /** 触发该快捷键的目标主窗口；缺省时回退到当前聚焦窗口。 */
  window?: BrowserWindow | null
}

/**
 * 快捷键触发的二次按键退出（macOS Cmd+Q / Windows & Linux Ctrl+Q）：
 * 当窗口不可见、最小化、非快捷键触发或仍在倒计时窗口内再次按下时直接退出；否则显示 2 秒居中提示。
 */
export function requestQuitByShortcut(options?: QuitByShortcutOptions): void {
  const candidate =
    options?.window && !options.window.isDestroyed() ? options.window : currentWindow()
  const now = Date.now()
  const seen = !!candidate && candidate.isVisible() && !candidate.isMinimized()
  const armed = now < quitHintExpiresAt
  const byShortcut = options?.triggeredByAccelerator ?? true
  if (!byShortcut || !seen || armed) {
    if (armed) {
      sendEvent(liveContents(quitHintWindow), 'app:command', { kind: 'quit-hint', countdown: null })
      if (seen && candidate !== quitHintWindow) {
        sendEvent(liveContents(candidate), 'app:command', { kind: 'quit-hint', countdown: null })
      }
    }
    quitHintExpiresAt = 0
    quitHintWindow = null
    app.quit()
    return
  }
  quitHintExpiresAt = now + QUIT_PRESS_MS
  quitHintWindow = candidate
  sendEvent(liveContents(candidate), 'app:command', {
    kind: 'quit-hint',
    countdown: { expiresAt: quitHintExpiresAt, duration: QUIT_PRESS_MS },
  })
}

/** Sends a command to the current window only; without one there is nothing to act on. */
function toCurrentWindow(command: AppCommand): void {
  const focused = BrowserWindow.getFocusedWindow()
  // The main window does not act on a shortcut pressed in front of another computer's screen.
  if (focused && isScreenWindow(focused)) return
  const window = currentWindow()
  // A window closing hid acts on nothing, as one that was gone did not.
  if (window && !isHiddenOnClose(window)) sendEvent(liveContents(window), 'app:command', command)
}

/**
 * macOS gets a real menu, which also makes copy, paste and undo work in text fields. Windows and
 * Linux have none: the window draws its own controls and the renderer handles the shortcuts.
 * Every item carries a label, because Electron's role labels are English only; call it again when
 * the language changes.
 */
export function installMenu(deps: MenuDeps): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
    return
  }
  const name = app.name
  const shortcutOverrides = deps.shortcuts?.()
  // 动态解析菜单加速器：未覆写的默认 Mod 项保持原生注册，用户覆写或非 Mod 项仅展示提示并交由渲染进程做焦点隔离。
  const menuAccelerator = (
    id: CustomizableShortcutId,
  ): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> => {
    const binding = resolveShortcut(id, shortcutOverrides)
    const accelerator = toElectronAccelerator(binding, 'darwin')
    return menuRegistersAcceleratorOnMac(id, shortcutOverrides)
      ? { accelerator }
      : { accelerator, registerAccelerator: false }
  }
  const zoomBy = (step: ZoomStep): void =>
    toCurrentWindow({ kind: 'zoom-hint', zoom: deps.zoom(step) })
  const toggleDevToolsItem: MenuItemConstructorOptions = {
    label: t('menu.toggleDevTools'),
    accelerator: 'Alt+Cmd+I',
    click: (_item, win) => {
      if (deps.toggleBrowserDevTools?.()) return
      if (win && isDevToolsWindow(win)) {
        win.close()
        return
      }
      if (win instanceof BrowserWindow) liveContents(win)?.toggleDevTools()
    },
  }
  const reloadWindowItem: MenuItemConstructorOptions | null = deps.reloadWindow
    ? {
        label: t('menu.reloadWindow'),
        click: (_item, win) => deps.reloadWindow?.(win instanceof BrowserWindow ? win : null),
      }
    : null
  // An installed build opens developer tools only in a debug run; Reload Window stays available
  // as a main-process recovery action that keeps background hosts running.
  const development: MenuItemConstructorOptions[] = !app.isPackaged
    ? [
        { type: 'separator' },
        { role: 'reload', label: t('menu.reload') },
        { role: 'forceReload', label: t('menu.forceReload') },
        toggleDevToolsItem,
      ]
    : [
        ...(reloadWindowItem || isDebugRun() ? [{ type: 'separator' as const }] : []),
        ...(reloadWindowItem ? [reloadWindowItem] : []),
        ...(isDebugRun() ? [toggleDevToolsItem] : []),
      ]
  const template: MenuItemConstructorOptions[] = [
    {
      label: name,
      submenu: [
        { role: 'about', label: t('menu.about', { name }) },
        {
          label: t('menu.checkForUpdates'),
          click: () => {
            sendCommand({ kind: 'open-settings', section: 'updates' })
            deps.checkForUpdates()
          },
        },
        { type: 'separator' },
        {
          label: t('menu.settings'),
          ...menuAccelerator('settings'),
          click: () => sendCommand({ kind: 'open-settings' }),
        },
        { type: 'separator' },
        { role: 'services', label: t('menu.services') },
        { type: 'separator' },
        { role: 'hide', label: t('menu.hide', { name }) },
        { role: 'hideOthers', label: t('menu.hideOthers') },
        { role: 'unhide', label: t('menu.showAll') },
        { type: 'separator' },
        ...(deps.restart
          ? [
              {
                id: 'app.restart',
                label: t('menu.restart', { name }),
                click: () => deps.restart?.(),
              },
            ]
          : []),
        {
          label: t('menu.quit', { name }),
          accelerator: 'Cmd+Q',
          click: (_item, _window, event) =>
            requestQuitByShortcut({ triggeredByAccelerator: event.triggeredByAccelerator }),
        },
      ],
    },
    {
      label: t('menu.file'),
      submenu: [
        {
          label: t('menu.openProject'),
          ...menuAccelerator('openProject'),
          click: () => sendCommand({ kind: 'open-project' }),
        },
        {
          label: t('menu.newSession'),
          ...menuAccelerator('newSession'),
          click: () => sendCommand({ kind: 'new-session' }),
        },
        {
          label: t('menu.newSessionNoProject'),
          ...menuAccelerator('newSessionNoProject'),
          click: () => sendCommand({ kind: 'new-session-no-project' }),
        },
        { type: 'separator' },
        {
          label: t('menu.close'),
          accelerator: 'Cmd+W',
          click: (_item, win) => {
            if (win && (isDevToolsWindow(win) || isScreenWindow(win))) {
              win.close()
              return
            }
            if (win instanceof BrowserWindow && isPanelWindow(win)) {
              deps.hidePanel?.()
              return
            }
            toCurrentWindow(
              deps.browserFocused() ? { kind: 'close', browser: true } : { kind: 'close' },
            )
          },
        },
      ],
    },
    {
      // The items of Electron's editMenu role on macOS.
      label: t('menu.edit'),
      submenu: [
        { role: 'undo', label: t('menu.undo') },
        { role: 'redo', label: t('menu.redo') },
        { type: 'separator' },
        { role: 'cut', label: t('menu.cut') },
        { role: 'copy', label: t('menu.copy') },
        { role: 'paste', label: t('menu.paste') },
        { role: 'pasteAndMatchStyle', label: t('menu.pasteAndMatchStyle') },
        { role: 'delete', label: t('menu.delete') },
        { role: 'selectAll', label: t('menu.selectAll') },
        { type: 'separator' },
        {
          label: t('menu.speech'),
          submenu: [
            { role: 'startSpeaking', label: t('menu.startSpeaking') },
            { role: 'stopSpeaking', label: t('menu.stopSpeaking') },
          ],
        },
      ],
    },
    {
      label: t('menu.view'),
      submenu: [
        {
          label: t('menu.toggleSidebar'),
          ...menuAccelerator('toggleSidebar'),
          click: () => toCurrentWindow({ kind: 'toggle-sidebar' }),
        },
        {
          label: t('menu.toggleSidePanel'),
          ...menuAccelerator('toggleSidePanel'),
          click: () => toCurrentWindow({ kind: 'toggle-side-panel' }),
        },
        { type: 'separator' },
        { label: t('menu.resetZoom'), accelerator: 'Cmd+0', click: () => zoomBy(0) },
        { label: t('menu.zoomIn'), accelerator: 'Cmd+=', click: () => zoomBy(1) },
        { label: t('menu.zoomOut'), accelerator: 'Cmd+-', click: () => zoomBy(-1) },
        // Hidden twins, so each key zooms with Shift and without, as in Chrome.
        {
          label: t('menu.zoomIn'),
          accelerator: 'Cmd+Plus',
          visible: false,
          click: () => zoomBy(1),
        },
        {
          label: t('menu.zoomOut'),
          accelerator: 'Cmd+_',
          visible: false,
          click: () => zoomBy(-1),
        },
        ...development,
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('menu.toggleFullScreen') },
      ],
    },
    {
      // The page takes Cmd+[ and Cmd+] first, so these fire only for keys it leaves, and clicks.
      label: t('menu.history'),
      submenu: [
        {
          label: t('menu.back'),
          accelerator: 'Cmd+[',
          click: () => toCurrentWindow({ kind: 'go-back' }),
        },
        {
          label: t('menu.forward'),
          accelerator: 'Cmd+]',
          click: () => toCurrentWindow({ kind: 'go-forward' }),
        },
        { type: 'separator' },
        {
          label: t('menu.showAllHistory'),
          accelerator: 'Cmd+Y',
          click: () => toCurrentWindow({ kind: 'show-history' }),
        },
      ],
    },
    buildGitMenuItem(
      takeGitMenuStateForInstall(() => installMenu(deps)),
      shortcutOverrides,
      (action) => toCurrentWindow({ kind: 'git', action }),
    ),
    {
      // The items of Electron's windowMenu role on macOS; the role keeps the window list.
      role: 'windowMenu',
      label: t('menu.window'),
      submenu: [
        { role: 'minimize', label: t('menu.minimize') },
        { role: 'zoom', label: t('menu.zoom') },
        { type: 'separator' },
        {
          id: 'window.alwaysOnTop',
          label: t('menu.alwaysOnTop'),
          type: 'checkbox',
          checked: deps.alwaysOnTop(),
          ...menuAccelerator('toggleAlwaysOnTop'),
          click: () => deps.toggleAlwaysOnTop(),
        },
        { type: 'separator' },
        { role: 'front', label: t('menu.bringAllToFront') },
      ],
    },
    {
      // The role puts macOS's search field for the menus at the top.
      role: 'help',
      label: t('menu.help'),
      submenu: [
        ...(deps.enterThemeSafeMode
          ? [
              {
                label: t('menu.safeTheme'),
                accelerator: 'Cmd+Alt+Shift+T',
                click: () => deps.enterThemeSafeMode?.(),
              },
              { type: 'separator' as const },
            ]
          : []),
        { label: t('menu.reportProblem'), click: () => deps.reportProblem() },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** 同步更新 macOS 窗口菜单中「窗口置顶」复选框的勾选状态。 */
export function syncAlwaysOnTopMenu(enabled: boolean): void {
  if (process.platform !== 'darwin') return
  const item = Menu.getApplicationMenu()?.getMenuItemById('window.alwaysOnTop')
  if (item) item.checked = enabled
}
