import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SIDE_PANEL_GLIDE_SELECTOR } from '@renderer/features/shell/side-panel-glide'
import { attachBrowserGlideController } from './browser-glide'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

class FakeElement {
  parentElement: FakeElement | null = null
  readonly attrs = new Map<string, string>()
  readonly classes = new Set<string>()
  id = ''

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  closest(selector: string): FakeElement | null {
    if (matchesSimple(this, selector)) return this
    let cur = this.parentElement
    while (cur) {
      if (matchesSimple(cur, selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
}

function matchesSimple(el: FakeElement, selector: string): boolean {
  if (selector === '.kettu-pane-area') return el.classes.has('kettu-pane-area')
  if (selector === '[data-side-panel]') return el.hasAttribute('data-side-panel')
  if (selector === '[data-panel]:not(#content)') {
    return el.hasAttribute('data-panel') && el.id !== 'content'
  }
  if (selector === SIDE_PANEL_GLIDE_SELECTOR) {
    return (
      el.hasAttribute('data-panel') &&
      el.id !== 'content' &&
      el.parentElement !== null &&
      el.parentElement.classes.has('kettu-pane-area') &&
      el.parentElement.hasAttribute('data-glide')
    )
  }
  return false
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = []
  readonly callback: MutationCallback
  target: FakeElement | null = null
  disconnected = false

  constructor(callback: MutationCallback) {
    this.callback = callback
    FakeMutationObserver.instances.push(this)
  }

  observe(target: Node): void {
    this.target = target as unknown as FakeElement
    this.disconnected = false
  }

  disconnect(): void {
    this.disconnected = true
    this.target = null
  }

  takeRecords(): MutationRecord[] {
    return []
  }

  trigger(): void {
    if (this.disconnected) return
    this.callback([], this as unknown as MutationObserver)
  }
}

function buildSidePanelTree(initialGlide: 'open' | 'close' | null) {
  const area = new FakeElement()
  area.classes.add('kettu-pane-area')
  if (initialGlide) area.setAttribute('data-glide', initialGlide)

  const panel = new FakeElement()
  panel.id = 'side-panel'
  panel.setAttribute('data-panel', '')
  panel.parentElement = area

  const pane = new FakeElement()
  pane.setAttribute('data-side-panel', 'session-1')
  pane.parentElement = panel

  const body = new FakeElement()
  body.parentElement = pane

  return { area, panel, pane, body }
}

describe('attachBrowserGlideController', () => {
  const originalMutationObserver = globalThis.MutationObserver

  beforeEach(() => {
    FakeMutationObserver.instances = []
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: FakeMutationObserver,
      configurable: true,
      writable: true,
    })
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'MutationObserver', {
      value: originalMutationObserver,
      configurable: true,
      writable: true,
    })
  })

  it('defers show and bounds reporting while opening glide is active, then syncs bounds before showing', () => {
    const { area, body } = buildSidePanelTree('open')
    const events: string[] = []
    const controller = attachBrowserGlideController({
      element: body as unknown as Element,
      reportBounds: () => events.push('setBounds'),
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      checkCover: () => events.push('checkCover'),
    })

    // Suppressed throughout the open glide
    expect(controller.isShown()).toBe(false)
    expect(events).toEqual([])

    // Glide settles: bounds are reported before show so the native view opens at its final rect
    area.removeAttribute('data-glide')
    FakeMutationObserver.instances[0]!.trigger()

    expect(controller.isShown()).toBe(true)
    expect(events).toEqual(['setBounds', 'show', 'checkCover'])

    controller.dispose()
    expect(events).toEqual(['setBounds', 'show', 'checkCover', 'hide'])
    expect(FakeMutationObserver.instances[0]!.disconnected).toBe(true)
  })

  it('hides immediately when close glide starts and does not double-hide on unmount', () => {
    const { area, body } = buildSidePanelTree(null)
    const events: string[] = []
    const controller = attachBrowserGlideController({
      element: body as unknown as Element,
      reportBounds: () => events.push('setBounds'),
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      checkCover: () => events.push('checkCover'),
    })

    expect(controller.isShown()).toBe(true)
    expect(events).toEqual(['setBounds', 'show', 'checkCover'])

    // Close glide begins: native WebContentsView hides on the first frame of the slide
    area.setAttribute('data-glide', 'close')
    FakeMutationObserver.instances[0]!.trigger()

    expect(controller.isShown()).toBe(false)
    expect(events).toEqual(['setBounds', 'show', 'checkCover', 'hide'])

    // Unmount at glide end does not emit a redundant hide
    controller.dispose()
    expect(events).toEqual(['setBounds', 'show', 'checkCover', 'hide'])
  })

  it('recovers cleanly when a close glide is interrupted and reversed back to open', () => {
    const { area, body } = buildSidePanelTree(null)
    const events: string[] = []
    const controller = attachBrowserGlideController({
      element: body as unknown as Element,
      reportBounds: () => events.push('setBounds'),
      show: () => events.push('show'),
      hide: () => events.push('hide'),
      checkCover: () => events.push('checkCover'),
    })
    events.length = 0

    // Close starts -> hide immediately
    area.setAttribute('data-glide', 'close')
    FakeMutationObserver.instances[0]!.trigger()
    expect(controller.isShown()).toBe(false)
    expect(events).toEqual(['hide'])

    // User rapidly clicks again -> switches directly to open glide; stays hidden until settled
    area.setAttribute('data-glide', 'open')
    FakeMutationObserver.instances[0]!.trigger()
    expect(controller.isShown()).toBe(false)
    expect(events).toEqual(['hide'])

    // Open glide finishes -> reports settled bounds and shows again (never stuck hidden)
    area.removeAttribute('data-glide')
    FakeMutationObserver.instances[0]!.trigger()
    expect(controller.isShown()).toBe(true)
    expect(events).toEqual(['hide', 'setBounds', 'show', 'checkCover'])

    controller.dispose()
  })

  it('never calls show or hide when an interrupted open glide closes and unmounts', () => {
    const { area, body } = buildSidePanelTree('open')
    const show = vi.fn()
    const hide = vi.fn()
    const reportBounds = vi.fn()
    const checkCover = vi.fn()

    const controller = attachBrowserGlideController({
      element: body as unknown as Element,
      reportBounds,
      show,
      hide,
      checkCover,
    })

    area.setAttribute('data-glide', 'close')
    FakeMutationObserver.instances[0]!.trigger()
    controller.dispose()

    expect(show).not.toHaveBeenCalled()
    expect(hide).not.toHaveBeenCalled()
    expect(reportBounds).not.toHaveBeenCalled()
    expect(checkCover).not.toHaveBeenCalled()
  })

  it('guards BrowserPane report and checkCover against active side-panel glides', () => {
    const pane = readRenderer('src/features/browser/browser-pane.tsx')
    expect(pane).toContain('attachBrowserGlideController')
    expect(pane).toContain('isInGlidingSidePanel(element)')
    expect(pane).toContain('isInGlidingSidePanel(body.current ?? page.current)')
  })
})
