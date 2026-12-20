import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  BROWSER_DIALOG_LIMITS,
  MAX_SESSION_TABS,
  type BrowserBounds,
  type BrowserOriginAnswer,
  type BrowserState,
} from '@shared/browser'
import type { SurfaceControl } from '@shared/control'

class FakeDebugger extends EventEmitter {
  private attached = false
  readonly commands: { method: string; params?: Record<string, unknown> }[] = []
  sendCommandHandler:
    ((method: string, params?: Record<string, unknown>) => Promise<unknown>) | null = null

  isAttached(): boolean {
    return this.attached
  }

  attach(): void {
    this.attached = true
  }

  detach(): void {
    this.attached = false
  }

  async sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.commands.push({ method, params })
    if (this.sendCommandHandler) return this.sendCommandHandler(method, params)
    return {}
  }
}

let nextContentsId = 1

class FakeWebContents extends EventEmitter {
  readonly id = nextContentsId++
  readonly debugger = new FakeDebugger()
  readonly ipc = new EventEmitter() as EventEmitter & { handle: ReturnType<typeof vi.fn> }
  readonly mainFrame = { url: 'file:///overlay.html' }
  historyEntries: { url: string }[] = []
  historyIndex = -1
  goBackCount = 0
  goBackHandler: (() => void) | null = null
  goForwardCount = 0
  reloadCount = 0
  reloadHandler: (() => void) | null = null
  readonly navigationHistory = {
    canGoBack: () => this.historyIndex > 0,
    canGoForward: () =>
      this.historyIndex >= 0 && this.historyIndex < this.historyEntries.length - 1,
    getActiveIndex: () => this.historyIndex,
    getEntryAtIndex: (index: number) => this.historyEntries[index],
    goBack: () => {
      this.goBackCount += 1
      this.goBackHandler?.()
    },
    goForward: () => {
      this.goForwardCount += 1
    },
  }
  readonly loadedUrls: string[] = []
  url = ''
  title = ''
  destroyed = false
  focused = false
  backgroundThrottling = true
  devToolsTarget: FakeWebContents | null = null
  devToolsOpen = false
  captureHandler:
    ((rect?: Electron.Rectangle) => Promise<{ isEmpty(): boolean; toDataURL(): string }>) | null =
    null
  invalidateCount = 0
  frameSubCount = 0
  frameEndCount = 0
  frameCallback: (() => void) | null = null
  executeJavaScriptHandler: ((script: string) => Promise<unknown>) | null = null
  windowOpenHandler:
    ((details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse) | null = null

  constructor() {
    super()
    this.ipc.handle = vi.fn()
    // Simulate Electron's default `-run-dialog` listener installed on every new WebContents.
    this.on('-run-dialog', () => {})
  }

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url)
    this.url = url
  }

  async loadFile(path: string): Promise<void> {
    this.loadedUrls.push(path)
  }

  reload(): void {
    this.reloadCount += 1
    this.reloadHandler?.()
  }

  send(): void {}

  getZoomFactor(): number {
    return 1
  }

  setZoomFactor(): void {}

  setVisualZoomLevelLimits = vi.fn(async () => {})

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

  setBackgroundThrottling(allowed: boolean): void {
    this.backgroundThrottling = allowed
  }

  async capturePage(
    rect?: Electron.Rectangle,
  ): Promise<{ isEmpty(): boolean; toDataURL(): string }> {
    if (this.captureHandler) return this.captureHandler(rect)
    return { isEmpty: () => true, toDataURL: () => '' }
  }

  invalidate(): void {
    this.invalidateCount += 1
  }

  beginFrameSubscription(_onlyDirty: boolean, cb: () => void): void {
    this.frameSubCount += 1
    this.frameCallback = cb
  }

  endFrameSubscription(): void {
    this.frameEndCount += 1
    this.frameCallback = null
  }

  async executeJavaScript(script: string): Promise<unknown> {
    if (this.executeJavaScriptHandler) return this.executeJavaScriptHandler(script)
    return true
  }

  setWindowOpenHandler(
    handler: (details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse,
  ): void {
    this.windowOpenHandler = handler
  }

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

  setBackgroundColor(): void {}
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
const { BrowserViews, NAVIGATION_TIMEOUT_MS } = await import('./views')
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

  async function setup(
    initialWindow: FakeBrowserWindow | null = null,
    options?: { idleReleaseMs?: number },
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-views-reattach-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const origins = await BrowserOriginStore.load(dir)
    let activeWindow: FakeBrowserWindow | null = initialWindow
    let currentControl: SurfaceControl = { kind: 'idle' }
    const injectingTabs = new Set<string>()
    const hiddenWindows: FakeBrowserWindow[] = []
    const states: BrowserState[] = []
    const dialogsOpened: { tabId: string; type: string; accepted: boolean }[] = []
    const originRequests: { id: number; sessionId: string; origin: string }[] = []
    const originAnswers: { id: number; sessionId: string; decision: BrowserOriginAnswer }[] = []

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
      originAsked: (request) => {
        originRequests.push(request)
      },
      originAnswered: (request) => {
        originAnswers.push(request)
      },
      dialogOpened: (tabId, type, accepted) => {
        dialogsOpened.push({ tabId, type, accepted })
      },
      control: () => currentControl,
      isInjecting: (tabId) => injectingTabs.has(tabId),
      send: (state) => {
        states.push(state)
      },
      ...(options?.idleReleaseMs !== undefined ? { idleReleaseMs: options.idleReleaseMs } : {}),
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
      dialogsOpened,
      hiddenWindows,
      originRequests,
      originAnswers,
      setVisibleWindow(next: FakeBrowserWindow | null) {
        activeWindow = next
      },
      setControl(next: SurfaceControl) {
        currentControl = next
      },
      setInjecting(tabId: string, active: boolean) {
        if (active) injectingTabs.add(tabId)
        else injectingTabs.delete(tabId)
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

  it('adapts desktop and custom browser_resize height to fill pane across mid-turn resizes (#6252)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, setControl } = await setup(win)
    const sessionId = 'sess-adaptive-height'

    // Start with DevTools docked (short page frame 780x480) while agent actively drives the tab.
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 400, y: 80, width: 780, height: 480, radius: 10 })
    const tabId = views.agentNewTab(sessionId)!
    expect(tabId).toBeTruthy()
    views.navigate(sessionId, 'https://app.example.com')
    setControl({ kind: 'agent', acting: true })
    views.setDriving(sessionId, true)
    views.controlChanged(sessionId)

    const view = createdViews[0]!
    expect(view.bounds).toEqual({ x: 400, y: 80, width: 780, height: 480 })

    // Closing DevTools expands the frame vertically to 780x880 mid-turn: view must fill full height
    // with zero bottom blank space while keeping desktop logical width at 1280.
    views.setBounds(sessionId, { x: 400, y: 80, width: 780, height: 880, radius: 10 })
    expect(view.bounds).toEqual({ x: 400, y: 80, width: 780, height: 880 })
    expect(states.at(-1)?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: Math.round(880 / (780 / 1280)),
      mobile: false,
    })

    // Starting a turn wide (1440x880) and then narrowing to 780x880 locks the 1440px width floor
    // while adapting height so there is still zero bottom empty space.
    setControl({ kind: 'idle' })
    views.controlChanged(sessionId)
    views.setBounds(sessionId, { x: 100, y: 80, width: 1440, height: 880, radius: 10 })
    setControl({ kind: 'agent', acting: true })
    views.controlChanged(sessionId)
    views.setBounds(sessionId, { x: 400, y: 80, width: 780, height: 880, radius: 10 })
    expect(view.bounds).toEqual({ x: 400, y: 80, width: 780, height: 880 })
    expect(states.at(-1)?.viewport).toEqual({
      name: 'desktop',
      width: 1440,
      height: Math.round(880 / (780 / 1440)),
      mobile: false,
    })

    // Agent calling browser_resize({ width: 1360, height: 860 }) honors width 1360 and adapts
    // logical height to fill 780x880 completely (no 58% letterbox gap underneath).
    const appliedCustom = await views.resizeAgentTab(tabId, {
      name: 'custom',
      width: 1360,
      height: 860,
      mobile: false,
    })
    expect(appliedCustom).toEqual({
      name: 'custom',
      width: 1360,
      height: Math.round(880 / (780 / 1360)),
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 80, width: 780, height: 880 })

    // Resizing the pane narrower keeps width 1360 and still fills 100% of pane height.
    views.setBounds(sessionId, { x: 400, y: 80, width: 600, height: 900, radius: 10 })
    expect(view.bounds).toEqual({ x: 400, y: 80, width: 600, height: 900 })
    expect(states.at(-1)?.viewport).toEqual({
      name: 'custom',
      width: 1360,
      height: Math.round(900 / (600 / 1360)),
      mobile: false,
    })

    // Fixed mobile presets (phone) still keep fixed-aspect centered bounds with caption room.
    await views.resizeAgentTab(tabId, { name: 'phone', width: 390, height: 844, mobile: true })
    expect(view.bounds.width).toBe(390)
    expect(view.bounds.height).toBe(844)
    expect(view.bounds.x).toBe(400 + Math.floor((600 - 390) / 2))
  })

  it('enforces strictOrigins on MAX_SESSION_TABS opener reuse in windowOpen (#6380)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, setControl } = await setup(win)
    const sessionId = 'sess-window-open-max-tabs'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)

    for (let i = 0; i < MAX_SESSION_TABS; i++) {
      expect(views.agentNewTab(sessionId)).toBeTruthy()
    }
    views.navigate(sessionId, 'http://127.0.0.1:3000/app')
    const openerView = createdViews[0]!
    expect(openerView.webContents.windowOpenHandler).not.toBeNull()
    const loadsBefore = openerView.webContents.loadedUrls.length

    setControl({ kind: 'agent', acting: true })
    const result = openerView.webContents.windowOpenHandler!({
      url: 'https://unapproved.example/secret',
      frameName: '',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: undefined,
    } as Electron.HandlerDetails)

    expect(result).toEqual({ action: 'deny' })
    expect(openerView.webContents.loadedUrls).toHaveLength(loadsBefore)
    expect(originRequests).toHaveLength(1)
    expect(originRequests[0]).toMatchObject({
      sessionId,
      origin: 'https://unapproved.example',
    })

    // Denying the prompt leaves the opener untouched on its original local page.
    views.answerOrigin(sessionId, originRequests[0]!.id, 'deny')
    await new Promise((resolve) => setImmediate(resolve))
    expect(openerView.webContents.loadedUrls).toHaveLength(loadsBefore)

    // Non-web schemes stay unconditionally denied without opening or prompting.
    const badScheme = openerView.webContents.windowOpenHandler!({
      url: 'file:///etc/passwd',
      frameName: '',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: undefined,
    } as Electron.HandlerDetails)
    expect(badScheme).toEqual({ action: 'deny' })
    expect(openerView.webContents.loadedUrls).toHaveLength(loadsBefore)
    expect(originRequests).toHaveLength(1)

    // Approved / local origins at MAX_SESSION_TABS still reuse the opener tab cleanly.
    const allowedLocal = openerView.webContents.windowOpenHandler!({
      url: 'http://127.0.0.1:3000/next',
      frameName: '',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: undefined,
    } as Electron.HandlerDetails)
    expect(allowedLocal).toEqual({ action: 'deny' })
    expect(openerView.webContents.loadedUrls.at(-1)).toBe('http://127.0.0.1:3000/next')
  })

  it('enforces strictOrigins on delayed window.open when agentDrives is true and agentActing is false (#6380)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, setControl } = await setup(win)
    const sessionId = 'sess-window-open-delayed'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)

    expect(views.agentNewTab(sessionId)).toBeTruthy()
    views.navigate(sessionId, 'http://127.0.0.1:3000/app')
    const openerView = createdViews[0]!
    expect(openerView.webContents.windowOpenHandler).not.toBeNull()
    const viewsBefore = createdViews.length

    // Simulate post-click delayed setTimeout(() => window.open(...), 800) after settle() reset acting=false.
    setControl({ kind: 'agent', acting: false })
    const result = openerView.webContents.windowOpenHandler!({
      url: 'https://unapproved.example/delayed',
      frameName: '',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: undefined,
    } as Electron.HandlerDetails)

    expect(result).toEqual({ action: 'deny' })
    expect(originRequests).toHaveLength(1)
    expect(originRequests[0]).toMatchObject({
      sessionId,
      origin: 'https://unapproved.example',
    })
    // The gated placeholder tab must not have loaded the unapproved URL prior to approval.
    const popupView = createdViews[viewsBefore]!
    expect(popupView.webContents.loadedUrls).toEqual([])

    // Explicit approval loads the requested URL in the gated tab; user-driven control still allows popups.
    views.answerOrigin(sessionId, originRequests[0]!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(popupView.webContents.loadedUrls).toEqual(['https://unapproved.example/delayed'])

    setControl({ kind: 'idle' })
    const userPopup = openerView.webContents.windowOpenHandler!({
      url: 'https://user-opened.example/page',
      frameName: '',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: undefined,
    } as Electron.HandlerDetails)
    expect(userPopup.action).toBe('allow')
    expect(originRequests).toHaveLength(1)
  })

  it('keeps docked DevTools visible when only the page freezes and freezes DevTools with a still independently (#6316)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-devtools-freeze'
    const pageBounds: BrowserBounds = { x: 400, y: 80, width: 700, height: 420, radius: 10 }
    const dtBounds: BrowserBounds = { x: 400, y: 500, width: 700, height: 280, radius: 10 }

    views.show(sessionId, null, false)
    views.setBounds(sessionId, pageBounds)
    views.newTab(sessionId)
    views.navigate(sessionId, 'https://app.example.com')
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    views.setDevToolsBounds(sessionId, dtBounds)

    const pageView = createdViews[0]!
    const dtView = createdViews[1]!
    const pageStill = 'data:image/png;base64,PAGE_STILL'
    const dtStill = 'data:image/png;base64,DEVTOOLS_STILL'
    pageView.webContents.captureHandler = async () => ({
      isEmpty: () => false,
      toDataURL: () => pageStill,
    })
    dtView.webContents.captureHandler = async () => ({
      isEmpty: () => false,
      toDataURL: () => dtStill,
    })

    expect(pageView.visible).toBe(true)
    expect(dtView.visible).toBe(true)
    const dtVisBeforePageFreeze = dtView.visibilityChanges.length

    // 1. An overlay covering only the top page freezes the page without hiding or touching DevTools.
    expect(await views.freeze(sessionId)).toBe(pageStill)
    expect(pageView.visible).toBe(false)
    expect(pageView.webContents.backgroundThrottling).toBe(false)
    expect(dtView.visible).toBe(true)
    expect(dtView.visibilityChanges.slice(dtVisBeforePageFreeze)).toEqual([])
    expect(dtView.webContents.backgroundThrottling).toBe(true)

    // Thawing the page restores the page view without toggling DevTools.
    await views.thaw(sessionId)
    expect(pageView.visible).toBe(true)
    expect(pageView.webContents.backgroundThrottling).toBe(true)
    expect(dtView.visible).toBe(true)
    expect(dtView.visibilityChanges.slice(dtVisBeforePageFreeze)).toEqual([])

    // 2. An overlay covering only the docked DevTools slot captures and hides only DevTools.
    const pageVisBeforeDtFreeze = pageView.visibilityChanges.length
    expect(await views.freezeDevTools(sessionId)).toEqual({ still: dtStill })
    expect(dtView.visible).toBe(false)
    expect(dtView.webContents.backgroundThrottling).toBe(false)
    expect(pageView.visible).toBe(true)
    expect(pageView.visibilityChanges.slice(pageVisBeforeDtFreeze)).toEqual([])

    // Updating DevTools bounds while frozen preserves the hidden state.
    views.setDevToolsBounds(sessionId, { ...dtBounds, height: 300 })
    expect(dtView.bounds.height).toBe(300)
    expect(dtView.visible).toBe(false)

    // Thawing DevTools warms up its surface, restores visibility, and leaves the page untouched.
    await views.thawDevTools(sessionId)
    expect(dtView.visible).toBe(true)
    expect(dtView.webContents.backgroundThrottling).toBe(true)
    expect(dtView.webContents.frameSubCount).toBeGreaterThan(0)
    expect(dtView.webContents.frameEndCount).toBe(dtView.webContents.frameSubCount)
    expect(pageView.visible).toBe(true)
    expect(pageView.visibilityChanges.slice(pageVisBeforeDtFreeze)).toEqual([])

    // 3. An overlay covering both freezes both independently and lets either thaw first.
    const [frozenPage, frozenDt] = await Promise.all([
      views.freeze(sessionId),
      views.freezeDevTools(sessionId),
    ])
    expect(frozenPage).toBe(pageStill)
    expect(frozenDt).toEqual({ still: dtStill })
    expect(pageView.visible).toBe(false)
    expect(dtView.visible).toBe(false)

    await views.thawDevTools(sessionId)
    expect(pageView.visible).toBe(false)
    expect(dtView.visible).toBe(true)

    await views.thaw(sessionId)
    expect(pageView.visible).toBe(true)
    expect(dtView.visible).toBe(true)
  })

  it('handles empty captures, thaw-interrupted re-freeze, stale captures, and detach/unmount cleanup for docked DevTools (#6316)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-devtools-freeze-edges'
    const pageBounds: BrowserBounds = { x: 400, y: 80, width: 700, height: 420, radius: 10 }
    const dtBounds: BrowserBounds = { x: 400, y: 500, width: 700, height: 280, radius: 10 }

    views.show(sessionId, null, false)
    views.setBounds(sessionId, pageBounds)
    views.newTab(sessionId)
    views.navigate(sessionId, 'https://app.example.com')
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    views.setDevToolsBounds(sessionId, dtBounds)

    const dtView = createdViews[1]!

    // 1. Empty capture (e.g. DevTools still booting) still hides the native view so overlays stay
    // clickable and returns `{ still: null }` so the renderer knows to thaw on overlay close.
    dtView.webContents.captureHandler = async () => ({ isEmpty: () => true, toDataURL: () => '' })
    expect(await views.freezeDevTools(sessionId)).toEqual({ still: null })
    expect(dtView.visible).toBe(false)
    await views.thawDevTools(sessionId)
    expect(dtView.visible).toBe(true)

    // 2. Re-freezing while a thaw warmup is still pending cancels the thaw and reuses the still.
    const dtStill = 'data:image/png;base64,CACHED_DT'
    let releaseWarmup: () => void = () => {}
    dtView.webContents.captureHandler = async (rect) => {
      if (rect) {
        return new Promise((resolve) => {
          releaseWarmup = () => resolve({ isEmpty: () => false, toDataURL: () => '' })
        })
      }
      return { isEmpty: () => false, toDataURL: () => dtStill }
    }
    expect(await views.freezeDevTools(sessionId)).toEqual({ still: dtStill })
    expect(dtView.visible).toBe(false)
    const pendingThaw = views.thawDevTools(sessionId)
    const reFrozen = await views.freezeDevTools(sessionId)
    expect(reFrozen).toEqual({ still: dtStill })
    releaseWarmup()
    await pendingThaw
    expect(dtView.visible).toBe(false)

    // 3. Detaching DevTools clears frozen state so the standalone window is visible, and redocking
    // restores docked visibility cleanly.
    expect(views.setDevTools(sessionId, 'detached')).toBe('detached')
    expect(dtView.visible).toBe(true)
    expect(await views.freezeDevTools(sessionId)).toBeNull()
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    expect(dtView.visible).toBe(true)

    // 4. Stale async capture superseded by thawDevTools never hides DevTools retroactively.
    let resolveCapture: (val: { isEmpty(): boolean; toDataURL(): string }) => void = () => {}
    dtView.webContents.captureHandler = async () =>
      new Promise((resolve) => {
        resolveCapture = resolve
      })
    const staleFreeze = views.freezeDevTools(sessionId)
    await views.thawDevTools(sessionId)
    resolveCapture({ isEmpty: () => false, toDataURL: () => dtStill })
    expect(await staleFreeze).toBeNull()
    expect(dtView.visible).toBe(true)

    // 5. Clearing dock bounds while frozen resets frozen state so remounting the dock shows cleanly.
    dtView.webContents.captureHandler = async () => ({
      isEmpty: () => false,
      toDataURL: () => dtStill,
    })
    expect(await views.freezeDevTools(sessionId)).toEqual({ still: dtStill })
    expect(dtView.visible).toBe(false)
    views.setDevToolsBounds(sessionId, null)
    views.setDevToolsBounds(sessionId, dtBounds)
    expect(dtView.visible).toBe(true)
  })

  it('load() returns closed error without allocating an orphan WebContentsView when the tab closes during askFor() (#7048)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, originAnswers } = await setup(win)
    const sessionId = 'sess-load-close-during-ask'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)

    // Keep a second tab open so closing the agent tab hits the multi-tab closeTab() path.
    expect(views.newTab(sessionId)).toBeTruthy()
    const agentTabId = views.agentNewTab(sessionId)!
    expect(agentTabId).toBeTruthy()
    expect(createdViews).toHaveLength(0)

    // 1. Closing the agent tab while askFor() is pending cancels its prompt and never creates a view.
    const pendingClose = views.load(sessionId, 'https://closed-during-ask.example/page')
    await new Promise((resolve) => setImmediate(resolve))
    expect(originRequests).toHaveLength(1)
    const firstReq = originRequests[0]!
    expect(views.origins.requestOf(sessionId)?.id).toBe(firstReq.id)

    views.closeTab(sessionId, agentTabId)
    expect(await pendingClose).toEqual({ ok: false, error: 'The page closed.' })
    expect(originAnswers).toContainEqual(
      expect.objectContaining({ id: firstReq.id, sessionId, decision: 'deny' }),
    )
    expect(views.origins.requestOf(sessionId)).toBeNull()
    expect(createdViews).toHaveLength(0)
    expect(win.childViews.size).toBe(0)

    // A stale Allow click for the cancelled request must neither grant the origin nor allocate a view.
    views.answerOrigin(sessionId, firstReq.id, 'session')
    expect(views.origins.needsAsking(sessionId, 'https://closed-during-ask.example/other')).toBe(
      true,
    )
    expect(createdViews).toHaveLength(0)

    // 2. Same-turn race where Allow resolves right before closeTab() runs: still returns closed
    // without calling create(tab) or attaching an orphan WebContentsView.
    const agentTab2 = views.agentNewTab(sessionId)!
    const pendingRace = views.load(sessionId, 'https://approved-then-closed.example/page')
    await new Promise((resolve) => setImmediate(resolve))
    expect(originRequests).toHaveLength(2)
    const secondReq = originRequests[1]!

    views.answerOrigin(sessionId, secondReq.id, 'session')
    views.closeTab(sessionId, agentTab2)
    expect(await pendingRace).toEqual({ ok: false, error: 'The page closed.' })
    expect(createdViews).toHaveLength(0)
    expect(win.childViews.size).toBe(0)
  })

  it('load() returns closed error before prompting if the tab closes during fix() sizing (#7048)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests } = await setup(win)
    const sessionId = 'sess-load-fix-race'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 400, y: 80, width: 640, height: 720, radius: 10 })

    // Open a user tab (choice: fit) and promote it to agent target without running fix() yet,
    // plus a second tab so closing tabA takes the multi-tab path.
    const tabA = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/a')
    views.allowTab(sessionId, tabA, true)
    expect(views.newTab(sessionId)).toBeTruthy()
    views.selectTab(sessionId, tabA)
    expect(views.agentTab(sessionId)).toBe(tabA)

    const viewA = createdViews.find((v) => v.webContents.url === 'http://127.0.0.1:3000/a')!
    let resolveSizing: (() => void) | null = null
    viewA.webContents.debugger.sendCommandHandler = (method) => {
      if (method === 'Emulation.setDeviceMetricsOverride') {
        return new Promise((resolve) => {
          resolveSizing = () => resolve({})
        })
      }
      return Promise.resolve({})
    }

    const viewsBefore = createdViews.length
    const pending = views.load(sessionId, 'https://never-asked.example/page')
    expect(resolveSizing).not.toBeNull()
    views.closeTab(sessionId, tabA)
    resolveSizing!()

    expect(await pending).toEqual({ ok: false, error: 'The page closed.' })
    expect(originRequests.filter((r) => r.sessionId === sessionId)).toHaveLength(0)
    expect(createdViews).toHaveLength(viewsBefore)
  })

  it('reloadAndWait() handles tab close, self-close, idle release during askFor(), and reload() throws without TypeError or leaking 30s timers (#7048)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests } = await setup(win, { idleReleaseMs: 50 })
    const sessionId = 'sess-reload-liveness'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 200, y: 40, width: 800, height: 700, radius: 8 })

    function trackNavigationTimers() {
      const active = new Set<ReturnType<typeof setTimeout>>()
      const realSetTimeout = globalThis.setTimeout
      const realClearTimeout = globalThis.clearTimeout
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        ...args: unknown[]
      ) => {
        const handle = Reflect.apply(realSetTimeout, globalThis, args) as ReturnType<
          typeof setTimeout
        >
        if (args[1] === NAVIGATION_TIMEOUT_MS) active.add(handle)
        return handle
      }) as typeof setTimeout)
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
        handle: ReturnType<typeof setTimeout> | undefined,
      ) => {
        if (handle !== undefined) active.delete(handle)
        return realClearTimeout(handle)
      }) as typeof clearTimeout)
      return {
        active,
        delay: (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms)),
        restore: () => {
          setTimeoutSpy.mockRestore()
          clearTimeoutSpy.mockRestore()
        },
      }
    }

    const navTimers = trackNavigationTimers()

    try {
      // Keep a background user tab so single-tab closes stay on the multi-tab path.
      const keepTabId = views.newTab(sessionId)!

      // 1. Tab closed via closeTab() while reloadAndWait() awaits askFor().
      const tab1 = views.agentNewTab(sessionId)!
      views.setStrictOrigins(sessionId, false)
      views.navigate(sessionId, 'https://reload-close.example/app')
      const view1 = createdViews.at(-1)!
      views.setStrictOrigins(sessionId, true)

      const pendingClose = views.reloadAndWait(sessionId)
      expect(originRequests).toHaveLength(1)
      views.closeTab(sessionId, tab1)
      expect(await pendingClose).toEqual({ ok: false, error: 'The page closed.' })
      expect(view1.webContents.reloadCount).toBe(0)
      expect(navTimers.active.size).toBe(0)

      // 2. Allow-then-self-close race (contents.close() -> closedItself()) before askFor() resumes.
      const tab2 = views.agentNewTab(sessionId)!
      views.setStrictOrigins(sessionId, false)
      views.navigate(sessionId, 'https://reload-self-close.example/app')
      const view2 = createdViews.at(-1)!
      views.setStrictOrigins(sessionId, true)

      const pendingSelfClose = views.reloadAndWait(sessionId)
      const req2 = originRequests.at(-1)!
      views.answerOrigin(sessionId, req2.id, 'session')
      view2.webContents.close()
      expect(await pendingSelfClose).toEqual({ ok: false, error: 'The page closed.' })
      expect(view2.webContents.reloadCount).toBe(0)
      expect(navTimers.active.size).toBe(0)
      expect(views.agentTabs(sessionId).tabs.some((t) => t.id === tab2)).toBe(false)

      // 3. Tab idle-released (tab.view === null, tab.released === true) while awaiting askFor().
      const tab3 = views.agentNewTab(sessionId)!
      views.setStrictOrigins(sessionId, false)
      views.navigate(sessionId, 'https://reload-idle.example/app')
      const view3 = createdViews.at(-1)!
      view3.webContents.emit('did-stop-loading')
      views.setStrictOrigins(sessionId, true)

      // Switch visible selection to keepTabId so tab3 is hidden and eligible for idle release.
      views.selectTab(sessionId, keepTabId)
      const pendingIdle = views.reloadAndWait(sessionId)
      const req3 = originRequests.at(-1)!

      // Wait for idleReleaseMs (50ms) to release tab3's view while askFor() is pending.
      await navTimers.delay(90)
      expect(views.tabContents(tab3)).toBeNull()

      views.answerOrigin(sessionId, req3.id, 'session')
      expect(await pendingIdle).toEqual({
        ok: false,
        error: 'The page was released to save memory.',
      })
      expect(view3.webContents.reloadCount).toBe(0)
      expect(navTimers.active.size).toBe(0)

      // 4. Synchronous reload() failure settles and clears its 30s navigation timeout immediately.
      const tab4 = views.agentNewTab(sessionId)!
      views.selectTab(sessionId, tab4)
      views.setStrictOrigins(sessionId, false)
      views.navigate(sessionId, 'http://127.0.0.1:3000/reload-throw')
      const view4 = createdViews.at(-1)!
      view4.webContents.reloadHandler = () => {
        throw new Error('reload exploded')
      }
      expect(await views.reloadAndWait(sessionId)).toEqual({
        ok: false,
        error: 'reload exploded',
      })
      expect(navTimers.active.size).toBe(0)
      expect(views.agentTabs(sessionId).tabs.some((t) => t.id === tab4)).toBe(true)
    } finally {
      navTimers.restore()
    }
  })

  it('backAndWait() handles tab close, idle release, destroyed webContents, lost history, and goBack() throws without leaking 30s timers (#7048)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests } = await setup(win, { idleReleaseMs: 50 })
    const sessionId = 'sess-back-liveness'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 200, y: 40, width: 800, height: 700, radius: 8 })

    const activeNavTimers = new Set<ReturnType<typeof setTimeout>>()
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      ...args: unknown[]
    ) => {
      const handle = Reflect.apply(realSetTimeout, globalThis, args) as ReturnType<
        typeof setTimeout
      >
      if (args[1] === NAVIGATION_TIMEOUT_MS) activeNavTimers.add(handle)
      return handle
    }) as typeof setTimeout)
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((
      handle: ReturnType<typeof setTimeout> | undefined,
    ) => {
      if (handle !== undefined) activeNavTimers.delete(handle)
      return realClearTimeout(handle)
    }) as typeof clearTimeout)

    const makeHistoryTab = (prevUrl: string) => {
      const tabId = views.agentNewTab(sessionId)!
      views.selectTab(sessionId, tabId)
      views.setStrictOrigins(sessionId, false)
      views.navigate(sessionId, 'http://127.0.0.1:3000/current')
      const view = createdViews.at(-1)!
      view.webContents.emit('did-stop-loading')
      view.webContents.historyEntries = [{ url: prevUrl }, { url: 'http://127.0.0.1:3000/current' }]
      view.webContents.historyIndex = 1
      views.setStrictOrigins(sessionId, true)
      return { tabId, view }
    }

    try {
      const keepTabId = views.newTab(sessionId)!

      // 1. Tab closed via closeTab() during askFor().
      const c1 = makeHistoryTab('https://back-close.example/prev')
      const pending1 = views.backAndWait(sessionId)
      views.closeTab(sessionId, c1.tabId)
      expect(await pending1).toEqual({ ok: false, error: 'The page closed.' })
      expect(c1.view.webContents.goBackCount).toBe(0)
      expect(activeNavTimers.size).toBe(0)

      // 2. Allow-then-close same-turn race during askFor().
      const c2 = makeHistoryTab('https://back-race.example/prev')
      const pending2 = views.backAndWait(sessionId)
      const req2 = originRequests.at(-1)!
      views.answerOrigin(sessionId, req2.id, 'session')
      views.closeTab(sessionId, c2.tabId)
      expect(await pending2).toEqual({ ok: false, error: 'The page closed.' })
      expect(c2.view.webContents.goBackCount).toBe(0)
      expect(activeNavTimers.size).toBe(0)

      // 3. Tab idle-released (tab.view === null) during askFor() before approval.
      const c3 = makeHistoryTab('https://back-idle.example/prev')
      views.selectTab(sessionId, keepTabId)
      const pending3 = views.backAndWait(sessionId)
      const req3 = originRequests.at(-1)!
      await new Promise((resolve) => realSetTimeout(resolve, 90))
      expect(views.tabContents(c3.tabId)).toBeNull()
      views.answerOrigin(sessionId, req3.id, 'session')
      expect(await pending3).toEqual({
        ok: false,
        error: 'The page was released to save memory.',
      })
      expect(c3.view.webContents.goBackCount).toBe(0)
      expect(activeNavTimers.size).toBe(0)

      // 4. WebContents marked destroyed without removing the tab during askFor().
      const c4 = makeHistoryTab('https://back-destroyed.example/prev')
      const pending4 = views.backAndWait(sessionId)
      const req4 = originRequests.at(-1)!
      c4.view.webContents.destroyed = true
      views.answerOrigin(sessionId, req4.id, 'session')
      expect(await pending4).toEqual({ ok: false, error: 'The page closed.' })
      expect(c4.view.webContents.goBackCount).toBe(0)
      expect(activeNavTimers.size).toBe(0)

      // 5. History no longer has a previous entry by the time askFor() is approved.
      const c5 = makeHistoryTab('https://back-empty-history.example/prev')
      const pending5 = views.backAndWait(sessionId)
      const req5 = originRequests.at(-1)!
      c5.view.webContents.historyIndex = 0
      views.answerOrigin(sessionId, req5.id, 'session')
      expect(await pending5).toEqual({ ok: false, error: 'There is no page before this one.' })
      expect(c5.view.webContents.goBackCount).toBe(0)
      expect(activeNavTimers.size).toBe(0)

      // 6. Synchronous goBack() failure settles cleanly and clears its 30s timer immediately.
      const c6 = makeHistoryTab('http://127.0.0.1:3000/prev')
      c6.view.webContents.goBackHandler = () => {
        throw new Error('goBack exploded')
      }
      expect(await views.backAndWait(sessionId)).toEqual({
        ok: false,
        error: 'goBack exploded',
      })
      expect(activeNavTimers.size).toBe(0)
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it('cancels only the closed tab prompt in navigationWanted() and preserves shared-origin approval for other live tabs (#7048)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, originAnswers, setControl } = await setup(win)
    const sessionId = 'sess-shared-origin-cancel'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    setControl({ kind: 'agent', acting: true })

    // Tab 1 opens a local page and triggers navigationWanted() for a shared external origin.
    const tab1 = views.agentNewTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/tab1')
    const view1 = createdViews.at(-1)!
    const navEvent = { preventDefault: vi.fn() }
    view1.webContents.emit('will-navigate', navEvent, 'https://shared.example/from-tab1')
    expect(navEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(originRequests).toHaveLength(1)
    const tab1Req = originRequests[0]!

    // Tab 2 awaits load() on the exact same shared origin, overwriting the pane's active prompt.
    const tab2 = views.agentNewTab(sessionId)!
    const pendingTab2 = views.load(sessionId, 'https://shared.example/from-tab2')
    await new Promise((resolve) => setImmediate(resolve))
    expect(originRequests).toHaveLength(2)
    const tab2Req = originRequests[1]!
    expect(views.origins.requestOf(sessionId)?.id).toBe(tab2Req.id)

    const viewsBeforeClose = createdViews.length
    // Closing Tab 2 cancels only Tab 2's prompt and restores Tab 1's prompt without touching Tab 1.
    views.closeTab(sessionId, tab2)
    expect(await pendingTab2).toEqual({ ok: false, error: 'The page closed.' })
    expect(createdViews).toHaveLength(viewsBeforeClose)
    expect(originAnswers).toContainEqual(
      expect.objectContaining({ id: tab2Req.id, sessionId, decision: 'deny' }),
    )
    expect(views.origins.requestOf(sessionId)).toEqual({
      id: tab1Req.id,
      origin: 'https://shared.example',
      decision: null,
    })

    // Approving Tab 1's restored prompt opens the shared origin in Tab 1 cleanly.
    views.answerOrigin(sessionId, tab1Req.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view1.webContents.loadedUrls.at(-1)).toBe('https://shared.example/from-tab1')
    expect(views.origins.needsAsking(sessionId, 'https://shared.example/another')).toBe(false)
    expect(views.agentTabs(sessionId).tabs.map((t) => t.id)).toEqual([tab1])

    // Self-closing Tab 1 while another tab stays open cancels Tab 1's navigationWanted() prompt
    // and never allocates an orphan view even if Allow raced with close in the same turn.
    expect(views.newTab(sessionId)).toBeTruthy()
    const navEvent2 = { preventDefault: vi.fn() }
    view1.webContents.emit('will-navigate', navEvent2, 'https://self-closed-nav.example/next')
    const nav2Req = originRequests.at(-1)!
    expect(nav2Req.origin).toBe('https://self-closed-nav.example')
    const viewsBeforeSelfClose = createdViews.length
    view1.webContents.close()
    await new Promise((resolve) => setImmediate(resolve))
    expect(views.origins.requestOf(sessionId)).toBeNull()
    expect(originAnswers).toContainEqual(
      expect.objectContaining({ id: nav2Req.id, sessionId, decision: 'deny' }),
    )
    expect(createdViews).toHaveLength(viewsBeforeSelfClose)
  })

  it('presents interactive alert, confirm, prompt, and beforeunload dialogs during manual browsing (#7241)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, dialogsOpened } = await setup(win)
    const sessionId = 'sess-js-dialog-manual'
    const bounds: BrowserBounds = { x: 400, y: 60, width: 720, height: 640, radius: 10 }

    views.show(sessionId, null, false)
    views.setBounds(sessionId, bounds)
    const tabId = views.newTab(sessionId)!
    views.navigate(sessionId, 'https://app.example.com/settings')

    const view = createdViews[0]!
    const dbg = view.webContents.debugger
    const dialogCommands = () =>
      dbg.commands.filter((cmd) => cmd.method === 'Page.handleJavaScriptDialog')

    // Electron's default `-run-dialog` listener is removed once CDP attaches so native OS modals
    // and synchronous prompt() cancellation cannot conflict with CDP handling.
    expect(view.webContents.listenerCount('-run-dialog')).toBe(0)

    // 1. window.alert() waits interactively, shifts focus to host window, and accepts via answerDialog.
    win.webContents.focused = false
    view.webContents.focused = true
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Saved changes',
      url: 'https://app.example.com/settings',
    })
    expect(dialogCommands()).toHaveLength(0)
    expect(dialogsOpened).toHaveLength(0)
    expect(win.webContents.focused).toBe(true)
    const alertDialog = states.at(-1)?.dialog
    expect(alertDialog).toMatchObject({
      tabId,
      type: 'alert',
      message: 'Saved changes',
      defaultPrompt: '',
      url: 'https://app.example.com/settings',
    })

    // Answering with an unknown id is a safe no-op.
    expect(views.answerDialog(sessionId, alertDialog!.id + 99, true)).toBe(false)
    expect(dialogCommands()).toHaveLength(0)

    // Answering alert always sends accept: true and clears state; duplicate clicks are ignored.
    expect(views.answerDialog(sessionId, alertDialog!.id, false)).toBe(true)
    expect(views.answerDialog(sessionId, alertDialog!.id, true)).toBe(false)
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommands()).toEqual([
      { method: 'Page.handleJavaScriptDialog', params: { accept: true } },
    ])

    // 2. window.confirm() supports both accept (true) and cancel (false) plus long-message clamping.
    const hugeMessage = 'x'.repeat(BROWSER_DIALOG_LIMITS.message + 200)
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: hugeMessage,
      url: 'https://app.example.com/settings',
    })
    const confirmAccept = states.at(-1)?.dialog
    expect(confirmAccept?.type).toBe('confirm')
    expect(confirmAccept?.message.length).toBe(BROWSER_DIALOG_LIMITS.message)
    expect(views.answerDialog(sessionId, confirmAccept!.id, true)).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: true })

    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Delete item?',
      url: 'https://app.example.com/settings',
    })
    const confirmCancel = states.at(-1)?.dialog
    expect(confirmCancel?.id).toBeGreaterThan(confirmAccept!.id)
    expect(views.answerDialog(sessionId, confirmCancel!.id, false)).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: false })

    // 3. window.prompt() preserves defaultPrompt, forwards custom text or empty string, and cancels without promptText.
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Rename workspace',
      defaultPrompt: 'Untitled',
      url: 'https://app.example.com/settings',
    })
    const promptCustom = states.at(-1)?.dialog
    expect(promptCustom).toMatchObject({
      type: 'prompt',
      message: 'Rename workspace',
      defaultPrompt: 'Untitled',
    })
    expect(views.answerDialog(sessionId, promptCustom!.id, true, 'Production')).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: true, promptText: 'Production' })

    // Empty string submitted on OK must send `promptText: ''`, NOT fall back to defaultPrompt.
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Optional note',
      defaultPrompt: 'Default note',
      url: 'https://app.example.com/settings',
    })
    const promptEmpty = states.at(-1)?.dialog
    expect(views.answerDialog(sessionId, promptEmpty!.id, true, '')).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: true, promptText: '' })

    // Cancelling prompt sends `{ accept: false }` with no promptText so JS receives null.
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Enter token',
      defaultPrompt: 'abc',
      url: 'https://app.example.com/settings',
    })
    const promptCancel = states.at(-1)?.dialog
    expect(views.answerDialog(sessionId, promptCancel!.id, false, 'ignored')).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: false })

    // 4. beforeunload presents Leave (accept: true) and Stay (accept: false) interactively,
    // and will-prevent-unload clears any pending beforeunload prompt without trapping unload.
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: '',
      url: 'https://app.example.com/settings',
    })
    const buStay = states.at(-1)?.dialog
    expect(buStay?.type).toBe('beforeunload')
    expect(views.answerDialog(sessionId, buStay!.id, false)).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: false })

    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: '',
      url: 'https://app.example.com/settings',
    })
    const buLeave = states.at(-1)?.dialog
    expect(views.answerDialog(sessionId, buLeave!.id, true)).toBe(true)
    expect(dialogCommands().at(-1)?.params).toEqual({ accept: true })

    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: '',
      url: 'https://app.example.com/settings',
    })
    expect(states.at(-1)?.dialog?.type).toBe('beforeunload')
    const unloadEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-prevent-unload', unloadEvent)
    expect(unloadEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(states.at(-1)?.dialog).toBeNull()

    // 5. Chained dialogs triggered synchronously inside handleJavaScriptDialog stay intact.
    dbg.sendCommandHandler = async (method) => {
      if (method === 'Page.handleJavaScriptDialog') {
        dbg.sendCommandHandler = null
        dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
          type: 'alert',
          message: 'Step 2',
          url: 'https://app.example.com/settings',
        })
      }
      return {}
    }
    dbg.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Step 1?',
      url: 'https://app.example.com/settings',
    })
    const step1 = states.at(-1)?.dialog
    expect(views.answerDialog(sessionId, step1!.id, true)).toBe(true)
    const step2 = states.at(-1)?.dialog
    expect(step2).toMatchObject({ type: 'alert', message: 'Step 2' })
    expect(views.answerDialog(sessionId, step2!.id, true)).toBe(true)
    expect(states.at(-1)?.dialog).toBeNull()
  })

  it('auto-handles dialogs for agent-controlled, headless, and read-only tabs while keeping takeover and user tabs interactive (#7241)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, dialogsOpened, setControl, setInjecting, setVisibleWindow } =
      await setup(win)
    const sessionId = 'sess-js-dialog-modes'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 400, y: 60, width: 720, height: 640, radius: 10 })

    // Create an agent tab (tabA) and a separate manual user tab (tabB).
    const tabA = views.agentNewTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/agent')
    const viewA = createdViews.at(-1)!
    const tabB = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/user')
    const viewB = createdViews.at(-1)!

    const dialogCommandsOf = (view: FakeWebContentsView) =>
      view.webContents.debugger.commands.filter(
        (cmd) => cmd.method === 'Page.handleJavaScriptDialog',
      )

    // 1. While agent actively controls tabA, dialogs on tabA auto-handle immediately,
    // while manual tabB in the same session still presents an interactive dialog.
    setControl({ kind: 'agent', acting: true })
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Agent alert',
    })
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Agent confirm',
    })
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Agent prompt',
      defaultPrompt: 'x',
    })
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: '',
    })

    expect(dialogCommandsOf(viewA).map((c) => c.params)).toEqual([
      { accept: true },
      { accept: false },
      { accept: false },
      { accept: true },
    ])
    expect(dialogsOpened).toEqual([
      { tabId: tabA, type: 'alert', accepted: true },
      { tabId: tabA, type: 'confirm', accepted: false },
      { tabId: tabA, type: 'prompt', accepted: false },
      { tabId: tabA, type: 'beforeunload', accepted: true },
    ])

    // tabB is selected and NOT the agent tab -> interactive dialog stays pending.
    viewB.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Manual tabB confirm?',
    })
    expect(dialogCommandsOf(viewB)).toHaveLength(0)
    expect(states.at(-1)?.dialog).toMatchObject({ tabId: tabB, message: 'Manual tabB confirm?' })

    // Switching tabs hides tabB's dialog bar and shows tabA (null), switching back restores tabB's dialog.
    views.selectTab(sessionId, tabA)
    expect(states.at(-1)?.dialog).toBeNull()
    views.selectTab(sessionId, tabB)
    expect(states.at(-1)?.dialog).toMatchObject({ tabId: tabB, message: 'Manual tabB confirm?' })
    expect(views.answerDialog(sessionId, states.at(-1)!.dialog!.id, true)).toBe(true)

    // 2. When the user takes over (`you`) or answers `browser_ask_user` (`asks`), tabA becomes interactive!
    views.selectTab(sessionId, tabA)
    setControl({ kind: 'you', since: Date.now() })
    views.controlChanged(sessionId)
    const beforeTakeoverCount = dialogCommandsOf(viewA).length
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Confirm while taken over?',
    })
    expect(dialogCommandsOf(viewA)).toHaveLength(beforeTakeoverCount)
    expect(states.at(-1)?.dialog).toMatchObject({
      tabId: tabA,
      message: 'Confirm while taken over?',
    })

    // Handing control back to the agent auto-dismisses the pending manual dialog so the agent never hangs!
    setControl({ kind: 'agent', acting: false })
    views.controlChanged(sessionId)
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(viewA).at(-1)?.params).toEqual({ accept: false })
    expect(dialogsOpened.at(-1)).toEqual({ tabId: tabA, type: 'confirm', accepted: false })

    // `asks` state also lets the user answer dialogs interactively.
    setControl({
      kind: 'asks',
      ask: { id: 1, step: 'sign_in', target: '127.0.0.1:3000', reason: 'Sign in' },
    })
    views.controlChanged(sessionId)
    const beforeAskCount = dialogCommandsOf(viewA).length
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: '2FA code',
      defaultPrompt: '',
    })
    expect(dialogCommandsOf(viewA)).toHaveLength(beforeAskCount)
    const askDialog = states.at(-1)?.dialog
    expect(askDialog).toMatchObject({ tabId: tabA, type: 'prompt', message: '2FA code' })
    expect(views.answerDialog(sessionId, askDialog!.id, true, '123456')).toBe(true)
    expect(dialogCommandsOf(viewA).at(-1)?.params).toEqual({ accept: true, promptText: '123456' })

    // 3. Active input injection (`isInjecting`) auto-handles even when session control is idle.
    setControl({ kind: 'idle' })
    views.controlChanged(sessionId)
    setInjecting(tabB, true)
    const beforeInjectCount = dialogCommandsOf(viewB).length
    viewB.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Injected click confirm',
    })
    expect(dialogCommandsOf(viewB)).toHaveLength(beforeInjectCount + 1)
    expect(dialogCommandsOf(viewB).at(-1)?.params).toEqual({ accept: false })
    setInjecting(tabB, false)

    // 4. Read-only Bot work session auto-handles immediately and dismisses any prior dialog.
    views.show(sessionId, null, true)
    const beforeRoCount = dialogCommandsOf(viewA).length
    viewA.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Read-only confirm',
    })
    expect(dialogCommandsOf(viewA)).toHaveLength(beforeRoCount + 1)
    expect(dialogCommandsOf(viewA).at(-1)?.params).toEqual({ accept: false })
    expect(states.at(-1)?.dialog).toBeNull()

    // 5. Headless / no visible window auto-handles immediately so background tabs never stall.
    views.show(sessionId, null, false)
    setVisibleWindow(null)
    const beforeHeadlessCount = dialogCommandsOf(viewB).length
    viewB.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Headless prompt',
    })
    expect(dialogCommandsOf(viewB)).toHaveLength(beforeHeadlessCount + 1)
    expect(dialogCommandsOf(viewB).at(-1)?.params).toEqual({ accept: false })
  })

  it('cleans up pending JS dialogs on tab close, navigation, reload, history step, window close, CDP close, and crash (#7241)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states } = await setup(win, { idleReleaseMs: 50 })
    const sessionId = 'sess-js-dialog-cleanup'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 400, y: 60, width: 720, height: 640, radius: 10 })

    const dialogCommandsOf = (view: FakeWebContentsView) =>
      view.webContents.debugger.commands.filter(
        (cmd) => cmd.method === 'Page.handleJavaScriptDialog',
      )

    // 1. Tab close dismisses confirm (accept: false) and ignores CDP errors cleanly;
    // closing a tab with a pending beforeunload sends accept: true.
    const keepTab = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/keep')
    const keepView = createdViews.at(-1)!
    keepView.webContents.emit('did-stop-loading')

    const closeConfirmTab = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/close-confirm')
    const closeConfirmView = createdViews.at(-1)!
    closeConfirmView.webContents.debugger.sendCommandHandler = async (method) => {
      if (method === 'Page.handleJavaScriptDialog') throw new Error('No dialog is showing')
      return {}
    }
    closeConfirmView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Close while open?',
    })
    expect(states.at(-1)?.dialog?.tabId).toBe(closeConfirmTab)
    expect(() => views.closeTab(sessionId, closeConfirmTab)).not.toThrow()
    expect(dialogCommandsOf(closeConfirmView).at(-1)?.params).toEqual({ accept: false })
    expect(states.at(-1)?.dialog).toBeNull()

    const closeUnloadTab = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/close-unload')
    const closeUnloadView = createdViews.at(-1)!
    closeUnloadView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'beforeunload',
      message: '',
    })
    views.closeTab(sessionId, closeUnloadTab)
    expect(dialogCommandsOf(closeUnloadView).at(-1)?.params).toEqual({ accept: true })

    // 2. Navigation, reload, back/forward, CDP Page.javascriptDialogClosed, and Electron -cancel-dialogs clear cleanly.
    views.selectTab(sessionId, keepTab)
    keepView.webContents.historyEntries = [
      { url: 'http://127.0.0.1:3000/prev' },
      { url: 'http://127.0.0.1:3000/keep' },
      { url: 'http://127.0.0.1:3000/next' },
    ]
    keepView.webContents.historyIndex = 1

    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Before navigate',
    })
    expect(states.at(-1)?.dialog).not.toBeNull()
    views.navigate(sessionId, 'http://127.0.0.1:3000/other')
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView).at(-1)?.params).toEqual({ accept: false })

    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Before reload',
    })
    views.reload(sessionId)
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView).at(-1)?.params).toEqual({ accept: false })

    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Before back',
    })
    views.back(sessionId)
    expect(keepView.webContents.goBackCount).toBe(1)
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView).at(-1)?.params).toEqual({ accept: false })

    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Before forward',
    })
    views.forward(sessionId)
    expect(keepView.webContents.goForwardCount).toBe(1)
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView).at(-1)?.params).toEqual({ accept: false })

    // External CDP close clears pending dialog without sending another handleJavaScriptDialog.
    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Closed externally',
    })
    const countBeforeClosed = dialogCommandsOf(keepView).length
    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogClosed', {
      result: true,
      userInput: '',
    })
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView)).toHaveLength(countBeforeClosed)

    // Electron `-cancel-dialogs` dismisses and clears pending dialog.
    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Cancelled by Chromium',
    })
    keepView.webContents.emit('-cancel-dialogs', { resetState: true })
    expect(states.at(-1)?.dialog).toBeNull()
    expect(dialogCommandsOf(keepView).at(-1)?.params).toEqual({ accept: false })

    // Renderer-initiated navigation (`did-navigate`) and crash (`render-process-gone`) clear stale dialog.
    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Navigated away',
    })
    keepView.webContents.emit('did-navigate', {}, 'http://127.0.0.1:3000/committed', 200)
    expect(states.at(-1)?.dialog).toBeNull()

    keepView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Before crash',
    })
    keepView.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(states.at(-1)?.dialog).toBeNull()

    // 3. Background tab with a pending interactive dialog is preserved across idle release until answered.
    const bgTab = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/bg-dialog')
    const bgView = createdViews.at(-1)!
    bgView.webContents.emit('did-stop-loading')
    bgView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Keep me alive',
    })
    views.selectTab(sessionId, keepTab)
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(views.tabContents(bgTab)).not.toBeNull()

    // 4. Closing the host window (`detachWindow`) dismisses all pending dialogs cleanly.
    views.detachWindow(win as unknown as BrowserWindow)
    expect(dialogCommandsOf(bgView).at(-1)?.params).toEqual({ accept: false })
  })
})
