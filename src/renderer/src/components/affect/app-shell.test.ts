import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppShell } from './app-shell'

interface FakeEvent {
  type: string
  key?: string
  target: FakeDomNode | FakeDocument | null
  currentTarget: FakeDomNode | FakeDocument | null
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

class FakeNodeBase {}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className = ''
  ownerDocument: FakeDocument | null
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  } = Object.assign({} as Record<string, string>, {
    setProperty(this: Record<string, string>, k: string, v: string) {
      this[k] = v
    },
    removeProperty(this: Record<string, string>, k: string) {
      delete this[k]
    },
  })
  listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  inert = false
  customWidth?: number

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeName = name
    this.nodeType = nodeType
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  get offsetWidth(): number {
    return this.customWidth ?? this.ownerDocument?.viewportWidth ?? 390
  }

  get offsetHeight(): number {
    return 40
  }

  setAttribute(attr: string, value: string): void {
    this.attributes.set(attr, String(value))
    if (attr === 'class') this.className = String(value)
    if (attr === 'inert') this.inert = true
  }

  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
    if (attr === 'class') this.className = ''
    if (attr === 'inert') this.inert = false
  }

  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
  }

  hasAttribute(attr: string): boolean {
    if (attr === 'inert') return this.inert || this.attributes.has('inert')
    return this.attributes.has(attr)
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  addEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const map = capture ? this.captureListeners : this.listeners
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture = false): void {
    const map = capture ? this.captureListeners : this.listeners
    map.get(type)?.delete(fn)
  }

  contains(other: unknown): boolean {
    let cur = other as FakeDomNode | null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }

  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }

  querySelector(): FakeDomNode | null {
    return null
  }

  querySelectorAll(): FakeDomNode[] {
    return []
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    if (this.tagName === 'STYLE') return ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

interface FakeDocument {
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  activeElement: FakeDomNode | null
  defaultView: unknown
  viewportWidth: number
  bubbleListeners: Map<string, Set<(event: FakeEvent) => void>>
  captureListeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  querySelector(): FakeDomNode | null
  querySelectorAll(): FakeDomNode[]
  addEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
  dispatchKeyDown(key: string): FakeEvent
}

function createFakeDom(viewportWidth = 390): { doc: FakeDocument; container: FakeDomNode } {
  const bubbleListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    activeElement: null,
    defaultView: null,
    viewportWidth,
    bubbleListeners,
    captureListeners,
    createElement: (tag: string) => new FakeDomNode(tag, 1, doc),
    createElementNS: (ns: string, tag: string) => {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode: (text: string) => {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment: (text: string) => {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn, capture = false) {
      const map = capture ? captureListeners : bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn, capture = false) {
      const map = capture ? captureListeners : bubbleListeners
      map.get(type)?.delete(fn)
    },
    dispatchKeyDown(key: string) {
      const event: FakeEvent = {
        type: 'keydown',
        key,
        target: doc.body,
        currentTarget: doc,
        bubbles: true,
        cancelable: true,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() {
          event.defaultPrevented = true
        },
        stopPropagation() {
          event.propagationStopped = true
        },
      }
      for (const fn of [...(captureListeners.get('keydown') ?? [])]) fn(event)
      for (const fn of [...(bubbleListeners.get('keydown') ?? [])]) fn(event)
      return event
    },
  }
  const html = doc.createElement('html')
  const head = doc.createElement('head')
  const body = doc.createElement('body')
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  const container = doc.createElement('div')
  body.appendChild(container)
  return { doc, container }
}

function click(node: FakeDomNode): void {
  const event: FakeEvent = {
    type: 'click',
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
  }
  const doc = node.ownerDocument
  const path: FakeDomNode[] = []
  for (let cur: FakeDomNode | null = node; cur; cur = cur.parentNode) path.push(cur)
  for (let i = 0; i < path.length; i++) {
    const cur = path[i]!
    for (const fn of [...(cur.listeners.get('click') ?? [])]) {
      event.currentTarget = cur
      fn(event)
      if (event.propagationStopped) return
    }
  }
  if (doc) {
    for (const fn of [...(doc.bubbleListeners.get('click') ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return
    }
  }
}

function findNode(
  root: FakeDomNode,
  predicate: (node: FakeDomNode) => boolean,
): FakeDomNode | undefined {
  if (predicate(root)) return root
  for (const child of root.childNodes) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return undefined
}

const resizeCallbacks = new Set<() => void>()

class FakeResizeObserver {
  private cb: () => void
  constructor(cb: () => void) {
    this.cb = cb
  }
  observe(): void {
    resizeCallbacks.add(this.cb)
  }
  disconnect(): void {
    resizeCallbacks.delete(this.cb)
  }
}

let root: Root | null = null

beforeEach(() => {
  vi.useFakeTimers()
  resizeCallbacks.clear()
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setupDom(viewportWidth = 390) {
  const { doc, container } = createFakeDom(viewportWidth)
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (fn: TimerHandler, delay?: number) =>
      globalThis.setTimeout(fn as () => void, delay),
    clearTimeout: (id?: number) => globalThis.clearTimeout(id),
  }
  doc.defaultView = win
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Element', FakeElementBase)
  vi.stubGlobal('HTMLElement', FakeElementBase)
  vi.stubGlobal('Document', FakeDocumentBase)
  vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  return { doc, container }
}

describe('AppShell narrow drawer exit guard and Escape isolation (#3398)', () => {
  it('keeps main inert and marks overlay-closing until the 380ms drawer exit animation finishes', () => {
    const { container } = setupDom(390)
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(AppShell, {
          drawer: true,
          onDrawerChange: () => undefined,
          sideCards: false,
          children: createElement('button', { type: 'button', 'data-stop': '' }, 'Stop'),
        }),
      )
    })

    const app = findNode(container, (node) => node.className.includes('ui-as-app'))
    const main = findNode(container, (node) => node.tagName === 'MAIN')
    expect(app).toBeDefined()
    expect(main).toBeDefined()
    expect(main!.hasAttribute('inert')).toBe(true)

    // Dismiss the narrow sidebar drawer.
    act(() => {
      root!.render(
        createElement(AppShell, {
          drawer: false,
          onDrawerChange: () => undefined,
          sideCards: false,
          children: createElement('button', { type: 'button', 'data-stop': '' }, 'Stop'),
        }),
      )
    })

    // Immediately after drawer flips false and throughout the 380ms exit slide, main stays inert.
    expect(main!.hasAttribute('inert')).toBe(true)
    expect(app!.hasAttribute('data-overlay-closing')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(379)
    })
    expect(main!.hasAttribute('inert')).toBe(true)
    expect(app!.hasAttribute('data-overlay-closing')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(main!.hasAttribute('inert')).toBe(false)
    expect(app!.hasAttribute('data-overlay-closing')).toBe(false)
  })

  it('clears the closing guard if the narrow drawer reopens before the exit timer finishes', () => {
    const { container } = setupDom(390)
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(AppShell, {
          drawer: true,
          onDrawerChange: () => undefined,
          sideCards: false,
          children: createElement('div', null, 'Main'),
        }),
      )
    })
    const app = findNode(container, (node) => node.className.includes('ui-as-app'))!
    const main = findNode(container, (node) => node.tagName === 'MAIN')!

    act(() => {
      root!.render(
        createElement(AppShell, {
          drawer: false,
          onDrawerChange: () => undefined,
          sideCards: false,
          children: createElement('div', null, 'Main'),
        }),
      )
    })
    expect(app.hasAttribute('data-overlay-closing')).toBe(true)
    expect(main.hasAttribute('inert')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(200)
      root!.render(
        createElement(AppShell, {
          drawer: true,
          onDrawerChange: () => undefined,
          sideCards: false,
          children: createElement('div', null, 'Main'),
        }),
      )
    })
    expect(app.hasAttribute('data-overlay-closing')).toBe(false)
    expect(main.hasAttribute('inert')).toBe(true)

    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(main.hasAttribute('inert')).toBe(true)
  })

  it('calls preventDefault on Escape when closing the narrow right panel and setup guide', () => {
    const { doc, container } = setupDom(390)
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(AppShell, {
          drawer: false,
          onDrawerChange: () => undefined,
          panel: createElement('div', null, 'Panel body'),
          sideCards: true,
          children: createElement('div', null, 'Main'),
        }),
      )
    })

    // Open the narrow right panel via its toggle button, then dismiss with Escape.
    const openPanelBtn = findNode(container, (node) => node.className.includes('ui-as-panel-open'))
    expect(openPanelBtn).toBeDefined()
    act(() => {
      click(openPanelBtn!)
    })

    const app = findNode(container, (node) => node.className.includes('ui-as-app'))
    expect(app?.getAttribute('data-panel')).toBe('open')

    let panelEscape!: FakeEvent
    act(() => {
      panelEscape = doc.dispatchKeyDown('Escape')
    })
    expect(panelEscape.defaultPrevented).toBe(true)
    expect(app?.getAttribute('data-panel')).toBe('closed')

    // Open the setup guide, then dismiss with Escape and ensure defaultPrevented is set.
    const openGuideBtn = findNode(container, (node) => node.className.includes('ui-as-steps'))
    expect(openGuideBtn).toBeDefined()
    act(() => {
      click(openGuideBtn!)
    })

    let guideEscape!: FakeEvent
    act(() => {
      guideEscape = doc.dispatchKeyDown('Escape')
    })
    expect(guideEscape.defaultPrevented).toBe(true)
  })
})
