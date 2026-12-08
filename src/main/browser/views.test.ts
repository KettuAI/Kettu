import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSER_TOOL_NAMES,
  MAX_SESSION_TABS,
  PAGE_SIZES,
  SIZE_LINE_ROOM,
  type BrowserBounds,
  type BrowserConsoleErrorsEvent,
  type BrowserElementAnnotatedEvent,
  type BrowserFindResult,
  type BrowserState,
} from '@shared/browser'
import { CONTROL_WAIT_MS, IDLE_CONTROL, type SurfaceControl } from '@shared/control'

interface SentCommand {
  method: string
  params: Record<string, unknown>
}

class FakeDebugger extends EventEmitter {
  private attached = false
  readonly commands: SentCommand[] = []
  attachCount = 0
  detachCount = 0
  commandHandler:
    ((method: string, params: Record<string, unknown>) => Promise<unknown> | unknown) | null = null
  private readonly pendingRejects = new Set<(error: Error) => void>()

  isAttached(): boolean {
    return this.attached
  }

  attach(): void {
    this.attached = true
    this.attachCount += 1
  }

  detach(): void {
    this.attached = false
    this.detachCount += 1
    // Mirror real Electron: detach rejects in-flight commands while preserving message listeners.
    for (const reject of [...this.pendingRejects]) {
      reject(new Error('target closed while handling command'))
    }
    this.pendingRejects.clear()
  }

  async sendCommand(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.commands.push({ method, params })
    if (!this.attached) throw new Error('Debugger is not attached to the tab with id.')
    if (this.commandHandler) {
      const result = this.commandHandler(method, params)
      if (result !== undefined) {
        return new Promise((resolve, reject) => {
          this.pendingRejects.add(reject)
          Promise.resolve(result).then(
            (value) => {
              this.pendingRejects.delete(reject)
              resolve(value)
            },
            (error) => {
              this.pendingRejects.delete(reject)
              reject(error)
            },
          )
        })
      }
    }
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 }
    if (method === 'Page.getLayoutMetrics') {
      return {
        cssVisualViewport: { clientWidth: 1280, clientHeight: 800 },
        cssContentSize: { width: 1280, height: 1600 },
      }
    }
    if (method === 'Runtime.evaluate') {
      if (params.expression === 'window.devicePixelRatio') return { result: { value: 2 } }
      if (params.expression === 'globalThis') return { result: { objectId: 'global-1' } }
      return { result: { value: '' } }
    }
    if (method === 'Runtime.callFunctionOn') return { result: { value: 'ok' } }
    return {}
  }
}

let nextContentsId = 1

class FakeWebContents extends EventEmitter {
  readonly id = nextContentsId++
  readonly debugger = new FakeDebugger()
  readonly mainFrame = { id: 1 }
  readonly navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    goBack: () => {},
    goForward: () => {},
    getActiveIndex: () => 0,
    getEntryAtIndex: () => undefined,
  }
  private url = ''
  private title = ''
  private destroyed = false
  private crashed = false
  private loading = false
  private zoomFactor = 1
  private focused = false
  readonly loadUrls: string[] = []
  readonly events: string[] = []
  throttling: boolean[] = []
  reloadCount = 0
  private nextFindId = 1
  readonly findCalls: Array<{ text: string; options: Record<string, unknown> }> = []
  readonly stopFindCalls: string[] = []
  devtoolsWebContents: unknown = null
  readonly openDevToolsCalls: Array<Record<string, unknown>> = []
  closeDevToolsCount = 0
  focusCount = 0
  windowOpenHandler:
    ((details: { url: string; disposition: string }) => Record<string, unknown>) | null = null
  frameCallback: ((image: unknown, dirtyRect: unknown) => void) | null = null
  captureHandler:
    | ((
        rect?: unknown,
      ) => Promise<{ isEmpty(): boolean; toDataURL(): string; toBitmap?(): Buffer }>)
    | null = null
  executeHandler: ((code: string) => Promise<unknown>) | null = null

  getURL(): string {
    return this.url
  }

  setUrl(url: string): void {
    this.url = url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isCrashed(): boolean {
    return this.crashed
  }

  setCrashed(crashed: boolean): void {
    this.crashed = crashed
  }

  isLoading(): boolean {
    return this.loading
  }

  setLoading(loading: boolean): void {
    this.loading = loading
  }

  getZoomFactor(): number {
    return this.zoomFactor
  }

  setBackgroundThrottling(allowed: boolean): void {
    this.throttling.push(allowed)
    this.events.push(`throttle:${allowed}`)
  }

  isFocused(): boolean {
    return this.focused
  }

  setFocused(focused: boolean): void {
    this.focused = focused
  }

  focus(): void {
    this.focusCount += 1
    this.focused = true
  }

  findInPage(text: string, options: Record<string, unknown> = {}): number {
    this.findCalls.push({ text, options })
    return this.nextFindId++
  }

  stopFindInPage(action: string): void {
    this.stopFindCalls.push(action)
  }

  setDevToolsWebContents(contents: unknown): void {
    this.devtoolsWebContents = contents
  }

  openDevTools(options: Record<string, unknown> = {}): void {
    this.openDevToolsCalls.push(options)
  }

  closeDevTools(): void {
    this.closeDevToolsCount += 1
  }

  setWindowOpenHandler(
    handler: (details: { url: string; disposition: string }) => Record<string, unknown>,
  ): void {
    this.windowOpenHandler = handler
  }
  stop(): void {}
  reload(): void {
    this.reloadCount += 1
  }

  invalidate(): void {
    this.events.push('invalidate')
  }

  beginFrameSubscription(
    onlyDirtyOrCallback: boolean | ((image: unknown, dirtyRect: unknown) => void),
    maybeCallback?: (image: unknown, dirtyRect: unknown) => void,
  ): void {
    this.events.push('beginFrameSubscription')
    this.frameCallback =
      typeof onlyDirtyOrCallback === 'function' ? onlyDirtyOrCallback : (maybeCallback ?? null)
  }

  endFrameSubscription(): void {
    this.events.push('endFrameSubscription')
    this.frameCallback = null
  }

  async capturePage(
    rect?: unknown,
  ): Promise<{ isEmpty(): boolean; toDataURL(): string; toBitmap(): Buffer }> {
    this.events.push(rect ? 'capturePage:rect' : 'capturePage:full')
    if (this.captureHandler) {
      const result = await this.captureHandler(rect)
      return {
        ...result,
        toBitmap: result.toBitmap ?? (() => Buffer.from('STILL')),
      }
    }
    return {
      isEmpty: () => false,
      toDataURL: () => 'data:image/png;base64,STILL',
      toBitmap: () => Buffer.from('STILL'),
    }
  }

  async executeJavaScript(code: string): Promise<unknown> {
    this.events.push('executeJavaScript')
    if (this.executeHandler) return this.executeHandler(code)
    return true
  }

  async loadURL(url: string): Promise<void> {
    this.loadUrls.push(url)
    this.url = url
    this.emit('did-start-loading')
    this.emit('frame-created', {}, { frame: this.mainFrame })
    this.emit('did-navigate', {}, url, 200)
    this.title = 'Loaded'
    this.emit('did-stop-loading')
  }

  close(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents()
  readonly options: Record<string, unknown> | undefined
  bounds: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  }
  radius = 0
  visible = false
  onSetVisible: ((visible: boolean) => void) | null = null

  constructor(options?: Record<string, unknown>) {
    this.options = options
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds }
  }

  setBorderRadius(radius: number): void {
    this.radius = radius
  }

  setVisible(visible: boolean): void {
    this.visible = visible
    this.webContents.events.push(`setVisible:${visible}`)
    this.onSetVisible?.(visible)
  }
}

const createdViews: FakeWebContentsView[] = []

vi.mock('electron', () => ({
  BrowserWindow: class {},
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0 Electron/44.0.0 Chrome/152.0.0.0',
      setUserAgent: () => {},
      webRequest: { onBeforeSendHeaders: () => {}, onBeforeRequest: () => {} },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      setDevicePermissionHandler: () => {},
      on: () => {},
      clearStorageData: async () => {},
      clearCache: async () => {},
    }),
  },
  shell: { openExternal: vi.fn() },
  WebContentsView: class extends FakeWebContentsView {
    constructor(options?: Record<string, unknown>) {
      super(options)
      createdViews.push(this)
    }
  },
}))

const overlayDismissCalls: number[] = []
const overlaySentEvents: unknown[] = []
let overlayCovers = false
const overlayShowStillCalls: string[] = []
const overlayDropStillCalls: number[] = []

vi.mock('./overlay', () => ({
  PageOverlay: class {
    sessionId: string | null = null
    show(at: { sessionId: string }): void {
      this.sessionId = at.sessionId
    }
    move(): void {}
    covers(): boolean {
      return overlayCovers
    }
    async showStill(image: string): Promise<boolean> {
      overlayShowStillCalls.push(image)
      return true
    }
    dropStill(): void {
      overlayDropStillCalls.push(Date.now())
    }
    hide(): void {
      this.sessionId = null
    }
    dismissBubble(): void {
      overlayDismissCalls.push(Date.now())
    }
    send(event: unknown): void {
      overlaySentEvents.push(event)
    }
    lookChanged(): void {}
    destroy(): void {
      this.sessionId = null
    }
  },
}))

vi.mock('./policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./policy')>()
  return {
    ...actual,
    BrowserPolicy: class {
      install(): void {}
      setServicePort(): void {}
    },
  }
})

vi.mock('../events', () => ({ sendEvent: vi.fn() }))
vi.mock('../log', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

if (!process.versions.chrome) {
  Object.defineProperty(process.versions, 'chrome', { value: '152.0.0.0', configurable: true })
}

const {
  BrowserViews,
  CAPTURE_TIMEOUT_MS,
  COVER_UNCOVER_TIMEOUT_MS,
  THAW_FRAME_TIMEOUT_MS,
  THAW_PAINT_TIMEOUT_MS,
  isHeldMouse,
  isUserActivationInput,
  pageKey,
} = await import('./views')
const { sendEvent } = await import('../events')
const { ACTION_CALL_TIMEOUT_MS, NAVIGATION_CALL_TIMEOUT_MS, SCREENSHOT_CALL_TIMEOUT_MS } =
  await import('./cdp')
const { BrowserTools } = await import('./tools')
const { IDLE_TAB_RELEASE_MS, idleTabsToRelease, MAX_LIVE_TABS } = await import('./tabs')

const TALL_PANE: BrowserBounds = { x: 400, y: 64, width: 780, height: 920, radius: 10 }
const WIDE_PANE: BrowserBounds = { x: 200, y: 64, width: 1440, height: 900, radius: 10 }

function makeHarness(options?: { idleReleaseMs?: number }) {
  const states: BrowserState[] = []
  let currentControl: SurfaceControl = IDLE_CONTROL
  const fakeWindow = {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    webContents: { focus: vi.fn() },
  }
  const views = new BrowserViews({
    window: () => fakeWindow as never,
    send: (state) => states.push(state),
    control: () => currentControl,
    settings: () => ({ appearance: { zoom: 1 } }) as never,
    themes: () => ({}) as never,
    origins: {
      read: () => ({}),
      write: async () => {},
    } as never,
    ...(options?.idleReleaseMs !== undefined ? { idleReleaseMs: options.idleReleaseMs } : {}),
  })
  const setControl = (next: SurfaceControl) => {
    currentControl = next
    views.controlChanged('s1')
  }
  const latestState = () => states.at(-1)
  return { views, fakeWindow, states, latestState, setControl }
}

function metricsCommands(view: FakeWebContentsView): SentCommand[] {
  return view.webContents.debugger.commands.filter(
    (c) =>
      c.method === 'Emulation.setDeviceMetricsOverride' ||
      c.method === 'Emulation.clearDeviceMetricsOverride' ||
      c.method === 'Emulation.setTouchEmulationEnabled' ||
      c.method === 'Emulation.setUserAgentOverride',
  )
}

beforeEach(() => {
  createdViews.length = 0
  overlayDismissCalls.length = 0
  overlaySentEvents.length = 0
  overlayCovers = false
  overlayShowStillCalls.length = 0
  overlayDropStillCalls.length = 0
})

describe('BrowserViews desktop full-height layout & viewport modes (#2764)', () => {
  it('fills full height of a tall narrow pane (780x920) with zero bottom gap in desktop mode', async () => {
    const { views, latestState } = makeHarness()
    views.show('s1')
    views.setBounds('s1', TALL_PANE)

    const result = await views.load('s1', 'http://localhost:3000/')
    expect(result.ok).toBe(true)

    const view = createdViews.at(-1)!
    // Native WebContentsView covers the exact full pane bounds (zero bottom empty strip).
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })

    // Logical viewport is 1280 wide with height expanded to ~1510 so it fills all 920px height.
    const expectedHeight = Math.round(920 / (780 / 1280))
    expect(expectedHeight).toBe(1510)
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: expectedHeight,
      mobile: false,
    })

    // Chromium 152 frame-created re-sends afresh (clear + set) with the dynamic desktop height.
    const cmds = metricsCommands(view)
    const lastSet = cmds.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').at(-1)
    expect(lastSet?.params).toMatchObject({
      width: 1280,
      height: expectedHeight,
      mobile: false,
      scale: 780 / 1280,
      dontSetVisibleSize: true,
    })
    expect(cmds.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride')).toBe(true)

    // Mouse pointScale matches exact view scale.
    const tabId = views.agentTab('s1')!
    expect(await views.pointScale(tabId)).toBeCloseTo(780 / 1280, 6)
  })

  it('fills a wide pane (1440x900) natively when idle, and freezes via emulation during an active agent turn', async () => {
    const { views, latestState, setControl } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    expect(view.bounds).toEqual({ x: 200, y: 64, width: 1440, height: 900 })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1440,
      height: 900,
      mobile: false,
    })
    // Wide idle desktop fills natively without CDP metrics override.
    expect(
      metricsCommands(view).filter((c) => c.method === 'Emulation.setDeviceMetricsOverride'),
    ).toHaveLength(0)
    expect(await views.pointScale(tabId)).toBe(1)

    // Agent takes control: freezes 1440x900 via override so mid-turn panel shrinking never reflows.
    setControl({ kind: 'agent', acting: true })
    const frozenSet = metricsCommands(view)
      .filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
      .at(-1)
    expect(frozenSet?.params).toMatchObject({ width: 1440, height: 900, scale: 1 })

    // User shrinks side panel mid-turn to 780x920: logical width/height stay frozen at 1440x900!
    views.setBounds('s1', TALL_PANE)
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1440,
      height: 900,
      mobile: false,
    })
    const midTurnSet = metricsCommands(view)
      .filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
      .at(-1)
    expect(midTurnSet?.params).toMatchObject({
      width: 1440,
      height: 900,
      scale: 780 / 1440,
    })
    expect(await views.pointScale(tabId)).toBeCloseTo(780 / 1440, 6)

    // Agent releases control: immediately unfreezes and fills the full 780x920 height at 1280x1510.
    setControl(IDLE_CONTROL)
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })
    expect(await views.pointScale(tabId)).toBeCloseTo(780 / 1280, 6)
  })

  it('freezes resolved narrow-pane desktop dimensions during an active agent turn and re-fits on release', async () => {
    const { views, latestState, setControl } = makeHarness()
    views.show('s1')
    views.setBounds('s1', TALL_PANE)

    setControl({ kind: 'agent', acting: true })
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })

    // Resizing sidebar narrower mid-turn keeps logical 1280x1510 frozen (no reflow).
    views.setBounds('s1', { x: 400, y: 64, width: 600, height: 920, radius: 10 })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    const midSet = metricsCommands(view)
      .filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
      .at(-1)
    expect(midSet?.params).toMatchObject({
      width: 1280,
      height: 1510,
      scale: 600 / 1280,
    })
    expect(view.bounds).toEqual({
      x: 400,
      y: 64,
      width: 600,
      height: Math.round(1510 * (600 / 1280)),
    })
    expect(await views.pointScale(tabId)).toBeCloseTo(600 / 1280, 6)

    // Turn ends: unfreezes and stretches seamlessly to fill all 600x920 pixels.
    setControl(IDLE_CONTROL)
    const refitHeight = Math.round(920 / (600 / 1280))
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: refitHeight,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 600, height: 920 })
  })

  it('locks to the first real pane frame when an agent turn starts before the side panel mounts', async () => {
    const { views, latestState, setControl } = makeHarness()

    // Agent navigates while the browser side panel has not mounted yet (framed === false).
    setControl({ kind: 'agent', acting: true })
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!

    // Side panel mounts and reports its real bounds for the first time.
    views.show('s1')
    views.setBounds('s1', TALL_PANE)

    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })

    // Subsequent mid-turn resizes stay frozen at 1280x1510.
    views.setBounds('s1', { x: 400, y: 64, width: 600, height: 920, radius: 10 })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
  })

  it('ignores transient narrow first frames during agent control and freezes once the pane settles (#3255)', async () => {
    const { views, latestState, setControl } = makeHarness()

    // Agent starts driving before the browser side panel settles.
    setControl({ kind: 'agent', acting: true })
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    // Side panel mounts and reports degenerate transient strip bounds (e.g. 8x800, 780x8).
    views.show('s1')
    views.setBounds('s1', { x: 400, y: 64, width: 8, height: 800, radius: 10 })
    views.setBounds('s1', { x: 400, y: 64, width: 780, height: 8, radius: 10 })

    // Must not mark framed, reveal the view, or freeze an exploded 1280x128000 viewport.
    expect(view.visible).toBe(false)
    expect(latestState()?.viewport).toEqual(PAGE_SIZES.desktop)

    // Once the pane settles to its real width (800x800), it freezes cleanly and fills the pane.
    const settled: BrowserBounds = { x: 400, y: 64, width: 800, height: 800, radius: 10 }
    views.setBounds('s1', settled)

    expect(view.visible).toBe(true)
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 800, height: 800 })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1280,
      mobile: false,
    })
    expect(await views.pointScale(tabId)).toBeCloseTo(800 / 1280, 6)

    // Subsequent mid-turn resize still keeps the settled 1280x1280 viewport frozen.
    views.setBounds('s1', { x: 400, y: 64, width: 640, height: 800, radius: 10 })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1280,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 640, height: 640 })
    expect(await views.pointScale(tabId)).toBeCloseTo(640 / 1280, 6)
  })

  it('ignores transient degenerate bounds after framing without corrupting agent freeze or lastBounds (#3255)', async () => {
    const { views, latestState, setControl } = makeHarness()
    views.show('s1')
    views.setBounds('s1', TALL_PANE)
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    // A transient collapsed frame arrives right before the agent takes control.
    views.setBounds('s1', { x: 400, y: 64, width: 8, height: 920, radius: 10 })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })

    setControl({ kind: 'agent', acting: true })
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    expect(await views.pointScale(tabId)).toBeCloseTo(780 / 1280, 6)

    // A second session opening before framing inherits the healthy lastBounds, never the 8px strip.
    await views.load('s2', 'http://localhost:3000/')
    const s2View = createdViews.at(-1)!
    expect(s2View.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })
  })

  it('preserves exact fixed dimensions and centered framing for tablet, phone, and custom browser_resize', async () => {
    const { views, latestState } = makeHarness()
    views.show('s1')
    views.setBounds('s1', TALL_PANE)
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    // Switch to Phone via Page size menu.
    await views.setPageSize('s1', 'phone')
    expect(latestState()?.viewport).toEqual(PAGE_SIZES.phone)
    expect(view.bounds).toEqual({
      x: 400 + Math.floor((780 - 390) / 2),
      y: 64,
      width: 390,
      height: 844,
    })
    expect(
      metricsCommands(view).some(
        (c) => c.method === 'Emulation.setTouchEmulationEnabled' && c.params.enabled === true,
      ),
    ).toBe(true)

    // Switch to Tablet via Page size menu: reserves SIZE_LINE_ROOM below and centers.
    await views.setPageSize('s1', 'tablet')
    expect(latestState()?.viewport).toEqual(PAGE_SIZES.tablet)
    expect(view.bounds.height).toBe(920 - SIZE_LINE_ROOM)
    expect(view.bounds.x).toBeGreaterThan(400)

    // Custom browser_resize preserves exact dimensions and desktop UA/touch off.
    const custom = await views.resizeAgentTab(tabId, {
      name: 'custom',
      width: 1024,
      height: 768,
      mobile: false,
    })
    expect(custom).toEqual({ name: 'custom', width: 1024, height: 768, mobile: false })
    expect(latestState()?.viewport).toEqual(custom)
    expect(view.bounds).toEqual({
      x: 400,
      y: 64,
      width: 780,
      height: Math.round(768 * (780 / 1024)),
    })

    // Switching back to desktop via browser_resize returns the resolved full-height desktop size.
    const backDesktop = await views.resizeAgentTab(tabId, PAGE_SIZES.desktop)
    expect(backDesktop).toEqual({ name: 'desktop', width: 1280, height: 1510, mobile: false })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })
  })

  it('clears emulation cleanly (viewport === null, 100% scale) when switching to Fill pane', async () => {
    const { views, latestState } = makeHarness()
    views.show('s1')
    views.setBounds('s1', TALL_PANE)
    await views.load('s1', 'http://localhost:3000/')
    const view = createdViews.at(-1)!
    const tabId = views.agentTab('s1')!

    // Move to Phone first to ensure touch + UA overrides are also cleared when entering Fill pane.
    await views.setPageSize('s1', 'phone')
    const countBefore = view.webContents.debugger.commands.length

    await views.setPageSize('s1', 'fit')
    expect(latestState()?.viewport).toBeNull()
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })
    expect(await views.pointScale(tabId)).toBe(1)

    const after = view.webContents.debugger.commands.slice(countBefore)
    expect(after.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride')).toBe(true)
    expect(
      after.some(
        (c) => c.method === 'Emulation.setTouchEmulationEnabled' && c.params.enabled === false,
      ),
    ).toBe(true)
    expect(
      after.some((c) => c.method === 'Emulation.setUserAgentOverride' && c.params.userAgent === ''),
    ).toBe(true)

    // User can seamlessly switch back to Desktop from Fill pane.
    await views.setPageSize('s1', 'desktop')
    expect(latestState()?.viewport).toEqual({
      name: 'desktop',
      width: 1280,
      height: 1510,
      mobile: false,
    })
    expect(view.bounds).toEqual({ x: 400, y: 64, width: 780, height: 920 })
  })
})

describe('BrowserViews.openLink session tab reuse and creation (#2858)', () => {
  it('activates an existing tab matching the normalized URL without reloading it', () => {
    const { views, latestState } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    views.openLink('s1', 'https://example.com/docs/')
    const firstTabId = latestState()!.selected!
    const firstView = createdViews[0]!

    views.openLink('s1', 'https://example.com/other')
    const secondTabId = latestState()!.selected!
    const secondView = createdViews[1]!

    expect(latestState()?.tabs.map((tab) => tab.id)).toEqual([firstTabId, secondTabId])
    expect(firstView.visible).toBe(false)
    expect(secondView.visible).toBe(true)

    // Re-opening via canonical equivalent URLs switches to the first tab without reloading.
    views.openLink('s1', 'HTTPS://EXAMPLE.COM:443/docs#')
    expect(latestState()?.selected).toBe(firstTabId)
    expect(latestState()?.tabs).toHaveLength(2)
    expect(firstView.visible).toBe(true)
    expect(secondView.visible).toBe(false)
    expect(firstView.webContents.loadUrls).toEqual(['https://example.com/docs/'])
    expect(firstView.webContents.reloadCount).toBe(0)

    // Re-opening the already-selected URL is a no-op with zero reload or new tab.
    views.openLink('s1', 'https://example.com/docs')
    expect(latestState()?.selected).toBe(firstTabId)
    expect(latestState()?.tabs).toHaveLength(2)
    expect(firstView.webContents.loadUrls).toEqual(['https://example.com/docs/'])
    expect(firstView.webContents.reloadCount).toBe(0)
  })

  it('opens a new tab instead of overwriting the current tab when the URL does not match', () => {
    const { views, latestState } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    views.openLink('s1', 'https://example.com/page-a')
    const tabA = latestState()!.selected!
    const viewA = createdViews[0]!

    // Distinct path, query, or non-empty hash each opens its own tab without overwriting tabA.
    views.openLink('s1', 'https://example.com/page-a?tab=2')
    const tabQuery = latestState()!.selected!
    views.openLink('s1', 'https://example.com/page-a#details')
    const tabHash = latestState()!.selected!

    expect(latestState()?.tabs.map((tab) => tab.id)).toEqual([tabA, tabQuery, tabHash])
    expect(latestState()?.tabs.map((tab) => tab.url)).toEqual([
      'https://example.com/page-a',
      'https://example.com/page-a?tab=2',
      'https://example.com/page-a#details',
    ])
    expect(latestState()?.selected).toBe(tabHash)
    expect(viewA.webContents.loadUrls).toEqual(['https://example.com/page-a'])
    expect(viewA.visible).toBe(false)
    expect(createdViews[2]!.visible).toBe(true)
  })

  it('reuses a blank selected user tab without leaving an extra blank tab, and never hijacks an agent tab', () => {
    const { views, latestState, setControl } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    // Single blank user tab is reused in place.
    const blankId = views.newTab('s1')!
    expect(latestState()?.tabs).toHaveLength(1)
    views.openLink('s1', 'https://example.com/first')
    expect(latestState()?.tabs).toHaveLength(1)
    expect(latestState()?.selected).toBe(blankId)
    expect(latestState()?.url).toBe('https://example.com/first')

    // A user tab currently on about:blank is also reused.
    const aboutBlankId = views.newTab('s1')!
    views.navigate('s1', 'https://example.com/temp')
    const aboutBlankView = createdViews.at(-1)!
    aboutBlankView.webContents.setUrl('about:blank')
    aboutBlankView.webContents.emit('did-navigate', {}, 'about:blank', 200)
    expect(latestState()?.url).toBeNull()

    views.openLink('s1', 'https://example.com/second')
    expect(latestState()?.tabs).toHaveLength(2)
    expect(latestState()?.selected).toBe(aboutBlankId)
    expect(latestState()?.url).toBe('https://example.com/second')

    // An agent's blank tab must not be taken over when the user clicks a link in the thread.
    setControl({ kind: 'agent', acting: true })
    const agentBlankId = views.agentNewTab('s1')!
    views.selectTab('s1', agentBlankId)
    views.openLink('s1', 'https://example.com/user-link')
    expect(latestState()?.tabs).toHaveLength(4)
    expect(latestState()?.selected).not.toBe(agentBlankId)
    expect(latestState()?.agentTab).toBe(agentBlankId)
    expect(latestState()?.url).toBe('https://example.com/user-link')
  })

  it('falls back to navigating an existing tab when MAX_SESSION_TABS is reached, while still activating matches', async () => {
    const { views, latestState, setControl } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    // Open one agent tab first (localhost skips origin confirmation) and fill up to MAX_SESSION_TABS.
    await views.load('s1', 'http://localhost:3000/agent')
    const agentTabId = views.agentTab('s1')!
    for (let i = 1; i < MAX_SESSION_TABS; i++) {
      views.openLink('s1', `https://example.com/page-${i}`)
    }
    expect(latestState()?.tabs).toHaveLength(MAX_SESSION_TABS)

    // Matching a live existing tab at the cap still activates it without reloading.
    const recentUrl = `https://example.com/page-${MAX_SESSION_TABS - 2}`
    const recentTab = latestState()!.tabs.find((tab) => tab.url === recentUrl)!
    const recentView = createdViews.find(
      (view) => !view.webContents.isDestroyed() && view.webContents.getURL() === recentUrl,
    )!
    expect(recentTab.released).toBe(false)
    views.openLink('s1', `${recentUrl}/`)
    expect(latestState()?.selected).toBe(recentTab.id)
    expect(latestState()?.tabs).toHaveLength(MAX_SESSION_TABS)
    expect(recentView.webContents.loadUrls).toEqual([recentUrl])
    expect(recentView.webContents.reloadCount).toBe(0)

    // Opening a brand-new URL at the cap falls back to navigating the selected user tab.
    views.openLink('s1', 'https://example.com/overflow-1')
    expect(latestState()?.tabs).toHaveLength(MAX_SESSION_TABS)
    expect(latestState()?.selected).toBe(recentTab.id)
    expect(latestState()?.url).toBe('https://example.com/overflow-1')

    // At the cap, if the selected tab is actively driven by the agent, fall back to a non-agent tab.
    setControl({ kind: 'agent', acting: true })
    views.selectTab('s1', agentTabId)
    views.openLink('s1', 'https://example.com/overflow-2')
    expect(latestState()?.tabs).toHaveLength(MAX_SESSION_TABS)
    expect(latestState()?.selected).not.toBe(agentTabId)
    expect(latestState()?.url).toBe('https://example.com/overflow-2')
    expect(latestState()?.tabs.find((tab) => tab.id === agentTabId)?.url).toBe(
      'http://localhost:3000/agent',
    )
  })
})

function makeToolsHarness(options?: {
  bounds?: BrowserBounds
  originWaitMs?: number
  window?: () => unknown
  skipShow?: boolean
}) {
  const states: BrowserState[] = []
  const opened: string[] = []
  const originRequests: { id: number; sessionId: string; origin: string }[] = []
  const fakeWindow = {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    webContents: { focus: vi.fn() },
  }
  const toolsRef: { current: InstanceType<typeof BrowserTools> | null } = { current: null }
  const views = new BrowserViews({
    window: () => (options?.window ? options.window() : fakeWindow) as never,
    send: (state) => states.push(state),
    dialogOpened: (tabId, type, accepted) => toolsRef.current?.dialogOpened(tabId, type, accepted),
    control: (sessionId) => toolsRef.current?.control(sessionId) ?? IDLE_CONTROL,
    isInjecting: (tabId) => toolsRef.current?.isInjecting(tabId) ?? false,
    created: (tabId, contents) => toolsRef.current?.watch(tabId, contents),
    reattached: (tabId, contents) => toolsRef.current?.reattached(tabId, contents),
    closed: (tabId) => toolsRef.current?.forgetTab(tabId),
    ended: (sessionId) => toolsRef.current?.forget(sessionId),
    agentTabClosed: (sessionId) => toolsRef.current?.agentTabClosed(sessionId),
    panelClosed: (sessionId) => {
      toolsRef.current?.releaseTakeover(sessionId)
    },
    originAsked: (request) => originRequests.push(request),
    ...(options?.originWaitMs !== undefined ? { originWaitMs: options.originWaitMs } : {}),
    settings: () => ({ appearance: { zoom: 1 } }) as never,
    themes: () => ({}) as never,
    origins: {
      read: () => ({}),
      write: async () => {},
    } as never,
  })
  const tools = new BrowserTools({
    views,
    controlChanged: (sessionId) => views.controlChanged(sessionId),
    opened: (sessionId) => opened.push(sessionId),
    log: vi.fn(),
  })
  toolsRef.current = tools
  if (!options?.skipShow) {
    views.show('s1')
    views.setBounds('s1', options?.bounds ?? WIDE_PANE)
  }
  const latestState = () => states.at(-1)
  return { views, tools, states, opened, originRequests, latestState }
}

/** Starts a tool call and waits until it enters SurfaceControls' waiting state (waiting(true)). */
function startWaitingCall(
  tools: InstanceType<typeof BrowserTools>,
  callId: number,
  sessionId: string,
  tool: string,
  args: Record<string, unknown>,
) {
  let resolveWaiting!: () => void
  const enteredWait = new Promise<void>((resolve) => {
    resolveWaiting = resolve
  })
  const promise = tools.call(callId, sessionId, tool, args, '', (waiting) => {
    if (waiting) resolveWaiting()
  })
  return { promise, enteredWait }
}

describe('Browser takeover cleanup when closing tabs or the browser panel (#2927)', () => {
  it('immediately ends takeover and notifies the waiting agent when closing the taken-over tab among multiple tabs', async () => {
    const { views, tools, latestState } = makeToolsHarness()

    const nav = await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/app' })
    expect('result' in nav).toBe(true)
    const agentTabId = views.agentTab('s1')!

    // User opens an unrelated tab alongside the agent tab and takes over the agent tab.
    const userTabId = views.newTab('s1')!
    tools.takeOver('s1')
    expect(tools.control('s1').kind).toBe('you')
    expect(latestState()?.control.kind).toBe('you')

    // Agent calls another browser tool and waits for hand-back.
    const { promise: waitingCall, enteredWait } = startWaitingCall(
      tools,
      2,
      's1',
      'browser_snapshot',
      {},
    )
    await enteredWait

    // Closing the taken-over agent tab immediately clears control and wakes the waiting agent.
    views.closeTab('s1', agentTabId)
    const answer = await waitingCall

    expect(tools.control('s1')).toEqual(IDLE_CONTROL)
    expect(latestState()?.control).toEqual(IDLE_CONTROL)
    expect(latestState()?.agentTab).toBeNull()
    expect(latestState()?.tabs.map((tab) => tab.id)).toEqual([userTabId])
    expect(answer).toEqual({
      error: {
        code: 'no_page',
        message: expect.stringMatching(/closed/i),
      },
    })
  })

  it('immediately clears takeover without emitting stale control when closing the last tab / browser', async () => {
    const { views, tools, states } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/only' })
    const agentTabId = views.agentTab('s1')!
    tools.takeOver('s1')
    const { promise: waitingAsk, enteredWait } = startWaitingCall(
      tools,
      2,
      's1',
      'browser_ask_user',
      {
        step: 'sign_in',
        reason: 'Sign in to continue',
      },
    )
    await enteredWait

    const beforeClose = states.length
    views.closeTab('s1', agentTabId)
    const answer = await waitingAsk

    const emittedAfterClose = states.slice(beforeClose)
    expect(emittedAfterClose.length).toBeGreaterThan(0)
    // Every state emitted after closing the browser already reflects idle control.
    expect(emittedAfterClose.every((state) => state.control.kind === 'idle')).toBe(true)
    expect(emittedAfterClose.at(-1)?.tabs).toEqual([])
    expect(tools.control('s1')).toEqual(IDLE_CONTROL)
    expect(answer).toEqual({
      error: {
        code: 'no_page',
        message: expect.stringMatching(/closed/i),
      },
    })
  })

  it('releases takeover and wakes waiting calls when closing the browser panel during takeover, without disturbing agent-mode hide', async () => {
    const { views, tools, opened, latestState } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/panel' })
    expect(opened).toEqual(['s1'])

    // Hiding / calling releaseTakeover while the agent (not user) holds control leaves it intact.
    views.releaseTakeover('s1')
    expect(tools.control('s1').kind).toBe('agent')

    // Once the user takes over, closing the browser panel clears takeover and notifies the waiting agent.
    views.show('s1')
    tools.takeOver('s1')
    const { promise: waitingCall, enteredWait } = startWaitingCall(
      tools,
      2,
      's1',
      'browser_snapshot',
      {},
    )
    await enteredWait

    views.releaseTakeover('s1')
    const answer = await waitingCall

    expect(tools.control('s1')).toEqual(IDLE_CONTROL)
    expect(latestState()?.control).toEqual(IDLE_CONTROL)
    expect(answer).toEqual({
      error: {
        code: 'no_page',
        message: expect.stringMatching(/closed/i),
      },
    })
  })

  it('does not restart agent control if the browser panel closes while a call is preparing readyAgentTab', async () => {
    const { views, tools, latestState } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/race' })
    tools.takeOver('s1')

    // Start a call and immediately close the panel before readyAgentTab resolves.
    const racingCall = tools.call(2, 's1', 'browser_snapshot', {})
    views.releaseTakeover('s1')
    const answer = await racingCall

    expect(tools.control('s1')).toEqual(IDLE_CONTROL)
    expect(latestState()?.control).toEqual(IDLE_CONTROL)
    expect(answer).toEqual({
      error: {
        code: 'no_page',
        message: expect.stringMatching(/closed/i),
      },
    })
  })

  it('does not end takeover when closing an unrelated user tab', async () => {
    const { views, tools, latestState } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/agent' })
    const agentTabId = views.agentTab('s1')!
    const unrelatedTabId = views.newTab('s1')!

    tools.takeOver('s1')
    const { promise: waitingCall, enteredWait } = startWaitingCall(
      tools,
      2,
      's1',
      'browser_snapshot',
      {},
    )
    await enteredWait
    let settled = false
    void waitingCall.then(() => {
      settled = true
    })

    // Closing the user's unrelated tab must not disturb the taken-over agent tab.
    views.closeTab('s1', unrelatedTabId)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(tools.control('s1').kind).toBe('you')
    expect(latestState()?.control.kind).toBe('you')
    expect(latestState()?.agentTab).toBe(agentTabId)

    // Handing back completes the waiting call normally.
    tools.handBack('s1')
    const answer = await waitingCall
    expect('result' in answer).toBe(true)
  })

  it('lets an agent-initiated browser_tabs(close) succeed cleanly without aborting itself', async () => {
    const { tools } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/self-close' })
    const closed = await tools.call(2, 's1', 'browser_tabs', { action: 'close' })

    expect('result' in closed).toBe(true)
    expect(tools.control('s1')).toEqual(IDLE_CONTROL)
  })

  it('dismisses the overlay bubble instead of nudging held input on Escape in an agent-held page', async () => {
    const { tools } = makeToolsHarness()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/esc' })
    const view = createdViews.at(-1)!
    const preventDefault = vi.fn()

    view.webContents.emit(
      'before-input-event',
      { preventDefault },
      {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        isAutoRepeat: false,
        control: false,
        meta: false,
        alt: false,
        shift: false,
      },
    )

    expect(preventDefault).toHaveBeenCalled()
    expect(overlayDismissCalls).toHaveLength(1)
    expect(overlaySentEvents).toEqual([])
  })

  it('blocks user scroll, hover, and clicks while agent controls the tab, but allows agent injection and user takeover', async () => {
    const { views, tools } = makeToolsHarness()
    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/lock' })
    const view = createdViews.at(-1)!
    overlaySentEvents.length = 0

    // 确认所有鼠标事件类型在 Agent 接管态下均会被判定为需拦截。
    for (const mouseType of [
      'mouseDown',
      'mouseUp',
      'mouseWheel',
      'mouseMove',
      'mouseEnter',
      'mouseLeave',
      'contextMenu',
    ]) {
      expect(isHeldMouse(mouseType)).toBe(true)
    }

    // 1. 用户滚轮事件必须被拦截，且在节流窗口内仅向遮罩发送一次抖动提示。
    let now = 10_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const preventWheel1 = vi.fn()
      view.webContents.emit(
        'before-mouse-event',
        { preventDefault: preventWheel1 },
        { type: 'mouseWheel', x: 120, y: 240 },
      )
      const preventWheel2 = vi.fn()
      view.webContents.emit(
        'before-mouse-event',
        { preventDefault: preventWheel2 },
        { type: 'mouseWheel', x: 120, y: 240 },
      )
      expect(preventWheel1).toHaveBeenCalledTimes(1)
      expect(preventWheel2).toHaveBeenCalledTimes(1)
      expect(overlaySentEvents).toEqual([{ type: 'held', at: null }])

      // 超过节流间隔后再次滚动才会再次提示胶囊抖动。
      now += 800
      const preventWheel3 = vi.fn()
      view.webContents.emit(
        'before-mouse-event',
        { preventDefault: preventWheel3 },
        { type: 'mouseWheel', x: 120, y: 240 },
      )
      expect(preventWheel3).toHaveBeenCalledTimes(1)
      expect(overlaySentEvents).toEqual([
        { type: 'held', at: null },
        { type: 'held', at: null },
      ])
    } finally {
      nowSpy.mockRestore()
    }

    // 2. 用户鼠标移动/悬停被静默拦截，不会误触提示也不会触发网页 hover。
    overlaySentEvents.length = 0
    const preventMove = vi.fn()
    view.webContents.emit(
      'before-mouse-event',
      { preventDefault: preventMove },
      { type: 'mouseMove', x: 80, y: 90 },
    )
    expect(preventMove).toHaveBeenCalledTimes(1)
    expect(overlaySentEvents).toEqual([])

    // 3. 左键点击弹出带坐标提示，右键/中键点击仅抖动胶囊。
    const preventLeft = vi.fn()
    view.webContents.emit(
      'before-mouse-event',
      { preventDefault: preventLeft },
      { type: 'mouseDown', button: 'left', x: 50, y: 60 },
    )
    const preventRight = vi.fn()
    view.webContents.emit(
      'before-mouse-event',
      { preventDefault: preventRight },
      { type: 'mouseDown', button: 'right', x: 50, y: 60 },
    )
    expect(preventLeft).toHaveBeenCalledTimes(1)
    expect(preventRight).toHaveBeenCalledTimes(1)
    expect(overlaySentEvents).toEqual([
      { type: 'held', at: { x: 50, y: 60 } },
      { type: 'held', at: null },
    ])

    // 4. 工具栏控制（如停止加载/刷新/导航）在 Agent 接管态下同样被拦截。
    overlaySentEvents.length = 0
    expect(views.paneControl('s1')).toBe(false)
    expect(overlaySentEvents).toEqual([{ type: 'held', at: null }])

    // 5. Agent 自身通过 CDP 注入滚动时（isInjecting 为 true），事件必须放行。
    const preventAgentWheel = vi.fn()
    let sawAgentWheel = false
    const origSend = view.webContents.debugger.commandHandler
    view.webContents.debugger.commandHandler = async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel') {
        sawAgentWheel = true
        view.webContents.emit(
          'before-mouse-event',
          { preventDefault: preventAgentWheel },
          { type: 'mouseWheel', x: 100, y: 100 },
        )
      }
      return origSend ? origSend(method, params) : {}
    }
    try {
      await tools.call(2, 's1', 'browser_scroll', { direction: 'down', amount: 1 })
    } finally {
      view.webContents.debugger.commandHandler = origSend
    }
    expect(sawAgentWheel).toBe(true)
    expect(preventAgentWheel).not.toHaveBeenCalled()

    // 6. 用户点击接管（Take over）后，滚轮与点击恢复放行。
    tools.takeOver('s1')
    const preventAfterTakeOver = vi.fn()
    view.webContents.emit(
      'before-mouse-event',
      { preventDefault: preventAfterTakeOver },
      { type: 'mouseWheel', x: 120, y: 240 },
    )
    expect(preventAfterTakeOver).not.toHaveBeenCalled()
  })
})

describe('BrowserViews element annotation mode (#1812)', () => {
  function makeAnnotateHarness() {
    const states: BrowserState[] = []
    const annotatedEvents: BrowserElementAnnotatedEvent[] = []
    let currentControl: SurfaceControl = IDLE_CONTROL
    const focus = vi.fn()
    const fakeWindow = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      webContents: { focus },
    }
    const views = new BrowserViews({
      window: () => fakeWindow as never,
      send: (state) => states.push(state),
      annotated: (event) => annotatedEvents.push(event),
      control: () => currentControl,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
    })
    const setControl = (next: SurfaceControl) => {
      currentControl = next
      views.controlChanged('s1')
    }
    const latestState = () => states.at(-1)
    return { views, states, annotatedEvents, latestState, setControl, focus }
  }

  function extractToken(view: FakeWebContentsView): string {
    const evalCmd = view.webContents.debugger.commands
      .filter((c) => c.method === 'Runtime.evaluate')
      .find(
        (c) =>
          typeof c.params.expression === 'string' && c.params.expression.includes('const TOKEN = '),
      )
    const match = /const TOKEN = ("[^"]+")/.exec(String(evalCmd?.params.expression ?? ''))
    if (!match) throw new Error('Could not find injected annotation token')
    return JSON.parse(match[1]!) as string
  }

  function teardownCommands(view: FakeWebContentsView): SentCommand[] {
    return view.webContents.debugger.commands.filter(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        typeof c.params.expression === 'string' &&
        c.params.expression.includes('[data-kettu-annotate-host], [data-kettu-annotate-cursor]'),
    )
  }

  it('enables annotation in an isolated world, forwards sanitized element picks, and exits cleanly', async () => {
    const { views, annotatedEvents, latestState, focus } = makeAnnotateHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/app')

    const view = createdViews.at(-1)!
    expect(await views.setAnnotate('s1', true)).toBe(true)
    expect(latestState()?.annotating).toBe(true)

    const methods = view.webContents.debugger.commands.map((c) => c.method)
    expect(methods).toContain('Runtime.enable')
    expect(methods).toContain('Page.createIsolatedWorld')
    expect(methods).toContain('Runtime.addBinding')
    expect(methods).toContain('Runtime.evaluate')

    const token = extractToken(view)

    // Wrong token is ignored.
    view.webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: '__kettuAnnotateReport',
      payload: JSON.stringify({
        token: 'wrong-token',
        type: 'pick',
        element: { tag: 'button', selector: '#save', url: 'https://example.com/app' },
      }),
    })
    expect(annotatedEvents).toHaveLength(0)

    // Valid pick is sanitized (including password value redaction) and focuses host window.
    view.webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: '__kettuAnnotateReport',
      payload: JSON.stringify({
        token,
        type: 'pick',
        element: {
          url: 'https://example.com/app',
          pageTitle: 'App',
          selector: '#pwd',
          tag: 'input',
          domId: 'pwd',
          role: 'textbox',
          accessibleName: 'Password',
          text: null,
          attributes: { type: 'password', value: 'top-secret', placeholder: 'Password' },
          rect: { x: 10, y: 20, width: 180, height: 32 },
          viewport: { width: 1440, height: 900 },
        },
      }),
    })
    expect(annotatedEvents).toHaveLength(1)
    expect(annotatedEvents[0]!.annotation.attributes.value).toBeUndefined()
    expect(annotatedEvents[0]!.annotation.attributes.placeholder).toBe('Password')
    expect(focus).toHaveBeenCalledTimes(1)

    // Disabling tears down injected overlay DOM and listeners.
    expect(await views.setAnnotate('s1', false)).toBe(false)
    expect(latestState()?.annotating).toBe(false)
    expect(teardownCommands(view)).toHaveLength(1)
    expect(teardownCommands(view)[0]!.params.contextId).toBe(42)
  })

  it('exits annotation mode on Escape key, binding exit, navigation, tab switch, and panel hide', async () => {
    const { views, latestState } = makeAnnotateHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/one')
    const view = createdViews.at(-1)!

    // Escape via before-input-event exits and runs teardown.
    expect(await views.setAnnotate('s1', true)).toBe(true)
    const preventDefault = vi.fn()
    view.webContents.emit(
      'before-input-event',
      { preventDefault },
      {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        isAutoRepeat: false,
        control: false,
        meta: false,
        alt: false,
        shift: false,
      },
    )
    expect(preventDefault).toHaveBeenCalled()
    expect(latestState()?.annotating).toBe(false)
    expect(teardownCommands(view).length).toBeGreaterThanOrEqual(1)

    // Same-document SPA navigation exits and tears down listeners.
    expect(await views.setAnnotate('s1', true)).toBe(true)
    const beforeSpa = teardownCommands(view).length
    view.webContents.emit('did-navigate-in-page', {}, 'https://example.com/one#section', true)
    expect(latestState()?.annotating).toBe(false)
    expect(teardownCommands(view).length).toBeGreaterThan(beforeSpa)

    // Cross-document navigation exits cleanly.
    expect(await views.setAnnotate('s1', true)).toBe(true)
    view.webContents.emit('did-navigate', {}, 'https://example.com/two', 200)
    expect(latestState()?.annotating).toBe(false)

    // Tab switch exits cleanly.
    expect(await views.setAnnotate('s1', true)).toBe(true)
    const secondTab = views.newTab('s1')!
    expect(latestState()?.annotating).toBe(false)
    views.selectTab('s1', latestState()!.tabs[0]!.id)
    expect(latestState()?.annotating).toBe(false)

    // Panel hide exits cleanly.
    expect(await views.setAnnotate('s1', true)).toBe(true)
    views.hide('s1')
    expect(latestState()?.annotating).toBe(false)
    expect(secondTab).toBeTruthy()
  })

  it('blocks annotation on blank/error pages and when an agent owns the tab', async () => {
    const { views, latestState, setControl } = makeAnnotateHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)

    // Blank tab cannot be annotated.
    views.newTab('s1')
    expect(await views.setAnnotate('s1', true)).toBe(false)
    expect(latestState()?.annotating).toBe(false)

    // Load a page in agent tab and give control to the agent (localhost needs no origin prompt).
    await views.load('s1', 'http://localhost:3000/agent-page')
    const view = createdViews.at(-1)!
    setControl({ kind: 'agent', acting: false })
    expect(await views.setAnnotate('s1', true)).toBe(false)
    expect(latestState()?.annotating).toBe(false)

    // Once user takes over (control.kind === 'you'), annotation is allowed.
    setControl({ kind: 'you', since: 200 })
    expect(await views.setAnnotate('s1', true)).toBe(true)
    expect(latestState()?.annotating).toBe(true)

    // If agent regains control mid-annotation, annotation mode exits automatically.
    setControl({ kind: 'agent', acting: false })
    expect(latestState()?.annotating).toBe(false)

    // Load failure also blocks annotation.
    setControl(IDLE_CONTROL)
    view.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://bad.test/',
      true,
    )
    expect(await views.setAnnotate('s1', true)).toBe(false)
  })
})

describe('BrowserViews freeze and thaw anti-flash lifecycle (#3106)', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('warms a fresh compositor frame before showing the view and unsubscribes only after setVisible(true)', async () => {
    const { views } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/video')
    const view = createdViews.at(-1)!

    // 1. 冻结：截屏后关闭后台节流再隐藏视图，避免短暂覆盖时页面被后台节流。
    view.webContents.events.length = 0
    const still = await views.freeze('s1')
    expect(still).toBe('data:image/png;base64,STILL')
    expect(view.visible).toBe(false)
    expect(view.webContents.events).toEqual([
      'capturePage:full',
      'throttle:false',
      'setVisible:false',
    ])

    // 2. 解冻：先订阅帧并在隐藏状态下触发重绘；在首帧到达前不得提前 setVisible(true)。
    const microCapture = deferred<{ isEmpty(): boolean; toDataURL(): string }>()
    const paintConfirm = deferred<boolean>()
    view.webContents.captureHandler = () => microCapture.promise
    view.webContents.executeHandler = () => paintConfirm.promise
    view.webContents.events.length = 0

    let thawed = false
    const thawPromise = views.thaw('s1').then(() => {
      thawed = true
    })
    await Promise.resolve()

    expect(view.visible).toBe(false)
    expect(view.webContents.frameCallback).not.toBeNull()
    expect(view.webContents.events).toEqual([
      'beginFrameSubscription',
      'invalidate',
      'capturePage:rect',
    ])

    // 模拟合成器提交首帧：必须先 setVisible(true) 恢复显示并恢复后台节流，再结束帧订阅。
    view.webContents.frameCallback?.({}, { x: 0, y: 0, width: 100, height: 100 })
    await Promise.resolve()
    await Promise.resolve()

    expect(view.visible).toBe(true)
    expect(thawed).toBe(false)
    const showIdx = view.webContents.events.indexOf('setVisible:true')
    const endSubIdx = view.webContents.events.indexOf('endFrameSubscription')
    const execIdx = view.webContents.events.indexOf('executeJavaScript')
    expect(showIdx).toBeGreaterThan(-1)
    expect(endSubIdx).toBeGreaterThan(showIdx)
    expect(execIdx).toBeGreaterThan(endSubIdx)
    expect(view.webContents.throttling.at(-1)).toBe(true)

    // 页面完成一帧 rAF 提交后，thaw Promise 才结束，渲染进程此时安全撤掉 .kp-view__still。
    paintConfirm.resolve(true)
    await thawPromise
    expect(thawed).toBe(true)
  })

  it('completes thaw promptly on static pages via 1x1 capturePage without waiting for timeout', async () => {
    const { views } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/static')
    const view = createdViews.at(-1)!

    expect(await views.freeze('s1')).toBe('data:image/png;base64,STILL')

    const microCapture = deferred<{ isEmpty(): boolean; toDataURL(): string }>()
    view.webContents.captureHandler = () => microCapture.promise
    view.webContents.events.length = 0

    const thawPromise = views.thaw('s1')
    await Promise.resolve()
    expect(view.visible).toBe(false)

    // 静止页面未触发 beginFrameSubscription 回调，但 1x1 capturePage 确认表面就绪。
    microCapture.resolve({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,PX' })
    await thawPromise

    expect(view.visible).toBe(true)
    expect(view.webContents.events.indexOf('setVisible:true')).toBeLessThan(
      view.webContents.events.indexOf('endFrameSubscription'),
    )
  })

  it('falls back cleanly after bounded timeouts when a page stalls and never hangs thaw()', async () => {
    vi.useFakeTimers()
    try {
      const { views } = makeHarness()
      views.show('s1')
      views.setBounds('s1', WIDE_PANE)
      views.navigate('s1', 'https://example.com/stalled')
      const view = createdViews.at(-1)!

      expect(await views.freeze('s1')).toBe('data:image/png;base64,STILL')

      // 模拟卡死页面：帧订阅不回调、capturePage 永不返回、executeJavaScript 永不返回。
      view.webContents.captureHandler = () => new Promise(() => {})
      view.webContents.executeHandler = () => new Promise(() => {})

      let done = false
      const thawPromise = views.thaw('s1').then(() => {
        done = true
      })

      await vi.advanceTimersByTimeAsync(THAW_FRAME_TIMEOUT_MS - 1)
      expect(view.visible).toBe(false)
      expect(done).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      expect(view.visible).toBe(true)
      expect(done).toBe(false)

      await vi.advanceTimersByTimeAsync(THAW_PAINT_TIMEOUT_MS)
      await thawPromise
      expect(done).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts an in-flight thaw and reuses the cached still if freeze() is called again mid-thaw', async () => {
    const { views } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/race')
    const view = createdViews.at(-1)!

    const firstStill = await views.freeze('s1')
    expect(firstStill).toBe('data:image/png;base64,STILL')
    expect(view.visible).toBe(false)

    // 启动解冻并暂停在等待帧阶段。
    view.webContents.captureHandler = () => new Promise(() => {})
    view.webContents.events.length = 0
    const thawPromise = views.thaw('s1')
    await Promise.resolve()
    expect(view.webContents.frameCallback).not.toBeNull()

    // 解冻未完成时新浮层再次触发 freeze()：应取消在途解冻、不调用 setVisible(true)，并复用截图。
    const secondStill = await views.freeze('s1')
    await thawPromise

    expect(secondStill).toBe(firstStill)
    expect(view.visible).toBe(false)
    expect(view.webContents.events).toContain('endFrameSubscription')
    expect(view.webContents.events).not.toContain('setVisible:true')
  })

  it('drops a stale freeze() if thaw() or hide() runs while capturePage() is still pending', async () => {
    const { views } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/slow-capture')
    const view = createdViews.at(-1)!

    const pendingCapture = deferred<{ isEmpty(): boolean; toDataURL(): string }>()
    view.webContents.captureHandler = () => pendingCapture.promise

    const freezePromise = views.freeze('s1')
    await Promise.resolve()

    // 截屏尚未完成时浮层已关闭并调用 thaw()：待截屏返回后不得再隐藏视图。
    await views.thaw('s1')
    pendingCapture.resolve({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,LATE' })
    expect(await freezePromise).toBeNull()
    expect(view.visible).toBe(true)
  })

  it('resolves thaw() safely without throwing when the tab closes or crashes mid-thaw', async () => {
    const { views } = makeHarness()
    views.show('s1')
    views.setBounds('s1', WIDE_PANE)
    views.navigate('s1', 'https://example.com/closing')
    const view = createdViews.at(-1)!

    expect(await views.freeze('s1')).toBe('data:image/png;base64,STILL')
    view.webContents.captureHandler = () => new Promise(() => {})

    // 解冻等待期间关闭浏览器，Promise 应立即安全结束，不抛错也不访问已销毁视图。
    const thawPromise = views.thaw('s1')
    await Promise.resolve()
    views.close('s1')
    await expect(thawPromise).resolves.toBeUndefined()
    expect(view.webContents.isDestroyed()).toBe(true)

    // 页面崩溃后解冻应跳过等待帧，直接同步恢复状态。
    views.navigate('s1', 'https://example.com/crashed')
    const crashedView = createdViews.at(-1)!
    expect(await views.freeze('s1')).toBe('data:image/png;base64,STILL')
    crashedView.webContents.setCrashed(true)
    crashedView.webContents.events.length = 0
    await views.thaw('s1')
    expect(crashedView.visible).toBe(true)
    expect(crashedView.webContents.events).not.toContain('beginFrameSubscription')
  })
})

describe('Browser screenshot timeout recovery and tab isolation (#3176)', () => {
  it('times out cleanly in main when Page.captureScreenshot stalls, releases control and cover, and routes follow-up new tab calls to the new tab', async () => {
    vi.useFakeTimers()
    try {
      overlayCovers = true
      const { views, tools, latestState } = makeToolsHarness({ bounds: TALL_PANE })

      const nav1Promise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/page-1',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      const nav1 = await nav1Promise
      expect('result' in nav1).toBe(true)

      const view1 = createdViews[0]!
      const tab1Id = views.agentTab('s1')!
      // Stall Page.captureScreenshot indefinitely on tab 1.
      view1.webContents.debugger.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') return new Promise(() => {})
        return undefined
      }

      const shotPromise = tools.call(2, 's1', 'browser_take_screenshot', {})
      // Advance through coverPage and almost to the main-process screenshot timeout.
      await vi.advanceTimersByTimeAsync(SCREENSHOT_CALL_TIMEOUT_MS - 10)
      expect(tools.control('s1')).toEqual({ kind: 'agent', acting: true })
      expect(overlayShowStillCalls).toHaveLength(1)
      expect(overlayDropStillCalls).toHaveLength(0)

      // Crossing SCREENSHOT_CALL_TIMEOUT_MS aborts cleanly in main and runs synchronous recovery.
      await vi.advanceTimersByTimeAsync(20)
      const shot = await shotPromise
      expect(shot).toEqual({
        error: {
          code: 'timeout',
          message: expect.stringMatching(/did not answer/i),
        },
      })

      // SurfaceControls.acting is released and the overlay still cover is dropped immediately.
      expect(tools.control('s1')).toEqual({ kind: 'agent', acting: false })
      expect(overlayDropStillCalls.length).toBeGreaterThanOrEqual(1)
      expect(view1.webContents.debugger.detachCount).toBe(1)
      expect(view1.webContents.debugger.attachCount).toBe(2)
      expect(view1.webContents.events).toContain('invalidate')
      expect(
        view1.webContents.debugger.commands.filter(
          (c) => c.method === 'Emulation.clearDeviceMetricsOverride',
        ).length,
      ).toBeGreaterThanOrEqual(2)

      // Open a new tab and run navigate, evaluate, and resize: all must target tab 2, never tab 1.
      const newTabRes = await tools.call(3, 's1', 'browser_tabs', { action: 'new' })
      expect('result' in newTabRes).toBe(true)
      const tab2Id = views.agentTab('s1')!
      expect(tab2Id).not.toBe(tab1Id)

      const nav2Promise = tools.call(4, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/page-2',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      const nav2 = await nav2Promise
      expect('result' in nav2).toBe(true)

      const view2 = createdViews[1]!
      view2.webContents.debugger.commandHandler = (method) => {
        if (method === 'Runtime.callFunctionOn') return { result: { value: 'from-tab-2' } }
        return undefined
      }

      const view1CommandsBefore = view1.webContents.debugger.commands.length
      const evalRes = await tools.call(5, 's1', 'browser_evaluate', {
        function: '() => "check"',
      })
      expect('result' in evalRes && evalRes.result.value).toEqual({ value: '"from-tab-2"' })
      expect(view1.webContents.debugger.commands.length).toBe(view1CommandsBefore)

      const resizePromise = tools.call(6, 's1', 'browser_resize', { size: 'phone' })
      await vi.advanceTimersByTimeAsync(1_000)
      const resizeRes = await resizePromise
      expect('result' in resizeRes).toBe(true)
      expect(latestState()?.viewport).toEqual(PAGE_SIZES.phone)
      expect(view1.webContents.debugger.commands.length).toBe(view1CommandsBefore)
      expect(
        view2.webContents.debugger.commands.some(
          (c) => c.method === 'Emulation.setDeviceMetricsOverride' && c.params.mobile === true,
        ),
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reattaches stalled debugger without duplicating message listeners and restores domains, dialogs, and mobile emulation', async () => {
    vi.useFakeTimers()
    try {
      const { tools } = makeToolsHarness({ bounds: TALL_PANE })

      const navPromise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/mobile',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      const resizePromise = tools.call(2, 's1', 'browser_resize', { size: 'phone' })
      await vi.advanceTimersByTimeAsync(1_000)
      await resizePromise

      const view = createdViews[0]!
      const dbg = view.webContents.debugger
      const listenersBefore = dbg.listenerCount('message')
      expect(listenersBefore).toBeGreaterThan(0)

      // Simulate an in-flight network request before the stall; reattach must clear stale inFlight.
      dbg.emit('message', {}, 'Network.requestWillBeSent', {
        requestId: 'req-stale',
        request: { method: 'GET', url: 'http://localhost:3000/slow' },
        type: 'XHR',
      })

      dbg.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') return new Promise(() => {})
        return undefined
      }
      const cmdCountBefore = dbg.commands.length
      const shotPromise = tools.call(3, 's1', 'browser_take_screenshot', {})
      await vi.advanceTimersByTimeAsync(SCREENSHOT_CALL_TIMEOUT_MS + 10)
      const shot = await shotPromise
      expect('error' in shot && shot.error.code).toBe('timeout')

      // Listener count did not grow across detach/reattach.
      expect(dbg.listenerCount('message')).toBe(listenersBefore)
      expect(dbg.detachCount).toBe(1)
      expect(dbg.attachCount).toBe(2)

      // All CDP domains and mobile emulation overrides (metrics + touch + UA) were re-applied.
      const afterMethods = dbg.commands.slice(cmdCountBefore).map((c) => c.method)
      expect(afterMethods).toContain('Page.enable')
      expect(afterMethods).toContain('DOM.enable')
      expect(afterMethods).toContain('Runtime.enable')
      expect(afterMethods).toContain('Log.enable')
      expect(afterMethods).toContain('Network.enable')
      expect(afterMethods).toContain('Accessibility.enable')
      expect(afterMethods).toContain('Emulation.clearDeviceMetricsOverride')
      expect(afterMethods).toContain('Emulation.setDeviceMetricsOverride')
      expect(afterMethods).toContain('Emulation.setTouchEmulationEnabled')
      expect(afterMethods).toContain('Emulation.setUserAgentOverride')

      // Events flow exactly once to both BrowserCdp and BrowserViews.silenceDialogs after reattach.
      dbg.emit('message', {}, 'Runtime.consoleAPICalled', {
        type: 'log',
        args: [{ value: 'after-reattach' }],
      })
      const logs = await tools.call(4, 's1', 'browser_console_messages', {})
      expect('result' in logs && logs.result.value).toEqual({
        messages: [{ level: 'log', text: 'after-reattach', url: '', line: 1 }],
      })

      const dialogCmdsBefore = dbg.commands.filter(
        (c) => c.method === 'Page.handleJavaScriptDialog',
      ).length
      dbg.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert' })
      const dialogCmdsAfter = dbg.commands.filter(
        (c) => c.method === 'Page.handleJavaScriptDialog',
      ).length
      expect(dialogCmdsAfter - dialogCmdsBefore).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops cover and recovers stalled debugger on BrowserViews.capture() timeout without leaking cover state', async () => {
    vi.useFakeTimers()
    try {
      overlayCovers = true
      const { views } = makeHarness()
      views.show('s1')
      views.setBounds('s1', TALL_PANE)
      await views.load('s1', 'http://localhost:3000/manual-shot')

      const view = createdViews[0]!
      const dbg = view.webContents.debugger
      dbg.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') return new Promise(() => {})
        return undefined
      }

      const firstCapture = views.capture('s1')
      await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS + 10)
      expect(await firstCapture).toBeNull()

      expect(overlayShowStillCalls).toHaveLength(1)
      expect(overlayDropStillCalls).toHaveLength(1)
      expect(dbg.detachCount).toBe(1)
      expect(dbg.attachCount).toBe(2)
      expect(view.webContents.events).toContain('invalidate')

      // Subsequent capture succeeds and acquires a fresh cover (proving no cover.uses leak).
      dbg.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('PNG_OK').toString('base64') }
        }
        return undefined
      }
      const secondCapture = await views.capture('s1')
      expect(secondCapture).not.toBeNull()
      expect(Buffer.from(secondCapture!).toString('utf8')).toBe('PNG_OK')
      expect(overlayShowStillCalls).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes hidden views with a shared frame subscription during screenshot without clobbering concurrent thaw()', async () => {
    const { views, tools } = makeToolsHarness({ bounds: TALL_PANE })
    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:3000/hidden' })
    const view = createdViews[0]!

    // Hide the panel so the view is hidden when the agent requests a screenshot.
    views.hide('s1')
    expect(view.visible).toBe(false)
    view.webContents.events.length = 0
    view.webContents.debugger.commandHandler = (method, params) => {
      if (method === 'Page.captureScreenshot') {
        expect(params.fromSurface).toBe(true)
        // Frame subscription must be active while Page.captureScreenshot runs on a hidden view.
        expect(view.webContents.events).toContain('beginFrameSubscription')
        expect(view.webContents.events).toContain('invalidate')
        expect(view.webContents.events).not.toContain('endFrameSubscription')
        return { data: Buffer.from('HIDDEN_PNG').toString('base64') }
      }
      return undefined
    }

    const hiddenShot = await tools.call(2, 's1', 'browser_take_screenshot', {})
    expect('result' in hiddenShot).toBe(true)
    expect(view.webContents.events).toContain('endFrameSubscription')

    // Concurrent thaw() + steady() share one frame subscription without ending early.
    views.show('s1')
    expect(await views.freeze('s1')).toBe('data:image/png;base64,STILL')
    view.webContents.captureHandler = () => new Promise(() => {})
    view.webContents.executeHandler = async () => true
    view.webContents.events.length = 0

    const thawPromise = views.thaw('s1')
    await Promise.resolve()
    expect(view.webContents.events.filter((e) => e === 'beginFrameSubscription')).toHaveLength(1)

    const tabId = views.agentTab('s1')!
    await views.steady(tabId, async () => 'done')
    // thaw() still holds its subscriber, so endFrameSubscription must NOT have run yet.
    expect(view.webContents.events).not.toContain('endFrameSubscription')

    view.webContents.frameCallback?.({}, { x: 0, y: 0, width: 10, height: 10 })
    await thawPromise
    expect(view.webContents.events.filter((e) => e === 'endFrameSubscription')).toHaveLength(1)
  })

  it('pauses main execution timeout while waiting on user takeover or new-origin approval', async () => {
    vi.useFakeTimers()
    try {
      const { views, tools, originRequests } = makeToolsHarness({
        bounds: TALL_PANE,
        originWaitMs: 60_000,
      })

      const nav1Promise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/takeover',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await nav1Promise

      const view = createdViews[0]!
      view.webContents.debugger.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('AFTER_HANDBACK').toString('base64') }
        }
        return undefined
      }

      // 1) User takes over: screenshot waits for 15 s (> 8.5 s timeout, < 20 s CONTROL_WAIT_MS).
      tools.takeOver('s1')
      const { promise: heldShot, enteredWait } = startWaitingCall(
        tools,
        2,
        's1',
        'browser_take_screenshot',
        {},
      )
      await enteredWait

      let shotSettled = false
      void heldShot.then(() => {
        shotSettled = true
      })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(shotSettled).toBe(false)

      tools.handBack('s1')
      await vi.advanceTimersByTimeAsync(1_000)
      const shotResult = await heldShot
      expect('result' in shotResult).toBe(true)

      // 2) New origin prompt: wait past NAVIGATION_CALL_TIMEOUT_MS before approving.
      const nav2Promise = tools.call(3, 's1', 'browser_navigate', {
        url: 'https://new-origin.example/dashboard',
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(originRequests).toHaveLength(1)

      let nav2Settled = false
      void nav2Promise.then(() => {
        nav2Settled = true
      })
      await vi.advanceTimersByTimeAsync(NAVIGATION_CALL_TIMEOUT_MS + 6_000)
      expect(nav2Settled).toBe(false)

      views.answerOrigin('s1', originRequests[0]!.id, 'session')
      await vi.advanceTimersByTimeAsync(1_000)
      const nav2 = await nav2Promise
      expect('result' in nav2).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('times out a stalled non-screenshot CDP tool in main and cleans up control state', async () => {
    vi.useFakeTimers()
    try {
      const { tools } = makeToolsHarness({ bounds: WIDE_PANE })
      const navPromise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/eval-stall',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      const view = createdViews[0]!
      view.webContents.debugger.commandHandler = (method) => {
        if (method === 'Runtime.callFunctionOn') return new Promise(() => {})
        return undefined
      }

      const evalPromise = tools.call(2, 's1', 'browser_evaluate', {
        function: '() => new Promise(() => {})',
      })
      await vi.advanceTimersByTimeAsync(ACTION_CALL_TIMEOUT_MS - 10)
      expect(tools.control('s1')).toEqual({ kind: 'agent', acting: true })

      await vi.advanceTimersByTimeAsync(20)
      const evalResult = await evalPromise
      expect(evalResult).toEqual({
        error: {
          code: 'timeout',
          message: expect.stringMatching(/did not answer/i),
        },
      })
      expect(tools.control('s1')).toEqual({ kind: 'agent', acting: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('pauses main execution timeout when takeover interrupts mid-call at gate() and recovers cover on fast capture errors without detaching', async () => {
    vi.useFakeTimers()
    try {
      overlayCovers = true
      const { tools } = makeToolsHarness({ bounds: TALL_PANE })
      const navPromise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/mid-takeover',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      const view = createdViews[0]!
      const dbg = view.webContents.debugger
      let resolveDpr!: (value: unknown) => void
      dbg.commandHandler = (method, params) => {
        if (method === 'Runtime.evaluate' && params.expression === 'window.devicePixelRatio') {
          return new Promise((resolve) => {
            resolveDpr = resolve
          })
        }
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('MID_TAKEOVER_OK').toString('base64') }
        }
        return undefined
      }

      const shotPromise = tools.call(2, 's1', 'browser_take_screenshot', {})
      await vi.advanceTimersByTimeAsync(1_000)

      // User takes over mid-call before Page.captureScreenshot starts; gate() pauses timeout.
      tools.takeOver('s1')
      resolveDpr({ result: { value: 2 } })
      await vi.advanceTimersByTimeAsync(15_000)

      let settled = false
      void shotPromise.then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)

      tools.handBack('s1')
      await vi.advanceTimersByTimeAsync(1_000)
      const shot = await shotPromise
      expect('result' in shot).toBe(true)

      // Fast CDP failure drops the still cover immediately and refreshes metrics without detaching.
      overlayShowStillCalls.length = 0
      overlayDropStillCalls.length = 0
      const detachBefore = dbg.detachCount
      dbg.commandHandler = (method) => {
        if (method === 'Page.captureScreenshot') {
          return Promise.reject(new Error('Cannot take screenshot with 0 width.'))
        }
        return undefined
      }
      const failed = await tools.call(3, 's1', 'browser_take_screenshot', {})
      expect('error' in failed && failed.error.code).toBe('invalid')
      expect(overlayShowStillCalls).toHaveLength(1)
      expect(overlayDropStillCalls).toHaveLength(1)
      expect(dbg.detachCount).toBe(detachBefore)
      expect(tools.control('s1')).toEqual({ kind: 'agent', acting: false })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Browser window-availability guard in windowless sessions (#3383)', () => {
  it('refuses browser_tabs(new) and browser_navigate consistently without creating phantom tabs when no desktop window exists', async () => {
    const { views, tools, opened, originRequests } = makeToolsHarness({
      window: () => null,
      skipShow: true,
    })

    const listRes = await tools.call(1, 'routine-1', 'browser_tabs', { action: 'list' })
    expect(listRes).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })

    const newTabRes = await tools.call(2, 'routine-1', 'browser_tabs', { action: 'new' })
    expect(newTabRes).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })
    expect(views.agentTabs('routine-1').tabs).toEqual([])
    expect(views.agentTab('routine-1')).toBeNull()
    expect(opened).toEqual([])

    const navExternalRes = await tools.call(3, 'routine-1', 'browser_navigate', {
      url: 'https://example.com',
    })
    expect(navExternalRes).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })

    const navLocalRes = await tools.call(4, 'routine-1', 'browser_navigate', {
      url: 'http://localhost:3000/',
    })
    expect(navLocalRes).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })

    const snapRes = await tools.call(5, 'routine-1', 'browser_snapshot', {})
    expect(snapRes).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })

    expect(views.agentTabs('routine-1').tabs).toEqual([])
    expect(originRequests).toEqual([])
    expect(tools.control('routine-1')).toEqual(IDLE_CONTROL)
  })

  it('returns unavailable across every browser_* tool when the host window is missing or destroyed', async () => {
    const destroyedWindow = {
      isDestroyed: () => true,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      webContents: { focus: vi.fn() },
    }
    const { views, tools, opened } = makeToolsHarness({
      window: () => destroyedWindow,
      skipShow: true,
    })

    const sampleArgs: Record<(typeof BROWSER_TOOL_NAMES)[number], Record<string, unknown>> = {
      browser_navigate: { url: 'http://localhost:3000/' },
      browser_navigate_back: {},
      browser_reload: {},
      browser_snapshot: {},
      browser_click: { ref: 'e1' },
      browser_type: { ref: 'e1', text: 'hello' },
      browser_press_key: { key: 'Enter' },
      browser_scroll: { direction: 'down' },
      browser_select_option: { ref: 'e1', values: ['a'] },
      browser_take_screenshot: {},
      browser_wait_for: { time: 1 },
      browser_console_messages: {},
      browser_network_requests: {},
      browser_evaluate: { function: '() => 1' },
      browser_ask_user: { step: 'check', reason: 'Verify page' },
      browser_tabs: { action: 'new' },
      browser_resize: { size: 'phone' },
    }

    let callId = 1
    for (const tool of BROWSER_TOOL_NAMES) {
      const answer = await tools.call(callId++, 's-destroyed', tool, sampleArgs[tool])
      expect(answer, `expected unavailable for ${tool}`).toEqual({
        error: {
          code: 'unavailable',
          message: expect.stringMatching(/desktop window/i),
        },
      })
    }

    for (const action of ['list', 'new', 'select', 'close'] as const) {
      const args = action === 'select' ? { action, index: 0 } : { action }
      const answer = await tools.call(callId++, 's-destroyed', 'browser_tabs', args)
      expect(answer, `expected unavailable for browser_tabs(${action})`).toEqual({
        error: {
          code: 'unavailable',
          message: expect.stringMatching(/desktop window/i),
        },
      })
    }

    expect(views.agentTabs('s-destroyed').tabs).toEqual([])
    expect(opened).toEqual([])
    expect(tools.control('s-destroyed')).toEqual(IDLE_CONTROL)
  })

  it('returns unavailable cleanly if the desktop window closes while navigation waits for origin approval', async () => {
    let hostWindow: unknown = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      webContents: { focus: vi.fn() },
    }
    const { views, tools, originRequests } = makeToolsHarness({
      window: () => hostWindow,
    })

    const navPromise = tools.call(1, 's1', 'browser_navigate', {
      url: 'https://example.com/page',
    })

    // Wait until the origin approval request is queued.
    await vi.waitFor(() => {
      expect(originRequests).toHaveLength(1)
    })

    // Host window closes before the user approves the origin.
    hostWindow = null
    views.answerOrigin('s1', originRequests[0]!.id, 'session')

    const answer = await navPromise
    expect(answer).toEqual({
      error: {
        code: 'unavailable',
        message: expect.stringMatching(/desktop window/i),
      },
    })
  })

  it('guards direct BrowserViews.agentNewTab and BrowserViews.load calls when no desktop window exists', async () => {
    const { views } = makeToolsHarness({
      window: () => null,
      skipShow: true,
    })

    expect(() => views.agentNewTab('s-direct')).toThrow(/desktop window/i)
    expect(views.agentTabs('s-direct').tabs).toEqual([])

    const loadRes = await views.load('s-direct', 'http://localhost:3000/')
    expect(loadRes).toEqual({
      ok: false,
      code: 'unavailable',
      error: expect.stringMatching(/desktop window/i),
    })
    expect(views.agentTabs('s-direct').tabs).toEqual([])
  })

  it('keeps browser tools working when a live desktop window exists but is hidden or minimized', async () => {
    const hiddenWindow = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => true,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      webContents: { focus: vi.fn() },
    }
    const { tools } = makeToolsHarness({
      window: () => hiddenWindow,
    })

    const tabRes = await tools.call(1, 's1', 'browser_tabs', { action: 'new' })
    expect('result' in tabRes).toBe(true)

    const navRes = await tools.call(2, 's1', 'browser_navigate', {
      url: 'http://localhost:3000/hidden-window',
    })
    expect('result' in navRes).toBe(true)
  })
})

describe('BrowserViews session teardown on archive or end (#3326)', () => {
  it('closes all tabs, emits empty state, and runs ended/removed callbacks for ended sessions only', async () => {
    const states: BrowserState[] = []
    const ended: string[] = []
    const removed: string[] = []
    const removeChildView = vi.fn()
    const fakeWindow = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView },
      webContents: { focus: vi.fn() },
    }
    const views = new BrowserViews({
      window: () => fakeWindow as never,
      send: (state) => states.push(state),
      control: () => IDLE_CONTROL,
      ended: (sessionId) => ended.push(sessionId),
      removed: (sessionId) => removed.push(sessionId),
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: {
        read: () => ({}),
        write: async () => {},
      } as never,
    })

    views.show('s-child')
    views.setBounds('s-child', WIDE_PANE)
    await views.load('s-child', 'http://localhost:3000/a')
    views.newTab('s-child')
    views.navigate('s-child', 'http://localhost:3000/b')

    views.show('s-parent')
    views.setBounds('s-parent', WIDE_PANE)
    await views.load('s-parent', 'http://localhost:3000/parent')

    expect(createdViews).toHaveLength(3)
    const [childViewA, childViewB, parentView] = createdViews
    states.length = 0

    views.endSessions(['s-child', 's-unknown'])

    expect(childViewA!.webContents.isDestroyed()).toBe(true)
    expect(childViewB!.webContents.isDestroyed()).toBe(true)
    expect(parentView!.webContents.isDestroyed()).toBe(false)
    expect(removeChildView).toHaveBeenCalledWith(childViewA)
    expect(removeChildView).toHaveBeenCalledWith(childViewB)
    expect(removeChildView).not.toHaveBeenCalledWith(parentView)
    expect(ended).toEqual(['s-child'])
    expect(removed).toEqual(['s-child'])

    const cleared = states.filter((s) => s.sessionId === 's-child')
    expect(cleared).toHaveLength(1)
    expect(cleared[0]).toMatchObject({
      sessionId: 's-child',
      tabs: [],
      selected: null,
      agentTab: null,
      page: false,
      annotating: false,
    })
  })

  it('closes tabs and cancels active annotation without emitting stale non-empty state when setSessions drops an ended session', async () => {
    const states: BrowserState[] = []
    const ended: string[] = []
    const removed: string[] = []
    const fakeWindow = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      webContents: { focus: vi.fn() },
    }
    const views = new BrowserViews({
      window: () => fakeWindow as never,
      send: (state) => states.push(state),
      control: () => IDLE_CONTROL,
      ended: (sessionId) => ended.push(sessionId),
      removed: (sessionId) => removed.push(sessionId),
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: {
        read: () => ({}),
        write: async () => {},
      } as never,
    })

    views.show('s-live')
    views.setBounds('s-live', WIDE_PANE)
    await views.load('s-live', 'http://localhost:3000/live')

    views.show('s-archived')
    views.setBounds('s-archived', WIDE_PANE)
    await views.load('s-archived', 'http://localhost:3000/archived')
    expect(await views.setAnnotate('s-archived', true)).toBe(true)

    const [liveView, archivedView] = createdViews
    states.length = 0

    views.setSessions(['s-live'])

    expect(archivedView!.webContents.isDestroyed()).toBe(true)
    expect(liveView!.webContents.isDestroyed()).toBe(false)
    expect(ended).toEqual(['s-archived'])
    expect(removed).toEqual(['s-archived'])
    expect(states).toEqual([])
    expect(views.owns(archivedView!.webContents as never)).toBe(false)
    expect(views.owns(liveView!.webContents as never)).toBe(true)
  })
})

describe('BrowserViews hidden host window fallback & handoff', () => {
  function makeFakeWindow() {
    let destroyed = false
    const children = new Set<unknown>()
    const emitter = new EventEmitter()
    return {
      children,
      isDestroyed: () => destroyed,
      isVisible: () => false,
      isMinimized: () => false,
      destroy: vi.fn(() => {
        if (destroyed) return
        destroyed = true
        emitter.emit('closed')
      }),
      once: (event: string, listener: () => void) => emitter.once(event, listener),
      contentView: {
        addChildView: vi.fn((view: unknown) => {
          children.add(view)
        }),
        removeChildView: vi.fn((view: unknown) => {
          children.delete(view)
        }),
      },
      webContents: { focus: vi.fn() },
    }
  }

  it('lazily creates a hidden host window when no visible desktop window exists and migrates views on attachWindow', async () => {
    let visibleWin: ReturnType<typeof makeFakeWindow> | null = null
    let hiddenWin: ReturnType<typeof makeFakeWindow> | null = null
    const ensureWindow = vi.fn(() => {
      hiddenWin = makeFakeWindow()
      return hiddenWin as never
    })
    const views = new BrowserViews({
      window: () => visibleWin as never,
      ensureWindow,
      send: () => {},
      control: () => IDLE_CONTROL,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
    })

    // 无可见窗口时 hasWindow() 仍为 true，且不会提前创建隐藏窗口
    expect(views.hasWindow()).toBe(true)
    expect(ensureWindow).not.toHaveBeenCalled()

    // 远程或后台回合触发 load 时按需创建隐藏宿主窗口并成功加载页面
    const result = await views.load('s-bg', 'http://localhost:3000/bg')
    expect(result).toMatchObject({ ok: true })
    expect(ensureWindow).toHaveBeenCalledTimes(1)
    expect(createdViews).toHaveLength(1)
    expect(hiddenWin!.children.has(createdViews[0])).toBe(true)

    // 用户随后打开真实可见主窗口，attachWindow 无损迁入已有 WebContentsView 并销毁隐藏宿主窗口
    visibleWin = makeFakeWindow()
    views.attachWindow(visibleWin as never)
    expect(hiddenWin!.contentView.removeChildView).toHaveBeenCalledWith(createdViews[0])
    expect(visibleWin.contentView.addChildView).toHaveBeenCalledWith(createdViews[0])
    expect(hiddenWin!.destroy).toHaveBeenCalledTimes(1)
    expect(createdViews[0]!.webContents.isDestroyed()).toBe(false)
  })

  it('parks driving views into a hidden host window when the last visible window closes and cleans up on closeAll', async () => {
    let visibleWin: ReturnType<typeof makeFakeWindow> | null = makeFakeWindow()
    let hiddenWin: ReturnType<typeof makeFakeWindow> | null = null
    const views = new BrowserViews({
      window: () => visibleWin as never,
      ensureWindow: () => {
        hiddenWin = makeFakeWindow()
        return hiddenWin as never
      },
      send: () => {},
      control: () => IDLE_CONTROL,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
    })

    await views.load('s-driving', 'http://localhost:3000/active')
    views.setDriving('s-driving', true)
    await views.load('s-idle', 'http://localhost:3000/idle')

    const [drivingView, idleView] = createdViews
    const closingWindow = visibleWin
    // 关闭最后一个主窗口前停靠正在被 Agent 驱动的浏览器视图
    views.parkDrivingViews(closingWindow as never)
    expect(hiddenWin).not.toBeNull()
    expect(hiddenWin!.children.has(drivingView)).toBe(true)
    expect(hiddenWin!.children.has(idleView)).toBe(false)

    // 主窗口销毁后 detachWindow 清理非驱动普通会话，保留隐藏宿主中的活跃会话
    visibleWin = null
    views.detachWindow(closingWindow as never)
    expect(drivingView!.webContents.isDestroyed()).toBe(false)
    expect(idleView!.webContents.isDestroyed()).toBe(true)

    // 应用退出时 closeAll 销毁全部视图与隐藏宿主窗口
    views.closeAll()
    expect(drivingView!.webContents.isDestroyed()).toBe(true)
    expect(hiddenWin!.destroy).toHaveBeenCalledTimes(1)
  })

  it('returns BROWSER_NO_WINDOW when canEnsureWindow denies hidden host creation (e.g. quitting)', async () => {
    const ensureWindow = vi.fn()
    const views = new BrowserViews({
      window: () => null,
      ensureWindow,
      canEnsureWindow: () => false,
      send: () => {},
      control: () => IDLE_CONTROL,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
    })

    expect(views.hasWindow()).toBe(false)
    const result = await views.load('s-quitting', 'http://localhost:3000/')
    expect(result).toMatchObject({ ok: false, code: 'unavailable' })
    expect(ensureWindow).not.toHaveBeenCalled()
  })
})

describe('BrowserViews focus preservation on reload, hidden views, and thaw (#3610)', () => {
  class FakeHostContents extends EventEmitter {
    focused = true
    destroyed = false
    focus = vi.fn(() => {
      this.focused = true
      for (const view of createdViews) view.webContents.setFocused(false)
      this.emit('focus')
    })

    isDestroyed(): boolean {
      return this.destroyed
    }

    isFocused(): boolean {
      return this.focused
    }
  }

  class FakeHostWin extends EventEmitter {
    focused = true
    destroyed = false
    readonly webContents = new FakeHostContents()
    readonly childOps: string[] = []
    readonly contentView = {
      addChildView: vi.fn((view: FakeWebContentsView) => {
        this.childOps.push(`addChildView:visible=${view.visible}`)
      }),
      removeChildView: vi.fn(() => {
        this.childOps.push('removeChildView')
      }),
    }

    isDestroyed(): boolean {
      return this.destroyed
    }

    isFocused(): boolean {
      return this.focused
    }
  }

  function makeFocusHarness() {
    const win = new FakeHostWin()
    let control: SurfaceControl = IDLE_CONTROL
    let injectingTab: string | null = null
    const views = new BrowserViews({
      window: () => win as never,
      send: () => {},
      control: () => control,
      isInjecting: (tabId) => tabId === injectingTab,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
    })
    return {
      win,
      views,
      setControl: (next: SurfaceControl) => {
        control = next
        views.controlChanged('s1')
      },
      setInjecting: (tabId: string | null) => {
        injectingTab = tabId
      },
    }
  }

  const flushTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  it('disables focusOnNavigation for tabs and popups and hides hidden views before attaching', () => {
    const { win, views } = makeFocusHarness()
    // Open a tab while the session browser panel is closed (hidden view).
    views.navigate('s-hidden', 'http://localhost:5173/')
    const view = createdViews[0]!
    expect(view.options?.webPreferences).toMatchObject({
      focusOnNavigation: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    })
    // Hidden view is marked invisible before addChildView so it never attaches as visible.
    expect(win.childOps[0]).toBe('addChildView:visible=false')

    const popup = view.webContents.windowOpenHandler?.({
      url: 'http://localhost:5173/popup',
      disposition: 'new-window',
    })
    expect(popup).toMatchObject({
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        webPreferences: expect.objectContaining({ focusOnNavigation: false }),
      },
    })
  })

  it('classifies pointer and touch activation inputs separately from hover, wheel, and keys', () => {
    expect(isUserActivationInput('mouseDown')).toBe(true)
    expect(isUserActivationInput('contextMenu')).toBe(true)
    expect(isUserActivationInput('touchStart')).toBe(true)
    expect(isUserActivationInput('pointerDown')).toBe(true)
    expect(isUserActivationInput('gestureTapDown')).toBe(true)
    expect(isUserActivationInput('gestureTap')).toBe(true)
    expect(isUserActivationInput('mouseMove')).toBe(false)
    expect(isUserActivationInput('mouseWheel')).toBe(false)
    expect(isUserActivationInput('keyDown')).toBe(false)
  })

  it('restores host renderer focus when a visible tab steals focus on reload without user input', async () => {
    const { win, views } = makeFocusHarness()
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const view = createdViews[0]!
    win.webContents.focus.mockClear()

    // Simulate HMR/live-reload triggering an unsolicited focus on the visible browser view while
    // the user is typing in the main renderer's composer.
    view.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')

    await flushTick()
    expect(win.webContents.focus).toHaveBeenCalledTimes(1)
    expect(win.webContents.isFocused()).toBe(true)
  })

  it('restores host renderer focus when a hidden background session tab steals focus', async () => {
    const { win, views } = makeFocusHarness()
    // Session s1 opened a browser tab earlier and then hid its browser panel (or switched to s2).
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const view = createdViews[0]!
    views.hide('s1')
    win.webContents.focus.mockClear()

    // Background HMR or script in the hidden WebContentsView steals focus while s2 has no browser open.
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')

    await flushTick()
    expect(win.webContents.focus).toHaveBeenCalledTimes(1)
    expect(win.webContents.isFocused()).toBe(true)
  })

  it('never calls host webContents.focus() when the app window itself is inactive', async () => {
    const { win, views } = makeFocusHarness()
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const view = createdViews[0]!
    win.webContents.focus.mockClear()

    // User switched to another OS application.
    win.focused = false
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')

    await flushTick()
    expect(win.webContents.focus).not.toHaveBeenCalled()
  })

  it('allows explicit user mouse click or touch tap on a visible browser tab to keep focus', async () => {
    const { win, views } = makeFocusHarness()
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const view = createdViews[0]!
    win.webContents.focus.mockClear()

    // On macOS/Windows, native mouseDown emits focus synchronously before before-mouse-event.
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')
    view.webContents.emit('before-mouse-event', { preventDefault: vi.fn() }, { type: 'mouseDown' })

    await flushTick()
    expect(win.webContents.focus).not.toHaveBeenCalled()
    expect(view.webContents.isFocused()).toBe(true)

    // After the user clicked into the browser, Alt+Tabbing back to Kettu keeps browser focus.
    view.webContents.emit('focus')
    await flushTick()
    expect(win.webContents.focus).not.toHaveBeenCalled()

    // Once the user clicks back into the composer, subsequent unsolicited browser focus is blocked.
    win.webContents.focus()
    win.webContents.focus.mockClear()

    // Touch tap also grants legitimate browser focus.
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')
    view.webContents.emit('input-event', {}, { type: 'touchStart' })

    await flushTick()
    expect(win.webContents.focus).not.toHaveBeenCalled()
  })

  it('restores host focus when an agent-controlled or CDP-injecting tab receives focus', async () => {
    const { win, views, setControl, setInjecting } = makeFocusHarness()
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    await views.load('s1', 'http://localhost:5173/')
    const view = createdViews[0]!
    const tabId = views.agentTab('s1')!
    setControl({ kind: 'agent', acting: true })
    setInjecting(tabId)
    win.webContents.focus.mockClear()

    // CDP Input.dispatchMouseEvent fires both focus and before-mouse-event while injecting.
    win.webContents.focused = false
    view.webContents.setFocused(true)
    view.webContents.emit('focus')
    view.webContents.emit('before-mouse-event', { preventDefault: vi.fn() }, { type: 'mouseDown' })

    await flushTick()
    expect(win.webContents.focus).toHaveBeenCalledTimes(1)
    expect(win.webContents.isFocused()).toBe(true)
  })

  it('preserves host renderer focus across thaw() reveal and returns focus when hiding a focused tab', async () => {
    const { win, views } = makeFocusHarness()
    views.setBounds('s1', TALL_PANE)
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const view = createdViews[0]!

    await views.freeze('s1')
    win.webContents.focus.mockClear()

    // Simulate Windows Aura stealing focus synchronously when setVisible(true) runs during thaw.
    view.onSetVisible = (visible) => {
      if (visible) {
        win.webContents.focused = false
        view.webContents.setFocused(true)
      }
    }
    await views.thaw('s1')
    expect(win.webContents.focus).toHaveBeenCalledTimes(1)
    expect(win.webContents.isFocused()).toBe(true)

    // If the user explicitly focused the browser tab and then closed the panel, focus returns to
    // the host window instead of being stranded at null.
    view.onSetVisible = null
    win.webContents.focused = false
    view.webContents.setFocused(true)
    win.webContents.focus.mockClear()
    views.hide('s1')
    expect(win.webContents.focus).toHaveBeenCalledTimes(1)
    expect(win.webContents.isFocused()).toBe(true)
  })
})

describe('built-in browser find and DevTools (#3601)', () => {
  beforeEach(() => {
    createdViews.length = 0
    vi.mocked(sendEvent).mockClear()
  })

  function makeDetachedWindow(title: string) {
    const emitter = new EventEmitter()
    let destroyed = false
    const children: unknown[] = []
    const win = Object.assign(emitter, {
      title,
      children,
      shown: false,
      focused: false,
      bounds: { width: 960, height: 680 },
      isDestroyed: () => destroyed,
      getContentBounds: () => ({ ...win.bounds }),
      setTitle(next: string) {
        win.title = next
      },
      show() {
        win.shown = true
      },
      focus() {
        win.focused = true
      },
      close() {
        if (destroyed) return
        destroyed = true
        win.emit('closed')
      },
      contentView: {
        addChildView: vi.fn((view: unknown) => {
          children.push(view)
        }),
        removeChildView: vi.fn((view: unknown) => {
          const i = children.indexOf(view)
          if (i >= 0) children.splice(i, 1)
        }),
      },
    })
    return win
  }

  function makeHarness() {
    const states: BrowserState[] = []
    const findResults: BrowserFindResult[] = []
    const consoleEvents: BrowserConsoleErrorsEvent[] = []
    const overlayRequests: Array<{ sessionId: string; type: string }> = []
    const popups: Array<ReturnType<typeof makeDetachedWindow>> = []
    const hostChildren: unknown[] = []
    const hostWin = {
      isDestroyed: () => false,
      isFocused: () => true,
      contentView: {
        addChildView: vi.fn((view: unknown) => {
          hostChildren.push(view)
        }),
        removeChildView: vi.fn((view: unknown) => {
          const i = hostChildren.indexOf(view)
          if (i >= 0) hostChildren.splice(i, 1)
        }),
      },
      webContents: {
        focus: vi.fn(),
        isFocused: () => true,
      },
    }
    const views = new BrowserViews({
      window: () => hostWin as never,
      send: (state) => states.push(state),
      control: () => IDLE_CONTROL,
      settings: () => ({ appearance: { zoom: 1 } }) as never,
      themes: () => ({}) as never,
      origins: { read: () => ({}), write: async () => {} } as never,
      findResult: (result) => findResults.push(result),
      consoleErrors: (event) => consoleEvents.push(event),
      overlayRequest: (sessionId, request) => {
        overlayRequests.push({ sessionId, type: request.type })
      },
      createDevToolsWindow: (title) => {
        const popup = makeDetachedWindow(title)
        popups.push(popup)
        return popup as never
      },
    })
    return {
      views,
      hostWin,
      hostChildren,
      states,
      findResults,
      consoleEvents,
      overlayRequests,
      popups,
    }
  }

  it('recognizes Mod+F and platform DevTools shortcuts in pageKey', () => {
    const base = {
      type: 'keyDown' as const,
      key: '',
      code: '',
      isAutoRepeat: false,
      isComposing: false,
      shift: false,
      control: false,
      alt: false,
      meta: false,
      location: 0,
      modifiers: [],
    }
    expect(pageKey({ ...base, key: 'f', code: 'KeyF', meta: true }, 'darwin')).toBe('find')
    expect(pageKey({ ...base, key: 'f', code: 'KeyF', control: true }, 'linux')).toBe('find')
    expect(
      pageKey({ ...base, key: 'f', code: 'KeyF', meta: true, shift: true }, 'darwin'),
    ).toBeNull()
    expect(pageKey({ ...base, key: 'i', code: 'KeyI', meta: true, alt: true }, 'darwin')).toBe(
      'devtools',
    )
    expect(pageKey({ ...base, key: 'I', code: 'KeyI', control: true, shift: true }, 'linux')).toBe(
      'devtools',
    )
    expect(
      pageKey({ ...base, key: 'I', code: 'KeyI', control: true, shift: true }, 'darwin'),
    ).toBeNull()
  })

  it('handles findInPage, forwards found-in-page updates, clears on Escape/navigation/tab switch, and forwards Mod+F', () => {
    const { views, hostWin, findResults } = makeHarness()
    views.setBounds('s1', { x: 0, y: 0, width: 800, height: 600, radius: 0 })
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/')
    const pageView = createdViews[0]!

    const reqId = views.findInPage('s1', 'hello', {
      forward: true,
      findNext: false,
      matchCase: true,
    })
    expect(reqId).toBe(1)
    expect(pageView.webContents.findCalls).toEqual([
      { text: 'hello', options: { forward: true, findNext: false, matchCase: true } },
    ])

    pageView.webContents.emit(
      'found-in-page',
      {},
      {
        requestId: reqId,
        activeMatchOrdinal: 2,
        matches: 5,
        finalUpdate: true,
      },
    )
    expect(findResults.at(-1)).toMatchObject({
      sessionId: 's1',
      requestId: 1,
      activeMatchOrdinal: 2,
      matches: 5,
      finalUpdate: true,
    })

    // Pressing Escape inside the page while find is active clears highlights and notifies close.
    const preventEscape = vi.fn()
    pageView.webContents.emit(
      'before-input-event',
      { preventDefault: preventEscape },
      {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        isAutoRepeat: false,
        shift: false,
        control: false,
        alt: false,
        meta: false,
      },
    )
    expect(preventEscape).toHaveBeenCalledTimes(1)
    expect(pageView.webContents.stopFindCalls).toContain('clearSelection')
    expect(findResults.at(-1)?.closed).toBe(true)

    // Starting another find and switching tabs clears the previous tab's find state.
    views.findInPage('s1', 'world')
    findResults.length = 0
    views.newTab('s1')
    expect(findResults.at(-1)?.closed).toBe(true)

    // Mod+F typed inside the page returns focus to host window and forwards app:shortcut.
    const preventFind = vi.fn()
    pageView.webContents.emit(
      'before-input-event',
      { preventDefault: preventFind },
      {
        type: 'keyDown',
        key: 'f',
        code: 'KeyF',
        isAutoRepeat: false,
        shift: false,
        control: process.platform !== 'darwin',
        alt: false,
        meta: process.platform === 'darwin',
      },
    )
    expect(preventFind).toHaveBeenCalledTimes(1)
    expect(hostWin.webContents.focus).toHaveBeenCalled()
    expect(sendEvent).toHaveBeenCalledWith(
      hostWin.webContents,
      'app:shortcut',
      expect.objectContaining({ key: 'f', browserSession: 's1' }),
    )
  })

  it('opens docked DevTools, hides/shows across freeze/thaw, reparents to detached window, and cleans up on close', async () => {
    const { views, hostWin, states, popups } = makeHarness()
    views.setBounds('s1', { x: 0, y: 40, width: 800, height: 360, radius: 0 })
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/app')
    const pageView = createdViews[0]!

    expect(views.setDevTools('s1', 'docked')).toBe('docked')
    expect(createdViews).toHaveLength(2)
    const dtView = createdViews[1]!
    expect(pageView.webContents.devtoolsWebContents).toBe(dtView.webContents)
    expect(pageView.webContents.openDevToolsCalls).toEqual([{ mode: 'detach', activate: false }])
    expect(states.at(-1)?.devtoolsMode).toBe('docked')
    expect(views.owns(dtView.webContents as never)).toBe(true)
    // Stays hidden until the renderer reports docked slot bounds.
    expect(dtView.visible).toBe(false)

    views.setDevToolsBounds('s1', { x: 0, y: 400, width: 800, height: 240, radius: 10 })
    expect(dtView.visible).toBe(true)
    expect(dtView.bounds).toEqual({ x: 0, y: 400, width: 800, height: 240 })
    expect(dtView.radius).toBe(10)

    // Freeze hides both page and docked DevTools; thaw restores both.
    await views.freeze('s1')
    expect(dtView.visible).toBe(false)
    await views.thaw('s1')
    expect(dtView.visible).toBe(true)

    // Popping out reuses the same DevTools view without re-calling openDevTools.
    expect(views.setDevTools('s1', 'detached')).toBe('detached')
    expect(popups).toHaveLength(1)
    const popup = popups[0]!
    expect(popup.shown).toBe(true)
    expect(popup.children).toContain(dtView)
    expect(hostWin.contentView.removeChildView).toHaveBeenCalledWith(dtView)
    expect(pageView.webContents.openDevToolsCalls).toHaveLength(1)
    expect(views.owns(dtView.webContents as never)).toBe(false)
    expect(states.at(-1)?.devtoolsMode).toBe('detached')

    // Title updates sync to the detached DevTools window.
    pageView.webContents.emit('page-title-updated', {}, 'Dashboard')
    expect(popup.title).toBe('DevTools - Dashboard')

    // Docking back reparents the view to the host window and closes the popup.
    expect(views.setDevTools('s1', 'docked')).toBe('docked')
    expect(popup.isDestroyed()).toBe(true)
    expect(states.at(-1)?.devtoolsMode).toBe('docked')

    // toggleFocusedDevTools closes DevTools when the docked DevTools view holds focus.
    expect(views.toggleFocusedDevTools(dtView.webContents as never)).toBe(true)
    expect(states.at(-1)?.devtoolsMode).toBe('closed')
    expect(pageView.webContents.closeDevToolsCount).toBe(1)
    expect(dtView.webContents.isDestroyed()).toBe(true)

    // Reopening and receiving Chromium's devtools-closed event tears down cleanly.
    expect(views.setDevTools('s1', 'docked')).toBe('docked')
    const secondDtView = createdViews[2]!
    pageView.webContents.emit('devtools-closed')
    expect(states.at(-1)?.devtoolsMode).toBe('closed')
    expect(secondDtView.webContents.isDestroyed()).toBe(true)
  })

  it('captures CDP console errors per tab, exposes/clears them, and resets on navigation', async () => {
    vi.useFakeTimers()
    try {
      const { views, states, consoleEvents } = makeHarness()
      views.setBounds('s1', { x: 0, y: 0, width: 800, height: 600, radius: 0 })
      views.show('s1')
      views.navigate('s1', 'http://localhost:5173/')
      const pageView = createdViews[0]!

      pageView.webContents.debugger.emit('message', {}, 'Runtime.exceptionThrown', {
        exceptionDetails: {
          text: 'Uncaught',
          url: 'http://localhost:5173/app.js',
          lineNumber: 9,
          columnNumber: 3,
          exception: { description: 'ReferenceError: foo is not defined' },
        },
      })
      expect(states.at(-1)?.consoleErrorCount).toBe(1)
      expect(views.consoleErrors('s1')).toHaveLength(1)
      expect(views.consoleErrors('s1')[0]).toMatchObject({
        text: 'ReferenceError: foo is not defined',
        line: 10,
        column: 4,
      })

      vi.advanceTimersByTime(120)
      expect(consoleEvents.at(-1)?.errors).toHaveLength(1)

      views.clearConsoleErrors('s1')
      expect(views.consoleErrors('s1')).toEqual([])
      expect(states.at(-1)?.consoleErrorCount).toBe(0)

      // Navigation resets errors automatically.
      pageView.webContents.debugger.emit('message', {}, 'Log.entryAdded', {
        entry: { level: 'error', text: 'Failed to load resource: 500' },
      })
      expect(views.consoleErrors('s1')).toHaveLength(1)
      pageView.webContents.emit('did-navigate', {}, 'http://localhost:5173/next', 200)
      expect(views.consoleErrors('s1')).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces watch-only mode for Bot work sessions while keeping find, DevTools, and tab inspection (#3901)', () => {
    const { views, overlayRequests } = makeHarness()
    views.setBounds('bot-work-1', { x: 0, y: 0, width: 800, height: 600, radius: 0 })
    // Seed an agent-opened page before showing watch-only.
    views.show('bot-work-1', { id: 'claude-code', name: 'Claude Code', dot: 'amber' }, false)
    views.navigate('bot-work-1', 'http://localhost:5173/app')
    const pageView = createdViews[0]!
    expect(pageView.webContents.loadUrls).toEqual(['http://localhost:5173/app'])

    // Switch to watch-only mode (Bot work session).
    views.show('bot-work-1', { id: 'claude-code', name: 'Claude Code', dot: 'amber' }, true)
    expect(views.isReadOnly('bot-work-1')).toBe(true)
    expect(views.paneControl('bot-work-1')).toBe(false)

    // Takeover/handback control requests are blocked in watch-only mode.
    views.controlRequest('bot-work-1', { type: 'take-over' })
    views.controlRequest('bot-work-1', { type: 'hand-back' })
    expect(overlayRequests).toEqual([])

    // Read-only inspection (findInPage, DevTools) remains available.
    expect(views.findInPage('bot-work-1', 'hello')).toBeGreaterThan(0)
    expect(views.setDevTools('bot-work-1', 'docked')).toBe('docked')
  })
})

describe('BrowserViews steady/uncover 零重复 Readback 生命周期', () => {
  function makeDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  it('uncover 等待 tab.sizing 与两帧 rAF 后撤除遮罩，且全程不触发任何额外 capturePage', async () => {
    vi.useFakeTimers()
    try {
      overlayCovers = true
      const { views } = makeHarness()
      views.setBounds('s1', TALL_PANE)
      views.show('s1')
      // 设定固定手机视口以启用仿真（tab.told 非空），触发 coverPage/uncover 路径。
      views.setPageSize('s1', 'phone')
      const navPromise = views.load('s1', 'http://localhost:3000/steady-ok')
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      const view = createdViews[0]!
      const tabId = views.agentTab('s1')!
      let captureCalls = 0
      view.webContents.captureHandler = async () => {
        captureCalls += 1
        return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,COVER' }
      }

      // 拦截 cleanup('ok') 恢复视口时发出的 Emulation.setDeviceMetricsOverride，验证 uncover 会先等待 tab.sizing。
      const sizingGate = makeDeferred<undefined>()
      let overrideCalls = 0
      view.webContents.debugger.commandHandler = (method) => {
        if (method === 'Emulation.setDeviceMetricsOverride') {
          overrideCalls += 1
          return sizingGate.promise
        }
        return undefined
      }

      const rafGate = makeDeferred<boolean>()
      let rafScripts = 0
      view.webContents.executeHandler = (script) => {
        if (script.includes('requestAnimationFrame')) {
          rafScripts += 1
          return rafGate.promise
        }
        return Promise.resolve(true)
      }

      const result = await views.steady(tabId, async () => 'shot-ok')
      expect(result).toBe('shot-ok')
      expect(overlayShowStillCalls).toHaveLength(1)
      expect(captureCalls).toBe(1)
      expect(overrideCalls).toBe(1)
      // tab.sizing 尚未完成前，不会触发 rAF，更不会提前撤除遮罩。
      expect(rafScripts).toBe(0)
      expect(overlayDropStillCalls).toHaveLength(0)

      sizingGate.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(rafScripts).toBe(1)
      expect(overlayDropStillCalls).toHaveLength(0)

      rafGate.resolve(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(overlayDropStillCalls).toHaveLength(1)
      // 整个 uncover 过程 0 次额外 GPU Readback（capturePage 总计仅 coverPage 调用过 1 次）。
      expect(captureCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rAF 挂起时在 COVER_UNCOVER_TIMEOUT_MS 超时后兜底撤除遮罩，且并发 steady 正确维护引用计数', async () => {
    vi.useFakeTimers()
    try {
      overlayCovers = true
      const { views } = makeHarness()
      views.setBounds('s1', TALL_PANE)
      views.show('s1')
      views.setPageSize('s1', 'phone')
      const navPromise = views.load('s1', 'http://localhost:3000/steady-timeout')
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      const view = createdViews[0]!
      const tabId = views.agentTab('s1')!
      let captureCalls = 0
      view.webContents.captureHandler = async () => {
        captureCalls += 1
        return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,COVER' }
      }
      // 模拟 rAF 永不回调。
      view.webContents.executeHandler = () => new Promise(() => {})

      const firstCapture = makeDeferred<string>()
      const secondCapture = makeDeferred<string>()
      const p1 = views.steady(tabId, () => firstCapture.promise)
      // 等待首个 steady 完成 coverPage 建立静态遮罩，随后并发启动第二个 steady 复用同一遮罩。
      await vi.advanceTimersByTimeAsync(0)
      const p2 = views.steady(tabId, () => secondCapture.promise)
      await vi.advanceTimersByTimeAsync(0)

      expect(overlayShowStillCalls).toHaveLength(1)
      expect(captureCalls).toBe(1)

      // 首个截图结束时仍有并发截图运行，不应撤除遮罩。
      firstCapture.resolve('a')
      expect(await p1).toBe('a')
      await vi.advanceTimersByTimeAsync(COVER_UNCOVER_TIMEOUT_MS + 50)
      expect(overlayDropStillCalls).toHaveLength(0)

      // 第二个截图结束后进入 uncover，并在超时阈值内兜底撤除遮罩。
      secondCapture.resolve('b')
      expect(await p2).toBe('b')
      await vi.advanceTimersByTimeAsync(COVER_UNCOVER_TIMEOUT_MS - 10)
      expect(overlayDropStillCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(20)
      expect(overlayDropStillCalls).toHaveLength(1)
      expect(captureCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('主窗口进入与退出 HTML 全屏时暂隐并无损恢复页面视图与内嵌 DevTools', () => {
    const { views, fakeWindow } = makeHarness()
    views.setBounds('s1', { x: 0, y: 40, width: 800, height: 360, radius: 0 })
    views.show('s1')
    views.navigate('s1', 'http://localhost:5173/app')
    const pageView = createdViews[0]!

    expect(views.setDevTools('s1', 'docked')).toBe('docked')
    const dtView = createdViews[1]!
    views.setDevToolsBounds('s1', { x: 0, y: 400, width: 800, height: 240, radius: 10 })
    expect(pageView.visible).toBe(true)
    expect(dtView.visible).toBe(true)

    // 进入 HTML 全屏后暂隐页面与内嵌 DevTools，退出全屏后按原状态恢复。
    views.setHtmlFullscreen(fakeWindow as never, true)
    expect(pageView.visible).toBe(false)
    expect(dtView.visible).toBe(false)

    views.setHtmlFullscreen(fakeWindow as never, false)
    expect(pageView.visible).toBe(true)
    expect(dtView.visible).toBe(true)
  })

  it('browser_ask_user 在 30 s 安全预算内干净返回分段提示，并保持重试幂等与间隙确认', async () => {
    vi.useFakeTimers()
    try {
      const { views, tools } = makeToolsHarness()
      const navPromise = tools.call(1, 's1', 'browser_navigate', {
        url: 'http://localhost:3000/sign-in',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      await navPromise

      // 首次发起交互登录提示，推进 CONTROL_WAIT_MS（< 30 s）后应干净返回 user_has_control。
      const firstAsk = tools.call(2, 's1', 'browser_ask_user', {
        step: 'sign_in',
        reason: 'Please sign in to continue.',
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS - 1)
      const stateDuringFirst = tools.control('s1')
      expect(stateDuringFirst.kind).toBe('asks')
      const askId = stateDuringFirst.kind === 'asks' ? stateDuringFirst.ask.id : -1

      await vi.advanceTimersByTimeAsync(1)
      const firstResult = await firstAsk
      expect(firstResult).toEqual({
        error: {
          code: 'user_has_control',
          message:
            'The user is still doing the step you asked for in the browser; call browser_ask_user again to keep waiting.',
        },
      })
      // 分段超时后仍维持原交互步骤，不丢失或重置卡片。
      expect(tools.control('s1')).toMatchObject({ kind: 'asks', ask: { id: askId } })

      // 再次调用 browser_ask_user 复用同一个 ask.id，不会重复创建新步骤。
      const secondAsk = tools.call(3, 's1', 'browser_ask_user', {
        step: 'sign_in',
        reason: 'Please sign in to continue.',
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
      expect(tools.control('s1')).toMatchObject({ kind: 'asks', ask: { id: askId } })
      expect(await secondAsk).toMatchObject({ error: { code: 'user_has_control' } })

      // 用户在两次重试间隙点击 Done，下一次调用立即消费结果并返回页面快照。
      tools.answerAsk('s1', 'done')
      const thirdAsk = tools.call(4, 's1', 'browser_ask_user', {
        step: 'sign_in',
        reason: 'Please sign in to continue.',
      })
      await vi.advanceTimersByTimeAsync(1_000)
      const thirdResult = await thirdAsk
      expect('result' in thirdResult).toBe(true)
      if ('result' in thirdResult) {
        expect(thirdResult.result.value).toMatchObject({
          outcome: 'done',
          url: 'http://localhost:3000/sign-in',
        })
      }
      expect(tools.control('s1').kind).toBe('agent')

      // 前置 readyAgentTab 耗时应计入 CONTROL_WAIT_MS 总预算，避免叠加突破 30 s。
      const originalReady = views.readyAgentTab.bind(views)
      vi.spyOn(views, 'readyAgentTab').mockImplementationOnce(async (sessionId) => {
        await new Promise((resolve) => setTimeout(resolve, 4_000))
        return originalReady(sessionId)
      })
      const delayedAsk = tools.call(5, 's1', 'browser_ask_user', {
        step: 'code',
        reason: 'Enter verification code.',
      })
      let delayedSettled = false
      void delayedAsk.then(() => {
        delayedSettled = true
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS - 1)
      expect(delayedSettled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await delayedAsk).toMatchObject({ error: { code: 'user_has_control' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('内置浏览器遵循 MAX_LIVE_TABS = 4 上限并按隐藏空闲超时自动释放页面，切回时自动重载', async () => {
    expect(MAX_LIVE_TABS).toBe(4)
    expect(
      idleTabsToRelease(
        [
          { id: 't1', live: true, lastShown: 0, keep: false },
          { id: 't2', live: true, lastShown: 500, keep: false },
          { id: 't3', live: true, lastShown: 0, keep: true },
        ],
        1_000,
        1_000,
      ),
    ).toEqual({ release: ['t1'], nextCheckIn: 500 })

    vi.useFakeTimers()
    try {
      const idleMs = 60_000
      const { views, latestState, setControl } = makeHarness({ idleReleaseMs: idleMs })
      views.show('s1')
      views.setBounds('s1', WIDE_PANE)

      // 连续打开 5 个页面，超出 MAX_LIVE_TABS(4) 后最早打开的第 1 页被立即 LRU 释放
      for (let i = 1; i <= 5; i++) {
        views.openLink('s1', `https://example.com/p-${i}`)
        vi.advanceTimersByTime(100)
      }
      const tabsAfterFive = latestState()!.tabs
      expect(tabsAfterFive).toHaveLength(5)
      expect(tabsAfterFive[0]!.released).toBe(true)
      expect(tabsAfterFive.filter((tab) => !tab.released)).toHaveLength(MAX_LIVE_TABS)

      // 当前正在展示的第 5 页停留超过空闲阈值后再切走，刚切走时不应立刻被释放
      vi.advanceTimersByTime(idleMs + 5_000)
      const fifthId = tabsAfterFive[4]!.id
      expect(latestState()!.tabs.find((tab) => tab.id === fifthId)?.released).toBe(false)
      // 其余隐藏的 2/3/4 页因超时应已被自动释放
      expect(latestState()!.tabs[1]!.released).toBe(true)
      expect(latestState()!.tabs[2]!.released).toBe(true)
      expect(latestState()!.tabs[3]!.released).toBe(true)

      // 切到第 2 页：第 2 页自动重载恢复存活，而刚隐藏的第 5 页需从切走时刻重新计时
      const secondId = tabsAfterFive[1]!.id
      views.selectTab('s1', secondId)
      expect(latestState()!.tabs.find((tab) => tab.id === secondId)?.released).toBe(false)
      expect(latestState()!.tabs.find((tab) => tab.id === fifthId)?.released).toBe(false)

      vi.advanceTimersByTime(idleMs - 1_000)
      expect(latestState()!.tabs.find((tab) => tab.id === fifthId)?.released).toBe(false)

      vi.advanceTimersByTime(1_000)
      expect(latestState()!.tabs.find((tab) => tab.id === fifthId)?.released).toBe(true)

      // 隐藏面板时若 Agent 正在驱动页面，不得在控制期间误释放；控制结束后从结束时刻起算超时
      const agentId = views.agentNewTab('s1')!
      views.selectTab('s1', agentId)
      views.navigate('s1', 'https://example.com/agent-live')
      setControl({ kind: 'agent', acting: true })
      views.hide('s1')
      vi.advanceTimersByTime(IDLE_TAB_RELEASE_MS)
      expect(latestState()!.tabs.find((tab) => tab.id === agentId)?.released).toBe(false)

      setControl(IDLE_CONTROL)
      vi.advanceTimersByTime(idleMs - 1_000)
      expect(latestState()!.tabs.find((tab) => tab.id === agentId)?.released).toBe(false)
      vi.advanceTimersByTime(1_000)
      expect(latestState()!.tabs.find((tab) => tab.id === agentId)?.released).toBe(true)

      views.closeAll()
    } finally {
      vi.useRealTimers()
    }
  })
})
