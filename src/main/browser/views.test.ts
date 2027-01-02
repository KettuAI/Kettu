import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  BROWSER_DIALOG_LIMITS,
  BROWSER_TOOL_NAMES,
  MAX_SESSION_TABS,
  type BrowserBounds,
  type BrowserFindResult,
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
  reloadIgnoringCacheCount = 0
  reloadHandler: (() => void) | null = null
  stopCount = 0
  stopHandler: (() => void) | null = null
  loadUrlHandler: ((url: string) => Promise<void>) | null = null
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
  readonly loadedCalls: Array<{ url: string; options?: Electron.LoadURLOptions }> = []
  url = ''
  title = ''
  destroyed = false
  focused = false
  audible = false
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

  async loadURL(url: string, options?: Electron.LoadURLOptions): Promise<void> {
    this.loadedUrls.push(url)
    this.loadedCalls.push({ url, ...(options ? { options } : {}) })
    if (this.loadUrlHandler) {
      await this.loadUrlHandler(url)
      return
    }
    this.url = url
  }

  async loadFile(path: string): Promise<void> {
    this.loadedUrls.push(path)
  }

  reload(): void {
    this.reloadCount += 1
    this.reloadHandler?.()
  }

  stop(): void {
    this.stopCount += 1
    this.stopHandler?.()
  }

  reloadIgnoringCache(): void {
    this.reloadIgnoringCacheCount += 1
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

  isCurrentlyAudible(): boolean {
    return this.audible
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
  nextFindRequestId = 1
  readonly findCalls: { text: string; options: Electron.FindInPageOptions }[] = []

  findInPage(text: string, options: Electron.FindInPageOptions = {}): number {
    this.findCalls.push({ text, options })
    return this.nextFindRequestId++
  }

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

/** Electron calls a listener only for the types of request its filter names. */
function filtered<T extends { resourceType: string }>(
  filter: Electron.WebRequestFilter,
  listener: ((details: T) => void) | null,
): ((details: T) => void) | null {
  const { types } = filter
  if (!listener || !types) return listener
  return (details) => {
    if (types.some((type) => type === details.resourceType)) listener(details)
  }
}

const createdViews = vi.hoisted(() => [] as FakeWebContentsView[])
const closeAllConnectionsSpy = vi.hoisted(() => vi.fn(async () => {}))
const openExternalSpy = vi.hoisted(() => vi.fn(async () => {}))
const webRequestHooks = vi.hoisted(() => ({
  onBeforeRequest: null as
    | ((
        details: Electron.OnBeforeRequestListenerDetails,
        callback: (response: Electron.CallbackResponse) => void,
      ) => void)
    | null,
  onSendHeaders: null as ((details: Electron.OnSendHeadersListenerDetails) => void) | null,
  onResponseStarted: null as ((details: Electron.OnResponseStartedListenerDetails) => void) | null,
  onBeforeRedirect: null as ((details: Electron.OnBeforeRedirectListenerDetails) => void) | null,
  onCompleted: null as ((details: Electron.OnCompletedListenerDetails) => void) | null,
  onErrorOccurred: null as ((details: Electron.OnErrorOccurredListenerDetails) => void) | null,
}))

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
        onSendHeaders: (
          filter: Electron.WebRequestFilter,
          listener: ((details: Electron.OnSendHeadersListenerDetails) => void) | null,
        ) => {
          webRequestHooks.onSendHeaders = filtered(filter, listener)
        },
        onResponseStarted: (
          filter: Electron.WebRequestFilter,
          listener: ((details: Electron.OnResponseStartedListenerDetails) => void) | null,
        ) => {
          webRequestHooks.onResponseStarted = filtered(filter, listener)
        },
        onBeforeRequest: (
          listener:
            | ((
                details: Electron.OnBeforeRequestListenerDetails,
                callback: (response: Electron.CallbackResponse) => void,
              ) => void)
            | null,
        ) => {
          webRequestHooks.onBeforeRequest = listener
        },
        onBeforeRedirect: (
          filter: Electron.WebRequestFilter,
          listener: ((details: Electron.OnBeforeRedirectListenerDetails) => void) | null,
        ) => {
          webRequestHooks.onBeforeRedirect = filtered(filter, listener)
        },
        onCompleted: (
          filter: Electron.WebRequestFilter,
          listener: ((details: Electron.OnCompletedListenerDetails) => void) | null,
        ) => {
          webRequestHooks.onCompleted = filtered(filter, listener)
        },
        onErrorOccurred: (
          filter: Electron.WebRequestFilter,
          listener: ((details: Electron.OnErrorOccurredListenerDetails) => void) | null,
        ) => {
          webRequestHooks.onErrorOccurred = filtered(filter, listener)
        },
      },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      on: () => {},
      closeAllConnections: closeAllConnectionsSpy,
      clearStorageData: async () => {},
      clearCache: async () => {},
    }),
  },
  shell: {
    openExternal: openExternalSpy,
  },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const { BrowserOriginStore } = await import('./origins')
const { BrowserViews, NAVIGATION_TIMEOUT_MS } = await import('./views')
const { ExternalBrowserManager } = await import('./external')
const { BrowserTools } = await import('./tools')
const { createPanelWindow, markPanel } = await import('../window')

describe('BrowserViews host window re-attachment across engine switches (#5852)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    createdViews.length = 0
    closeAllConnectionsSpy.mockClear()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup(
    initialWindow: FakeBrowserWindow | null = null,
    options?: { idleReleaseMs?: number; linkControl?: boolean },
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-views-reattach-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const origins = await BrowserOriginStore.load(dir)
    let activeWindow: FakeBrowserWindow | null = initialWindow
    let currentControl: SurfaceControl = { kind: 'idle' }
    const injectingTabs = new Set<string>()
    const hiddenWindows: FakeBrowserWindow[] = []
    const states: BrowserState[] = []
    const findResults: BrowserFindResult[] = []
    const dialogsOpened: { tabId: string; type: string; accepted: boolean }[] = []
    const navigationNotices: { tabId: string; message: string }[] = []
    const originRequests: { id: number; sessionId: string; origin: string }[] = []
    const originAnswers: { id: number; sessionId: string; decision: BrowserOriginAnswer }[] = []
    const tabWindows: { sessionId: string; tabId: string; beside: string; quiet: boolean }[] = []

    const toolsRef: { current: InstanceType<typeof BrowserTools> | null } = { current: null }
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
      navigationNotice: (tabId, message) => {
        navigationNotices.push({ tabId, message })
      },
      control: (sessionId) =>
        options?.linkControl ? toolsRef.current!.control(sessionId) : currentControl,
      created: (tabId, contents) => toolsRef.current!.watch(tabId, contents),
      reattached: (tabId, contents) => toolsRef.current!.reattached(tabId, contents),
      isInjecting: (tabId) => injectingTabs.has(tabId),
      send: (state) => {
        states.push(state)
      },
      findResult: (result) => {
        findResults.push(result)
      },
      openTabWindow: (tab) => tabWindows.push(tab),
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
      controlChanged: (sessionId) => {
        if (options?.linkControl) views.controlChanged(sessionId)
      },
      opened: () => {},
      log: () => {},
    })
    toolsRef.current = tools

    cleanups.push(() => {
      external.disconnect()
      views.closeAll()
    })

    return {
      views,
      external,
      tools,
      states,
      findResults,
      dialogsOpened,
      navigationNotices,
      hiddenWindows,
      originRequests,
      originAnswers,
      tabWindows,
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
    expect(await views.freeze(sessionId)).toEqual({ still: pageStill })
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
    expect(frozenPage).toEqual({ still: pageStill })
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

  it('handles TLS certificate errors per-(origin, sha256) in memory, revokes immediately, blocks agents from auto-accepting, and offers HTTP fallback on private IP SSL errors (#3536)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, setControl } = await setup(win)
    const sessionId = 'sess-cert-3536'
    const bounds: BrowserBounds = { x: 420, y: 48, width: 640, height: 720, radius: 12 }
    views.show(sessionId, null)
    views.setBounds(sessionId, bounds)

    const makeCert = (seed: string, subjectName = '192.168.1.50', issuerName = 'Internal CA') => {
      const digest = createHash('sha256').update(seed).digest()
      const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':')
      return {
        hex,
        cert: {
          data: '',
          fingerprint: `sha256/${digest.toString('base64')}`,
          subjectName,
          issuerName,
          serialNumber: '01',
          validStart: 1_700_000_000,
          validExpiry: 1_800_000_000,
          subject: {
            commonName: subjectName,
            organizations: ['Lab'],
            organizationUnits: [],
            locality: '',
            state: '',
            country: '',
          },
          issuer: {
            commonName: issuerName,
            organizations: ['Lab'],
            organizationUnits: [],
            locality: '',
            state: '',
            country: '',
          },
        },
      }
    }

    const emitCertError = (
      view: FakeWebContentsView,
      url: string,
      cert: ReturnType<typeof makeCert>['cert'],
      error = 'net::ERR_CERT_AUTHORITY_INVALID',
      isMainFrame = true,
    ) => {
      let prevented = false
      let trusted: boolean | null = null
      view.webContents.emit(
        'certificate-error',
        {
          preventDefault: () => {
            prevented = true
          },
        },
        url,
        error,
        cert,
        (ok: boolean) => {
          trusted = ok
        },
        isMainFrame,
      )
      return { prevented, trusted }
    }

    const cert1 = makeCert('lan-cert-v1')
    const cert2 = makeCert('lan-cert-v2')
    const targetUrl = 'https://192.168.1.50:8443/dashboard'
    const origin = 'https://192.168.1.50:8443'

    // 1. Manual navigation hitting an untrusted cert rejects by default and surfaces cert-error details.
    views.navigate(sessionId, targetUrl)
    const view = createdViews.at(-1)!
    const firstAttempt = emitCertError(view, targetUrl, cert1.cert)
    expect(firstAttempt).toEqual({ prevented: true, trusted: false })

    // Subsequent did-fail-load preserves the cert-error banner rather than degrading to generic load-failed.
    view.webContents.emit('did-fail-load', {}, -202, 'ERR_CERT_AUTHORITY_INVALID', targetUrl, true)
    const afterFail = states.at(-1)!
    expect(afterFail.certException).toBeNull()
    expect(afterFail.notice?.kind).toBe('cert-error')
    if (afterFail.notice?.kind !== 'cert-error') throw new Error('expected cert-error notice')
    expect(afterFail.notice.error).toMatchObject({
      origin,
      url: targetUrl,
      error: 'ERR_CERT_AUTHORITY_INVALID',
      subject: '192.168.1.50 (Lab)',
      issuer: 'Internal CA (Lab)',
      validStart: 1_700_000_000_000,
      validExpiry: 1_800_000_000_000,
      fingerprint: cert1.hex,
    })

    // Wrong / stale certErrorId is ignored.
    const certErrorId = afterFail.notice.error.id
    expect(views.acceptCertError(sessionId, certErrorId + 99)).toBe(false)

    // 2. Explicit user acceptance grants exact (origin, sha256) in memory and reloads targetUrl.
    expect(views.acceptCertError(sessionId, certErrorId)).toBe(true)
    expect(views.acceptCertError(sessionId, certErrorId)).toBe(false)
    expect(view.webContents.loadedUrls.at(-1)).toBe(targetUrl)

    // Matching (origin, sha256) on main frame and same-origin subresource now passes.
    expect(
      emitCertError(view, targetUrl, cert1.cert, 'net::ERR_CERT_AUTHORITY_INVALID', true),
    ).toEqual({
      prevented: true,
      trusted: true,
    })
    expect(
      emitCertError(
        view,
        `${origin}/api/health`,
        cert1.cert,
        'net::ERR_CERT_AUTHORITY_INVALID',
        false,
      ),
    ).toEqual({
      prevented: true,
      trusted: true,
    })
    view.webContents.emit('did-navigate', {}, targetUrl, 200)
    view.webContents.emit('did-stop-loading')
    expect(states.at(-1)?.notice).toBeNull()
    expect(states.at(-1)?.certException).toMatchObject({
      origin,
      fingerprint: cert1.hex,
    })

    // 3. Different origin (different port) and subresource from another origin are still rejected
    // without spoofing the main page's notice.
    expect(
      emitCertError(
        view,
        'https://192.168.1.50:9443/sub.js',
        cert1.cert,
        'net::ERR_CERT_AUTHORITY_INVALID',
        false,
      ),
    ).toEqual({ prevented: true, trusted: false })
    expect(states.at(-1)?.notice).toBeNull()
    expect(states.at(-1)?.certException?.origin).toBe(origin)

    // 4. Rotated certificate fingerprint on the same origin is rejected AND invalidates the stale exception.
    expect(emitCertError(view, targetUrl, cert2.cert)).toEqual({ prevented: true, trusted: false })
    view.webContents.emit('did-fail-load', {}, -202, 'ERR_CERT_AUTHORITY_INVALID', targetUrl, true)
    const afterRotate = states.at(-1)!
    expect(afterRotate.certException).toBeNull()
    expect(afterRotate.notice?.kind).toBe('cert-error')
    if (afterRotate.notice?.kind !== 'cert-error')
      throw new Error('expected cert-error after rotation')
    expect(afterRotate.notice.error.fingerprint).toBe(cert2.hex)

    // Re-accept cert2, then verify revoke immediately clears exception, closes pooled connections,
    // reloads ignoring cache, and blocks subsequent TLS attempts.
    expect(views.acceptCertError(sessionId, afterRotate.notice.error.id)).toBe(true)
    expect(states.at(-1)?.certException?.fingerprint).toBe(cert2.hex)

    const reloadsBeforeRevoke = view.webContents.reloadIgnoringCacheCount
    expect(await views.revokeCertException(sessionId, origin)).toBe(true)
    expect(closeAllConnectionsSpy).toHaveBeenCalledTimes(1)
    expect(view.webContents.reloadIgnoringCacheCount).toBe(reloadsBeforeRevoke + 1)
    expect(states.at(-1)?.certException).toBeNull()
    expect(emitCertError(view, targetUrl, cert2.cert)).toEqual({ prevented: true, trusted: false })

    // 5. Agent security boundary: agent-controlled tabs NEVER auto-accept cert errors, navigation
    // fails cleanly, acceptCertError is rejected while agent holds input, and no agent tool can grant exceptions.
    expect(BROWSER_TOOL_NAMES.some((name) => name.includes('cert'))).toBe(false)
    const agentSession = 'sess-agent-cert-3536'
    views.show(agentSession, null)
    views.setBounds(agentSession, bounds)
    views.setStrictOrigins(agentSession, false)
    setControl({ kind: 'agent', acting: true })
    const agentUrl = 'https://10.0.0.42:8443/internal'
    const loadPromise = views.load(agentSession, agentUrl)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const agentTabId = views.agentTab(agentSession)!
    const agentContents = views.tabContents(agentTabId) as unknown as FakeWebContents
    const agentView = createdViews.find((candidate) => candidate.webContents === agentContents)!
    expect(agentView).toBeDefined()
    const agentCertAttempt = emitCertError(agentView, agentUrl, cert1.cert)
    expect(agentCertAttempt).toEqual({ prevented: true, trusted: false })
    agentView.webContents.emit(
      'did-fail-load',
      {},
      -202,
      'ERR_CERT_AUTHORITY_INVALID',
      agentUrl,
      true,
    )
    const agentResult = await loadPromise
    expect(agentResult).toEqual({ ok: false, error: 'ERR_CERT_AUTHORITY_INVALID' })
    const agentState = states.filter((s) => s.sessionId === agentSession).at(-1)!
    expect(agentState.notice?.kind).toBe('cert-error')
    if (agentState.notice?.kind === 'cert-error') {
      // Blocked while agent owns the tab.
      expect(views.acceptCertError(agentSession, agentState.notice.error.id)).toBe(false)
    }

    // Read-only Bot sessions cannot grant or revoke certificate exceptions.
    setControl({ kind: 'idle' })
    const roSession = 'sess-ro-cert-3536'
    views.show(roSession, null, true)
    views.setBounds(roSession, bounds)
    views.navigate(roSession, targetUrl)
    const roView = createdViews.at(-1)!
    emitCertError(roView, targetUrl, cert1.cert)
    const roState = states.filter((s) => s.sessionId === roSession).at(-1)!
    if (roState.notice?.kind === 'cert-error') {
      expect(views.acceptCertError(roSession, roState.notice.error.id)).toBe(false)
    }
    expect(await views.revokeCertException(roSession, origin)).toBe(false)

    // 6. ERR_SSL_PROTOCOL_ERROR on private/LAN IP offers httpFallbackUrl; public IP does NOT.
    views.navigate(sessionId, 'https://192.168.1.50:8080/app?x=1')
    view.webContents.emit(
      'did-fail-load',
      {},
      -107,
      'ERR_SSL_PROTOCOL_ERROR',
      'https://192.168.1.50:8080/app?x=1',
      true,
    )
    expect(states.filter((s) => s.sessionId === sessionId).at(-1)?.notice).toEqual({
      kind: 'load-failed',
      description: 'ERR_SSL_PROTOCOL_ERROR',
      httpFallbackUrl: 'http://192.168.1.50:8080/app?x=1',
    })

    views.navigate(sessionId, 'https://8.8.8.8:8443/app')
    view.webContents.emit(
      'did-fail-load',
      {},
      -107,
      'ERR_SSL_PROTOCOL_ERROR',
      'https://8.8.8.8:8443/app',
      true,
    )
    expect(states.filter((s) => s.sessionId === sessionId).at(-1)?.notice).toEqual({
      kind: 'load-failed',
      description: 'ERR_SSL_PROTOCOL_ERROR',
    })

    // 7. clearData() clears all in-memory certificate exceptions and closes connections.
    views.navigate(sessionId, targetUrl)
    emitCertError(view, targetUrl, cert1.cert)
    const beforeClear = states.filter((s) => s.sessionId === sessionId).at(-1)!
    if (beforeClear.notice?.kind !== 'cert-error')
      throw new Error('expected cert-error before clear')
    expect(views.acceptCertError(sessionId, beforeClear.notice.error.id)).toBe(true)
    expect(states.filter((s) => s.sessionId === sessionId).at(-1)?.certException).not.toBeNull()
    await views.clearData()
    expect(states.filter((s) => s.sessionId === sessionId).at(-1)?.certException).toBeNull()
    expect(emitCertError(view, targetUrl, cert1.cert)).toEqual({ prevented: true, trusted: false })
  })

  it('forwards Electron findNext semantics and relays found-in-page results (#7179)', async () => {
    const window = new FakeBrowserWindow()
    const { views, findResults } = await setup(window)
    const sessionId = 'sess-find-7179'

    views.show(sessionId)
    views.setBounds(sessionId, { x: 400, y: 80, width: 720, height: 600, radius: 8 })
    views.navigate(sessionId, 'https://example.com/find')
    const view = createdViews.at(-1)!

    // Default findInPage call begins a new finding session (findNext: true).
    const defaultReq = views.findInPage(sessionId, 'foo')
    expect(defaultReq).toBe(1)
    expect(view.webContents.findCalls.at(-1)).toEqual({
      text: 'foo',
      options: { forward: true, findNext: true, matchCase: false },
    })

    // Explicit start and step calls preserve Electron's findNext flag accurately.
    const startReq = views.findInPage(sessionId, 'foo', {
      forward: true,
      findNext: true,
      matchCase: true,
    })
    expect(startReq).toBe(2)
    expect(view.webContents.findCalls.at(-1)).toEqual({
      text: 'foo',
      options: { forward: true, findNext: true, matchCase: true },
    })

    const stepReq = views.findInPage(sessionId, 'foo', {
      forward: false,
      findNext: false,
      matchCase: true,
    })
    expect(stepReq).toBe(3)
    expect(view.webContents.findCalls.at(-1)).toEqual({
      text: 'foo',
      options: { forward: false, findNext: false, matchCase: true },
    })

    view.webContents.emit(
      'found-in-page',
      {},
      {
        requestId: stepReq,
        activeMatchOrdinal: 2,
        matches: 4,
        finalUpdate: true,
      },
    )
    expect(findResults.at(-1)).toMatchObject({
      sessionId,
      requestId: stepReq,
      activeMatchOrdinal: 2,
      matches: 4,
      finalUpdate: true,
    })

    views.stopFindInPage(sessionId)
    expect(view.webContents.stopFindInPage).toHaveBeenCalledWith('clearSelection')
  })

  it('hides native page or docked DevTools views when their split slot shrinks below minimum thresholds and restores them once space returns (#7181)', async () => {
    const window = new FakeBrowserWindow()
    const { views } = await setup(window)
    const sessionId = 'sess-split-7181'
    const initialPageBounds: BrowserBounds = { x: 400, y: 80, width: 720, height: 120, radius: 0 }
    const initialDtBounds: BrowserBounds = { x: 400, y: 230, width: 720, height: 120, radius: 8 }

    // Transient pre-frame degenerate bounds before framing remain ignored (#3255).
    views.show(sessionId)
    views.navigate(sessionId, 'https://example.com/split')
    const pageView = createdViews.at(-1)!
    views.setBounds(sessionId, { x: 400, y: 80, width: 8, height: 600, radius: 0 })
    expect(pageView.visible).toBe(false)

    // Settle initial bounds and dock DevTools.
    views.setBounds(sessionId, initialPageBounds)
    expect(pageView.visible).toBe(true)
    expect(pageView.bounds).toEqual({ x: 400, y: 80, width: 720, height: 120 })

    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    const dtView = createdViews.at(-1)!
    views.setDevToolsBounds(sessionId, initialDtBounds)
    expect(dtView.visible).toBe(true)
    expect(dtView.bounds).toEqual({ x: 400, y: 230, width: 720, height: 120 })

    // Path 1: Find bar opens inside a 120px upper pane, shrinking page slot to 77px (< 120px).
    // Native page view hides so it cannot overlap the find bar, while docked DevTools stays visible.
    views.setBounds(sessionId, { x: 400, y: 123, width: 720, height: 77, radius: 0 })
    expect(pageView.visible).toBe(false)
    expect(dtView.visible).toBe(true)

    // Navigating or opening a tab while the page slot is too small must not unhide the native view.
    views.navigate(sessionId, 'https://example.com/split-next')
    expect(pageView.visible).toBe(false)

    // Expanding the upper pane to 180px restores visibility and syncs exact bounds.
    const restoredPageBounds: BrowserBounds = { x: 400, y: 123, width: 720, height: 180, radius: 0 }
    views.setBounds(sessionId, restoredPageBounds)
    expect(pageView.visible).toBe(true)
    expect(pageView.bounds).toEqual({ x: 400, y: 123, width: 720, height: 180 })

    // Explicit null bounds from renderer also hide only the page view cleanly.
    views.setBounds(sessionId, null)
    expect(pageView.visible).toBe(false)
    expect(dtView.visible).toBe(true)
    views.setBounds(sessionId, restoredPageBounds)
    expect(pageView.visible).toBe(true)

    // Path 2: Expanding 4 console errors shrinks DevTools body to 8px (< 40px).
    // Native DevTools view hides so it cannot cover the error list, while page view stays visible.
    views.setDevToolsBounds(sessionId, { x: 400, y: 445, width: 720, height: 8, radius: 8 })
    expect(dtView.visible).toBe(false)
    expect(pageView.visible).toBe(true)

    // Enlarging the DevTools pane or collapsing errors restores DevTools visibility and bounds.
    const restoredDtBounds: BrowserBounds = { x: 400, y: 380, width: 720, height: 160, radius: 8 }
    views.setDevToolsBounds(sessionId, restoredDtBounds)
    expect(dtView.visible).toBe(true)
    expect(dtView.bounds).toEqual({ x: 400, y: 380, width: 720, height: 160 })
  })

  it('refuses to attach built-in browser views or docked DevTools onto TrayPanel windows (#8302)', async () => {
    const mainWindow = new FakeBrowserWindow()
    const { views } = await setup(mainWindow)
    const sessionId = 'sess-tray-guard-8302'

    views.show(sessionId)
    views.setBounds(sessionId, { x: 320, y: 40, width: 640, height: 480, radius: 8 })
    views.navigate(sessionId, 'https://example.com/app')
    expect(views.setDevTools(sessionId, 'docked')).toBe('docked')
    views.setDevToolsBounds(sessionId, { x: 320, y: 520, width: 640, height: 220, radius: 8 })

    const pageView = createdViews[0]!
    const dtView = createdViews[1]!
    expect(mainWindow.childViews.has(pageView)).toBe(true)
    expect(mainWindow.childViews.has(dtView)).toBe(true)

    const trayWindow = createPanelWindow({
      width: 340,
      height: 420,
      show: false,
    }) as unknown as FakeBrowserWindow
    views.attachWindow(trayWindow as unknown as BrowserWindow)

    const markedPanelWindow = new FakeBrowserWindow()
    markPanel(markedPanelWindow as unknown as BrowserWindow)
    views.attachWindow(markedPanelWindow as unknown as BrowserWindow)

    // Both page view and docked DevTools stay attached to the main window, never moved to tray panel.
    expect(mainWindow.childViews.has(pageView)).toBe(true)
    expect(mainWindow.childViews.has(dtView)).toBe(true)
    expect(trayWindow.childViews.size).toBe(0)
    expect(markedPanelWindow.childViews.size).toBe(0)
  })

  it('restores a page in a tab of its own while another tab is selected (#8724)', async () => {
    const { views, states } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-restore-8724'
    const other = views.newTab(sessionId)!
    views.navigate(sessionId, 'https://user.example.com/')
    const restored = views.restoreTab(sessionId, 'https://saved.example.com/')

    const state = states.at(-1)!
    expect(state.selected).toBe(other)
    expect(state.tabs.map((tab) => [tab.id, tab.url])).toEqual([
      [other, 'https://user.example.com/'],
      [restored, 'https://saved.example.com/'],
    ])
    expect(() => views.restoreTab(sessionId, 'file:///etc/hosts')).toThrow()
  })

  it('opens an address in a new selected tab whatever the user selects meanwhile (#8895)', async () => {
    const { views, states } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-open-8895'
    const other = views.newTab(sessionId)!
    views.navigate(sessionId, 'https://user.example.com/')
    const opened = views.newTab(sessionId, 'http://127.0.0.1:4000/index.html')!
    expect(states.at(-1)!.selected).toBe(opened)

    views.selectTab(sessionId, other)
    const state = states.at(-1)!
    expect(state.selected).toBe(other)
    expect(state.tabs.map((tab) => [tab.id, tab.url])).toEqual([
      [other, 'https://user.example.com/'],
      [opened, 'http://127.0.0.1:4000/index.html'],
    ])
    expect(() => views.newTab(sessionId, 'file:///etc/hosts')).toThrow()
    expect(states.at(-1)!.tabs).toHaveLength(2)
  })

  it('answers null at the tab limit and leaves every tab at its address (#8895)', async () => {
    const { views, states } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-open-limit-8895'
    for (let i = 0; i < MAX_SESSION_TABS; i++) {
      views.newTab(sessionId, `https://user.example.com/${i}`)
    }
    const before = states.at(-1)!

    expect(views.newTab(sessionId, 'http://127.0.0.1:4000/index.html')).toBeNull()
    const after = states.at(-1)!
    expect(after.selected).toBe(before.selected)
    expect(after.tabs.map((tab) => tab.url)).toEqual(
      Array.from({ length: MAX_SESSION_TABS }, (_, i) => `https://user.example.com/${i}`),
    )
  })

  /** A page with one button at (630, 415) that zooms by a pinch as Chromium does. */
  function pinchPage(contents: FakeWebContents) {
    const page = {
      scale: 1,
      max: 1,
      offset: { x: 0, y: 0 },
      /** Where each mouse event landed in the page's own pixels. */
      landed: [] as { type: unknown; x: number; y: number }[],
      onMouse: null as ((type: unknown) => void) | null,
      pinch(scale: number) {
        contents.emit('input-event', {}, { type: 'gesturePinchUpdate' })
        page.zoom(Math.min(page.max, Math.max(1, scale)))
      },
      zoom(scale: number) {
        page.scale = scale
        page.offset = scale === 1 ? { x: 0, y: 0 } : { x: 250, y: 150 }
      },
    }
    contents.setVisualZoomLevelLimits = vi.fn(async (...[, max]: number[]) => {
      await Promise.resolve()
      page.max = max!
      if (page.scale > page.max) page.zoom(page.max)
    }) as unknown as typeof contents.setVisualZoomLevelLimits
    contents.debugger.sendCommandHandler = async (method, params = {}) => {
      switch (method) {
        case 'Accessibility.getFullAXTree':
          return {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
              {
                nodeId: '2',
                parentId: '1',
                role: { value: 'button' },
                name: { value: 'Save' },
                backendDOMNodeId: 7,
              },
            ],
          }
        case 'DOM.resolveNode':
          return { object: { objectId: 'button' } }
        case 'Runtime.callFunctionOn':
          return { result: { value: { x: 630, y: 415, covered: null, inside: true } } }
        case 'Page.getLayoutMetrics':
          return {
            cssVisualViewport: {
              clientWidth: 1280 / page.scale,
              clientHeight: 800 / page.scale,
            },
          }
        case 'Page.captureScreenshot':
          return { data: `${1280 / page.scale}x${800 / page.scale}@${page.offset.x}` }
        case 'Emulation.resetPageScaleFactor':
          page.zoom(1)
          return {}
        case 'Input.dispatchMouseEvent':
          page.landed.push({
            type: params.type,
            x: Number(params.x) / page.scale + page.offset.x,
            y: Number(params.y) / page.scale + page.offset.y,
          })
          page.onMouse?.(params.type)
          return {}
        default:
          return {}
      }
    }
    return page
  }

  const commit = (contents: FakeWebContents, url: string) => {
    contents.url = url
    contents.emit('did-navigate', {}, url, 200)
    contents.emit('dom-ready')
    contents.emit('did-stop-loading')
  }

  const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('brings a pinched page back to 1 for the agent, so its points and screenshots hold (#8570)', async () => {
    const { views, tools } = await setup(new FakeBrowserWindow(), { linkControl: true })
    const sessionId = 'sess-pinch-agent-8570'
    const url = 'http://127.0.0.1:3000/'
    views.show(sessionId)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1280, height: 800, radius: 0 })
    const tabId = views.agentNewTab(sessionId)!
    views.navigate(sessionId, url)
    const contents = createdViews[0]!.webContents
    const page = pinchPage(contents)
    commit(contents, url)
    await settled()

    let callId = 1
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const answer = await tools.call(callId++, sessionId, tool, args)
      if ('error' in answer) throw new Error(JSON.stringify(answer.error))
      return answer.result
    }
    const at1 = {
      image: (await call('browser_take_screenshot')).image,
      snapshot: (await call('browser_snapshot')).value.snapshot,
    }
    expect(at1.image).toBe('1280x800@0')
    const ref = /\[?(e\d+)\]?/.exec(String(at1.snapshot))![1]!

    // Between two turns the page is the user's.
    tools.turnEnded(sessionId)
    await settled()
    page.pinch(2)
    expect(page.scale).toBe(2)

    expect((await call('browser_take_screenshot')).image).toBe(at1.image)
    expect((await call('browser_snapshot')).value.snapshot).toBe(at1.snapshot)
    tools.turnEnded(sessionId)
    await settled()
    page.pinch(2)
    expect(page.scale).toBe(2)

    // A pinch during the click changes nothing, nor does one while the user takes over in it.
    let moves = 0
    page.onMouse = (type) => {
      if (type !== 'mouseMoved' || moves++ > 0) return
      page.pinch(2)
      expect(page.scale).toBe(1)
      expect(tools.takeOver(sessionId, tabId)).toBe(true)
      setTimeout(() => {
        page.pinch(2)
        expect(page.scale).toBe(2)
        tools.handBack(sessionId, tabId)
      }, 5)
    }
    await call('browser_click', { ref })
    expect(moves).toBe(1)
    expect(page.landed).toEqual([
      { type: 'mouseMoved', x: 630, y: 415 },
      { type: 'mousePressed', x: 630, y: 415 },
      { type: 'mouseReleased', x: 630, y: 415 },
    ])

    // A phone's page takes no limits, so it is brought back by its own scale.
    page.onMouse = null
    await call('browser_resize', { size: 'phone' })
    page.landed.length = 0
    page.max = 5
    page.pinch(2)
    expect(page.scale).toBe(2)
    await call('browser_click', {
      ref: /\[?(e\d+)\]?/.exec(String((await call('browser_snapshot')).value.snapshot))![1]!,
    })
    expect(page.scale).toBe(1)
    expect(page.landed.every(({ x, y }) => x > 0 && x <= 630 && y > 0 && y <= 415)).toBe(true)
  }, 20_000)

  it('has a page keep its accessibility tree only during the turns that use it (#14805)', async () => {
    const { views, external, tools } = await setup(new FakeBrowserWindow(), { linkControl: true })
    const sessionId = 'sess-tree-14805'
    const url = 'http://127.0.0.1:3000/'
    const tabId = views.newTab(sessionId, url)!
    const page = createdViews[0]!.webContents
    pinchPage(page)
    commit(page, url)
    const sent = () =>
      page.debugger.commands
        .splice(0)
        .map(({ method }) => method)
        .filter((method) => method.startsWith('Accessibility.'))
    const snapshot = () => tools.call(1, sessionId, 'browser_snapshot', {}, '', undefined, tabId)
    expect(sent()).toEqual([])

    await snapshot()
    await snapshot()
    expect(sent()).toEqual([
      'Accessibility.enable',
      'Accessibility.getFullAXTree',
      'Accessibility.getFullAXTree',
    ])
    // A call that gives up on a stalled capture ends the debugger's session, and its domains with it.
    const call = new AbortController()
    const stalled = views.steady(tabId, () => new Promise(() => call.abort()), {
      signal: call.signal,
    })
    await expect(stalled).rejects.toThrow()
    expect(sent()).toEqual(['Accessibility.enable'])
    tools.turnEnded(sessionId)
    expect(sent()).toEqual(['Accessibility.disable'])

    // The next turn goes on in another browser and ends there.
    await snapshot()
    expect(sent()).toEqual(['Accessibility.enable', 'Accessibility.getFullAXTree'])
    external.setSessionEngine(sessionId, 'autoconnect')
    tools.turnEnded(sessionId)
    expect(sent()).toEqual(['Accessibility.disable'])
  })

  it('zooms each tab by a pinch of its own, up to 3, until a double tap or a new page (#8570)', async () => {
    const { views } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-pinch-user-8570'
    views.show(sessionId)
    views.newTab(sessionId, 'http://127.0.0.1:3000/a')
    views.newTab(sessionId, 'http://127.0.0.1:3000/b')
    const [a, b] = createdViews.map((view) => view.webContents)
    const pages = [pinchPage(a!), pinchPage(b!)] as const
    commit(a!, 'http://127.0.0.1:3000/a')
    commit(b!, 'http://127.0.0.1:3000/b')
    await settled()

    pages[0].pinch(9)
    expect(pages.map((page) => page.scale)).toEqual([3, 1])

    a!.emit('input-event', {}, { type: 'gestureDoubleTap' })
    await settled()
    expect(pages[0].scale).toBe(1)
    await vi.waitFor(() => expect(pages[0].max).toBe(3))

    pages[0].pinch(2)
    a!.emit('did-navigate', {}, 'http://127.0.0.1:3000/c', 200)
    await settled()
    expect(pages[0].scale).toBe(1)
    // Going back or reloading, Chromium restores the zoom the page had, here before the end of its
    // load; one restored just after it finds the limit still at 1.
    a!.emit('dom-ready')
    await settled()
    pages[0].zoom(2)
    a!.emit('did-stop-loading')
    await settled()
    expect(pages[0].scale).toBe(1)
    expect(pages[0].max).toBe(1)
    await vi.waitFor(() => expect(pages[0].max).toBe(3))
    expect(pages.map((page) => [page.scale, page.max])).toEqual([
      [1, 3],
      [1, 3],
    ])
  })

  it('hides the native view on freeze even while a page has not loaded or never answers, and keeps Stop/Reload usable (#10957)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-loading-menu-10957'
    const pageBounds: BrowserBounds = { x: 400, y: 80, width: 700, height: 420, radius: 10 }

    views.show(sessionId, null, false)
    views.setBounds(sessionId, pageBounds)
    views.newTab(sessionId)

    // Simulate a never-answering URL: loadURL starts loading, but never commits a URL.
    views.navigate(sessionId, 'http://127.0.0.1:18957/hang')
    const pageView = createdViews[0]!
    pageView.webContents.url = ''
    pageView.webContents.loadUrlHandler = async () => {}
    pageView.webContents.captureHandler = async () => ({
      isEmpty: () => true,
      toDataURL: () => '',
    })

    expect(pageView.visible).toBe(true)

    // 1. Opening a dropdown menu over the loading/unanswered page must still hide the native view
    // so menu items remain clickable, returning `{ still: null }`, and thaw restores visibility.
    expect(await views.freeze(sessionId)).toEqual({ still: null })
    expect(pageView.visible).toBe(false)
    await views.thaw(sessionId)
    expect(pageView.visible).toBe(true)

    // 2. Even if a committed page returns an empty capture (e.g. hung renderer), freeze must still
    // hide the native view instead of leaving it covering the menu.
    pageView.webContents.url = 'http://127.0.0.1:18957/slow'
    expect(await views.freeze(sessionId)).toEqual({ still: null })
    expect(pageView.visible).toBe(false)
    await views.thaw(sessionId)
    expect(pageView.visible).toBe(true)

    // 3. Annotation requires a loaded page and is refused while loading.
    expect(await views.setAnnotate(sessionId, true)).toBe(false)

    // 4. Stop cancels the pending load, and Reload re-requests the uncommitted lastUrl rather than
    // calling a no-op webContents.reload() on an empty URL.
    pageView.webContents.url = ''
    views.stop(sessionId)
    expect(pageView.webContents.stopCount).toBe(1)
    const loadsBefore = pageView.webContents.loadedUrls.length
    views.reload(sessionId)
    expect(pageView.webContents.loadedUrls.slice(loadsBefore)).toEqual([
      'http://127.0.0.1:18957/hang',
    ])
  })

  it('ignores subframe will-redirect for origin prompts while keeping scheme blocking and main-frame gating (#11133)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, setControl } = await setup(win)
    const sessionId = 'sess-subframe-redirect-11133'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    setControl({ kind: 'agent', acting: true })

    views.agentNewTab(sessionId)
    views.navigate(sessionId, 'http://127.0.0.1:3000/dashboard')
    const view = createdViews.at(-1)!
    const loadsBefore = view.webContents.loadedUrls.length

    // 1. Subframe http(s) redirect via legacy positional `isMainFrame=false` arg: allowed without
    // prompting or replacing the top-level page.
    const subEventPositional = { preventDefault: vi.fn() }
    view.webContents.emit(
      'will-redirect',
      subEventPositional,
      'https://embed.unapproved.example/widget',
      false,
      false,
    )
    expect(subEventPositional.preventDefault).not.toHaveBeenCalled()
    expect(originRequests).toHaveLength(0)
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)

    // 2. Subframe http(s) redirect via Electron details `event.isMainFrame=false`: same behavior.
    const subEventObject = { preventDefault: vi.fn(), isMainFrame: false }
    view.webContents.emit('will-redirect', subEventObject, 'https://ads.unapproved.example/frame')
    expect(subEventObject.preventDefault).not.toHaveBeenCalled()
    expect(originRequests).toHaveLength(0)
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)

    // 3. Disallowed schemes in subframes are still blocked unconditionally.
    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'kettu-app://secret']) {
      const badEvent = { preventDefault: vi.fn(), isMainFrame: false }
      view.webContents.emit('will-redirect', badEvent, badUrl, false, false)
      expect(badEvent.preventDefault).toHaveBeenCalledTimes(1)
    }
    expect(originRequests).toHaveLength(0)

    // 4. Main-frame redirect (`isMainFrame=true` and omitted/fail-closed) MUST still block unapproved
    // origins and never open them when denied.
    const mainEvent = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit(
      'will-redirect',
      mainEvent,
      'https://blocked-main.example/landing',
      false,
      true,
    )
    expect(mainEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(originRequests).toHaveLength(1)
    expect(originRequests[0]).toMatchObject({ origin: 'https://blocked-main.example' })
    views.answerOrigin(sessionId, originRequests[0]!.id, 'deny')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)

    // Omitted isMainFrame fails closed (treated as main frame).
    const unknownFrameEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-redirect', unknownFrameEvent, 'https://fail-closed.example/next')
    expect(unknownFrameEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(originRequests).toHaveLength(2)
    views.answerOrigin(sessionId, originRequests[1]!.id, 'deny')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)
  })

  it('does not downgrade approved cross-origin form POST to GET and informs both user and agent (#11208)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, originRequests, navigationNotices, setControl } = await setup(win)
    const sessionId = 'sess-post-nav-11208'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    setControl({ kind: 'agent', acting: true })

    const tabId = views.agentNewTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/checkout')
    const view = createdViews.at(-1)!
    view.webContents.debugger.emit('message', {}, 'Page.frameNavigated', {
      frame: { id: 'main-frame-1', url: 'http://127.0.0.1:3000/checkout' },
    })
    const loadsBefore = view.webContents.loadedUrls.length

    // 1. Form POST arriving before will-navigate: approval records origin without calling loadURL.
    view.webContents.debugger.emit('message', {}, 'Page.frameRequestedNavigation', {
      frameId: 'main-frame-1',
      disposition: 'currentTab',
      url: 'https://pay.example/submit',
      reason: 'formSubmissionPost',
    })
    const postEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-navigate', postEvent, 'https://pay.example/submit')
    expect(postEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(originRequests).toHaveLength(1)

    views.answerOrigin(sessionId, originRequests[0]!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))

    expect(views.origins.needsAsking(sessionId, 'https://pay.example/submit')).toBe(false)
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)
    expect(states.at(-1)?.notice).toEqual({
      kind: 'form-resubmit',
      origin: 'https://pay.example',
    })
    expect(navigationNotices).toHaveLength(1)
    expect(navigationNotices[0]!.tabId).toBe(tabId)
    expect(navigationNotices[0]!.message).toMatch(/form submission|resubmit|submit the form again/i)

    // Resubmitting now that pay.example is allowed passes straight through without prevention.
    const retryEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-navigate', retryEvent, 'https://pay.example/submit')
    expect(retryEvent.preventDefault).not.toHaveBeenCalled()

    // 2. Late CDP Page.frameRequestedNavigation arriving after will-navigate (while prompt is open).
    const lateEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-navigate', lateEvent, 'https://late-post.example/save')
    expect(lateEvent.preventDefault).toHaveBeenCalledTimes(1)
    view.webContents.debugger.emit('message', {}, 'Page.frameRequestedNavigation', {
      frameId: 'main-frame-1',
      disposition: 'currentTab',
      url: 'https://late-post.example/save',
      reason: 'formSubmissionPost',
    })
    const lateReq = originRequests.at(-1)!
    views.answerOrigin(sessionId, lateReq.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)
    expect(states.at(-1)?.notice).toEqual({
      kind: 'form-resubmit',
      origin: 'https://late-post.example',
    })

    // 3. Denied form POST never opens or allows the origin.
    view.webContents.debugger.emit('message', {}, 'Page.frameRequestedNavigation', {
      frameId: 'main-frame-1',
      disposition: 'currentTab',
      url: 'https://denied-post.example/save',
      reason: 'formSubmissionPost',
    })
    const deniedEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-navigate', deniedEvent, 'https://denied-post.example/save')
    const deniedReq = originRequests.at(-1)!
    views.answerOrigin(sessionId, deniedReq.id, 'deny')
    await new Promise((resolve) => setImmediate(resolve))
    expect(views.origins.needsAsking(sessionId, 'https://denied-post.example/save')).toBe(true)
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore)

    // 4. Normal GET link after a POST still auto-opens on Allow.
    view.webContents.debugger.emit('message', {}, 'Page.frameRequestedNavigation', {
      frameId: 'main-frame-1',
      disposition: 'currentTab',
      url: 'https://docs.example/guide',
      reason: 'anchorClick',
    })
    const getEvent = { preventDefault: vi.fn() }
    view.webContents.emit('will-navigate', getEvent, 'https://docs.example/guide')
    const getReq = originRequests.at(-1)!
    views.answerOrigin(sessionId, getReq.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls.at(-1)).toBe('https://docs.example/guide')
    expect(states.at(-1)?.notice).toBeNull()
  })

  it('handles 307/308 body-preserving redirects, missing-method fallback, and 302 GET redirects (#11208)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states, originRequests, setControl } = await setup(win)
    const sessionId = 'sess-redirect-307-11208'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    setControl({ kind: 'agent', acting: true })

    views.agentNewTab(sessionId)
    views.navigate(sessionId, 'http://127.0.0.1:3000/start')
    const view = createdViews.at(-1)!
    const webContentsId = view.webContents.id

    // 1. POST -> 307 redirect to unapproved origin during pending navigation: must NOT downgrade to GET.
    const pendingNav = views.load(sessionId, 'http://127.0.0.1:3000/post-hop')
    await new Promise((resolve) => setImmediate(resolve))
    const loadsBefore307 = view.webContents.loadedUrls.length
    webRequestHooks.onBeforeRequest?.(
      {
        id: 101,
        url: 'http://127.0.0.1:3000/post-hop',
        method: 'POST',
        webContentsId,
        resourceType: 'mainFrame',
        referrer: '',
        timestamp: Date.now(),
        uploadData: [{ bytes: Buffer.from('a=1') }],
      } as Electron.OnBeforeRequestListenerDetails,
      () => {},
    )
    webRequestHooks.onBeforeRedirect?.({
      id: 101,
      url: 'http://127.0.0.1:3000/post-hop',
      method: 'POST',
      webContentsId,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      redirectURL: 'https://target-307.example/finish',
      statusCode: 307,
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      fromCache: false,
    } as Electron.OnBeforeRedirectListenerDetails)
    const ev307 = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit('will-redirect', ev307, 'https://target-307.example/finish', false, true)
    expect(ev307.preventDefault).toHaveBeenCalledTimes(1)
    const req307 = originRequests.at(-1)!
    views.answerOrigin(sessionId, req307.id, 'session')

    const navResult307 = await pendingNav
    expect(navResult307.ok).toBe(false)
    if (!navResult307.ok) {
      expect(navResult307.code).toBeUndefined()
      expect(navResult307.error).toMatch(/form submission|resubmit|submit the form again/i)
    }
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore307)
    expect(states.at(-1)?.notice).toEqual({
      kind: 'form-resubmit',
      origin: 'https://target-307.example',
    })

    // 2. 308 redirect with missing method and no known GET request fails safe (requires resubmit).
    view.webContents.emit('did-navigate', {}, 'http://127.0.0.1:3000/clean', 200)
    const loadsBefore308 = view.webContents.loadedUrls.length
    webRequestHooks.onBeforeRedirect?.({
      id: 102,
      url: 'http://127.0.0.1:3000/clean',
      method: '',
      webContentsId,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      redirectURL: 'https://target-308-unknown.example/finish',
      statusCode: 308,
      statusLine: 'HTTP/1.1 308 Permanent Redirect',
      fromCache: false,
    } as Electron.OnBeforeRedirectListenerDetails)
    const ev308 = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit(
      'will-redirect',
      ev308,
      'https://target-308-unknown.example/finish',
      false,
      true,
    )
    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls).toHaveLength(loadsBefore308)
    expect(states.at(-1)?.notice).toEqual({
      kind: 'form-resubmit',
      origin: 'https://target-308-unknown.example',
    })

    // 2b. 307 redirect with missing method falls back to a prior GET main-frame request and auto-opens.
    view.webContents.emit('did-navigate', {}, 'http://127.0.0.1:3000/get-known', 200)
    webRequestHooks.onBeforeRequest?.(
      {
        id: 1025,
        url: 'http://127.0.0.1:3000/get-known',
        method: 'GET',
        webContentsId,
        resourceType: 'mainFrame',
        referrer: '',
        timestamp: Date.now(),
      } as Electron.OnBeforeRequestListenerDetails,
      () => {},
    )
    webRequestHooks.onBeforeRedirect?.({
      id: 1025,
      url: 'http://127.0.0.1:3000/get-known',
      method: '',
      webContentsId,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      redirectURL: 'https://target-307-from-get.example/page',
      statusCode: 307,
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      fromCache: false,
    } as Electron.OnBeforeRedirectListenerDetails)
    const ev307FromGet = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit(
      'will-redirect',
      ev307FromGet,
      'https://target-307-from-get.example/page',
      false,
      true,
    )
    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls.at(-1)).toBe('https://target-307-from-get.example/page')

    // 3. 307 redirect with GET method (or 302 from POST) still auto-opens via loadURL after Allow.
    view.webContents.emit('did-navigate', {}, 'http://127.0.0.1:3000/get-hop', 200)
    webRequestHooks.onBeforeRedirect?.({
      id: 103,
      url: 'http://127.0.0.1:3000/get-hop',
      method: 'GET',
      webContentsId,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      redirectURL: 'https://target-get-307.example/page',
      statusCode: 307,
      statusLine: 'HTTP/1.1 307 Temporary Redirect',
      fromCache: false,
    } as Electron.OnBeforeRedirectListenerDetails)
    const evGet307 = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit(
      'will-redirect',
      evGet307,
      'https://target-get-307.example/page',
      false,
      true,
    )
    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls.at(-1)).toBe('https://target-get-307.example/page')

    // POST -> 302 (Post/Redirect/Get): browser converts to GET, so Allow auto-opens.
    view.webContents.emit('did-navigate', {}, 'http://127.0.0.1:3000/prg', 200)
    webRequestHooks.onBeforeRequest?.(
      {
        id: 104,
        url: 'http://127.0.0.1:3000/prg',
        method: 'POST',
        webContentsId,
        resourceType: 'mainFrame',
        referrer: '',
        timestamp: Date.now(),
      } as Electron.OnBeforeRequestListenerDetails,
      () => {},
    )
    webRequestHooks.onBeforeRedirect?.({
      id: 104,
      url: 'http://127.0.0.1:3000/prg',
      method: 'POST',
      webContentsId,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      redirectURL: 'https://target-302.example/done',
      statusCode: 302,
      statusLine: 'HTTP/1.1 302 Found',
      fromCache: false,
    } as Electron.OnBeforeRedirectListenerDetails)
    const ev302 = { preventDefault: vi.fn(), isMainFrame: true }
    view.webContents.emit('will-redirect', ev302, 'https://target-302.example/done', false, true)
    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(view.webContents.loadedUrls.at(-1)).toBe('https://target-302.example/done')
  })

  it('opens what the user opens from a page in its own window beside it, and what the agent opens in the panel (#6819)', async () => {
    const { views, states, tabWindows, setControl } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-own-window'
    views.show(sessionId, null, false)
    const first = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/')
    const opener = createdViews.at(-1)!
    const open = (url: string) => {
      const before = new Set(views.agentTabs(sessionId).tabs.map((tab) => tab.id))
      opener.webContents.windowOpenHandler!({
        url,
        frameName: '_blank',
        features: '',
        disposition: 'foreground-tab',
        referrer: { url: '', policy: 'default' },
      } as Electron.HandlerDetails & { postBody: undefined }).createWindow?.({})
      return views.agentTabs(sessionId).tabs.find((tab) => !before.has(tab.id))!.id
    }
    const selected = () => states.filter((state) => state.sessionId === sessionId).at(-1)?.selected

    expect(views.popOut(sessionId, first)).toBe(true)
    const beside = open('http://127.0.0.1:3000/beside')
    await new Promise((resolve) => setImmediate(resolve))
    expect(tabWindows).toEqual([{ sessionId, tabId: beside, beside: first, quiet: false }])

    setControl({ kind: 'agent', acting: true })
    const panel = open('http://127.0.0.1:3000/agent')
    await new Promise((resolve) => setImmediate(resolve))
    expect(tabWindows).toHaveLength(1)
    setControl({ kind: 'idle' })

    views.selectTab(sessionId, panel)
    expect(selected()).toBe(panel)
    // Back in the panel, a page opens the next one there too.
    views.dock(first)
    open('http://127.0.0.1:3000/docked')
    await new Promise((resolve) => setImmediate(resolve))
    expect(tabWindows).toHaveLength(1)
  })

  it('moves a page to its own window and back without loading it again (#6819)', async () => {
    const { views } = await setup(new FakeBrowserWindow())
    const sessionId = 'sess-own-window-move'
    views.show(sessionId, null, false)
    const tab = views.newTab(sessionId)!
    views.navigate(sessionId, 'http://127.0.0.1:3000/')
    const view = createdViews.at(-1)!
    const made = createdViews.length

    expect(views.popOut(sessionId, 'gone')).toBe(false)
    expect(views.popOut('another session', tab)).toBe(false)
    expect(views.popOut(sessionId, tab)).toBe(true)
    views.dock(tab)
    expect(createdViews).toHaveLength(made)
    expect(view.webContents.loadedUrls).toEqual(['http://127.0.0.1:3000/'])
    expect(view.webContents.reloadCount).toBe(0)
  })

  it('forwards popup details.postBody to loadURL after approval and on MAX_SESSION_TABS reuse (#11208)', async () => {
    const win = new FakeBrowserWindow()
    const { views, originRequests, setControl } = await setup(win)
    const sessionId = 'sess-popup-postbody-11208'
    views.setStrictOrigins(sessionId, true)
    views.show(sessionId, null, false)
    setControl({ kind: 'agent', acting: true })

    views.agentNewTab(sessionId)
    views.navigate(sessionId, 'http://127.0.0.1:3000/form')
    const opener = createdViews[0]!

    // 1. Multipart form target="_blank" to unapproved origin: gated first, then forwards postData + boundary.
    const postData: Electron.UploadRawData[] = [
      {
        type: 'rawData',
        bytes: Buffer.from(
          '--bound123\r\nContent-Disposition: form-data; name="k"\r\n\r\nv\r\n--bound123--',
        ),
      },
    ]
    const viewsBefore = createdViews.length
    const res = opener.webContents.windowOpenHandler!({
      url: 'https://popup-post.example/upload',
      frameName: '_blank',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: {
        contentType: 'multipart/form-data',
        boundary: 'bound123',
        data: postData,
      },
    } as Electron.HandlerDetails)
    expect(res).toEqual({ action: 'deny' })
    const popupView = createdViews[viewsBefore]!
    expect(popupView.webContents.loadedCalls).toEqual([])

    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'session')
    await new Promise((resolve) => setImmediate(resolve))
    expect(popupView.webContents.loadedCalls).toEqual([
      {
        url: 'https://popup-post.example/upload',
        options: {
          postData,
          extraHeaders: 'Content-Type: multipart/form-data; boundary=bound123',
        },
      },
    ])

    // 2. Denied popup with postBody never loads.
    const viewsBeforeDeny = createdViews.length
    opener.webContents.windowOpenHandler!({
      url: 'https://popup-denied.example/post',
      frameName: '_blank',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: {
        contentType: 'application/x-www-form-urlencoded',
        data: [{ type: 'rawData', bytes: Buffer.from('a=1') }],
      },
    } as Electron.HandlerDetails)
    const deniedPopup = createdViews[viewsBeforeDeny]!
    views.answerOrigin(sessionId, originRequests.at(-1)!.id, 'deny')
    await new Promise((resolve) => setImmediate(resolve))
    expect(deniedPopup.webContents.loadedCalls).toEqual([])

    // 3. MAX_SESSION_TABS reuse also forwards postBody on already-allowed origin.
    while (views.agentTabs(sessionId).tabs.length < MAX_SESSION_TABS) {
      views.agentNewTab(sessionId)
    }
    const urlEncodedData: Electron.UploadRawData[] = [
      { type: 'rawData', bytes: Buffer.from('x=42') },
    ]
    const callsBefore = opener.webContents.loadedCalls.length
    opener.webContents.windowOpenHandler!({
      url: 'http://127.0.0.1:3000/target',
      frameName: '_blank',
      features: '',
      disposition: 'foreground-tab',
      referrer: { url: '', policy: 'default' },
      postBody: {
        contentType: 'application/x-www-form-urlencoded',
        data: urlEncodedData,
      },
    } as Electron.HandlerDetails)
    expect(opener.webContents.loadedCalls.slice(callsBefore)).toEqual([
      {
        url: 'http://127.0.0.1:3000/target',
        options: {
          postData: urlEncodedData,
          extraHeaders: 'Content-Type: application/x-www-form-urlencoded',
        },
      },
    ])
  })

  it('applies desktop CDP device metrics while built-in views are unframed or hidden and clears cleanly when framed and shown (#12222)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-desktop-emulation-12222'
    const wideBounds: BrowserBounds = { x: 120, y: 48, width: 1440, height: 900, radius: 12 }

    const metricsCalls = (view: FakeWebContentsView, from = 0) =>
      view.webContents.debugger.commands
        .slice(from)
        .filter(
          (c) =>
            c.method === 'Emulation.setDeviceMetricsOverride' ||
            c.method === 'Emulation.clearDeviceMetricsOverride',
        )

    // 1. Fresh agent desktop tab created while browser pane is unframed and hidden.
    const tabId = views.agentNewTab(sessionId)!
    expect(tabId).toBeTruthy()
    const pendingLoad = views.load(sessionId, 'http://127.0.0.1:3000/check')
    await new Promise((resolve) => setImmediate(resolve))
    const view = createdViews[0]!
    expect(view.visible).toBe(false)
    expect(metricsCalls(view)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1280,
          height: 800,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    // Frame creation re-applies non-zero desktop metrics afresh before layout.
    const beforeFrame = view.webContents.debugger.commands.length
    view.webContents.emit('frame-created', {}, { frame: view.webContents.mainFrame })
    expect(metricsCalls(view, beforeFrame)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1280,
          height: 800,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])
    view.webContents.emit('did-stop-loading')
    expect(await pendingLoad).toMatchObject({ ok: true, url: 'http://127.0.0.1:3000/check' })

    // 2. Resizing to custom and back to desktop while still unframed/hidden keeps emulation active.
    await views.resizeAgentTab(tabId, { name: 'custom', width: 1440, height: 920, mobile: false })
    const beforeBackToDesktop = view.webContents.debugger.commands.length
    await views.resizeAgentTab(tabId, { name: 'desktop', width: 1280, height: 800, mobile: false })
    expect(metricsCalls(view, beforeBackToDesktop)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1280,
          height: 800,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    // 3. Framing at wide bounds while still hidden keeps emulation updated at the wide size.
    const beforeHiddenFrame = view.webContents.debugger.commands.length
    views.setBounds(sessionId, wideBounds)
    expect(view.visible).toBe(false)
    expect(metricsCalls(view, beforeHiddenFrame)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1440,
          height: 900,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    // 4. Showing the framed wide pane clears emulation cleanly so the page fills natively at 1:1.
    const beforeShow = view.webContents.debugger.commands.length
    views.show(sessionId, null, false)
    expect(view.visible).toBe(true)
    expect(metricsCalls(view, beforeShow)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    ])

    // 5. Hiding the pane re-applies non-zero desktop emulation; showing again clears it cleanly.
    const beforeHide = view.webContents.debugger.commands.length
    views.hide(sessionId)
    expect(view.visible).toBe(false)
    expect(metricsCalls(view, beforeHide)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1440,
          height: 900,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    const beforeReshow = view.webContents.debugger.commands.length
    views.show(sessionId, null, false)
    expect(view.visible).toBe(true)
    expect(metricsCalls(view, beforeReshow)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    ])

    // 6. Backgrounding the desktop tab via tab switch applies emulation; selecting it back clears it.
    const beforeTabSwitch = view.webContents.debugger.commands.length
    const userTabId = views.newTab(sessionId, 'http://127.0.0.1:3000/user')!
    expect(userTabId).toBeTruthy()
    expect(view.visible).toBe(false)
    expect(metricsCalls(view, beforeTabSwitch)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1440,
          height: 900,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])
    // A user-created fit-mode tab stays unemulated.
    const userView = createdViews[1]!
    expect(metricsCalls(userView)).toEqual([])

    const beforeSelectBack = view.webContents.debugger.commands.length
    views.selectTab(sessionId, tabId)
    expect(view.visible).toBe(true)
    expect(metricsCalls(view, beforeSelectBack)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    ])

    // 7. Collapsing the frame (pageFrameHidden) re-applies emulation; restoring bounds clears it.
    const beforeCollapse = view.webContents.debugger.commands.length
    views.setBounds(sessionId, null)
    expect(view.visible).toBe(false)
    expect(metricsCalls(view, beforeCollapse)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1440,
          height: 900,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    const beforeRestoreBounds = view.webContents.debugger.commands.length
    views.setBounds(sessionId, wideBounds)
    expect(view.visible).toBe(true)
    expect(metricsCalls(view, beforeRestoreBounds)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    ])

    // 8. Minimizing the host window keeps desktop emulation active for readyAgentTab and clears on restore.
    let minimized = true
    win.isMinimized = () => minimized
    const beforeMinimizedReady = view.webContents.debugger.commands.length
    await views.readyAgentTab(sessionId)
    expect(metricsCalls(view, beforeMinimizedReady)).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1440,
          height: 900,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    minimized = false
    const beforeRestoredReady = view.webContents.debugger.commands.length
    await views.readyAgentTab(sessionId)
    expect(metricsCalls(view, beforeRestoredReady)).toEqual([
      { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    ])
  })

  it('applies desktop emulation when shown before first bounds and clears once framed (#12222)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-show-before-frame-12222'

    views.show(sessionId, null, false)
    expect(views.agentNewTab(sessionId)).toBeTruthy()
    const pending = views.load(sessionId, 'http://127.0.0.1:3000/unframed')
    await new Promise((resolve) => setImmediate(resolve))

    const view = createdViews[0]!
    expect(view.visible).toBe(false)
    expect(
      view.webContents.debugger.commands.filter(
        (c) => c.method === 'Emulation.setDeviceMetricsOverride',
      ),
    ).toEqual([
      {
        method: 'Emulation.setDeviceMetricsOverride',
        params: {
          width: 1280,
          height: 800,
          deviceScaleFactor: 0,
          mobile: false,
          scale: 1,
          dontSetVisibleSize: true,
        },
      },
    ])

    view.webContents.emit('did-stop-loading')
    expect(await pending).toMatchObject({ ok: true })

    const beforeFrame = view.webContents.debugger.commands.length
    views.setBounds(sessionId, { x: 80, y: 40, width: 1440, height: 900, radius: 10 })
    expect(view.visible).toBe(true)
    expect(
      view.webContents.debugger.commands
        .slice(beforeFrame)
        .filter(
          (c) =>
            c.method === 'Emulation.setDeviceMetricsOverride' ||
            c.method === 'Emulation.clearDeviceMetricsOverride',
        ),
    ).toEqual([{ method: 'Emulation.clearDeviceMetricsOverride', params: {} }])
  })

  it('rechecks tabs that become idle while another tab is being released', async () => {
    const { views } = await setup(new FakeBrowserWindow(), { idleReleaseMs: 50 })
    const sessionId = 'idle-during-release'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })
    const open = () => {
      views.newTab(sessionId)
      views.navigate(sessionId, 'https://idle.example/')
      const contents = createdViews.at(-1)!.webContents
      contents.emit('did-stop-loading')
      return contents
    }
    vi.useFakeTimers()
    try {
      const first = open()
      const second = open()
      vi.advanceTimersByTime(1)
      const selected = open()
      // Closing the first tab takes the last millisecond of the second tab's idle period.
      first.once('destroyed', () => vi.setSystemTime(Date.now() + 1))
      vi.advanceTimersByTime(51)
      expect(first.isDestroyed()).toBe(true)
      expect(second.isDestroyed()).toBe(true)
      expect(selected.isDestroyed()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a hidden tab whose load hangs, and keeps one whose load gets on (#14491)', async () => {
    const { views, states } = await setup(new FakeBrowserWindow(), { idleReleaseMs: 50 })
    const sessionId = 'sess-hung-load-14491'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })
    const load = (url: string) => {
      const id = views.newTab(sessionId)!
      views.navigate(sessionId, url)
      const contents = createdViews.at(-1)!.webContents
      contents.emit('did-start-loading')
      return { id, contents }
    }
    vi.useFakeTimers()
    try {
      const hung = load('https://hung.example/')
      const slow = load('https://slow.example/')
      const playing = load('https://playing.example/')
      playing.contents.audible = true
      const shown = load('https://shown.example/')
      const gone = () => [hung, slow, playing, shown].map((tab) => tab.contents.isDestroyed())

      vi.advanceTimersByTime(45)
      slow.contents.debugger.emit('message', {}, 'Network.dataReceived', {})
      vi.advanceTimersByTime(10)
      expect(gone()).toEqual([true, false, false, false])
      expect(states.at(-1)?.tabs.find((tab) => tab.id === hung.id)).toMatchObject({
        released: true,
        loading: false,
      })

      // Data stops coming, then the sound stops; the tab on screen stays, however long it takes.
      vi.advanceTimersByTime(45)
      expect(gone()).toEqual([true, true, false, false])
      playing.contents.audible = false
      playing.contents.emit('audio-state-changed', { audible: false })
      vi.advanceTimersByTime(49)
      expect(gone()).toEqual([true, true, false, false])
      vi.advanceTimersByTime(1)
      expect(gone()).toEqual([true, true, true, false])

      views.selectTab(sessionId, hung.id)
      expect(createdViews.at(-1)!.webContents.loadedUrls).toEqual(['https://hung.example/'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('looks at a hidden tab again when its load fails or its page stops responding (#14491)', async () => {
    const { views } = await setup(new FakeBrowserWindow(), { idleReleaseMs: 50 })
    const sessionId = 'sess-failed-load-14491'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })
    const url = 'https://slow.example/'
    const load = () => {
      views.newTab(sessionId)
      views.navigate(sessionId, url)
      return createdViews.at(-1)!.webContents
    }
    vi.useFakeTimers()
    try {
      const failing = load()
      const stuck = load()
      load()
      vi.advanceTimersByTime(45)
      for (const contents of [failing, stuck]) {
        contents.debugger.emit('message', {}, 'Network.dataReceived', {})
      }
      vi.advanceTimersByTime(10)
      expect([failing.isDestroyed(), stuck.isDestroyed()]).toEqual([false, false])
      failing.emit('did-fail-load', {}, -101, 'ERR_CONNECTION_RESET', url, true)
      expect([failing.isDestroyed(), stuck.isDestroyed()]).toEqual([true, false])
      stuck.emit('unresponsive')
      expect(stuck.isDestroyed()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a hidden tab an agent left hanging, whether its turn or its wait ends last (#14491)', async () => {
    const { views, tools } = await setup(new FakeBrowserWindow(), {
      idleReleaseMs: 50,
      linkControl: true,
    })
    const open = async (sessionId: string) => {
      void tools.call(1, sessionId, 'browser_navigate', { url: 'http://127.0.0.1:3000/' })
      await vi.advanceTimersByTimeAsync(0)
      return views.tabContents(views.agentTab(sessionId)!)!
    }
    vi.useFakeTimers()
    try {
      const turnLast = await open('sess-turn-last')
      await vi.advanceTimersByTimeAsync(NAVIGATION_TIMEOUT_MS)
      expect(turnLast.isDestroyed()).toBe(false)
      tools.turnEnded('sess-turn-last')
      await vi.advanceTimersByTimeAsync(49)
      expect(turnLast.isDestroyed()).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(turnLast.isDestroyed()).toBe(true)

      const waitLast = await open('sess-wait-last')
      tools.turnEnded('sess-wait-last')
      await vi.advanceTimersByTimeAsync(NAVIGATION_TIMEOUT_MS - 1)
      expect(waitLast.isDestroyed()).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(waitLast.isDestroyed()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps background tabs with active uploads alive across releaseFor() eviction and idle release until upload finishes (#12506)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states } = await setup(win, { idleReleaseMs: 50 })
    const sessionId = 'sess-upload-12506'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })

    const openLoadedTab = async (url: string) => {
      const before = createdViews.length
      views.newTab(sessionId)
      views.navigate(sessionId, url)
      await new Promise((resolve) => setTimeout(resolve, 2))
      const view = createdViews[before]!
      view.webContents.emit('did-stop-loading')
      const tabId = states.at(-1)!.selected!
      return { tabId, view }
    }

    const t1 = await openLoadedTab('https://upload.example/1')
    // Start a large file upload on tab 1 before switching away.
    webRequestHooks.onBeforeRequest?.(
      {
        id: 125061,
        url: 'https://upload.example/files',
        method: 'POST',
        webContentsId: t1.view.webContents.id,
        resourceType: 'xhr',
        referrer: 'https://upload.example/1',
        timestamp: Date.now(),
        uploadData: [{ file: '/tmp/big.bin', bytes: Buffer.alloc(0) }],
      },
      () => {},
    )
    const t2 = await openLoadedTab('https://upload.example/2')
    const t3 = await openLoadedTab('https://upload.example/3')
    const t4 = await openLoadedTab('https://upload.example/4')
    // Opening a 5th tab exceeds MAX_LIVE_TABS (4): tab 1 is oldest but uploading, so tab 2 is evicted instead.
    const t5 = await openLoadedTab('https://upload.example/5')

    expect(t1.view.webContents.isDestroyed()).toBe(false)
    expect(t2.view.webContents.isDestroyed()).toBe(true)
    expect(t3.view.webContents.isDestroyed()).toBe(false)
    expect(t4.view.webContents.isDestroyed()).toBe(false)
    expect(t5.view.webContents.isDestroyed()).toBe(false)

    // When every live tab is protected (uploading or visible), opening another tab keeps all of them alive.
    for (const [idx, tab] of [t3, t4].entries()) {
      webRequestHooks.onBeforeRequest?.(
        {
          id: 125062 + idx,
          url: 'https://upload.example/chunk',
          method: 'PUT',
          webContentsId: tab.view.webContents.id,
          resourceType: 'xhr',
          referrer: 'https://upload.example/',
          timestamp: Date.now(),
          uploadData: [{ bytes: Buffer.from('chunk-bytes') }],
        },
        () => {},
      )
    }
    const t6 = await openLoadedTab('https://upload.example/6')
    expect(t1.view.webContents.isDestroyed()).toBe(false)
    expect(t3.view.webContents.isDestroyed()).toBe(false)
    expect(t4.view.webContents.isDestroyed()).toBe(false)
    expect(t6.view.webContents.isDestroyed()).toBe(false)

    // Idle release timer also skips uploading tabs until the upload completes or errors.
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(t1.view.webContents.isDestroyed()).toBe(false)
    expect(t3.view.webContents.isDestroyed()).toBe(false)
    expect(t4.view.webContents.isDestroyed()).toBe(false)

    webRequestHooks.onCompleted?.({
      id: 125061,
      url: 'https://upload.example/files',
      method: 'POST',
      webContentsId: t1.view.webContents.id,
      resourceType: 'xhr',
      referrer: 'https://upload.example/1',
      timestamp: Date.now(),
      fromCache: false,
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      error: '',
    })
    webRequestHooks.onErrorOccurred?.({
      id: 125062,
      url: 'https://upload.example/chunk',
      method: 'PUT',
      webContentsId: t3.view.webContents.id,
      resourceType: 'xhr',
      referrer: 'https://upload.example/',
      timestamp: Date.now(),
      fromCache: false,
      error: 'net::ERR_ABORTED',
    })

    await vi.waitFor(() => {
      expect(t1.view.webContents.isDestroyed()).toBe(true)
      expect(t3.view.webContents.isDestroyed()).toBe(true)
    })
    // Tab 4's upload is still running, so it stays alive.
    expect(t4.view.webContents.isDestroyed()).toBe(false)
  })

  it('applies strictIdle protection checks in releaseFor() for loading, dialog, and DevTools tabs (#12506)', async () => {
    const win = new FakeBrowserWindow()
    const { views } = await setup(win)
    const sessionId = 'sess-strict-release-12506'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })

    const openTab = async (url: string, finishLoad: boolean) => {
      const before = createdViews.length
      views.newTab(sessionId)
      views.navigate(sessionId, url)
      await new Promise((resolve) => setTimeout(resolve, 2))
      const view = createdViews[before]!
      if (finishLoad) view.webContents.emit('did-stop-loading')
      return view
    }

    // Tab 1 stays loading; tab 2 has a pending JS dialog; tab 3 is idle; tab 4 is idle.
    const loadingView = await openTab('https://busy.example/loading', false)
    const dialogView = await openTab('https://busy.example/dialog', true)
    dialogView.webContents.debugger.emit('message', {}, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Keep changes?',
      url: 'https://busy.example/dialog',
    })
    const idleOldest = await openTab('https://busy.example/idle-1', true)
    const idleSecond = await openTab('https://busy.example/idle-2', true)

    // Opening a 5th tab skips both the loading tab and the dialog tab, evicting idleOldest instead.
    const newest = await openTab('https://busy.example/newest', true)
    expect(loadingView.webContents.isDestroyed()).toBe(false)
    expect(dialogView.webContents.isDestroyed()).toBe(false)
    expect(idleOldest.webContents.isDestroyed()).toBe(true)
    expect(idleSecond.webContents.isDestroyed()).toBe(false)
    expect(newest.webContents.isDestroyed()).toBe(false)
  })

  it('surfaces media-range-unsupported on ERR_FAILED (-2) without retrying and opens the media URL externally (#12499)', async () => {
    openExternalSpy.mockClear()
    const win = new FakeBrowserWindow()
    const { views, states } = await setup(win)
    const sessionId = 'sess-media-range-fail'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })

    const videoUrl = 'http://127.0.0.1:8765/monte_cristo_10min_1080p.mp4'
    views.navigate(sessionId, videoUrl)
    const view = createdViews.at(-1)!
    const loadSpy = vi.spyOn(view.webContents, 'loadURL')

    // Simple static server (e.g. python3 -m http.server) answers 200 OK without Accept-Ranges or 206.
    webRequestHooks.onResponseStarted?.({
      id: 124991,
      url: videoUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      fromCache: false,
      statusCode: 200,
      statusLine: 'HTTP/1.0 200 OK',
      responseHeaders: { 'Content-Type': ['video/mp4'] },
    })

    // Chromium leaves webContents on chrome-error:// after main-frame ERR_FAILED (-2).
    view.webContents.url = 'chrome-error://chromewebdata/'
    view.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', videoUrl, true)

    expect(states.at(-1)?.notice).toEqual({
      kind: 'media-range-unsupported',
      url: videoUrl,
    })
    // No automatic reload or repeated navigation triggered.
    expect(loadSpy).not.toHaveBeenCalled()

    // One-click "Open in external browser" opens the original media URL even from chrome-error://.
    views.openExternal(sessionId)
    expect(openExternalSpy).toHaveBeenCalledWith(videoUrl)

    // Navigating away clears the notice.
    view.webContents.emit('did-start-navigation', {
      url: 'http://127.0.0.1:8765/',
      isMainFrame: true,
      isSameDocument: false,
    })
    expect(states.at(-1)?.notice).toBeNull()
  })

  it('detects media subresource Range-206 failure and blank standalone MediaDocument errors without false positives (#12499)', async () => {
    const win = new FakeBrowserWindow()
    const { views, states } = await setup(win)
    const sessionId = 'sess-media-range-subresource'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 0, y: 0, width: 1200, height: 800, radius: 0 })

    // 1. Committed MediaDocument whose <video> Range request gets 200 OK and fails with ERR_FAILED.
    const videoUrl = 'http://localhost:8765/clip.mp4'
    views.navigate(sessionId, videoUrl)
    const view = createdViews.at(-1)!
    webRequestHooks.onSendHeaders?.({
      id: 124992,
      url: videoUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'media',
      referrer: videoUrl,
      timestamp: Date.now(),
      requestHeaders: { Range: 'bytes=0-' },
    })
    webRequestHooks.onResponseStarted?.({
      id: 124992,
      url: videoUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'media',
      referrer: videoUrl,
      timestamp: Date.now(),
      fromCache: false,
      statusCode: 200,
      statusLine: 'HTTP/1.0 200 OK',
      responseHeaders: { 'Content-Type': ['video/mp4'] },
    })
    webRequestHooks.onErrorOccurred?.({
      id: 124992,
      url: videoUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'media',
      referrer: videoUrl,
      timestamp: Date.now(),
      fromCache: false,
      error: 'net::ERR_FAILED',
    })
    expect(states.at(-1)?.notice).toEqual({
      kind: 'media-range-unsupported',
      url: videoUrl,
    })

    // 2. Range-capable local server (Accept-Ranges: bytes / 206) never triggers media-range-unsupported.
    const rangeOkUrl = 'http://127.0.0.1:8765/ranged.mp4'
    view.webContents.emit('did-start-navigation', {
      url: rangeOkUrl,
      isMainFrame: true,
      isSameDocument: false,
    })
    webRequestHooks.onResponseStarted?.({
      id: 124993,
      url: rangeOkUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      fromCache: false,
      statusCode: 200,
      statusLine: 'HTTP/1.1 200 OK',
      responseHeaders: { 'Content-Type': ['video/mp4'], 'Accept-Ranges': ['bytes'] },
    })
    view.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', rangeOkUrl, true)
    expect(states.at(-1)?.notice).toEqual({
      kind: 'load-failed',
      description: 'ERR_FAILED',
    })

    // 3. Standalone MediaDocument finishing with an errored <video> element surfaces the notice.
    const silentFailUrl = 'http://127.0.0.1:8765/silent-blank.mp4'
    view.webContents.url = silentFailUrl
    view.webContents.executeJavaScriptHandler = async () => true
    view.webContents.emit('did-start-navigation', {
      url: silentFailUrl,
      isMainFrame: true,
      isSameDocument: false,
    })
    webRequestHooks.onResponseStarted?.({
      id: 124994,
      url: silentFailUrl,
      method: 'GET',
      webContentsId: view.webContents.id,
      resourceType: 'mainFrame',
      referrer: '',
      timestamp: Date.now(),
      fromCache: false,
      statusCode: 200,
      statusLine: 'HTTP/1.0 200 OK',
      responseHeaders: { 'Content-Type': ['video/mp4'] },
    })
    view.webContents.emit('did-stop-loading')
    await vi.waitFor(() =>
      expect(states.at(-1)?.notice).toEqual({
        kind: 'media-range-unsupported',
        url: silentFailUrl,
      }),
    )
  })
})
