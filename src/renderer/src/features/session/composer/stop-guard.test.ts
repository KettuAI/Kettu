import {
  act,
  cloneElement,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  Trans: () => null,
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipContent: () => null,
  TooltipTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render && isValidElement(render) ? cloneElement(render, undefined, children) : null,
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuItem: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  formatShortcut: (s: string) => s,
}))

interface FakeEvent {
  type: string
  target: FakeDomNode | null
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
  style: Record<string, string> = {}
  listeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeName = name
    this.nodeType = nodeType
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  setAttribute(attr: string, value: string): void {
    this.attributes.set(attr, String(value))
  }
  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
  }
  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
  }
  hasAttribute(attr: string): boolean {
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
  addEventListener(type: string, fn: (event: FakeEvent) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(fn)
  }
  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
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
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

function createFakeDom(): { doc: FakeDocument; container: FakeDomNode } {
  const listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    activeElement: null,
    defaultView: null,
    listeners,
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
    addEventListener(type, fn) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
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

function clickNode(node: FakeDomNode): void {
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
    for (const fn of [...(doc.listeners.get('click') ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return
    }
  }
}

function findStopButton(root: FakeDomNode): FakeDomNode | undefined {
  if (root.hasAttribute('data-stop')) return root
  for (const child of root.childNodes) {
    const found = findStopButton(child)
    if (found) return found
  }
  return undefined
}

let root: Root | null = null

beforeEach(() => {
  vi.useFakeTimers()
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

describe('StopButton post-drawer-close and post-navigation guard (#3398)', () => {
  it('blocks tap-through Stop clicks for 400ms after closing sidebarDrawer or switching sessions, then allows intentional clicks', async () => {
    const { doc, container } = createFakeDom()
    const storage = new Map<string, string>()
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
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('Document', FakeDocumentBase)
    vi.stubGlobal('HTMLIFrameElement', FakeElementBase)

    const { openSession, useViewStore } = await import('@renderer/stores/view')
    const { StopButton } = await import('./send-button')

    const onStop = vi.fn()
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(StopButton, { onStop }))
    })

    const stopBtn = findStopButton(container)
    expect(stopBtn).toBeDefined()

    // Without a recent drawer dismissal or session switch, Stop works immediately.
    act(() => {
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(1)

    // Closing the narrow sidebar drawer arms the 400ms tap-through guard.
    act(() => {
      useViewStore.setState({ sidebarDrawer: true })
      useViewStore.setState({ sidebarDrawer: false })
    })
    act(() => {
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(1)

    act(() => {
      vi.advanceTimersByTime(399)
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(1)

    act(() => {
      vi.advanceTimersByTime(1)
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(2)

    // Switching sessions via openSession also arms the 400ms accidental-tap guard.
    act(() => {
      openSession('running-session-2', '/tmp/project')
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(2)

    act(() => {
      vi.advanceTimersByTime(400)
      clickNode(stopBtn!)
    })
    expect(onStop).toHaveBeenCalledTimes(3)
  })
})
