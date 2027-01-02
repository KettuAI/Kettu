import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { SurfaceControls } from '@shared/control'
import { BrowserCdp, MAX_PAGE_HEIGHT, MAX_SHOT_SIDE, SCREENSHOT_JPEG_QUALITY } from './cdp'
import type { CdpMessageListener, CdpTarget } from './transport'

const FAKE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')

class FakeCdpTarget implements CdpTarget {
  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []
  private readonly listeners = new Set<CdpMessageListener>()
  dpr = 1
  scrollX = 0
  scrollY = 0
  useLayoutViewportOnly = false
  viewportWidth = 1280
  viewportHeight = 800
  contentWidth = 1280
  contentHeight = 2400
  screenshotData = FAKE_JPEG_BASE64

  getURL(): string {
    return 'https://example.com/dashboard'
  }

  getTitle(): string {
    return 'Dashboard'
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    switch (method) {
      case 'Runtime.evaluate':
        if (params.expression === 'window.devicePixelRatio') {
          return { result: { value: this.dpr } } as T
        }
        return { result: { value: undefined } } as T
      case 'Page.getLayoutMetrics':
        return (
          this.useLayoutViewportOnly
            ? {
                cssLayoutViewport: {
                  pageX: this.scrollX,
                  pageY: this.scrollY,
                  clientWidth: this.viewportWidth,
                  clientHeight: this.viewportHeight,
                },
                cssContentSize: {
                  width: this.contentWidth,
                  height: this.contentHeight,
                },
              }
            : {
                cssVisualViewport: {
                  pageX: this.scrollX,
                  pageY: this.scrollY,
                  clientWidth: this.viewportWidth,
                  clientHeight: this.viewportHeight,
                },
                cssContentSize: {
                  width: this.contentWidth,
                  height: this.contentHeight,
                },
              }
        ) as T
      case 'Page.captureScreenshot':
        return { data: this.screenshotData } as T
      default:
        return {} as T
    }
  }
}

function makeCdp(target: FakeCdpTarget) {
  const controls = new SurfaceControls({ changed: () => {} })
  const cdp = new BrowserCdp({
    tab: () => 'tab-1',
    tabContents: (tabId) => (tabId === 'tab-1' ? target : null),
    load: vi.fn(),
    back: vi.fn(),
    reload: vi.fn(),
    tabs: vi.fn(),
    resize: vi.fn(),
    controls,
    log: vi.fn(),
  })
  cdp.watch('tab-1', target)
  return cdp
}

const wait = () => ({ deadline: Date.now() + 5_000, waiting: () => {} })

it.each([0, 1, 2, 3, -1])('limits covered click retries to two frames (%i)', async (covered) => {
  const target = new FakeCdpTarget()
  const send = target.sendCommand.bind(target)
  let checks = 0
  const rect = { x: 0, y: 0, width: 10, height: 10 }
  const node = { getBoundingClientRect: () => rect, contains: () => false }
  const scope = {
    node,
    requestAnimationFrame: (done: () => void) => (covered < 0 ? 123 : setTimeout(done, 0)),
    window: { innerWidth: 100, innerHeight: 100 },
    document: { elementsFromPoint: () => [checks++ < covered || covered < 0 ? {} : node] },
  }
  const clear = vi.fn(clearTimeout)
  const cancel = vi.fn(clearTimeout)
  Object.assign(scope, { setTimeout, clearTimeout: clear, cancelAnimationFrame: cancel })
  target.sendCommand = async <T>(method: string, params: Record<string, unknown> = {}) => {
    if (method === 'DOM.resolveNode') return { object: { objectId: 'button' } } as T
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] } as T
    if (method === 'Runtime.callFunctionOn') {
      if (String(params.functionDeclaration).startsWith('async')) {
        expect(params.awaitPromise).toBe(true)
      }
      const value = await runInNewContext('(' + params.functionDeclaration + ').call(node)', scope)
      return { result: { value } } as T
    }
    return send<T>(method, params)
  }
  const cdp = makeCdp(target)
  Reflect.get(cdp, 'pages').get('tab-1').snapshot = { nav: 0, refs: new Map([['e1', 1]]) }
  const result = cdp.call('s1', 'browser_click', { ref: 'e1' }, wait())
  if (covered >= 0 && covered < 3) await expect(result).resolves.toBeDefined()
  else await expect(result).rejects.toThrow('covered by')
  expect(checks).toBe(covered < 0 ? 3 : Math.min(covered + 1, 3))
  expect(target.sent.some((s) => s.method.startsWith('Input.'))).toBe(covered >= 0 && covered < 3)
  if (covered !== 0) {
    expect(clear.mock.calls.some(([handle]) => Boolean(handle))).toBe(true)
    expect(cancel.mock.calls.some(([handle]) => Boolean(handle))).toBe(true)
  }
})

function deferredClick() {
  const target = new FakeCdpTarget()
  const send = target.sendCommand.bind(target)
  const timers = new Map<number, { done: () => void; ms: number }>()
  const frames = new Map<number, () => void>()
  let handle = 0
  let covered = true
  const node = {
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    contains: () => false,
  }
  const scope = {
    node,
    window: { innerWidth: 100, innerHeight: 100 },
    document: { elementsFromPoint: () => [covered ? {} : node] },
    setTimeout: vi.fn((done: () => void, ms: number) => {
      timers.set(++handle, { done, ms })
      return handle
    }),
    clearTimeout: vi.fn((id: number) => timers.delete(id)),
    requestAnimationFrame: vi.fn((done: () => void) => {
      frames.set(++handle, done)
      return handle
    }),
    cancelAnimationFrame: vi.fn((id: number) => frames.delete(id)),
  }
  target.sendCommand = async <T>(method: string, params: Record<string, unknown> = {}) => {
    if (method === 'DOM.resolveNode') return { object: { objectId: 'button' } } as T
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] } as T
    if (method === 'Runtime.callFunctionOn') {
      const value = await runInNewContext('(' + params.functionDeclaration + ').call(node)', scope)
      return { result: { value } } as T
    }
    return send<T>(method, params)
  }
  const cdp = makeCdp(target)
  const acted = vi.fn()
  Reflect.get(cdp, 'deps').acted = acted
  const controls: SurfaceControls = Reflect.get(cdp, 'deps').controls
  Reflect.get(cdp, 'pages').get('tab-1').snapshot = { nav: 0, refs: new Map([['e1', 1]]) }
  return {
    cdp,
    target,
    acted,
    controls,
    scope,
    timers,
    frames,
    uncover: () => {
      covered = false
    },
    click: (timeoutMs = 5_000) =>
      cdp.call('s1', 'browser_click', { ref: 'e1' }, wait(), { timeoutMs }),
    input: () => target.sent.filter((entry) => entry.method.startsWith('Input.')),
  }
}

it('clears the following task when the fallback wins and ignores late frames', async () => {
  const f = deferredClick()
  const call = f.click()
  await vi.waitFor(() => expect(f.frames.size).toBe(1))
  const frame = [...f.frames.values()][0]!
  frame()
  const task = [...f.timers.entries()].find(([, timer]) => timer.ms === 0)!
  const fallback = [...f.timers.values()].find((timer) => timer.ms === 500)!
  f.uncover()
  fallback.done()
  await expect(call).resolves.toBeDefined()
  expect(f.scope.clearTimeout).toHaveBeenCalledWith(task[0])
  expect(f.timers.size).toBe(0)
  const scheduled = f.scope.setTimeout.mock.calls.length
  frame()
  task[1].done()
  expect(f.scope.setTimeout).toHaveBeenCalledTimes(scheduled)
  expect(f.acted).toHaveBeenCalledTimes(1)
})

it.each(['timer', 'frame', 'task', 'throw'] as const)(
  'cleans up synchronous %s callbacks',
  async (mode) => {
    const f = deferredClick()
    const schedule = f.scope.setTimeout.getMockImplementation()!
    if (mode === 'timer' || mode === 'task') {
      f.scope.setTimeout.mockImplementation((done, ms) => {
        const id = schedule(done, ms)
        if (ms === (mode === 'timer' ? 500 : 0)) {
          f.uncover()
          done()
        }
        return id
      })
    }
    if (mode !== 'timer') {
      f.scope.requestAnimationFrame.mockImplementation((done) => {
        if (mode === 'throw') throw new Error('frame failed')
        f.uncover()
        done()
        return 987
      })
    }
    const call = f.click()
    if (mode === 'throw') await expect(call).rejects.toThrow('frame failed')
    else {
      if (mode === 'frame') {
        await vi.waitFor(() => expect(f.timers.size).toBe(2))
        ;[...f.timers.values()].find((timer) => timer.ms === 0)!.done()
      }
      await expect(call).resolves.toBeDefined()
    }
    expect(f.timers.size).toBe(0)
    expect(f.frames.size).toBe(0)
    if (mode === 'throw') expect(f.input()).toHaveLength(0)
  },
)

it.each(['timeout', 'closed', 'takeover'] as const)(
  'blocks late click effects after %s',
  async (mode) => {
    const f = deferredClick()
    const call = f.click(mode === 'timeout' ? 100 : 5_000)
    const stopped = mode === 'takeover' ? null : expect(call).rejects.toThrow()
    await vi.waitFor(() => expect(f.frames.size).toBe(1))
    if (mode === 'closed') f.cdp.pageClosed('s1')
    if (mode === 'takeover') f.controls.takeOver('s1')
    if (stopped) await stopped
    f.uncover()
    ;[...f.timers.values()].find((timer) => timer.ms === 500)!.done()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const lateActed = f.acted.mock.calls.length
    const lateInput = f.input().length
    if (mode === 'takeover') {
      f.controls.handBack('s1')
      await call
    }
    expect(lateActed).toBe(0)
    expect(lateInput).toBe(0)
  },
)

describe('BrowserCdp browser_take_screenshot', () => {
  it('captures viewport screenshots as JPEG with quality 85 and returns imageMimeType', async () => {
    const target = new FakeCdpTarget()
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', {}, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(SCREENSHOT_JPEG_QUALITY).toBe(85)
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      captureBeyondViewport: false,
    })
    expect(result).toEqual({
      text: 'Took a screenshot of the page at https://example.com/dashboard.',
      value: { url: 'https://example.com/dashboard', title: 'Dashboard' },
      image: FAKE_JPEG_BASE64,
      imageMimeType: 'image/jpeg',
    })
  })

  it('caps high-DPR viewport captures to MAX_SHOT_SIDE while encoding JPEG', async () => {
    const target = new FakeCdpTarget()
    target.dpr = 2
    target.viewportWidth = 1280
    target.viewportHeight = 800
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', {}, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: 1280,
        height: 800,
        scale: MAX_SHOT_SIDE / (1280 * 2),
      },
      captureBeyondViewport: false,
    })
    expect(result.imageMimeType).toBe('image/jpeg')
  })

  it('preserves full_page clamping and MAX_SHOT_SIDE scaling while encoding JPEG', async () => {
    const target = new FakeCdpTarget()
    target.dpr = 2
    target.contentWidth = 1280
    target.contentHeight = 12_000
    const cdp = makeCdp(target)

    const result = await cdp.call('s1', 'browser_take_screenshot', { full_page: true }, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      clip: {
        x: 0,
        y: 0,
        width: 1280,
        height: MAX_PAGE_HEIGHT,
        scale: MAX_SHOT_SIDE / (MAX_PAGE_HEIGHT * 2),
      },
      captureBeyondViewport: true,
    })
    expect(result.image).toBe(FAKE_JPEG_BASE64)
    expect(result.imageMimeType).toBe('image/jpeg')
  })

  it('starts high-DPR viewport screenshot clips at the current viewport scroll offset (#11257)', async () => {
    const target = new FakeCdpTarget()
    target.dpr = 2
    target.scrollX = 120
    target.scrollY = 640
    target.viewportWidth = 1280
    target.viewportHeight = 800
    const cdp = makeCdp(target)

    await cdp.call('s1', 'browser_take_screenshot', {}, wait())

    const captureCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(captureCall?.params).toEqual({
      format: 'jpeg',
      quality: 85,
      fromSurface: true,
      clip: {
        x: 120,
        y: 640,
        width: 1280,
        height: 800,
        scale: MAX_SHOT_SIDE / (1280 * 2),
      },
      captureBeyondViewport: false,
    })

    // Falls back to cssLayoutViewport scroll offset and clamps negative rubber-band overscroll.
    target.sent.length = 0
    target.useLayoutViewportOnly = true
    target.scrollX = -15
    target.scrollY = 480
    await cdp.call('s1', 'browser_take_screenshot', {}, wait())
    const fallbackCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(fallbackCall?.params.clip).toEqual({
      x: 0,
      y: 480,
      width: 1280,
      height: 800,
      scale: MAX_SHOT_SIDE / (1280 * 2),
    })

    // full_page captures remain anchored at (0, 0) even when scrolled.
    target.sent.length = 0
    target.scrollX = 120
    target.scrollY = 640
    await cdp.call('s1', 'browser_take_screenshot', { full_page: true }, wait())
    const fullCall = target.sent.find((entry) => entry.method === 'Page.captureScreenshot')
    expect(fullCall?.params).toMatchObject({
      clip: { x: 0, y: 0 },
      captureBeyondViewport: true,
    })
  })

  it('waits during origin prompts and includes navigation notices in action results (#11208)', async () => {
    const target = new FakeCdpTarget()
    const origSend = target.sendCommand.bind(target)
    target.sendCommand = async <T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'f1' } } } as T
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Checkout' } }],
        } as T
      }
      return origSend(method, params)
    }
    const cdp = makeCdp(target)

    let waiting = true
    const listeners = new Set<(on: boolean) => void>()
    const pending = cdp.call('s1', 'browser_press_key', { key: 'Enter' }, wait(), {
      isWaiting: () => waiting,
      onWaitChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    })

    // Resolve the simulated origin wait shortly after the keypress starts settling.
    setTimeout(() => {
      cdp.navigationNotice(
        'tab-1',
        'Allowed https://pay.example, but the blocked request was a form submission. Submit the form again.',
      )
      waiting = false
      for (const listener of listeners) listener(false)
    }, 60)

    const result = await pending
    expect(result.text).toContain('Pressed Enter.')
    expect(result.text).toContain('Submit the form again.')
  })
})
