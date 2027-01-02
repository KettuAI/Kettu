import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installScrollbars } from '@renderer/lib/scrollbars'

const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
const originalEfp = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')

let efpImpl: (x: number, y: number) => Element | null = () => null
const efpSpy = vi.fn((x: number, y: number) => efpImpl(x, y))
const animateSpy = vi.fn(() => ({ cancel() {} }) as unknown as Animation)

function makeScroller(rect: { left: number; top: number; right: number; bottom: number }) {
  const el = document.createElement('div')
  Object.defineProperty(el, 'offsetWidth', { configurable: true, get: () => 200 })
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => 188 })
  Object.defineProperty(el, 'clientLeft', { configurable: true, get: () => 0 })
  Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 300 })
  Object.defineProperty(el, 'clientTop', { configurable: true, get: () => 0 })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 900 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => 188 })
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      width: rect.right - rect.left,
      height: rect.bottom - rect.top,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect
  return el
}

describe('scrollbars pointer target reuse', () => {
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
  let nextRafId = 1

  beforeAll(() => {
    Object.defineProperty(Element.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: animateSpy,
    })
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      writable: true,
      value: efpSpy,
    })
    installScrollbars()
  })

  afterAll(() => {
    if (originalAnimate) Object.defineProperty(Element.prototype, 'animate', originalAnimate)
    else delete (Element.prototype as { animate?: unknown }).animate
    if (originalEfp) Object.defineProperty(document, 'elementFromPoint', originalEfp)
    else delete (document as { elementFromPoint?: unknown }).elementFromPoint
  })

  beforeEach(() => {
    rafQueue = []
    nextRafId = 1
    efpImpl = () => null
    efpSpy.mockClear()
    animateSpy.mockClear()
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue = rafQueue.filter((item) => item.id !== id)
    })
  })

  afterEach(() => {
    window.dispatchEvent(new Event('blur'))
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  const flushRaf = () => {
    const batch = rafQueue.splice(0)
    for (const item of batch) item.cb(16)
  }

  it('skips document.elementFromPoint when hovering content away from any gutter', () => {
    const scroller = makeScroller({ left: 0, top: 0, right: 200, bottom: 300 })
    const child = document.createElement('div')
    scroller.append(child)
    document.body.append(scroller)

    child.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 50, clientY: 100, buttons: 0 }),
    )
    flushRaf()

    expect(efpSpy).not.toHaveBeenCalled()
    expect(animateSpy).not.toHaveBeenCalled()
  })

  it('reconfirms cached scrollbar hits at rAF time so overlays covering the gutter do not activate hover', () => {
    const scroller = makeScroller({ left: 0, top: 0, right: 200, bottom: 300 })
    const overlay = document.createElement('div')
    document.body.append(scroller, overlay)
    efpImpl = () => overlay

    scroller.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 195, clientY: 100, buttons: 0 }),
    )
    flushRaf()

    expect(efpSpy).toHaveBeenCalledTimes(1)
    expect(animateSpy).not.toHaveBeenCalled()
  })

  it('clears active near hover when an overlay covers the previously pointed scrollbar before rAF', () => {
    const scroller = makeScroller({ left: 0, top: 0, right: 200, bottom: 300 })
    const overlay = document.createElement('div')
    document.body.append(scroller, overlay)

    efpImpl = () => scroller
    scroller.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 195, clientY: 100, buttons: 0 }),
    )
    flushRaf()
    expect(animateSpy).toHaveBeenCalled()

    animateSpy.mockClear()
    efpSpy.mockClear()
    efpImpl = () => overlay
    scroller.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 195, clientY: 102, buttons: 0 }),
    )
    flushRaf()

    expect(efpSpy).toHaveBeenCalledTimes(1)
    expect(animateSpy).toHaveBeenCalledWith(
      [{ '--scrollbar-paint': 'transparent' }],
      expect.any(Object),
    )
  })

  it('reconfirms a cached node reparented into a scroller before rAF', () => {
    const scroller = makeScroller({ left: 0, top: 0, right: 200, bottom: 300 })
    const moved = document.createElement('div')
    const elsewhere = document.createElement('div')
    document.body.append(scroller, moved, elsewhere)
    efpImpl = () => elsewhere

    moved.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 195, clientY: 100, buttons: 0 }),
    )
    scroller.append(moved)
    flushRaf()

    expect(efpSpy).toHaveBeenCalledTimes(1)
    expect(animateSpy).not.toHaveBeenCalled()
  })

  it('falls back to document.elementFromPoint when the target lives in a ShadowRoot', () => {
    const host = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    const inner = document.createElement('div')
    shadow.append(inner)
    document.body.append(host)

    const ev = new PointerEvent('pointermove', {
      bubbles: true,
      composed: false,
      clientX: 40,
      clientY: 40,
      buttons: 0,
    })
    Object.defineProperty(ev, 'target', { value: inner })
    window.dispatchEvent(ev)
    flushRaf()

    expect(efpSpy).toHaveBeenCalledTimes(1)
  })

  it('cancels pending hover work on non-drag pointercancel', () => {
    const scroller = makeScroller({ left: 0, top: 0, right: 200, bottom: 300 })
    document.body.append(scroller)
    efpImpl = () => scroller

    scroller.dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, clientX: 195, clientY: 100, buttons: 0 }),
    )
    expect(rafQueue).toHaveLength(1)

    window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }))
    expect(rafQueue).toHaveLength(0)
    flushRaf()
    expect(efpSpy).not.toHaveBeenCalled()
    expect(animateSpy).not.toHaveBeenCalled()
  })
})
