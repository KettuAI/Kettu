import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppCommand } from '@shared/ipc'
import { MAC_APP_DID_HIDE_NOTIFICATION, MAC_APP_DID_UNHIDE_NOTIFICATION } from './window-visibility'

const harness = vi.hoisted(() => ({
  windows: [] as MockBrowserWindow[],
  focused: null as MockBrowserWindow | null,
  nativeThemeListeners: new Set<() => void>(),
  shouldUseDarkColors: false,
  themeSource: 'system' as 'system' | 'light' | 'dark',
}))

class MockWebContents extends EventEmitter {
  destroyed = false
  loading = false
  sentCommands: AppCommand[] = []
  sentFullScreens: boolean[] = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoading(): boolean {
    return this.loading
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
  readonly options: Record<string, unknown>
  readonly vibrancyCalls: unknown[] = []
  readonly backgroundColorCalls: string[] = []
  readonly titleBarOverlayCalls: { color: string; symbolColor: string; height: number }[] = []
  visible = false
  minimized = false
  fullScreen = false
  destroyed = false

  constructor(options: Record<string, unknown> = {}) {
    super()
    this.options = options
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
  setVibrancy(type: unknown): void {
    this.vibrancyCalls.push(type)
  }
  setBackgroundColor(color: string): void {
    this.backgroundColorCalls.push(color)
  }
  setWindowButtonPosition(): void {}
  setTitleBarOverlay(overlay: { color: string; symbolColor: string; height: number }): void {
    this.titleBarOverlayCalls.push(overlay)
  }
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
    get shouldUseDarkColors() {
      return harness.shouldUseDarkColors
    },
    set shouldUseDarkColors(value: boolean) {
      harness.shouldUseDarkColors = value
    },
    get themeSource() {
      return harness.themeSource
    },
    set themeSource(value: 'system' | 'light' | 'dark') {
      harness.themeSource = value
    },
    on: (event: string, listener: () => void) => {
      if (event === 'updated') harness.nativeThemeListeners.add(listener)
    },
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
  WIN32_THEME_OVERLAY_FALLBACK_MS,
  applyWindowTheme,
  applyZoom,
  backgroundColor,
  configureWindows,
  createMainWindow,
  hasVisibleAppWindow,
  hideOnClose,
  isAppHidden,
  isHiddenOnClose,
  markPanel,
  syncWindowColorMode,
  watchTheme,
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
    harness.shouldUseDarkColors = false
    harness.themeSource = 'system'
    harness.nativeThemeListeners.clear()
    applyWindowTheme(null)
    configureWindows({ state: createMockWindowState(), systemLocale: 'zh-CN' })
  })

  afterEach(() => {
    stopWatch?.()
    stopWatch = null
    for (const win of [...harness.windows]) {
      win.closeAndDestroy()
    }
    harness.windows.length = 0
    harness.focused = null
    harness.shouldUseDarkColors = false
    harness.nativeThemeListeners.clear()
    applyZoom(1)
    applyWindowTheme(null)
    vi.useRealTimers()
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

  it('macOS 主窗口不启用 vibrancy/visualEffectState，且显隐生命周期不再调用 setVibrancy', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const macWin = createMainWindow('window') as unknown as MockBrowserWindow
      expect(macWin.options['vibrancy']).toBeUndefined()
      expect(macWin.options['visualEffectState']).toBeUndefined()
      expect(macWin.options['backgroundColor']).toBe('#f8f8f8')

      macWin.hide()
      macWin.minimize()
      macWin.restore()
      macWin.show()
      expect(macWin.vibrancyCalls).toEqual([])

      const hiddenMacWin = createMainWindow('hidden') as unknown as MockBrowserWindow
      expect(hiddenMacWin.options['vibrancy']).toBeUndefined()
      expect(hiddenMacWin.vibrancyCalls).toEqual([])
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('macOS 主窗口背景色随系统浅暗模式与自定义主题实时同步，保持零白闪', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      watchTheme()
      const macWin = createMainWindow('window') as unknown as MockBrowserWindow
      expect(backgroundColor()).toBe('#f8f8f8')
      expect(macWin.options['backgroundColor']).toBe('#f8f8f8')

      // 切换系统为深色模式：实时重刷不透明背景色为深色 --bg-sidebar
      harness.shouldUseDarkColors = true
      for (const listener of harness.nativeThemeListeners) listener()
      expect(backgroundColor()).toBe('#0e0e10')
      expect(macWin.backgroundColorCalls).toEqual(['#0e0e10'])

      // 应用自定义主题：同步主题中定义的深/浅 bg-sidebar
      applyWindowTheme({
        version: '1.0.0',
        name: 'Custom Desk',
        light: { colors: { 'bg-sidebar': '#f0ece6' } },
        dark: { colors: { 'bg-sidebar': '#181a1f' } },
      })
      expect(backgroundColor()).toBe('#181a1f')
      expect(macWin.backgroundColorCalls).toEqual(['#0e0e10', '#181a1f'])

      // 切回浅色模式：同步自定义主题的浅色 bg-sidebar
      harness.shouldUseDarkColors = false
      for (const listener of harness.nativeThemeListeners) listener()
      expect(backgroundColor()).toBe('#f0ece6')
      expect(macWin.backgroundColorCalls).toEqual(['#0e0e10', '#181a1f', '#f0ece6'])

      // 恢复内置主题：回到默认浅色 --bg-sidebar
      applyWindowTheme(null)
      expect(backgroundColor()).toBe('#f8f8f8')
      expect(macWin.backgroundColorCalls).toEqual(['#0e0e10', '#181a1f', '#f0ece6', '#f8f8f8'])
      expect(macWin.titleBarOverlayCalls).toEqual([])
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('Windows 主窗口使用透明 titleBarOverlay，切换明暗主题时等待渲染翻转帧再更新 symbolColor 避免抢跑', () => {
    vi.useFakeTimers()
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      watchTheme()
      harness.shouldUseDarkColors = true
      const win = createMainWindow('window') as unknown as MockBrowserWindow
      win.show()

      // 创建时窗口底色保持不透明深色，titleBarOverlay 底色设为透明 #00000000
      expect(win.options['backgroundColor']).toBe('#0e0e10')
      expect(win.options['titleBarOverlay']).toEqual({
        color: '#00000000',
        symbolColor: '#e8ecf1',
        height: 40,
      })

      // 切换至浅色：nativeTheme updated 时绝不提前抢跑改 symbolColor 或底色
      harness.shouldUseDarkColors = false
      for (const listener of harness.nativeThemeListeners) listener()
      expect(win.titleBarOverlayCalls).toEqual([])
      expect(win.backgroundColorCalls).toEqual([])

      // 等待翻转帧期间调整缩放，仅更新高度并保留当前深色 symbolColor，不提前泄露浅色图标
      applyZoom(1.25)
      expect(win.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 50 },
      ])

      // 渲染端在 View Transition ready 帧上报 light，主进程此时才同步更新浅色 symbolColor 与底色
      syncWindowColorMode(win as unknown as Electron.BrowserWindow, 'light')
      expect(win.backgroundColorCalls).toEqual(['#f8f8f8'])
      expect(win.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 50 },
        { color: '#00000000', symbolColor: '#10161e', height: 50 },
      ])

      // 已同步完成后兜底定时器已被清除，推进时间不再重复触发
      vi.advanceTimersByTime(WIN32_THEME_OVERLAY_FALLBACK_MS + 100)
      expect(win.titleBarOverlayCalls).toHaveLength(2)
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('Windows 渲染端超时未回传时由兜底定时器自动同步，且不可见/最小化/加载中窗口立即同步', () => {
    vi.useFakeTimers()
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      watchTheme()
      const visibleWin = createMainWindow('window') as unknown as MockBrowserWindow
      visibleWin.show()

      const hiddenWin = createMainWindow('hidden') as unknown as MockBrowserWindow
      const minimizedWin = createMainWindow('window') as unknown as MockBrowserWindow
      minimizedWin.show()
      minimizedWin.minimize()

      const loadingWin = createMainWindow('window') as unknown as MockBrowserWindow
      loadingWin.show()
      loadingWin.webContents.loading = true

      // 切换至深色：隐藏、最小化与加载中窗口立即同步，可见已加载窗口等待翻转帧
      harness.shouldUseDarkColors = true
      for (const listener of harness.nativeThemeListeners) listener()

      expect(visibleWin.titleBarOverlayCalls).toEqual([])
      expect(hiddenWin.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 40 },
      ])
      expect(minimizedWin.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 40 },
      ])
      expect(loadingWin.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 40 },
      ])

      // 超时前仍未提前刷新，达到兜底超时后自动补齐深色符号
      vi.advanceTimersByTime(WIN32_THEME_OVERLAY_FALLBACK_MS - 1)
      expect(visibleWin.titleBarOverlayCalls).toEqual([])

      vi.advanceTimersByTime(1)
      expect(visibleWin.backgroundColorCalls).toEqual(['#0e0e10'])
      expect(visibleWin.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#e8ecf1', height: 40 },
      ])
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('Windows 支持自定义主题符号色、多窗口独立同步，且关闭窗口后自动清理兜底定时器', () => {
    vi.useFakeTimers()
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      watchTheme()
      applyWindowTheme({
        version: '1.0.0',
        name: 'Warm Paper',
        light: { colors: { 'bg-sidebar': '#f0ece6', 'text-primary': '#221f1c' } },
        dark: { colors: { 'bg-sidebar': '#181a1f', 'text-primary': '#f4efe6' } },
      })

      const w1 = createMainWindow('window') as unknown as MockBrowserWindow
      const w2 = createMainWindow('window') as unknown as MockBrowserWindow
      w1.show()
      w2.show()
      expect(w1.options['titleBarOverlay']).toEqual({
        color: '#00000000',
        symbolColor: '#221f1c',
        height: 40,
      })

      // 切换至深色：w1 先完成翻转帧同步，w2 暂未同步也不受影响；随后关闭 w2，定时器应清理不报错
      harness.shouldUseDarkColors = true
      for (const listener of harness.nativeThemeListeners) listener()
      syncWindowColorMode(w1 as unknown as Electron.BrowserWindow, 'dark')

      expect(w1.titleBarOverlayCalls).toEqual([
        { color: '#00000000', symbolColor: '#f4efe6', height: 40 },
      ])
      expect(w2.titleBarOverlayCalls).toEqual([])

      w2.closeAndDestroy()
      vi.advanceTimersByTime(WIN32_THEME_OVERLAY_FALLBACK_MS + 100)
      expect(w2.titleBarOverlayCalls).toEqual([])
    } finally {
      platformSpy.mockRestore()
    }
  })

  it('非 Windows 平台（macOS 与 Linux）无副作用，且面板窗口忽略 syncWindowColorMode', () => {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    try {
      watchTheme()
      const linuxWin = createMainWindow('window') as unknown as MockBrowserWindow
      linuxWin.show()
      expect(linuxWin.options['titleBarOverlay']).toEqual({
        color: '#f8f8f8',
        symbolColor: '#10161e',
        height: 40,
      })

      // Linux 保持原有即时更新行为与不透明底色，且 syncWindowColorMode 为空操作
      harness.shouldUseDarkColors = true
      for (const listener of harness.nativeThemeListeners) listener()
      expect(linuxWin.titleBarOverlayCalls).toEqual([
        { color: '#0e0e10', symbolColor: '#e8ecf1', height: 40 },
      ])

      syncWindowColorMode(linuxWin as unknown as Electron.BrowserWindow, 'light')
      expect(linuxWin.titleBarOverlayCalls).toHaveLength(1)

      // macOS 下 syncWindowColorMode 同样无副作用
      platformSpy.mockReturnValue('darwin')
      const macWin = createMainWindow('window') as unknown as MockBrowserWindow
      macWin.show()
      syncWindowColorMode(macWin as unknown as Electron.BrowserWindow, 'light')
      expect(macWin.titleBarOverlayCalls).toEqual([])
      expect(macWin.backgroundColorCalls).toEqual([])

      // Windows 下面板/覆盖层窗口不受 syncWindowColorMode 影响
      platformSpy.mockReturnValue('win32')
      const panel = new MockBrowserWindow()
      panel.show()
      markPanel(panel as unknown as Electron.BrowserWindow)
      syncWindowColorMode(panel as unknown as Electron.BrowserWindow, 'light')
      expect(panel.titleBarOverlayCalls).toEqual([])
      expect(panel.backgroundColorCalls).toEqual([])
    } finally {
      platformSpy.mockRestore()
    }
  })
})
