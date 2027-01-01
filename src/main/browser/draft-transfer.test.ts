import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DRAFT_BROWSER_PREFIX,
  isDraftBrowserSession,
  sessionBrowserTabsOf,
  type BrowserConsoleErrorsEvent,
  type BrowserAnnotatedEvent,
  type BrowserState,
  type SessionBrowserTab,
} from '@shared/browser'
import { BrowserTabsReporter } from './tabs-reporter'

class FakeDebugger extends EventEmitter {
  private attached = false
  contextId: number | undefined = 101
  failInstall = false
  readonly commands: { method: string; params?: Record<string, unknown> }[] = []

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
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: this.contextId }
    if (
      method === 'Runtime.evaluate' &&
      this.failInstall &&
      String(params?.expression).includes('attachShadow')
    ) {
      return { exceptionDetails: {} }
    }
    if (method === 'Runtime.evaluate') return { result: { value: true } }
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
  closedCount = 0
  throttling: boolean | null = null
  focused = false
  zoomFactor = 1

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

  getZoomFactor(): number {
    return this.zoomFactor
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
    return false
  }

  isFocused(): boolean {
    return this.focused
  }

  focus(): void {
    this.focused = true
  }

  setBackgroundThrottling(allowed: boolean): void {
    this.throttling = allowed
  }

  setWindowOpenHandler(): void {}

  setVisualZoomLevelLimits = vi.fn().mockResolvedValue(undefined)

  stopFindInPage = vi.fn()
  closeDevTools = vi.fn()

  close(): void {
    this.closedCount += 1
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

  getBounds(): typeof this.bounds {
    return this.bounds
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

  isDestroyed(): boolean {
    return this.destroyed
  }

  isFocused(): boolean {
    return true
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
      getUserAgent: () => 'Mozilla/5.0 Electron/35.0.0 Chrome/135.0.0.0',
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
const { CAPTURE_TIMEOUT_MS } = await import('./annotation-capture')
const { BrowserViews } = await import('./views')

describe('draft browser context lifecycle & atomic transfer (#4907)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    createdViews.length = 0
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-draft-browser-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const origins = await BrowserOriginStore.load(dir)
    const hostWindow = new FakeBrowserWindow()
    const states: BrowserState[] = []
    const annotated: BrowserAnnotatedEvent[] = []
    const consoleEvents: BrowserConsoleErrorsEvent[] = []
    const removed: string[] = []
    const reportedLocal = new Map<string, SessionBrowserTab[]>()

    const reporter = new BrowserTabsReporter({
      hostOf: () => null,
      reportLocal: (sessionId, tabs) => {
        if (tabs.length === 0) reportedLocal.delete(sessionId)
        else reportedLocal.set(sessionId, tabs)
      },
      syncLocal: () => {},
      reportRemote: () => false,
      debounceMs: 0,
    })

    const views = new BrowserViews({
      window: () => hostWindow as unknown as BrowserWindow,
      origins,
      send: (state) => {
        states.push(state)
        if (!isDraftBrowserSession(state.sessionId)) {
          reporter.update(state.sessionId, sessionBrowserTabsOf(state))
        }
      },
      annotated: (event) => annotated.push(event),
      consoleErrors: (event) => consoleEvents.push(event),
      removed: (sessionId) => {
        removed.push(sessionId)
        reporter.clear(sessionId)
      },
      ended: (sessionId) => {
        reporter.clear(sessionId)
      },
    })
    cleanups.push(() => {
      reporter.dispose()
      views.closeAll()
    })
    return { views, hostWindow, states, annotated, consoleEvents, removed, reportedLocal }
  }

  it('transfers a live draft browser context onto the created session without reloading or hiding', async () => {
    const { views, hostWindow, states, annotated, consoleEvents, reportedLocal } = await setup()
    const draftKey = `${DRAFT_BROWSER_PREFIX}/Users/dev/demo-project`
    const bounds = { x: 400, y: 40, width: 640, height: 720, radius: 12 }

    // 1. Open and browse two tabs under the draft key before any session exists.
    views.show(draftKey, null, false)
    views.setBounds(draftKey, bounds)
    const tab1 = views.newTab(draftKey)
    expect(tab1).toBeTruthy()
    views.navigate(draftKey, 'https://docs.example.com/guide')
    const tab2 = views.newTab(draftKey)
    expect(tab2).toBeTruthy()
    views.navigate(draftKey, 'https://preview.example.com/app')

    expect(createdViews).toHaveLength(2)
    const view1 = createdViews[0]!
    const view2 = createdViews[1]!
    view2.webContents.title = 'Preview App'
    view2.webContents.emit('page-title-updated', {}, 'Preview App')
    view2.webContents.emit('did-stop-loading')

    // Draft tabs must never be reported to the agent host before a real session exists.
    expect(reportedLocal.size).toBe(0)
    expect(view2.visible).toBe(true)
    expect(hostWindow.childViews.has(view2)).toBe(true)

    // Allow an origin on the draft session to verify origin transfer as well.
    const askPromise = views.origins.ask(draftKey, 'https://api.example.com')
    const req = views.origins.requestOf(draftKey)
    expect(req?.origin).toBe('https://api.example.com')
    views.answerOrigin(draftKey, req!.id, 'session')
    expect(await askPromise).toBe('session')

    // Snapshot call counts right before atomic transfer.
    const loadsBefore1 = view1.webContents.loadedUrls.length
    const loadsBefore2 = view2.webContents.loadedUrls.length
    const visBefore2 = view2.visibilityChanges.length
    states.length = 0
    consoleEvents.length = 0

    // 2. First message creates real session `sess-1`: atomically transfer the draft browser.
    const moved = views.transferSession(draftKey, 'sess-1', '/Users/dev/demo-project')
    expect(moved).toBe(true)

    // Zero reloads, zero hide/destroy cycles, exact same WebContentsViews stay mounted & visible.
    expect(createdViews).toHaveLength(2)
    expect(view1.webContents.loadedUrls).toHaveLength(loadsBefore1)
    expect(view2.webContents.loadedUrls).toHaveLength(loadsBefore2)
    expect(view2.visibilityChanges.slice(visBefore2)).toEqual([])
    expect(view2.visible).toBe(true)
    expect(view1.webContents.destroyed).toBe(false)
    expect(view2.webContents.destroyed).toBe(false)
    expect(hostWindow.childViews.has(view2)).toBe(true)

    // State immediately emitted under `sess-1` with identical tab IDs and selection, and reported to agent host.
    const transferredState = states.at(-1)
    expect(transferredState?.sessionId).toBe('sess-1')
    expect(transferredState?.tabs.map((t) => t.id)).toEqual([tab1, tab2])
    expect(transferredState?.selected).toBe(tab2)
    expect(transferredState?.url).toBe('https://preview.example.com/app')
    expect(transferredState?.page).toBe(true)
    expect(consoleEvents.at(-1)?.sessionId).toBe('sess-1')
    expect(reportedLocal.get('sess-1')?.map((t) => t.id)).toEqual([tab1, tab2])
    expect(reportedLocal.has(draftKey)).toBe(false)

    // Origin allowances transferred cleanly to `sess-1`.
    expect(views.origins.needsAsking('sess-1', 'https://api.example.com/v1')).toBe(false)

    // 3. Stale cleanup calls emitted by the unmounting draft BrowserPane effect are safe no-ops
    // and never hide the transferred live view.
    views.hide(draftKey)
    await views.thaw(draftKey)
    views.stopFindInPage(draftKey)
    views.setDevToolsBounds(draftKey, null)
    expect(view2.visible).toBe(true)
    expect(view2.visibilityChanges.slice(visBefore2)).toEqual([])

    // 4. Subsequent events from the transferred tab (e.g. title update, element annotation) carry `sess-1`.
    states.length = 0
    view2.webContents.emit('page-title-updated', {}, 'Preview App Updated')
    expect(states.at(-1)?.sessionId).toBe('sess-1')
    expect(states.at(-1)?.title).toBe('Preview App Updated')

    const annotateOn = await views.setAnnotate('sess-1', true)
    expect(annotateOn).toBe(true)
    const addBinding = view2.webContents.debugger.commands.find(
      (c) => c.method === 'Runtime.addBinding',
    )
    expect(addBinding).toBeDefined()
    const evalInstall = view2.webContents.debugger.commands.find(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        typeof c.params?.expression === 'string' &&
        c.params.expression.includes('__kettuAnnotate'),
    )
    const token = /const TOKEN = "([0-9a-f-]+)"/i.exec(String(evalInstall?.params?.expression))?.[1]
    expect(token).toBeDefined()
    view2.webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: '__kettuAnnotateReport',
      executionContextId: 101,
      payload: JSON.stringify({
        token,
        type: 'pick',
        element: {
          selector: '#cta-btn',
          tag: 'button',
          domId: 'cta-btn',
          role: 'button',
          accessibleName: 'Submit',
          text: 'Submit',
          attributes: {},
          rect: { x: 10, y: 20, width: 100, height: 32 },
          viewport: { width: 640, height: 720 },
        },
      }),
    })
    expect(annotated).toHaveLength(1)
    expect(annotated[0]?.sessionId).toBe('sess-1')
    expect(annotated[0]?.tabId).toBe(tab2)
  })

  it('captures only a valid current region and drops a capture finished after Escape', async () => {
    const { views, annotated, states } = await setup()
    const sessionId = 'region-session'
    const url = 'https://preview.example.com/'
    views.show(sessionId, null, false)
    views.setBounds(sessionId, { x: 100, y: 40, width: 640, height: 480, radius: 0 })
    const tabId = views.newTab(sessionId)
    views.navigate(sessionId, url)
    const { webContents } = createdViews[0]!
    webContents.emit('did-stop-loading')
    expect(await views.setAnnotate(sessionId, 'region')).toBe(true)
    expect(states.at(-1)?.annotatingRegion).toBe(true)
    webContents.zoomFactor = 1.25

    const expression = webContents.debugger.commands.findLast(
      (command) => command.method === 'Runtime.evaluate',
    )?.params?.expression
    const token = /const token = "([0-9a-f-]+)"/i.exec(String(expression))?.[1]
    expect(token).toBeDefined()
    const capturePage = vi.fn()
    Object.assign(webContents, { capturePage })
    const send = (rect: object, executionContextId = 101, pageScale: unknown = 2, request = 1) =>
      webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
        name: '__kettuAnnotateReport',
        executionContextId,
        payload: JSON.stringify({ token, type: 'region', rect, pageScale, request }),
      })
    const rect = { x: 200, y: 120, width: 40, height: 40 }
    send({ ...rect, x: -0.1 })
    send({ ...rect, height: 0 })
    send(rect, 101, 0)
    send(rect, 101, '2')
    send(rect, 102)
    await Promise.resolve()
    expect(capturePage).not.toHaveBeenCalled()

    const image = {
      isEmpty: () => false,
      getScaleFactors: () => [2],
      toPNG: vi.fn(() => Buffer.from([1, 2, 3])),
    }
    capturePage.mockResolvedValueOnce(image)
    send(rect)
    await vi.waitFor(() => expect(annotated).toHaveLength(1))
    expect(capturePage).toHaveBeenCalledWith({ x: 500, y: 300, width: 100, height: 100 })
    expect(image.toPNG).toHaveBeenCalledWith({ scaleFactor: 2 })
    expect(annotated[0]).toEqual({ sessionId, tabId, url, bytes: image.toPNG() })

    let finish!: (value: typeof image) => void
    capturePage.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    send(rect, 101, 2, 2)
    await vi.waitFor(() => expect(capturePage).toHaveBeenCalledTimes(2))
    webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
      name: '__kettuAnnotateReport',
      executionContextId: 101,
      payload: JSON.stringify({ token, type: 'cancel-region', request: 2 }),
    })
    finish(image)
    await new Promise((resolve) => setImmediate(resolve))
    expect(annotated).toHaveLength(1)
    expect(states.at(-1)?.annotatingRegion).toBe(true)

    let finishAfterEscape!: (value: typeof image) => void
    capturePage.mockReturnValueOnce(new Promise((resolve) => (finishAfterEscape = resolve)))
    send(rect)
    await vi.waitFor(() => expect(capturePage).toHaveBeenCalledTimes(3))
    const escape = { preventDefault: vi.fn() }
    webContents.emit('before-input-event', escape, { type: 'keyDown', key: 'Escape' })
    expect(escape.preventDefault).toHaveBeenCalled()
    expect(states.at(-1)?.annotating).toBe(false)
    finishAfterEscape(image)
    await new Promise((resolve) => setImmediate(resolve))
    expect(annotated).toHaveLength(1)
  })

  it('keeps a region overlay usable across draft transfer and capture timeout', async () => {
    const { views, annotated, states } = await setup()
    const draft = `${DRAFT_BROWSER_PREFIX}/region`
    views.show(draft, null, false)
    views.setBounds(draft, { x: 100, y: 40, width: 640, height: 480, radius: 0 })
    views.newTab(draft)
    views.navigate(draft, 'https://preview.example.com/')
    const { webContents } = createdViews[0]!
    webContents.emit('did-stop-loading')
    expect(await views.setAnnotate(draft, 'region')).toBe(true)

    const commands = webContents.debugger.commands
    const expression = commands.findLast((command) => command.method === 'Runtime.evaluate')?.params
      ?.expression
    const token = /const token = "([0-9a-f-]+)"/i.exec(String(expression))?.[1]
    let request = 0
    const send = () =>
      webContents.debugger.emit('message', {}, 'Runtime.bindingCalled', {
        name: '__kettuAnnotateReport',
        executionContextId: 101,
        payload: JSON.stringify({
          token,
          type: 'region',
          rect: { x: 500, y: 300, width: 100, height: 80 },
          pageScale: 1,
          request: ++request,
        }),
      })
    const resumes = () =>
      commands.filter((command) =>
        String(command.params?.expression).startsWith('globalThis.__kettuRegionReady?.('),
      ).length
    const image = {
      isEmpty: () => false,
      getScaleFactors: () => [1],
      toPNG: () => Buffer.from([1]),
    }
    const pending = Promise.withResolvers<typeof image>()
    const capturePage = vi.fn().mockReturnValueOnce(pending.promise)
    Object.assign(webContents, { capturePage })

    send()
    expect(capturePage).toHaveBeenCalledWith({ x: 500, y: 300, width: 100, height: 80 })
    expect(views.transferSession(draft, 'session')).toBe(true)
    pending.resolve(image)
    await vi.waitFor(() => expect(resumes()).toBe(1))
    expect(annotated).toHaveLength(0)

    const beforePushState = Promise.withResolvers<typeof image>()
    capturePage.mockReturnValueOnce(beforePushState.promise)
    send()
    webContents.url += '#new-location'
    beforePushState.resolve(image)
    await vi.waitFor(() => expect(resumes()).toBe(2))
    expect(annotated).toHaveLength(0)

    vi.useFakeTimers()
    try {
      capturePage.mockReturnValueOnce(new Promise(() => {}))
      send()
      await vi.advanceTimersByTimeAsync(CAPTURE_TIMEOUT_MS)
      expect(resumes()).toBe(3)
      expect(states.at(-1)?.annotatingRegion).toBe(true)
      expect(webContents.debugger.isAttached()).toBe(true)
      expect(annotated).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
    capturePage.mockResolvedValueOnce(image)
    send()
    await vi.waitFor(() => expect(annotated[0]?.sessionId).toBe('session'))
  })

  it('cleans up the old world before a mode switch and a failed install in the new world', async () => {
    const { views, states } = await setup()
    const session = 'switch-worlds'
    views.show(session, null, false)
    views.newTab(session)
    views.navigate(session, 'https://preview.example.com/')
    const contents = createdViews[0]!.webContents
    contents.emit('did-stop-loading')
    const cdp = contents.debugger
    cdp.contextId = undefined
    expect(await views.setAnnotate(session, true)).toBe(true)
    const previous = cdp.commands.length

    cdp.contextId = 102
    cdp.failInstall = true
    expect(await views.setAnnotate(session, 'region')).toBe(false)
    const evaluates = cdp.commands
      .slice(previous)
      .filter(({ method }) => method === 'Runtime.evaluate')
    expect(evaluates.map(({ params }) => params?.contextId)).toEqual([undefined, 102, 102])
    expect(evaluates[0]?.params?.expression).toContain('cleanup("')
    expect(evaluates[2]?.params?.expression).toContain('cleanup("')
    expect(states.at(-1)?.annotating).toBe(false)
    expect(states.at(-1)?.annotatingRegion).toBeUndefined()
  })

  it('honors the last pick mode when a region install is still pending', async () => {
    const { views, states } = await setup()
    const session = 'overlapping-modes'
    views.show(session, null, false)
    views.newTab(session)
    views.navigate(session, 'https://preview.example.com/')
    const contents = createdViews[0]!.webContents
    contents.emit('did-stop-loading')
    expect(await views.setAnnotate(session, true)).toBe(true)
    const cdp = contents.debugger
    const start = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const send = cdp.sendCommand.bind(cdp)
    vi.spyOn(cdp, 'sendCommand').mockImplementation(async (method, params) => {
      const reply = await send(method, params)
      if (
        method === 'Runtime.evaluate' &&
        String(params?.expression).includes('setPointerCapture')
      ) {
        start.resolve()
        await finish.promise
      }
      return reply
    })
    const region = views.setAnnotate(session, 'region')
    await start.promise
    expect(await views.setAnnotate(session, true)).toBe(true)
    finish.resolve()
    expect(await region).toBe(false)
    expect(states.at(-1)?.annotating).toBe(true)
    expect(states.at(-1)?.annotatingRegion).toBeUndefined()
    const previous = cdp.commands.length
    contents.emit('unresponsive')
    expect(states.at(-1)?.annotating).toBe(false)
    expect(cdp.commands.slice(previous)).toContainEqual({
      method: 'Runtime.evaluate',
      params: expect.objectContaining({
        contextId: 101,
        expression: expect.stringContaining('cleanup("'),
      }),
    })
  })

  it('returns false when transferring a draft key that has no open browser', async () => {
    const { views } = await setup()
    expect(views.transferSession(`${DRAFT_BROWSER_PREFIX}/unused`, 'sess-1')).toBe(false)
  })

  it('reclaims all draft WebContentsViews and origins when leaving/discarding draft mode', async () => {
    const { views, hostWindow, removed } = await setup()
    const draftKeep = `${DRAFT_BROWSER_PREFIX}/Users/dev/keep`
    const draftDiscard = `${DRAFT_BROWSER_PREFIX}/Users/dev/discard`
    const bounds = { x: 0, y: 0, width: 640, height: 720, radius: 0 }

    views.show(draftKeep, null, false)
    views.setBounds(draftKeep, bounds)
    views.newTab(draftKeep)
    views.navigate(draftKeep, 'https://keep.example.com')

    views.show(draftDiscard, null, false)
    views.setBounds(draftDiscard, bounds)
    views.newTab(draftDiscard)
    views.navigate(draftDiscard, 'https://discard.example.com')

    expect(createdViews).toHaveLength(2)
    const keepView = createdViews[0]!
    const discardView = createdViews[1]!

    // Leaving `draftDiscard` removes it from the active list while `draftKeep` stays live.
    views.setSessions(['sess-existing', draftKeep])

    expect(discardView.webContents.destroyed).toBe(true)
    expect(discardView.webContents.closedCount).toBe(1)
    expect(hostWindow.childViews.has(discardView)).toBe(false)
    expect(removed).toContain(draftDiscard)

    expect(keepView.webContents.destroyed).toBe(false)
    expect(hostWindow.childViews.has(keepView)).toBe(true)
    expect(removed).not.toContain(draftKeep)

    // Leaving the remaining draft cleans up the last view as well.
    views.setSessions(['sess-existing'])
    expect(keepView.webContents.destroyed).toBe(true)
    expect(keepView.webContents.closedCount).toBe(1)
    expect(hostWindow.childViews.has(keepView)).toBe(false)
    expect(removed).toContain(draftKeep)
  })

  it('routes navigateFocusedHistory to a focused built-in browser tab and falls through when unfocused (#5164)', async () => {
    const { views, hostWindow } = await setup()
    const session = 'sess-nav-1'
    const bounds = { x: 0, y: 0, width: 640, height: 720, radius: 0 }

    views.show(session, null, false)
    views.setBounds(session, bounds)
    views.newTab(session)
    views.navigate(session, 'https://example.com/a')

    const tabView = createdViews[0]!
    let backCalls = 0
    let forwardCalls = 0
    const canBack = true
    let canForward = false
    tabView.webContents.navigationHistory.canGoBack = () => canBack
    tabView.webContents.navigationHistory.canGoForward = () => canForward
    tabView.webContents.navigationHistory.goBack = () => {
      backCalls += 1
    }
    tabView.webContents.navigationHistory.goForward = () => {
      forwardCalls += 1
    }

    const win = hostWindow as unknown as BrowserWindow
    const tabContents = tabView.webContents as unknown as Electron.WebContents

    // Main renderer (null or non-tab contents) is NOT handled by BrowserViews.
    expect(views.navigateFocusedHistory(win, null, 'back')).toBe(false)

    // Focused browser tab navigates back.
    expect(views.navigateFocusedHistory(win, tabContents, 'back')).toBe(true)
    expect(backCalls).toBe(1)

    // Focused browser tab with !canGoForward still consumes the gesture so app history does not step.
    expect(views.navigateFocusedHistory(win, tabContents, 'forward')).toBe(true)
    expect(forwardCalls).toBe(0)

    canForward = true
    expect(views.navigateFocusedHistory(win, tabContents, 'forward')).toBe(true)
    expect(forwardCalls).toBe(1)

    // A different window does not match this tab.
    const otherWin = {} as BrowserWindow
    expect(views.navigateFocusedHistory(otherWin, tabContents, 'back')).toBe(false)
  })
})
