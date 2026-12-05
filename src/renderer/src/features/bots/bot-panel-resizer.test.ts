import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size
    },
  }
}

class FakeNode {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9

  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  ownerDocument: FakeDocument | null
  attrs = new Map<string, string>()
  style: Record<string, unknown> & {
    setProperty: (name: string, value: string) => void
    removeProperty: (name: string) => void
  } = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  dataset: Record<string, string> = {}
  listeners = new Map<string, Set<(event: unknown) => void>>()
  capturedPointers = new Set<number>()
  text = ''
  clientWidth = 0
  offsetWidth = 0
  rectWidth = 0

  constructor(nodeType: number, nodeName: string, doc: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    if (nodeType === FakeNode.ELEMENT_NODE) {
      this.tagName = nodeName
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    this.ownerDocument = doc
  }

  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get nodeValue() {
    return this.text
  }
  set nodeValue(v: string) {
    this.text = String(v)
  }
  get textContent(): string {
    if (this.nodeType === FakeNode.TEXT_NODE) return this.text
    return this.childNodes.map((child) => child.textContent).join('')
  }
  set textContent(v: string) {
    this.childNodes = []
    if (v) this.appendChild(new FakeNode(FakeNode.TEXT_NODE, '#text', this.ownerDocument))
    if (this.childNodes[0]) this.childNodes[0].text = String(v)
  }
  get className() {
    return this.attrs.get('class') ?? ''
  }
  set className(value: string) {
    this.attrs.set('class', value)
  }

  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    this.childNodes.splice(idx < 0 ? this.childNodes.length : idx, 0, child)
    return child
  }
  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value))
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[key] = String(value)
    }
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null
  }
  removeAttribute(name: string) {
    this.attrs.delete(name)
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      delete this.dataset[key]
    }
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn)
  }
  dispatchEvent(event: Record<string, unknown>) {
    const type = String(event.type)
    const evt = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this._stopped = true
      },
      _stopped: false,
      target: this as FakeNode,
      currentTarget: this as FakeNode,
      ...event,
    }
    const invoke = (node: FakeNode) => {
      evt.currentTarget = node
      for (const fn of [...(node.listeners.get(type) ?? [])]) {
        fn(evt)
      }
    }
    invoke(this)
    let node = evt.bubbles && !evt._stopped ? this.parentNode : null
    while (node) {
      invoke(node)
      if (!evt.bubbles || evt._stopped) break
      node = node.parentNode
    }
    return !evt.defaultPrevented
  }
  setPointerCapture(pointerId: number) {
    this.capturedPointers.add(pointerId)
  }
  hasPointerCapture(pointerId: number) {
    return this.capturedPointers.has(pointerId)
  }
  releasePointerCapture(pointerId: number) {
    this.capturedPointers.delete(pointerId)
  }
  getBoundingClientRect() {
    return {
      width: this.rectWidth || this.offsetWidth || this.clientWidth,
      height: 600,
      top: 0,
      left: 0,
      right: this.rectWidth || this.offsetWidth || this.clientWidth,
      bottom: 600,
    }
  }
  find(predicate: (node: FakeNode) => boolean): FakeNode | null {
    if (predicate(this)) return this
    for (const child of this.childNodes) {
      const hit = child.find(predicate)
      if (hit) return hit
    }
    return null
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeNode
  body: FakeNode
  head: FakeNode
  defaultView: unknown = null

  constructor() {
    super(FakeNode.DOCUMENT_NODE, '#document', null)
    this.documentElement = new FakeNode(FakeNode.ELEMENT_NODE, 'HTML', this)
    this.head = new FakeNode(FakeNode.ELEMENT_NODE, 'HEAD', this)
    this.body = new FakeNode(FakeNode.ELEMENT_NODE, 'BODY', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.appendChild(this.documentElement)
  }

  createElement(tag: string) {
    return new FakeNode(FakeNode.ELEMENT_NODE, tag.toUpperCase(), this)
  }
  createTextNode(text: string) {
    const node = new FakeNode(FakeNode.TEXT_NODE, '#text', this)
    node.text = text
    return node
  }
  createComment(text: string) {
    const node = new FakeNode(FakeNode.COMMENT_NODE, '#comment', this)
    node.text = text
    return node
  }
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('bot panel width bounds, dragging, keyboard steps and persistence', () => {
  it('computes safe width bounds across wide, medium, narrow and degenerate viewports', async () => {
    vi.stubGlobal('localStorage', memoryStorage())
    const store = await import('@renderer/stores/bot-panel')

    expect(store.botPanelWidthBounds(1200)).toEqual({ min: 320, max: 840 })
    expect(store.clampBotPanelWidth(352, 1200)).toBe(352)
    expect(store.clampBotPanelWidth(120, 1200)).toBe(320)
    expect(store.clampBotPanelWidth(1100, 1200)).toBe(840)

    // 中等视口（800px）：至少为聊天区预留 MIN_BOT_CHAT_WIDTH（360px）。
    expect(store.botPanelWidthBounds(800)).toEqual({ min: 320, max: 440 })
    expect(store.clampBotPanelWidth(600, 800)).toBe(440)

    // 偏窄桌面视口（640px）：维持 320px 最小宽度底线，避免挤爆面板头部。
    expect(store.botPanelWidthBounds(640)).toEqual({ min: 320, max: 320 })
    expect(store.clampBotPanelWidth(352, 640)).toBe(320)

    // 极窄视口（500px）：不超过可用宽度的一半。
    expect(store.botPanelWidthBounds(500)).toEqual({ min: 250, max: 250 })
    expect(store.clampBotPanelWidth(352, 500)).toBe(250)

    // Invalid or zero available widths never return negative or NaN values.
    expect(store.botPanelWidthBounds(0)).toEqual({ min: 0, max: 0 })
    expect(store.botPanelWidthBounds(Number.NaN)).toEqual({ min: 0, max: 0 })
    expect(store.clampBotPanelWidth(352, 0)).toBe(0)
    expect(store.clampBotPanelWidth(Number.NaN, 1200)).toBe(store.DEFAULT_BOT_PANEL_WIDTH)
  })

  it('resolves horizontal drag deltas and keyboard steps for a right-hand panel', async () => {
    vi.stubGlobal('localStorage', memoryStorage())
    const store = await import('@renderer/stores/bot-panel')

    // Dragging left (negative deltaX) widens the right-side panel; dragging right narrows it.
    expect(store.dragBotPanelWidth(352, 1200, -100)).toBe(452)
    expect(store.dragBotPanelWidth(352, 1200, 20)).toBe(332)
    expect(store.dragBotPanelWidth(352, 1200, 500)).toBe(320)
    expect(store.dragBotPanelWidth(352, 1200, -900)).toBe(840)

    // Keyboard: ArrowLeft widens, ArrowRight narrows, Shift multiplies by 4, Home/End jump to bounds.
    expect(store.stepBotPanelWidth(352, 1200, 'ArrowLeft', false)).toBe(384)
    expect(store.stepBotPanelWidth(352, 1200, 'ArrowLeft', true)).toBe(480)
    expect(store.stepBotPanelWidth(352, 1200, 'ArrowRight', false)).toBe(320)
    expect(store.stepBotPanelWidth(352, 1200, 'Home', false)).toBe(320)
    expect(store.stepBotPanelWidth(352, 1200, 'End', false)).toBe(840)
    expect(store.stepBotPanelWidth(352, 1200, 'Enter', false)).toBeUndefined()
  })

  it('persists custom widths alongside closed/view, clears width on reset, and sanitizes corrupt saves', async () => {
    const storage = memoryStorage({
      'bot-panel': JSON.stringify({
        closed: { 'bot-closed': true },
        view: { 'bot-1': 'memory' },
        width: 480.6,
      }),
    })
    vi.stubGlobal('localStorage', storage)
    const first = await import('@renderer/stores/bot-panel')

    expect(first.useBotPanelStore.getState().width).toBe(481)
    expect(first.useBotPanelStore.getState().closed).toEqual({ 'bot-closed': true })
    expect(first.useBotPanelStore.getState().view).toEqual({ 'bot-1': 'memory' })

    first.setBotPanelWidth(520)
    expect(first.useBotPanelStore.getState().width).toBe(520)
    expect(JSON.parse(storage.store.get('bot-panel')!)).toEqual({
      closed: { 'bot-closed': true },
      view: { 'bot-1': 'memory' },
      width: 520,
    })

    // Resetting restores default width and omits width from the saved payload while keeping closed/view.
    first.resetBotPanelWidth()
    expect(first.useBotPanelStore.getState().width).toBe(first.DEFAULT_BOT_PANEL_WIDTH)
    expect(JSON.parse(storage.store.get('bot-panel')!)).toEqual({
      closed: { 'bot-closed': true },
      view: { 'bot-1': 'memory' },
    })

    // 历史保存的过窄宽度（如 280px）在读取时自动钳位至新的最小宽度 320px。
    vi.resetModules()
    vi.stubGlobal(
      'localStorage',
      memoryStorage({ 'bot-panel': JSON.stringify({ closed: {}, view: {}, width: 280 }) }),
    )
    const clamped = await import('@renderer/stores/bot-panel')
    expect(clamped.useBotPanelStore.getState().width).toBe(320)

    // Corrupt or legacy payloads fall back safely to the default width.
    for (const bad of [null, 'wide', -50, 0, Number.NaN]) {
      vi.resetModules()
      vi.stubGlobal(
        'localStorage',
        memoryStorage({ 'bot-panel': JSON.stringify({ closed: {}, view: {}, width: bad }) }),
      )
      const reloaded = await import('@renderer/stores/bot-panel')
      expect(reloaded.useBotPanelStore.getState().width).toBe(reloaded.DEFAULT_BOT_PANEL_WIDTH)
    }
  })
})

describe('ResizableBotPanel DOM interaction', () => {
  async function mountHarness(initialWidth?: number) {
    const storage = memoryStorage(
      initialWidth !== undefined
        ? { 'bot-panel': JSON.stringify({ closed: {}, view: {}, width: initialWidth }) }
        : {},
    )
    const doc = new FakeDocument()
    const FakeIFrame = class extends FakeNode {}
    const FakeShadowRoot = class extends FakeNode {}
    const win = {
      document: doc,
      navigator: { userAgent: 'node' },
      location: { href: 'http://localhost/' },
      Node: FakeNode,
      Element: FakeNode,
      HTMLElement: FakeNode,
      SVGElement: FakeNode,
      Document: FakeDocument,
      HTMLIFrameElement: FakeIFrame,
      ShadowRoot: FakeShadowRoot,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    doc.defaultView = win
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNode)
    vi.stubGlobal('Element', FakeNode)
    vi.stubGlobal('HTMLElement', FakeNode)
    vi.stubGlobal('SVGElement', FakeNode)
    vi.stubGlobal('Document', FakeDocument)
    vi.stubGlobal('HTMLIFrameElement', FakeIFrame)
    vi.stubGlobal('ShadowRoot', FakeShadowRoot)

    const store = await import('@renderer/stores/bot-panel')
    const { ResizableBotPanel } = await import('./bot-panel-resizer')

    const host = doc.createElement('div')
    doc.body.appendChild(host)
    const containerRef = createRef<HTMLDivElement>()
    const root: Root = createRoot(host as unknown as Element)

    const render = async (mounted = true) => {
      await act(async () => {
        root.render(
          createElement(
            'div',
            { ref: containerRef, className: 'kbw-page' },
            mounted
              ? createElement(ResizableBotPanel, {
                  containerRef,
                  children: createElement('div', { 'data-panel-body': '' }, 'panel'),
                })
              : null,
          ),
        )
      })
    }

    await render(true)
    const container = containerRef.current as unknown as FakeNode
    const separator = container.find((node) => node.getAttribute('role') === 'separator')!
    const col = container.find((node) => node.className.includes('kbp-col'))!

    const setGeometry = (opts: { containerWidth: number; gap?: number; colWidth: number }) => {
      container.clientWidth = opts.containerWidth
      container.offsetWidth = opts.containerWidth
      container.rectWidth = opts.containerWidth
      separator.offsetWidth = opts.gap ?? 8
      col.rectWidth = opts.colWidth
    }

    const cleanup = async () => {
      await act(async () => {
        root.unmount()
      })
    }

    return { storage, store, container, separator, col, setGeometry, render, cleanup }
  }

  it('drags live via --kbp-w, commits on pointerup, and resets on double-click', async () => {
    const h = await mountHarness()
    try {
      h.setGeometry({ containerWidth: 1208, gap: 8, colWidth: 352 })
      expect(h.col.style['--kbp-w']).toBe('352px')
      expect(h.separator.className).toContain('kp-resizer')
      expect(h.separator.className).toContain('app-region-no-drag')

      // Non-primary button is ignored.
      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointerdown', button: 2, pointerId: 1, clientX: 800 })
      })
      expect(h.container.dataset.resizing).toBeUndefined()

      // Left drag (negative deltaX) widens the panel live without committing until pointerup.
      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 800 })
      })
      expect(h.container.dataset.resizing).toBe('')
      expect(h.separator.getAttribute('data-separator')).toBe('active')
      expect(h.separator.hasPointerCapture(1)).toBe(true)

      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 680 })
      })
      expect(h.col.style['--kbp-w']).toBe('472px')
      expect(h.separator.getAttribute('aria-valuenow')).toBe('472')
      expect(h.store.useBotPanelStore.getState().width).toBe(352)

      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 680 })
      })
      expect(h.container.dataset.resizing).toBeUndefined()
      expect(h.separator.getAttribute('data-separator')).toBeNull()
      expect(h.separator.hasPointerCapture(1)).toBe(false)
      expect(h.store.useBotPanelStore.getState().width).toBe(472)
      expect(JSON.parse(h.storage.store.get('bot-panel')!).width).toBe(472)

      // Double-clicking restores the default 352px width.
      await act(async () => {
        h.separator.dispatchEvent({ type: 'dblclick' })
      })
      expect(h.store.useBotPanelStore.getState().width).toBe(352)
      expect(h.col.style['--kbp-w']).toBe('352px')
    } finally {
      await h.cleanup()
    }
  })

  it('starts dragging from the rendered clamped width without deadzone and reverts on pointercancel', async () => {
    // Stored width is 600px, but the narrow container currently clamps rendered width to 440px.
    const h = await mountHarness(600)
    try {
      h.setGeometry({ containerWidth: 808, gap: 8, colWidth: 440 })

      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 360 })
      })
      // Moving 20px right immediately narrows from 440px to 420px (no 160px deadzone).
      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointermove', pointerId: 2, clientX: 380 })
      })
      expect(h.col.style['--kbp-w']).toBe('420px')

      // Pointer cancel restores the pre-drag stored width and clears resizing state.
      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointercancel', pointerId: 2 })
      })
      expect(h.container.dataset.resizing).toBeUndefined()
      expect(h.store.useBotPanelStore.getState().width).toBe(600)
      expect(h.col.style['--kbp-w']).toBe('600px')
    } finally {
      await h.cleanup()
    }
  })

  it('supports keyboard resizing and cleans up resizing state on mid-drag unmount', async () => {
    const h = await mountHarness()
    try {
      h.setGeometry({ containerWidth: 1208, gap: 8, colWidth: 352 })

      await act(async () => {
        h.separator.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', shiftKey: false })
      })
      expect(h.store.useBotPanelStore.getState().width).toBe(384)
      expect(h.separator.getAttribute('aria-valuenow')).toBe('384')

      h.setGeometry({ containerWidth: 1208, gap: 8, colWidth: 384 })
      await act(async () => {
        h.separator.dispatchEvent({ type: 'keydown', key: 'Home', shiftKey: false })
      })
      expect(h.store.useBotPanelStore.getState().width).toBe(320)

      h.setGeometry({ containerWidth: 1208, gap: 8, colWidth: 320 })
      await act(async () => {
        h.separator.dispatchEvent({ type: 'keydown', key: 'End', shiftKey: false })
      })
      expect(h.store.useBotPanelStore.getState().width).toBe(840)

      // Unmounting mid-drag cleans up container data-resizing cleanly.
      h.setGeometry({ containerWidth: 1208, gap: 8, colWidth: 840 })
      await act(async () => {
        h.separator.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 360 })
      })
      expect(h.container.dataset.resizing).toBe('')
      await h.render(false)
      expect(h.container.dataset.resizing).toBeUndefined()
    } finally {
      await h.cleanup()
    }
  })
})
