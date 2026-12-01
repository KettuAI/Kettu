import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from './message-scroller'

// Minimal DOM harness with live vertical layout geometry and separated microtask/rAF queues so
// React 19 + @shadcn/react/message-scroller run verbatim under Vitest's node environment.
class FakeNodeBase {
  static readonly ELEMENT_NODE = 1
  static readonly TEXT_NODE = 3
  static readonly COMMENT_NODE = 8
  static readonly DOCUMENT_NODE = 9
}

class FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented = false
  target: unknown = null
  currentTarget: unknown = null
  button?: number
  key?: string

  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; button?: number; key?: string },
  ) {
    this.type = type
    this.bubbles = init?.bubbles ?? false
    this.cancelable = init?.cancelable ?? false
    this.button = init?.button
    this.key = init?.key
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {}
}

class FakeWheelEvent extends FakeEvent {}

interface MutationSubscription {
  target: FakeElement
  callback: () => void
  queued: boolean
}

interface ResizeSubscription {
  target: FakeElement
  callback: () => void
}

interface TestEnv {
  document: FakeDocument
  heights: Map<string, number>
  defaultItemHeight: number
  viewportHeight: number
  rectReadCounts: Map<string, number>
  totalItemRectReads: number
  mutationSubscriptions: Set<MutationSubscription>
  resizeSubscriptions: Set<ResizeSubscription>
  rafQueue: Map<number, () => void>
  nextRafId: number
  flushMicrotasks(): Promise<void>
  flushResizeObservers(): void
  flushAnimationFrames(): void
  resetRectReads(): void
}

class FakeElement extends FakeNodeBase {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeElement | null = null
  childNodes: FakeElement[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  listeners = new Map<string, Set<(event: unknown) => void>>()
  nodeValue: string | null = null
  hidden = false
  tabIndex = 0
  private _scrollTop = 0
  private env: TestEnv

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument, env: TestEnv) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName.toUpperCase()
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
    this.env = env
  }

  get isConnected(): boolean {
    if (this === this.ownerDocument.body) return true
    let cur: FakeElement | null = this.parentNode
    while (cur) {
      if (cur === this.ownerDocument.body) return true
      cur = cur.parentNode
    }
    return false
  }

  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === FakeNodeBase.ELEMENT_NODE
      ? this.parentNode
      : null
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n) => n.nodeType === FakeNodeBase.ELEMENT_NODE)
  }

  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeElement | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null
  }

  get lastElementChild(): FakeElement | null {
    const els = this.children
    return els[els.length - 1] ?? null
  }

  get nextSibling(): FakeElement | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }

  get previousSibling(): FakeElement | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }

  get nextElementSibling(): FakeElement | null {
    let cur = this.nextSibling
    while (cur && cur.nodeType !== FakeNodeBase.ELEMENT_NODE) cur = cur.nextSibling
    return cur
  }

  get previousElementSibling(): FakeElement | null {
    let cur = this.previousSibling
    while (cur && cur.nodeType !== FakeNodeBase.ELEMENT_NODE) cur = cur.previousSibling
    return cur
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(next: string) {
    this.attributes.set('class', String(next))
  }

  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(next: string) {
    this.childNodes = []
    if (next) this.appendChild(this.ownerDocument.createTextNode(next))
  }

  private notifyChildListMutation(): void {
    for (const sub of this.env.mutationSubscriptions) {
      if (sub.target === this && !sub.queued) {
        sub.queued = true
        queueMicrotask(() => {
          sub.queued = false
          if (this.env.mutationSubscriptions.has(sub)) sub.callback()
        })
      }
    }
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    this.notifyChildListMutation()
    return child
  }

  insertBefore(child: FakeElement, before: FakeElement | null): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child)
    if (!before) return this.appendChild(child)
    const idx = this.childNodes.indexOf(before)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    this.notifyChildListMutation()
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    this.notifyChildListMutation()
    return child
  }

  contains(other: unknown): boolean {
    let cur = other as FakeElement | null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    if (selector === '[data-message-id]' && this.dataset.messageId) return this
    let cur: FakeElement | null = this.parentElement
    while (cur) {
      if (selector === '[data-message-id]' && cur.dataset.messageId) return cur
      cur = cur.parentElement
    }
    return null
  }

  setAttribute(name: string, value: string): void {
    const str = String(value)
    this.attributes.set(name, str)
    if (name === 'hidden') this.hidden = true
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[key] = str
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'hidden') this.hidden = false
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      delete this.dataset[key]
    }
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const shouldSet = force === undefined ? !this.attributes.has(name) : Boolean(force)
    if (shouldSet) this.setAttribute(name, '')
    else this.removeAttribute(name)
    return shouldSet
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: FakeEvent | Record<string, unknown>): boolean {
    const evt =
      event instanceof FakeEvent
        ? event
        : new FakeEvent(String(event.type), {
            bubbles: Boolean(event.bubbles ?? true),
            cancelable: Boolean(event.cancelable ?? true),
          })
    if (!(event instanceof FakeEvent)) Object.assign(evt, event)
    evt.target = this
    const dispatchOn = (node: FakeElement | FakeDocument): void => {
      evt.currentTarget = node
      const set = node.listeners.get(evt.type)
      if (set) {
        for (const fn of [...set]) fn(evt)
      }
    }
    dispatchOn(this)
    if (evt.bubbles) {
      let current: FakeElement | FakeDocument | null = this.parentNode
      while (current) {
        dispatchOn(current)
        if (!evt.bubbles) break
        current = current instanceof FakeElement ? current.parentNode : null
      }
    }
    return !evt.defaultPrevented
  }

  findBySlot(slot: string): FakeElement | null {
    if (this.dataset.slot === slot) return this
    for (const child of this.children) {
      const found = child.findBySlot(slot)
      if (found) return found
    }
    return null
  }

  private getHeight(): number {
    if (this.hidden) return 0
    if (this.hasAttribute('data-message-scroller-spacer')) {
      return Number.parseFloat(this.style.height || '0') || 0
    }
    const id = this.dataset.messageId
    if (id !== undefined) {
      return this.env.heights.get(id) ?? this.env.defaultItemHeight
    }
    const headerId = this.dataset.headerId
    if (headerId !== undefined) {
      return this.env.heights.get(headerId) ?? this.env.defaultItemHeight
    }
    if (this.dataset.slot === 'message-scroller-viewport') {
      return this.env.viewportHeight
    }
    let total = 0
    for (const child of this.children) total += child.getHeight()
    return total
  }

  get clientHeight(): number {
    if (this.dataset.slot === 'message-scroller-viewport') return this.env.viewportHeight
    return this.getHeight()
  }

  get scrollHeight(): number {
    if (this.dataset.slot === 'message-scroller-viewport') {
      const content = this.findBySlot('message-scroller-content')
      const contentHeight = content ? content.getHeight() : 0
      return Math.max(this.env.viewportHeight, contentHeight)
    }
    return this.getHeight()
  }

  get scrollTop(): number {
    return this._scrollTop
  }

  set scrollTop(value: number) {
    const max = Math.max(0, this.scrollHeight - this.clientHeight)
    const clamped = Math.min(max, Math.max(0, value))
    this._scrollTop = clamped
  }

  scrollTo(options: { top?: number; behavior?: ScrollBehavior }): void {
    if (typeof options?.top === 'number') {
      const prev = this._scrollTop
      this.scrollTop = options.top
      if (this._scrollTop !== prev) {
        this.dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
      }
    }
  }

  private findAncestorViewport(): FakeElement | null {
    let cur = this.parentElement
    while (cur) {
      if (cur.dataset.slot === 'message-scroller-viewport') return cur
      cur = cur.parentElement
    }
    return null
  }

  getBoundingClientRect() {
    if (this.dataset.slot === 'message-scroller-viewport') {
      return {
        top: 0,
        bottom: this.env.viewportHeight,
        left: 0,
        right: 800,
        width: 800,
        height: this.env.viewportHeight,
      }
    }
    if (this.dataset.messageId) {
      const id = this.dataset.messageId
      this.env.totalItemRectReads += 1
      this.env.rectReadCounts.set(id, (this.env.rectReadCounts.get(id) ?? 0) + 1)
    }
    const viewport = this.findAncestorViewport()
    const parent = this.parentElement
    let docTop = 0
    if (parent && parent.dataset.slot === 'message-scroller-content') {
      for (const sibling of parent.children) {
        if (sibling === this) break
        docTop += sibling.getHeight()
      }
    }
    const scrollTop = viewport?.scrollTop ?? 0
    const height = this.getHeight()
    const top = docTop - scrollTop
    return {
      top,
      bottom: top + height,
      left: 0,
      right: 800,
      width: 800,
      height,
    }
  }
}

class FakeDocument extends FakeNodeBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  listeners = new Map<string, Set<(event: unknown) => void>>()
  body: FakeElement
  documentElement: FakeElement
  defaultView: unknown = null
  activeElement: FakeElement | null = null
  private env: TestEnv

  constructor(env: TestEnv) {
    super()
    this.env = env
    this.documentElement = new FakeElement(FakeNodeBase.ELEMENT_NODE, 'html', this, env)
    this.body = new FakeElement(FakeNodeBase.ELEMENT_NODE, 'body', this, env)
    this.documentElement.appendChild(this.body)
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(FakeNodeBase.ELEMENT_NODE, tag, this, this.env)
  }

  createTextNode(text: string): FakeElement {
    const node = new FakeElement(FakeNodeBase.TEXT_NODE, '#text', this, this.env)
    node.nodeValue = String(text)
    return node
  }

  createComment(text: string): FakeElement {
    const node = new FakeElement(FakeNodeBase.COMMENT_NODE, '#comment', this, this.env)
    node.nodeValue = String(text)
    return node
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  getSelection() {
    return { isCollapsed: true, anchorNode: null }
  }
}

function createTestEnv(viewportHeight = 600, defaultItemHeight = 80): TestEnv {
  const mutationSubscriptions = new Set<MutationSubscription>()
  const resizeSubscriptions = new Set<ResizeSubscription>()
  const rafQueue = new Map<number, () => void>()
  const heights = new Map<string, number>()
  const rectReadCounts = new Map<string, number>()

  const env: TestEnv = {
    document: null as unknown as FakeDocument,
    heights,
    defaultItemHeight,
    viewportHeight,
    rectReadCounts,
    totalItemRectReads: 0,
    mutationSubscriptions,
    resizeSubscriptions,
    rafQueue,
    nextRafId: 1,
    async flushMicrotasks() {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    },
    flushResizeObservers() {
      for (const sub of [...resizeSubscriptions]) sub.callback()
    },
    flushAnimationFrames() {
      const pending = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of pending) cb()
    },
    resetRectReads() {
      env.totalItemRectReads = 0
      rectReadCounts.clear()
    },
  }

  env.document = new FakeDocument(env)

  class FakeMutationObserver {
    private sub: MutationSubscription | null = null
    private callback: () => void

    constructor(callback: () => void) {
      this.callback = callback
    }

    observe(target: FakeElement): void {
      this.sub = { target, callback: this.callback, queued: false }
      mutationSubscriptions.add(this.sub)
    }

    disconnect(): void {
      if (this.sub) {
        mutationSubscriptions.delete(this.sub)
        this.sub = null
      }
    }
  }

  class FakeResizeObserver {
    private sub: ResizeSubscription | null = null
    private callback: () => void

    constructor(callback: () => void) {
      this.callback = callback
    }

    observe(target: FakeElement): void {
      this.sub = { target, callback: this.callback }
      resizeSubscriptions.add(this.sub)
    }

    disconnect(): void {
      if (this.sub) {
        resizeSubscriptions.delete(this.sub)
        this.sub = null
      }
    }
  }

  class FakeHTMLIFrameElement extends FakeElement {}

  const fakeWindow = {
    document: env.document,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Node: FakeNodeBase,
    Element: FakeElement,
    Event: FakeEvent,
    WheelEvent: FakeWheelEvent,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame(cb: () => void): number {
      const id = env.nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id: number): void {
      rafQueue.delete(id)
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    getComputedStyle() {
      return {
        paddingTop: '0px',
        paddingBottom: '0px',
        paddingBlockStart: '0px',
        paddingBlockEnd: '0px',
        rowGap: '0px',
        gap: '0px',
      }
    },
    addEventListener() {},
    removeEventListener() {},
  }
  env.document.defaultView = fakeWindow

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', env.document)
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('HTMLIFrameElement', FakeHTMLIFrameElement)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal('Event', FakeEvent)
  vi.stubGlobal('WheelEvent', FakeWheelEvent)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame)
  vi.stubGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame)
  vi.stubGlobal('getComputedStyle', fakeWindow.getComputedStyle)

  return env
}

function ScrollerHarness({
  ids,
  autoScroll = true,
  defaultScrollPosition = 'end',
  headerId,
}: {
  ids: string[]
  autoScroll?: boolean
  defaultScrollPosition?: 'start' | 'end'
  headerId?: string
}): ReactElement {
  return createElement(
    MessageScrollerProvider,
    { autoScroll, defaultScrollPosition, scrollEdgeThreshold: 40 },
    createElement(
      MessageScroller,
      null,
      createElement(
        MessageScrollerViewport,
        null,
        createElement(
          MessageScrollerContent,
          null,
          headerId
            ? createElement('div', { key: headerId, 'data-header-id': headerId }, headerId)
            : null,
          ...ids.map((id) => createElement(MessageScrollerItem, { key: id, messageId: id }, id)),
        ),
      ),
    ),
  )
}

function makeIds(start: number, endExclusive: number): string[] {
  const out: string[] = []
  for (let i = start; i < endExclusive; i++) out.push(`m-${i}`)
  return out
}

function getItem(content: FakeElement, id: string): FakeElement {
  const item = content.children.find((child) => child.dataset.messageId === id)
  if (!item) throw new Error(`Missing item ${id}`)
  return item
}

describe('MessageScroller prepend and follow-bottom behavior (#3351)', () => {
  let env: TestEnv
  let container: FakeElement
  let root: Root | null = null

  beforeEach(() => {
    env = createTestEnv(600, 80)
    container = env.document.createElement('div')
    env.document.body.appendChild(container)
  })

  afterEach(async () => {
    if (root) {
      const toUnmount = root
      root = null
      try {
        await act(async () => {
          toUnmount.unmount()
        })
      } catch {
        // Ignore cleanup errors when a prior assertion failed mid-render.
      }
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderScroller(props: Parameters<typeof ScrollerHarness>[0]) {
    if (!root) root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(createElement(ScrollerHarness, props))
    })
    const viewport = container.findBySlot('message-scroller-viewport')!
    const content = container.findBySlot('message-scroller-content')!
    return { viewport, content }
  }

  it('snaps synchronously to the bottom before paint when prepending older items while following-bottom', async () => {
    // Reproduces #3351: session switches back resting at the bottom with the last 12 items totaling
    // 1004px (< 2 * 600px viewport), so checkNearStart prepends 16 older items (+733px).
    const initialIds = makeIds(16, 28) // 12 items: 11 * 84 + 80 = 1004px
    for (let i = 16; i < 27; i++) env.heights.set(`m-${i}`, 84)
    env.heights.set('m-27', 80)

    const { viewport, content } = await renderScroller({
      ids: initialIds,
      autoScroll: true,
      defaultScrollPosition: 'end',
    })

    // Resting at bottom after mount: scrollHeight 1004, clientHeight 600 -> scrollTop 404.
    expect(viewport.scrollHeight).toBe(1004)
    expect(viewport.scrollTop).toBe(404)

    // Prepend 16 older items totaling 733px (including a tall artifact card).
    for (let i = 0; i < 15; i++) env.heights.set(`m-${i}`, 35)
    env.heights.set('m-15', 208) // 15 * 35 + 208 = 733px

    env.resetRectReads()
    await renderScroller({
      ids: makeIds(0, 28),
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    // Only flush microtasks (MutationObserver), NOT ResizeObserver rAFs -- this represents the frame
    // painted immediately after React commits the prepended items.
    await env.flushMicrotasks()

    expect(viewport.scrollHeight).toBe(1737)
    // Must already be snapped to the new bottom (1737 - 600 = 1137) before paint, never left at 404.
    expect(viewport.scrollTop).toBe(1137)
    expect(viewport.getAttribute('data-scrollable') ?? '').not.toContain('end')
    // Must keep #2688/#2794 optimization: no item layout scans during following-bottom prepend.
    expect(env.totalItemRectReads).toBe(0)

    // Subsequent ResizeObserver rAF keeps position stable at the bottom.
    env.flushResizeObservers()
    env.flushAnimationFrames()
    expect(viewport.scrollTop).toBe(1137)
    expect(getItem(content, 'm-27').getBoundingClientRect().bottom).toBe(600)
  })

  it('handles loadOlder pagination and leading banner insertion cleanly in both following-bottom and free-scrolling modes', async () => {
    // 1. Short session at bottom (shownFrom === 0, hasOlder === true), then two consecutive
    //    loadOlder/showFrom batches prepend while resting at the bottom.
    const { viewport, content } = await renderScroller({
      ids: makeIds(10, 16), // 6 * 80 = 480px (< 600px viewport, scrollTop = 0)
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(0)

    await renderScroller({
      ids: makeIds(4, 16), // +480px -> 960px (scrollTop 360 < 600, still near start)
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()
    expect(viewport.scrollHeight).toBe(960)
    expect(viewport.scrollTop).toBe(360)

    await renderScroller({
      ids: makeIds(0, 16), // +320px -> total 1280px
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    // Stays pinned to the bottom (1280 - 600 = 680) before paint without flashing top history.
    expect(viewport.scrollHeight).toBe(1280)
    expect(viewport.scrollTop).toBe(680)

    // 2. Now user scrolls up near the top (free-scrolling) and the earliest page loads along with
    //    the leading SubSessionStart banner (hasOlder flips false).
    viewport.dispatchEvent(new FakeWheelEvent('wheel', { bubbles: true }))
    viewport.scrollTop = 100
    viewport.dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
    env.flushAnimationFrames()

    const anchorBefore = getItem(content, 'm-1').getBoundingClientRect().top
    env.heights.set('sub-session-start', 44)
    await renderScroller({
      ids: [...makeIds(-10, 0), ...makeIds(0, 16)], // +800px messages + 44px banner above m-0
      autoScroll: true,
      defaultScrollPosition: 'end',
      headerId: 'sub-session-start',
    })
    await env.flushMicrotasks()

    // Anchor m-1 stays at the exact same viewport offset (scrollTop shifted from 100 to 944).
    expect(viewport.scrollTop).toBe(944)
    expect(getItem(content, 'm-1').getBoundingClientRect().top).toBe(anchorBefore)
  })

  it('preserves reading position when prepending immediately after wheel or scrollbar takeover before rAF flushes', async () => {
    const { viewport, content } = await renderScroller({
      ids: makeIds(16, 28), // 12 * 80 = 960px, scrollTop = 360
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(360)

    // User clicks the viewport scrollbar (pointerdown on viewport -> synthetic wheel takeover)
    // without waiting for a rAF commitScrollState before a pending prepend commits.
    viewport.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true, button: 0 }))
    // Scrollbar takeover sets free-scrolling; do NOT flush animation frames yet.
    const anchorBefore = getItem(content, 'm-20').getBoundingClientRect().top

    await renderScroller({
      ids: makeIds(0, 28), // +16 * 80 = +1280px prepended
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    // Must preserve the current position via prepend anchor (360 + 1280 = 1640) rather than
    // losing the anchor and flashing the top.
    expect(viewport.scrollTop).toBe(1640)
    expect(getItem(content, 'm-20').getBoundingClientRect().top).toBe(anchorBefore)
  })

  it('preserves reading position when prepending immediately after scroll-key takeover before rAF flushes', async () => {
    const { viewport, content } = await renderScroller({
      ids: makeIds(16, 28), // 12 * 80 = 960px, scrollTop = 360
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(360)

    // Scroll key (e.g. Shift+ArrowUp) triggers userScrollIntent immediately without flushing rAF.
    viewport.dispatchEvent(new FakeEvent('keydown', { bubbles: true, key: 'ArrowUp' }))
    const anchorBefore = getItem(content, 'm-21').getBoundingClientRect().top

    await renderScroller({
      ids: makeIds(0, 28), // +1280px prepended
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    expect(viewport.scrollTop).toBe(1640)
    expect(getItem(content, 'm-21').getBoundingClientRect().top).toBe(anchorBefore)
  })

  it('captures a prepend anchor and stays in place when autoScroll turns off via keyboard selection', async () => {
    // Starts resting at the bottom in following-bottom mode (no pointerdown / wheel).
    const { viewport, content } = await renderScroller({
      ids: makeIds(16, 28), // 12 * 80 = 960px, scrollTop = 360
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(360)

    // Keyboard selection (e.g. Shift+ArrowRight or Cmd+A) flips autoScroll to false without wheel.
    await renderScroller({
      ids: makeIds(16, 28),
      autoScroll: false,
      defaultScrollPosition: 'end',
    })

    const selectedItemTopBefore = getItem(content, 'm-25').getBoundingClientRect().top

    // Older history prepends while the keyboard selection holds autoScroll=false.
    await renderScroller({
      ids: makeIds(0, 28), // +1280px prepended above
      autoScroll: false,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    // Selected item stays pinned at the exact same viewport offset (scrollTop 360 -> 1640).
    expect(viewport.scrollTop).toBe(1640)
    expect(getItem(content, 'm-25').getBoundingClientRect().top).toBe(selectedItemTopBefore)

    // While selection is still held, streaming appends new items below: viewport stays put and
    // exposes data-scrollable="... end" so JumpToLatest can appear.
    await renderScroller({
      ids: makeIds(0, 34), // +6 * 80 = +480px appended below
      autoScroll: false,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()
    env.flushAnimationFrames()

    expect(viewport.scrollTop).toBe(1640)
    expect(getItem(content, 'm-25').getBoundingClientRect().top).toBe(selectedItemTopBefore)
    expect(viewport.getAttribute('data-scrollable') ?? '').toContain('end')

    // Clearing the selection (autoScroll=true) while scrolled away from the new bottom must NOT
    // yank the reader to the end (matches pointer-selection behavior).
    await renderScroller({
      ids: makeIds(0, 34),
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()
    env.flushAnimationFrames()

    expect(viewport.scrollTop).toBe(1640)
    expect(getItem(content, 'm-25').getBoundingClientRect().top).toBe(selectedItemTopBefore)
  })

  it('resumes following-bottom automatically when keyboard selection clears while still at the bottom', async () => {
    const { viewport } = await renderScroller({
      ids: makeIds(0, 12), // 960px, scrollTop = 360
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(360)

    // Hold with keyboard selection, then clear selection while still resting at the bottom.
    await renderScroller({
      ids: makeIds(0, 12),
      autoScroll: false,
      defaultScrollPosition: 'end',
    })
    await renderScroller({
      ids: makeIds(0, 12),
      autoScroll: true,
      defaultScrollPosition: 'end',
    })

    // Subsequent streamed message follows the bottom automatically.
    await renderScroller({
      ids: makeIds(0, 14), // +160px -> 1120px, bottom = 520
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    expect(viewport.scrollTop).toBe(520)
  })

  it('clears stale prepend anchors when re-entering following-bottom so later prepends never drift', async () => {
    const { viewport, content } = await renderScroller({
      ids: makeIds(20, 40), // 20 * 80 = 1600px, bottom = 1000
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(1000)

    // 1. User scrolls up to m-22 (records prepend anchor while free-scrolling).
    viewport.dispatchEvent(new FakeWheelEvent('wheel', { bubbles: true }))
    viewport.scrollTop = 160
    viewport.dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
    env.flushAnimationFrames()

    // 2. User scrolls back down to the bottom (re-enters following-bottom).
    viewport.scrollTop = 1000
    viewport.dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
    env.flushAnimationFrames()

    // 3. While following-bottom, an older batch prepends (+800px -> scrollHeight 2400, bottom 1800).
    //    Notice 1800 > 2 * 600 clientHeight.
    await renderScroller({
      ids: makeIds(10, 40),
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()
    env.flushAnimationFrames()
    expect(viewport.scrollTop).toBe(1800)

    // 4. User now pauses autoScroll (keyboard selection) and another older batch prepends (+800px).
    await renderScroller({
      ids: makeIds(10, 40),
      autoScroll: false,
      defaultScrollPosition: 'end',
    })
    const topBefore = getItem(content, 'm-33').getBoundingClientRect().top

    await renderScroller({
      ids: makeIds(0, 40), // +800px -> scrollHeight 3200
      autoScroll: false,
      defaultScrollPosition: 'end',
    })
    await env.flushMicrotasks()

    // Must shift by exactly +800px (1800 -> 2600), with zero drift from the earlier anchor.
    expect(viewport.scrollTop).toBe(2600)
    expect(getItem(content, 'm-33').getBoundingClientRect().top).toBe(topBefore)
  })

  it('skips item layout reads during streaming appends while following-bottom', async () => {
    const { viewport } = await renderScroller({
      ids: makeIds(0, 20), // 1600px, bottom = 1000
      autoScroll: true,
      defaultScrollPosition: 'end',
    })
    expect(viewport.scrollTop).toBe(1000)

    env.resetRectReads()
    for (let next = 21; next <= 25; next++) {
      await renderScroller({
        ids: makeIds(0, next),
        autoScroll: true,
        defaultScrollPosition: 'end',
      })
      await env.flushMicrotasks()
      env.flushResizeObservers()
      env.flushAnimationFrames()
    }

    expect(viewport.scrollTop).toBe(25 * 80 - 600)
    expect(env.totalItemRectReads).toBe(0)
  })
})
