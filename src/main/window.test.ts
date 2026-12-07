import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppCommand } from '@shared/ipc'
import { MAC_APP_DID_HIDE_NOTIFICATION, MAC_APP_DID_UNHIDE_NOTIFICATION } from './window-visibility'

const harness = vi.hoisted(() => ({
  windows: [] as MockBrowserWindow[],
  focused: null as MockBrowserWindow | null,
}))

class MockWebContents extends EventEmitter {
  destroyed = false
  sentCommands: AppCommand[] = []
  sentFullScreens: boolean[] = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, payload: unknown): void {
    if (channel === 'app:command') this.sentCommands.push(payload as AppCommand)
    if (channel === 'window:fullscreen') this.sentFullScreens.push(Boolean(payload))
  }

  setZoomFactor(): void {}
  setWindowOpenHandler(): void {}
}

class MockBrowserWindow extends EventEmitter {
  readonly webContents = new MockWebContents()
  visible = false
  minimized = false
  fullScreen = false
  destroyed = false

  constructor() {
    super()
    harness.windows.push(this)
  }

  static getAllWindows(): MockBrowserWindow[] {
    return harness.windows
  }

  static getFocusedWindow(): MockBrowserWindow | null {
    return harness.focused
  }

  static fromWebContents(contents: MockWebContents): MockBrowserWindow | null {
    return harness.windows.find((win) => win.webContents === contents) ?? null
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible
  }

  isMinimized(): boolean {
    return this.minimized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }

  isFocused(): boolean {
    return harness.focused === this
  }

  isMaximized(): boolean {
    return false
  }

  getNormalBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 0, y: 0, width: 1200, height: 800 }
  }

  setAlwaysOnTop(): void {}
  setVibrancy(): void {}
  setBackgroundColor(): void {}
  setWindowButtonPosition(): void {}
  setTitleBarOverlay(): void {}
  maximize(): void {}

  show(): void {
    this.visible = true
    this.emit('show')
  }

  hide(): void {
    this.visible = false
    this.emit('hide')
  }

  minimize(): void {
    this.minimized = true
    this.emit('minimize')
  }

  restore(): void {
    this.minimized = false
    this.emit('restore')
  }

  focus(): void {
    harness.focused = this
    this.emit('focus')
  }

  setFullScreen(flag: boolean): void {
    this.fullScreen = flag
  }

  finishLeaveFullScreen(): void {
    this.fullScreen = false
    this.emit('leave-full-screen')
  }

  closeAndDestroy(): void {
    this.destroyed = true
    this.visible = false
    const idx = harness.windows.indexOf(this)
    if (idx >= 0) harness.windows.splice(idx, 1)
    if (harness.focused === this) harness.focused = null
    this.emit('closed')
  }
}

vi.mock('electron', () => ({
  BaseWindow: class {},
  BrowserWindow: MockBrowserWindow,
  nativeTheme: {
    shouldUseDarkColors: false,
    themeSource: 'system',
    on: vi.fn(),
  },
  screen: {
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  shell: {
    openExternal: vi.fn(),
  },
}))

vi.mock('./app-icon', () => ({
  applyWindowAppIcon: vi.fn(),
  currentWindowIcon: () => null,
}))

vi.mock('./context-menu', () => ({
  attachContextMenu: vi.fn(),
}))

vi.mock('./page-recovery', () => ({
  revivePage: () => false,
  watchPage: vi.fn(),
}))

vi.mock('./renderer', () => ({
  loadRenderer: vi.fn(async () => {}),
  rendererPage: () => 'index',
}))

const {
  configureWindows,
  createMainWindow,
  hasVisibleAppWindow,
  hideOnClose,
  isAppHidden,
  isHiddenOnClose,
  markPanel,
  watchWindowVisibility,
} = await import('./window')

function createMockWindowState() {
  return {
    placement: () => ({ bounds: { x: 0, y: 0, width: 1200, height: 800 }, maximized: false }),
    track: vi.fn(),
    flush: vi.fn(async () => {}),
  } as unknown as Parameters<typeof configureWindows>[0]['state']
}

function commandKinds(win: MockBrowserWindow): string[] {
  return win.webContents.sentCommands.map((cmd) => cmd.kind)
}

describe('window.ts 主窗口可见性同步接线', () => {
  let stopWatch: (() => void) | null = null

  beforeEach(() => {
    harness.windows.length = 0
    harness.focused = null
    configureWindows({ state: createMockWindowState(), systemLocale: 'zh-CN' })
  })

  afterEach(() => {
    stopWatch?.()
    stopWatch = null
    harness.windows.length = 0
    harness.focused = null
  })

  it('主窗口最小化/恢复、隐藏/显示与红叉 hideOnClose（含全屏）均准确同步且无重复发送', () => {
    const win = createMainWindow('window') as unknown as MockBrowserWindow
    // 普通启动：ready-to-show 前 did-finish-load 不误发，show 后无多余 window-shown
    win.webContents.emit('did-finish-load')
    win.emit('ready-to-show')
    expect(commandKinds(win)).toEqual([])
    expect(hasVisibleAppWindow()).toBe(true)

    // 最小化（⌘+M）-> 发送 window-hidden；恢复 -> 发送 window-shown
    win.minimize()
    expect(commandKinds(win)).toEqual(['window-hidden'])
    expect(hasVisibleAppWindow()).toBe(false)

    win.restore()
    win.show()
    expect(commandKinds(win)).toEqual(['window-hidden', 'window-shown'])
    expect(hasVisibleAppWindow()).toBe(true)

    // 全屏关闭隐藏（红叉/⌘+W）：立刻发送 window-hidden，退出全屏后 window.hide() 不重复发送
    win.fullScreen = true
    hideOnClose(win as unknown as Electron.BrowserWindow)
    expect(isHiddenOnClose(win as unknown as Electron.BrowserWindow)).toBe(true)
    expect(commandKinds(win)).toEqual(['window-hidden', 'window-shown', 'window-hidden'])
    expect(hasVisibleAppWindow()).toBe(false)

    win.finishLeaveFullScreen()
    expect(win.visible).toBe(false)
    expect(commandKinds(win)).toEqual(['window-hidden', 'window-shown', 'window-hidden'])

    // 重新展示：清除 hiddenOnClose 并仅发送一次 window-shown
    win.show()
    expect(isHiddenOnClose(win as unknown as Electron.BrowserWindow)).toBe(false)
    expect(commandKinds(win)).toEqual([
      'window-hidden',
      'window-shown',
      'window-hidden',
      'window-shown',
    ])
    expect(hasVisibleAppWindow()).toBe(true)
  })

  it('支持静默隐藏启动与最小化启动', () => {
    const hiddenWin = createMainWindow('hidden') as unknown as MockBrowserWindow
    hiddenWin.emit('ready-to-show')
    hiddenWin.webContents.emit('did-finish-load')
    expect(commandKinds(hiddenWin)).toEqual(['window-hidden'])
    expect(hasVisibleAppWindow()).toBe(false)

    const minWin = createMainWindow('minimized') as unknown as MockBrowserWindow
    minWin.webContents.emit('did-finish-load')
    minWin.emit('ready-to-show')
    expect(commandKinds(minWin)).toEqual(['window-hidden'])
    expect(hasVisibleAppWindow()).toBe(false)
  })

  it('macOS ⌘+H 应用隐藏/恢复与多窗口可见性聚合（自动忽略面板窗口）', () => {
    const w1 = createMainWindow('window') as unknown as MockBrowserWindow
    const w2 = createMainWindow('window') as unknown as MockBrowserWindow
    w1.emit('ready-to-show')
    w2.emit('ready-to-show')

    // 添加一个非主窗口（托盘面板），验证其不参与主窗口可见性聚合与命令下发
    const panel = new MockBrowserWindow()
    panel.visible = true
    markPanel(panel as unknown as Electron.BrowserWindow)

    let appHidden = false
    const appEmitter = new EventEmitter()
    const app = Object.assign(appEmitter, { isHidden: () => appHidden })
    const localListeners = new Map<string, () => void>()
    const systemPreferences = {
      subscribeLocalNotification: (event: string | null, cb: () => void) => {
        if (event) localListeners.set(event, cb)
        return localListeners.size
      },
      unsubscribeLocalNotification: vi.fn(),
    }
    const onChange = vi.fn()

    stopWatch = watchWindowVisibility({
      app,
      systemPreferences,
      onChange,
      platform: 'darwin',
    })

    // w1 最小化但 w2 仍可见：不误判全局无可见主窗口
    w1.minimize()
    expect(commandKinds(w1)).toEqual(['window-hidden'])
    expect(commandKinds(w2)).toEqual([])
    expect(hasVisibleAppWindow()).toBe(true)

    // macOS ⌘+H 隐藏应用：仅给仍可见的 w2 发 window-hidden，w1 不重复，面板不受影响
    appHidden = true
    localListeners.get(MAC_APP_DID_HIDE_NOTIFICATION)?.()
    appEmitter.emit('did-resign-active')
    expect(isAppHidden()).toBe(true)
    expect(commandKinds(w1)).toEqual(['window-hidden'])
    expect(commandKinds(w2)).toEqual(['window-hidden'])
    expect(commandKinds(panel)).toEqual([])
    expect(hasVisibleAppWindow()).toBe(false)

    // 取消隐藏应用：w2 恢复可见并收到 window-shown，w1 仍最小化不误发
    appHidden = false
    localListeners.get(MAC_APP_DID_UNHIDE_NOTIFICATION)?.()
    appEmitter.emit('did-become-active')
    expect(isAppHidden()).toBe(false)
    expect(commandKinds(w2)).toEqual(['window-hidden', 'window-shown'])
    expect(commandKinds(w1)).toEqual(['window-hidden'])
    expect(hasVisibleAppWindow()).toBe(true)

    // 关闭 w2 后仅剩最小化的 w1（面板仍 visible）：全局无可见主窗口
    w2.closeAndDestroy()
    expect(hasVisibleAppWindow()).toBe(false)

    // 还原 w1：恢复 window-shown 且全局恢复有可见主窗口
    w1.restore()
    expect(commandKinds(w1)).toEqual(['window-hidden', 'window-shown'])
    expect(hasVisibleAppWindow()).toBe(true)
    expect(onChange).toHaveBeenCalled()
  })

  it('macOS 主窗口在进入/退出原生全屏与页面加载完成时同步 window:fullscreen，非 macOS 不发送', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const macWin = createMainWindow('window') as unknown as MockBrowserWindow
      macWin.fullScreen = true
      macWin.webContents.emit('did-finish-load')
      macWin.emit('leave-full-screen')
      macWin.emit('enter-full-screen')
      expect(macWin.webContents.sentFullScreens).toEqual([true, false, true])

      platformSpy.mockReturnValue('win32')
      const winWin = createMainWindow('window') as unknown as MockBrowserWindow
      winWin.fullScreen = true
      winWin.webContents.emit('did-finish-load')
      winWin.emit('enter-full-screen')
      winWin.emit('leave-full-screen')
      expect(winWin.webContents.sentFullScreens).toEqual([])
    } finally {
      platformSpy.mockRestore()
    }
  })
})
