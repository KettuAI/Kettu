import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { BrowserBounds, BrowserState } from '@shared/browser'

class FakeDebugger extends EventEmitter {
  private attached = false

  isAttached(): boolean {
    return this.attached
  }

  attach(): void {
    this.attached = true
  }

  detach(): void {
    this.attached = false
  }

  async sendCommand(): Promise<unknown> {
    return {}
  }
}

let nextContentsId = 1

class FakeWebContents extends EventEmitter {
  readonly id = nextContentsId++
  readonly debugger = new FakeDebugger()
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => {},
    goForward: () => {},
  }
  readonly loadedUrls: string[] = []
  url = ''
  title = ''
  destroyed = false
  focused = false
  devToolsTarget: FakeWebContents | null = null
  devToolsOpen = false

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url)
    this.url = url
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return false
  }

  isLoading(): boolean {
    return false
  }

  isFocused(): boolean {
    return this.focused
  }

  focus(): void {
    this.focused = true
  }

  setBackgroundThrottling(): void {}

  setWindowOpenHandler(): void {}

  setDevToolsWebContents(target: FakeWebContents): void {
    this.devToolsTarget = target
  }

  openDevTools(): void {
    this.devToolsOpen = true
  }

  closeDevTools(): void {
    this.devToolsOpen = false
  }

  stopFindInPage = vi.fn()

  close(): void {
    if (!this.destroyed) {
      this.destroyed = true
      this.emit('destroyed')
    }
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents()
  readonly visibilityChanges: boolean[] = []
  visible = false
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  radius = 0

  setVisible(visible: boolean): void {
    this.visible = visible
    this.visibilityChanges.push(visible)
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds
  }

  setBorderRadius(radius: number): void {
    this.radius = radius
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  readonly childViews = new Set<FakeWebContentsView>()
  readonly contentView = {
    addChildView: (view: FakeWebContentsView) => {
      this.childViews.add(view)
    },
    removeChildView: (view: FakeWebContentsView) => {
      this.childViews.delete(view)
    },
  }
  destroyed = false
  focused = true

  isDestroyed(): boolean {
    return this.destroyed
  }

  isFocused(): boolean {
    return this.focused
  }

  isVisible(): boolean {
    return !this.destroyed
  }

  isMinimized(): boolean {
    return false
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('closed')
  }
}

const createdViews = vi.hoisted(() => [] as FakeWebContentsView[])

vi.mock('electron', () => ({
  BrowserWindow: FakeBrowserWindow,
  WebContentsView: class extends FakeWebContentsView {
    constructor() {
      super()
      createdViews.push(this)
    }
  },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0 Electron/44.0.0 Chrome/144.0.0.0',
      setUserAgent: () => {},
      webRequest: {
        onBeforeSendHeaders: () => {},
        onBeforeRequest: () => {},
      },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      on: () => {},
      clearStorageData: async () => {},
      clearCache: async () => {},
    }),
  },
  shell: {
    openExternal: vi.fn(async () => {}),
  },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const { BrowserOriginStore } = await import('./origins')
const { BrowserViews } = await import('./views')
const { ExternalBrowserManager } = await import('./external')
const { BrowserTools } = await import('./tools')

describe('BrowserViews host window re-attachment across engine switches (#5852)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    createdViews.length = 0
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup(initialWindow: FakeBrowserWindow | null = null) {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-views-reattach-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const origins = await BrowserOriginStore.load(dir)
    let activeWindow: FakeBrowserWindow | null = initialWindow
    const hiddenWindows: FakeBrowserWindow[] = []
    const states: BrowserState[] = []

    const views = new BrowserViews({
      window: () => activeWindow as unknown as BrowserWindow | null,
      ensureWindow: () => {
        const hidden = new FakeBrowserWindow()
        hidden.focused = false
        hiddenWindows.push(hidden)
        return hidden as unknown as BrowserWindow
      },
      canEnsureWindow: () => true,
      origins,
      send: (state) => {
        states.push(state)
      },
    })

    const external = new ExternalBrowserManager({
      env: {
        platform: process.platform,
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.0.0-test',
      helperBinaryPath: join(dir, 'helper'),
      settings: () => DEFAULT_SETTINGS,
      control: () => ({ kind: 'idle' }),
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: () => Promise.resolve('allow'),
      watchTarget: () => {},
      reattachedTarget: () => {},
      forgetTarget: () => {},
      dialogOpened: () => {},
      userTakeOver: () => {},
      userHandBack: () => {},
      userAnswerAsk: () => {},
      agentTabClosed: () => {},
      onSessionState: (state) => {
        if (state.engine === 'builtin') {
          views.reattachVisibleWindow(state.sessionId)
        }
      },
      log: () => {},
      discoverPort: async () => null,
    })

    const tools = new BrowserTools({
      views,
      external,
      controlChanged: () => {},
      opened: () => {},
      log: () => {},
    })

    cleanups.push(() => {
      external.disconnect()
      views.closeAll()
    })

    return {
      views,
      external,
      tools,
      states,
      hiddenWindows,
      setVisibleWindow(next: FakeBrowserWindow | null) {
        activeWindow = next
      },
    }
  }

  it('re-attaches built-in views and docked DevTools from hiddenHostWindow when switching built-in -> Chrome direct -> built-in', async () => {
    const { views, external, tools, hiddenWindows, setVisibleWindow } = await setup(null)
    const sessionId = 'sess-engine-switch'
    const bounds: BrowserBounds = { x: 420, y: 48, width: 640, height: 720, radius: 12 }
    const dtBounds: BrowserBounds = { x: 420, y: 520, width: 640, height: 248, radius: 12 }

    // 1. Built-in tabs and docked DevTools are created while no visible window exists,
    // attaching them onto hiddenHostWindow.
    views.newTab(sessionId)
    views.navigate(sessionId, 'https://first.example.com')
    views.newTab(sessionId)
    views.navigate(sessionId, 'https://second.example.com')
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')

    expect(hiddenWindows).toHaveLength(1)
    const hiddenWindow = hiddenWindows[0]!
    expect(createdViews).toHaveLength(3)
    const firstView = createdViews[0]!
    const secondView = createdViews[1]!
    const devtoolsView = createdViews[2]!
    expect(hiddenWindow.childViews.has(firstView)).toBe(true)
    expect(hiddenWindow.childViews.has(secondView)).toBe(true)
    expect(hiddenWindow.childViews.has(devtoolsView)).toBe(true)
    expect(hiddenWindow.destroyed).toBe(false)

    // 2. Switch from built-in to Chrome direct (autoconnect) and hide built-in views.
    const switchedToDirect = external.setSessionEngine(sessionId, 'autoconnect')
    expect(switchedToDirect.engine).toBe('autoconnect')
    views.hide(sessionId)

    // 3. A visible desktop window is active when switching back to built-in (without
    // re-firing browser-window-created / attachWindow).
    const visibleWindow = new FakeBrowserWindow()
    setVisibleWindow(visibleWindow)
    const loadsBefore1 = firstView.webContents.loadedUrls.length
    const loadsBefore2 = secondView.webContents.loadedUrls.length

    const switchedBack = await tools.call(1, sessionId, 'browser_select_target', {
      target: 'builtin',
    })
    expect('result' in switchedBack).toBe(true)
    expect(external.engineOf(sessionId)).toBe('builtin')

    // All existing views and docked DevTools are re-attached to visibleWindow and the idle
    // hiddenHostWindow is reclaimed immediately.
    expect(hiddenWindow.childViews.size).toBe(0)
    expect(hiddenWindow.destroyed).toBe(true)
    expect(visibleWindow.childViews.has(firstView)).toBe(true)
    expect(visibleWindow.childViews.has(secondView)).toBe(true)
    expect(visibleWindow.childViews.has(devtoolsView)).toBe(true)

    // 4. The browser pane shows and reports bounds: selected tab and docked DevTools paint
    // at their settled bounds with zero page reloads.
    views.setBounds(sessionId, bounds)
    views.setDevToolsBounds(sessionId, dtBounds)
    views.show(sessionId, null, false)

    expect(firstView.visible).toBe(false)
    expect(secondView.visible).toBe(true)
    expect(secondView.bounds).toEqual({ x: 420, y: 48, width: 640, height: 720 })
    expect(secondView.radius).toBe(12)
    expect(devtoolsView.visible).toBe(true)
    expect(devtoolsView.bounds).toEqual({ x: 420, y: 520, width: 640, height: 248 })
    expect(firstView.webContents.loadedUrls).toHaveLength(loadsBefore1)
    expect(secondView.webContents.loadedUrls).toHaveLength(loadsBefore2)
  })

  it('re-attaches parked views and docked DevTools during show/setBounds after parkDrivingViews and Chrome direct switch', async () => {
    const initialWindow = new FakeBrowserWindow()
    const { views, external, hiddenWindows, setVisibleWindow } = await setup(initialWindow)
    const sessionId = 'sess-parked-switch'
    const bounds: BrowserBounds = { x: 300, y: 40, width: 680, height: 740, radius: 10 }
    const dtBounds: BrowserBounds = { x: 300, y: 500, width: 680, height: 280, radius: 10 }

    views.show(sessionId, null, false)
    views.setBounds(sessionId, bounds)
    views.newTab(sessionId)
    views.navigate(sessionId, 'https://app.example.com')
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    views.setDevToolsBounds(sessionId, dtBounds)
    views.setDriving(sessionId, true)

    const pageView = createdViews[0]!
    const devtoolsView = createdViews[1]!
    expect(initialWindow.childViews.has(pageView)).toBe(true)
    expect(initialWindow.childViews.has(devtoolsView)).toBe(true)

    // Closing the last visible window parks driving views on hiddenHostWindow and clears frame.
    views.parkDrivingViews(initialWindow as unknown as BrowserWindow)
    setVisibleWindow(null)
    initialWindow.destroy()
    views.detachWindow(initialWindow as unknown as BrowserWindow)

    expect(hiddenWindows).toHaveLength(1)
    const hiddenWindow = hiddenWindows[0]!
    expect(hiddenWindow.childViews.has(pageView)).toBe(true)
    expect(hiddenWindow.childViews.has(devtoolsView)).toBe(true)
    expect(pageView.visible).toBe(false)
    expect(devtoolsView.visible).toBe(false)

    // Switch to Chrome direct while parked, then bring back a visible window and switch to built-in.
    external.setSessionEngine(sessionId, 'autoconnect')
    views.hide(sessionId)

    const nextWindow = new FakeBrowserWindow()
    setVisibleWindow(nextWindow)

    // Even if only show + setBounds + setDevToolsBounds run, present/setBounds re-attach views.
    views.show(sessionId, null, false)
    views.setBounds(sessionId, bounds)
    views.setDevToolsBounds(sessionId, dtBounds)

    expect(hiddenWindow.destroyed).toBe(true)
    expect(nextWindow.childViews.has(pageView)).toBe(true)
    expect(nextWindow.childViews.has(devtoolsView)).toBe(true)
    expect(pageView.visible).toBe(true)
    expect(pageView.bounds).toEqual({ x: 300, y: 40, width: 680, height: 740 })
    expect(devtoolsView.visible).toBe(true)
    expect(devtoolsView.bounds).toEqual({ x: 300, y: 500, width: 680, height: 280 })
  })

  it('re-attaches an existing view from hiddenHostWindow on navigation and reclaims the hidden window', async () => {
    const { views, hiddenWindows, setVisibleWindow } = await setup(null)
    const sessionId = 'sess-nav-reattach'
    const bounds: BrowserBounds = { x: 100, y: 20, width: 600, height: 700, radius: 8 }

    views.newTab(sessionId)
    views.navigate(sessionId, 'https://one.example.com')

    expect(hiddenWindows).toHaveLength(1)
    const hiddenWindow = hiddenWindows[0]!
    const view = createdViews[0]!
    expect(hiddenWindow.childViews.has(view)).toBe(true)

    const visibleWindow = new FakeBrowserWindow()
    setVisibleWindow(visibleWindow)

    views.navigate(sessionId, 'https://two.example.com')
    views.setBounds(sessionId, bounds)
    views.show(sessionId, null, false)

    expect(hiddenWindow.destroyed).toBe(true)
    expect(visibleWindow.childViews.has(view)).toBe(true)
    expect(view.visible).toBe(true)
    expect(view.bounds).toEqual({ x: 100, y: 20, width: 600, height: 700 })
  })

  it('moves only the switching session views to the active visible window without disturbing another visible window', async () => {
    const firstWindow = new FakeBrowserWindow()
    const { views, setVisibleWindow } = await setup(firstWindow)
    const bounds: BrowserBounds = { x: 200, y: 30, width: 640, height: 700, radius: 8 }

    views.show('sess-a', null, false)
    views.setBounds('sess-a', bounds)
    views.newTab('sess-a')
    views.navigate('sess-a', 'https://a.example.com')

    views.show('sess-b', null, false)
    views.setBounds('sess-b', bounds)
    views.newTab('sess-b')
    views.navigate('sess-b', 'https://b.example.com')

    const viewA = createdViews[0]!
    const viewB = createdViews[1]!
    expect(firstWindow.childViews.has(viewA)).toBe(true)
    expect(firstWindow.childViews.has(viewB)).toBe(true)

    const secondWindow = new FakeBrowserWindow()
    setVisibleWindow(secondWindow)

    expect(views.reattachVisibleWindow('sess-a')).toBe(true)
    views.show('sess-a', null, false)

    expect(secondWindow.childViews.has(viewA)).toBe(true)
    expect(firstWindow.childViews.has(viewA)).toBe(false)
    expect(viewA.visible).toBe(true)
    expect(firstWindow.childViews.has(viewB)).toBe(true)
    expect(secondWindow.childViews.has(viewB)).toBe(false)
  })
})
