import { EventEmitter } from 'node:events'
import type { BrowserWindow, View } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OVERLAY_CHANNELS, type ControlOverlayEvent } from '@shared/control'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { BUILTIN_THEME_ID, type ThemesState } from '@shared/themes'
import { WINDOW_BLUR_SETTLE_MS } from '../window-focus'

class FakeIpc extends EventEmitter {
  handle = vi.fn()
}

class FakeWebContents extends EventEmitter {
  readonly ipc = new FakeIpc()
  readonly mainFrame = { url: 'http://localhost:5173/overlay.html' }
  readonly sent: { channel: string; payload: unknown }[] = []
  destroyed = false
  focused = false

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isFocused(): boolean {
    return this.focused
  }

  focus(): void {
    this.focused = true
    this.emit('focus')
  }

  setZoomFactor(): void {}
  setVisualZoomLevelLimits = vi.fn(async () => {})
  setWindowOpenHandler(): void {}
  loadURL = vi.fn(async () => {})
  loadFile = vi.fn(async () => {})
  getZoomFactor(): number {
    return 1
  }

  close(): void {
    this.destroyed = true
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents()
  bounds = { x: 0, y: 0, width: 0, height: 0 }
  radius = 0

  setBackgroundColor(): void {}
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds
  }
  setBorderRadius(radius: number): void {
    this.radius = radius
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents = new FakeWebContents()
  readonly children: FakeWebContentsView[] = []
  readonly contentView = {
    children: this.children,
    addChildView: (view: FakeWebContentsView) => {
      if (!this.children.includes(view)) this.children.push(view)
    },
    removeChildView: (view: FakeWebContentsView) => {
      const idx = this.children.indexOf(view)
      if (idx !== -1) this.children.splice(idx, 1)
    },
  }
  destroyed = false
  focused = true
  minimized = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  isFocused(): boolean {
    return this.focused
  }

  isMinimized(): boolean {
    return this.minimized
  }
}

const createdOverlays = vi.hoisted(() => [] as FakeWebContentsView[])

vi.mock('electron', () => ({
  View: class {},
  WebContentsView: class extends FakeWebContentsView {
    constructor() {
      super()
      createdOverlays.push(this)
    }
  },
}))
vi.mock('../renderer', () => ({
  overlayEntry: () => ({ kind: 'dev-server', url: 'http://localhost:5173/overlay.html' }),
}))
vi.mock('../window', () => ({
  markOverlay: () => {},
}))

const { PageOverlay } = await import('./overlay')

const THEMES: ThemesState = {
  chosen: BUILTIN_THEME_ID,
  installed: [],
  failed: null,
  tweaks: {},
}

function overlayEvents(view: FakeWebContentsView): ControlOverlayEvent[] {
  return view.webContents.sent
    .filter((entry) => entry.channel === OVERLAY_CHANNELS.event)
    .map((entry) => entry.payload as ControlOverlayEvent)
}

describe('PageOverlay host focus sync (#6253)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    createdOverlays.length = 0
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(hostFocused = true) {
    const win = new FakeBrowserWindow()
    win.focused = hostFocused
    win.webContents.focused = hostFocused
    const pageContents = new FakeWebContents()

    const overlay = new PageOverlay({
      window: () => win as unknown as BrowserWindow,
      systemLocale: 'en',
      settings: () => DEFAULT_SETTINGS,
      themes: () => THEMES,
      zoom: () => 1,
      request: () => {},
      key: () => false,
    })

    const parent = {
      sessionId: 'sess-1',
      contents: pageContents as unknown as Electron.WebContents,
      parent: win.contentView as unknown as View,
      bounds: { x: 400, y: 80, width: 780, height: 860 },
      radius: 0,
    }

    const markReady = (view: FakeWebContentsView) => {
      view.webContents.ipc.emit(
        OVERLAY_CHANNELS.request,
        { senderFrame: view.webContents.mainFrame },
        { type: 'ready' },
      )
    }

    return { win, overlay, parent, markReady }
  }

  it('includes hostFocused=true in initial state and syncs focus/blur transitions without false pause on child handoff', () => {
    const { win, overlay, parent, markReady } = setup(true)

    overlay.show(parent, {
      control: { kind: 'agent', acting: true },
      agent: null,
      scope: 'tab',
      layout: 'full',
      radius: 0,
    })

    const view = createdOverlays[0]!
    expect(view).toBeDefined()
    // Overlay itself never holds focus while composer owns it.
    expect(view.webContents.isFocused()).toBe(false)

    markReady(view)
    const initial = overlayEvents(view)
    expect(initial).toHaveLength(1)
    expect(initial[0]).toMatchObject({
      type: 'state',
      state: { hostFocused: true, layout: 'full' },
    })

    // Transient OS blur while a child view (e.g. overlay or browser page) still holds focus
    // must not pause the edge light.
    win.focused = false
    win.webContents.focused = false
    view.webContents.focused = true
    win.emit('blur')
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS + 10)
    expect(overlayEvents(view).filter((e) => e.type === 'focus')).toEqual([])

    // Real OS blur (host window and all child views unfocused) pauses the overlay edge light.
    view.webContents.focused = false
    win.emit('blur')
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS + 10)
    expect(overlayEvents(view).filter((e) => e.type === 'focus')).toEqual([
      { type: 'focus', focused: false },
    ])

    // Focusing the host window resumes the edge light immediately.
    win.focused = true
    win.webContents.focused = true
    win.emit('focus')
    expect(overlayEvents(view).filter((e) => e.type === 'focus')).toEqual([
      { type: 'focus', focused: false },
      { type: 'focus', focused: true },
    ])

    // Minimizing pauses immediately without waiting for the blur settle window.
    win.minimized = true
    win.focused = false
    win.webContents.focused = false
    win.emit('minimize')
    expect(overlayEvents(view).filter((e) => e.type === 'focus')).toEqual([
      { type: 'focus', focused: false },
      { type: 'focus', focused: true },
      { type: 'focus', focused: false },
    ])

    overlay.destroy()
  })

  it('starts paused when shown while the host window is unfocused and deduplicates queued focus events before ready', () => {
    const { win, overlay, parent, markReady } = setup(false)

    overlay.show(parent, {
      control: { kind: 'agent', acting: false },
      agent: null,
      scope: 'tab',
      layout: 'full',
      radius: 0,
    })

    const view = createdOverlays[0]!
    // Focus toggles before overlay signals ready: only the latest focus event should flush.
    win.focused = true
    win.webContents.focused = true
    win.emit('focus')
    win.focused = false
    win.webContents.focused = false
    win.emit('blur')
    vi.advanceTimersByTime(WINDOW_BLUR_SETTLE_MS + 10)
    win.focused = true
    win.webContents.focused = true
    win.emit('focus')

    markReady(view)
    const events = overlayEvents(view)
    expect(events[0]).toMatchObject({ type: 'state', state: { hostFocused: false } })
    expect(events.filter((e) => e.type === 'focus')).toEqual([{ type: 'focus', focused: true }])

    overlay.destroy()
  })

  it('keeps the light simple for a whole divider drag, whenever the agent starts or stops (#7020)', () => {
    const { overlay, parent, markReady } = setup(true)
    const look = {
      control: { kind: 'agent', acting: true },
      agent: null,
      scope: 'tab',
      layout: 'full',
      radius: 0,
    } as const
    const resizing = (view: FakeWebContentsView) =>
      overlayEvents(view).flatMap((e) => (e.type === 'state' ? [e.state.resizing] : []))

    // The agent takes the page while a divider is already dragged.
    overlay.setResizing(true)
    overlay.show(parent, look)
    const view = createdOverlays[0]!
    markReady(view)
    expect(resizing(view)).toEqual([true])

    // The page still follows every frame, and stays simple.
    const bounds = { ...parent.bounds, x: 500, width: 680 }
    overlay.move({ ...parent, bounds })
    expect(view.bounds).toEqual(bounds)
    expect(resizing(view)).toEqual([true, true])

    overlay.setResizing(false)
    overlay.setResizing(false)
    expect(resizing(view)).toEqual([true, true, false])

    // A drag that ends after the agent let the page go leaves nothing behind for the next turn.
    overlay.setResizing(true)
    overlay.hide()
    overlay.setResizing(false)
    overlay.show(parent, look)
    expect(resizing(view)).toEqual([true, true, false, true, false])

    overlay.destroy()
  })
})
