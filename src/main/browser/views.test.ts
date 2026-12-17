import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { MAX_SESSION_TABS, type BrowserBounds, type BrowserState } from '@shared/browser'
import type { SurfaceControl } from '@shared/control'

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
  readonly ipc = new EventEmitter() as EventEmitter & { handle: ReturnType<typeof vi.fn> }
  readonly mainFrame = { url: 'file:///overlay.html' }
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
  }

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url)
    this.url = url
  }

  async loadFile(path: string): Promise<void> {
    this.loadedUrls.push(path)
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
    let currentControl: SurfaceControl = { kind: 'idle' }
    const hiddenWindows: FakeBrowserWindow[] = []
    const states: BrowserState[] = []
    const originRequests: { id: number; sessionId: string; origin: string }[] = []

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
      control: () => currentControl,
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
      originRequests,
      setVisibleWindow(next: FakeBrowserWindow | null) {
        activeWindow = next
      },
      setControl(next: SurfaceControl) {
        currentControl = next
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
})
