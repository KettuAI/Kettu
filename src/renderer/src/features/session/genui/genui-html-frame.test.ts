import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GenUiHtmlFrame, type GenUiHtmlFrameProps } from './genui-html-frame'

interface FakeIframeWindow {
  postMessage: ReturnType<typeof vi.fn>
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  listeners: Map<string, Set<(...args: unknown[]) => void>>
  contentWindow?: FakeIframeWindow
  src?: string
  srcdoc?: string
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, listener: (...args: unknown[]) => void): void
  removeEventListener(type: string, listener: (...args: unknown[]) => void): void
  dispatchEvent(event: { type: string }): boolean
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
  [key: string]: unknown
}

class FakeDomBase {}

interface FakeDocument {
  nodeType: number
  nodeName: string
  documentElement: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  createElement(tag: string): FakeNode
  createElementNS(_ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(type: string, listener: (...args: unknown[]) => void): void
  removeEventListener(type: string, listener: (...args: unknown[]) => void): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  HTMLElement: typeof FakeDomBase
  SVGElement: typeof FakeDomBase
  Element: typeof FakeDomBase
  Node: typeof FakeDomBase
  Document: typeof FakeDomBase
  HTMLIFrameElement: typeof FakeDomBase
  ShadowRoot: typeof FakeDomBase
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  getComputedStyle: () => { getPropertyValue: (name: string) => string }
  matchMedia: () => { matches: boolean }
  addEventListener(type: string, listener: (event: MessageEvent) => void): void
  removeEventListener(type: string, listener: (event: MessageEvent) => void): void
  dispatchMessage(event: { source: unknown; data: unknown }): void
  kettu?: Record<string, unknown>
}

interface MutationRecordLike {
  target: FakeNode
}

function createFakeEnv(kettu?: Record<string, unknown>) {
  const messageListeners = new Set<(event: MessageEvent) => void>()
  const mutationCallbacks = new Set<(records: MutationRecordLike[]) => void>()

  class FakeMutationObserver {
    constructor(private readonly callback: (records: MutationRecordLike[]) => void) {}
    observe(): void {
      mutationCallbacks.add(this.callback)
    }
    disconnect(): void {
      mutationCallbacks.delete(this.callback)
    }
  }

  const makeNode = (
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument | null,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const dataset: Record<string, string> = {}
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const upper = nodeName.toUpperCase()
    const node: FakeNode = {
      nodeType,
      nodeName: upper,
      ...(nodeType === 1 ? { tagName: upper } : {}),
      childNodes,
      parentNode: null,
      ownerDocument,
      style: {},
      dataset,
      attributes,
      listeners,
      ...(upper === 'IFRAME' ? { contentWindow: { postMessage: vi.fn() } } : {}),
      setAttribute(name: string, value: string) {
        const lower = name.toLowerCase()
        const str = String(value)
        attributes.set(lower, str)
        if (lower === 'src') node.src = str
        if (lower === 'srcdoc') node.srcdoc = str
        if (lower.startsWith('data-')) {
          const camel = lower.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          dataset[camel] = str
        }
      },
      removeAttribute(name: string) {
        const lower = name.toLowerCase()
        attributes.delete(lower)
        if (lower === 'src') delete node.src
        if (lower === 'srcdoc') delete node.srcdoc
      },
      getAttribute(name: string) {
        return attributes.get(name.toLowerCase()) ?? null
      },
      hasAttribute(name: string) {
        return attributes.has(name.toLowerCase())
      },
      appendChild(child: FakeNode) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        childNodes.push(child)
        return child
      },
      insertBefore(child: FakeNode, ref: FakeNode | null) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        const idx = ref ? childNodes.indexOf(ref) : -1
        if (idx >= 0) childNodes.splice(idx, 0, child)
        else childNodes.push(child)
        return child
      },
      removeChild(child: FakeNode) {
        const idx = childNodes.indexOf(child)
        if (idx >= 0) childNodes.splice(idx, 1)
        child.parentNode = null
        return child
      },
      addEventListener(type: string, listener: (...args: unknown[]) => void) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type: string, listener: (...args: unknown[]) => void) {
        listeners.get(type)?.delete(listener)
      },
      dispatchEvent(event: { type: string }) {
        const synthetic = { target: node, currentTarget: node, ...event }
        for (const fn of [...(listeners.get(event.type) ?? [])]) fn(synthetic)
        return true
      },
      get firstChild() {
        return childNodes[0] ?? null
      },
      get lastChild() {
        return childNodes[childNodes.length - 1] ?? null
      },
      get textContent() {
        return childNodes
          .map((c) => (c.nodeType === 3 ? (c.nodeValue ?? '') : c.textContent))
          .join('')
      },
      set textContent(value: string) {
        childNodes.length = 0
        if (value) {
          const text = makeNode(3, '#text', ownerDocument)
          text.nodeValue = value
          text.parentNode = node
          childNodes.push(text)
        }
      },
    }
    return node
  }

  const fakeWindow = {
    navigator: { userAgent: 'node' },
    HTMLElement: FakeDomBase,
    SVGElement: FakeDomBase,
    Element: FakeDomBase,
    Node: FakeDomBase,
    Document: FakeDomBase,
    HTMLIFrameElement: FakeDomBase,
    ShadowRoot: FakeDomBase,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    getComputedStyle: () => ({
      getPropertyValue: (name: string) => (name === '--bg-app' ? '#111111' : ''),
    }),
    matchMedia: () => ({ matches: false }),
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') messageListeners.add(listener)
    },
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') messageListeners.delete(listener)
    },
    dispatchMessage(event: { source: unknown; data: unknown }) {
      for (const fn of [...messageListeners]) fn(event as MessageEvent)
    },
    ...(kettu ? { kettu } : {}),
  } as unknown as FakeWindow

  const fakeDocument: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: fakeWindow,
    createElement(tag: string) {
      return makeNode(1, tag, fakeDocument)
    },
    createElementNS(_ns: string, tag: string) {
      return makeNode(1, tag, fakeDocument)
    },
    createTextNode(text: string) {
      const n = makeNode(3, '#text', fakeDocument)
      n.nodeValue = text
      return n
    },
    createComment(text: string) {
      const n = makeNode(8, '#comment', fakeDocument)
      n.nodeValue = text
      return n
    },
    addEventListener() {},
    removeEventListener() {},
  }
  fakeDocument.documentElement = makeNode(1, 'html', fakeDocument)
  fakeDocument.documentElement.setAttribute('data-theme', 'light')
  fakeDocument.body = makeNode(1, 'body', fakeDocument)
  fakeWindow.document = fakeDocument

  const container = makeNode(1, 'div', fakeDocument)
  fakeDocument.body.appendChild(container)

  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('HTMLElement', FakeDomBase)
  vi.stubGlobal('SVGElement', FakeDomBase)
  vi.stubGlobal('Element', FakeDomBase)
  vi.stubGlobal('Node', FakeDomBase)
  vi.stubGlobal('Document', FakeDomBase)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)

  return {
    window: fakeWindow,
    document: fakeDocument,
    container,
    triggerThemeMutation(mode: 'light' | 'dark') {
      fakeDocument.documentElement.setAttribute('data-theme', mode)
      for (const cb of [...mutationCallbacks]) cb([{ target: fakeDocument.documentElement }])
    },
  }
}

function findIframe(node: FakeNode): FakeNode | null {
  if (node.tagName === 'IFRAME') return node
  for (const child of node.childNodes) {
    const found = findIframe(child)
    if (found) return found
  }
  return null
}

function extractToken(htmlDoc: string): string {
  const match = /var TOKEN = ("[^"]+")/.exec(htmlDoc)
  if (!match) throw new Error('Bridge token not found in generated HTML')
  return JSON.parse(match[1]!) as string
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

let activeRoot: Root | null = null

afterEach(async () => {
  if (activeRoot) {
    flushSync(() => activeRoot!.unmount())
    activeRoot = null
  }
  await flushMicrotasks()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function baseProps(overrides: Partial<GenUiHtmlFrameProps> = {}): GenUiHtmlFrameProps {
  return {
    title: 'Interactive widget',
    html: '<div id="app">Hello</div>',
    state: { count: 1 },
    readOnly: false,
    onStateChange: vi.fn(),
    onSubmit: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  }
}

describe('GenUiHtmlFrame', () => {
  it('uses isolated desktop main-process src (never srcDoc), bridges postMessage, syncs theme/state, and closes on update/unmount', async () => {
    const openedDocs: string[] = []
    let counter = 0
    const openFrame = vi.fn(async (doc: string) => {
      openedDocs.push(doc)
      counter++
      return `kettu-genui://${String(counter).padStart(32, '0')}/`
    })
    const closeFrame = vi.fn(async () => {})

    const env = createFakeEnv({
      client: 'desktop',
      genui: { openFrame, closeFrame },
    })

    const onStateChange = vi.fn()
    const onSubmit = vi.fn()
    const onDismiss = vi.fn()
    const props = baseProps({ onStateChange, onSubmit, onDismiss })

    activeRoot = createRoot(env.container as unknown as Element)
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, props))
    })

    // While openFrame is still pending, no iframe (no srcDoc, no about:blank) may mount.
    expect(openFrame).toHaveBeenCalledTimes(1)
    expect(findIframe(env.container)).toBeNull()

    await flushMicrotasks()

    const iframe = findIframe(env.container)
    expect(iframe).not.toBeNull()
    expect(iframe!.getAttribute('src')).toBe(`kettu-genui://${'0'.repeat(31)}1/`)
    expect(iframe!.hasAttribute('srcdoc')).toBe(false)
    expect(iframe!.srcdoc).toBeUndefined()
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts')
    expect(iframe!.getAttribute('allow')).toBe('')
    expect(iframe!.getAttribute('referrerpolicy')).toBe('no-referrer')

    const token = extractToken(openedDocs[0]!)
    expect(openedDocs[0]).toContain('<div id="app">Hello</div>')
    expect(openedDocs[0]).toContain('window.kettuGenUi')

    // Bidirectional bridge: messages from matching contentWindow and token are honored.
    flushSync(() => {
      env.window.dispatchMessage({
        source: iframe!.contentWindow,
        data: { channel: 'kettu-genui', token, type: 'resize', height: 420 },
      })
    })
    expect(iframe!.style.height).toBe('420px')

    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: { channel: 'kettu-genui', token, type: 'saveState', state: { count: 2 } },
    })
    expect(onStateChange).toHaveBeenCalledWith({ count: 2 })

    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: {
        channel: 'kettu-genui',
        token,
        type: 'submit',
        action: 'apply',
        label: 'Apply',
        summary: '2 items',
        state: { count: 2 },
        payload: { extra: 'yes' },
      },
    })
    expect(onSubmit).toHaveBeenCalledWith({
      action: 'apply',
      label: 'Apply',
      summary: '2 items',
      state: { count: 2 },
      payload: { extra: 'yes' },
    })

    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: { channel: 'kettu-genui', token, type: 'dismiss' },
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Messages from another window or wrong token are strictly ignored.
    env.window.dispatchMessage({
      source: { postMessage: vi.fn() },
      data: { channel: 'kettu-genui', token, type: 'dismiss' },
    })
    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: { channel: 'kettu-genui', token: 'wrong', type: 'dismiss' },
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Live state and readOnly updates post into the iframe without reloading it.
    flushSync(() => {
      activeRoot!.render(
        createElement(GenUiHtmlFrame, {
          ...props,
          state: { count: 5 },
          readOnly: true,
        }),
      )
    })
    expect(openFrame).toHaveBeenCalledTimes(1)
    expect(iframe!.contentWindow!.postMessage).toHaveBeenCalledWith(
      {
        channel: 'kettu-genui-host',
        token,
        type: 'state',
        state: { count: 5 },
        readOnly: true,
      },
      '*',
    )

    // While readOnly is true, mutating actions are ignored while resize still works.
    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: { channel: 'kettu-genui', token, type: 'saveState', state: { count: 9 } },
    })
    expect(onStateChange).toHaveBeenCalledTimes(1)
    flushSync(() => {
      env.window.dispatchMessage({
        source: iframe!.contentWindow,
        data: { channel: 'kettu-genui', token, type: 'resize', height: 500 },
      })
    })
    expect(iframe!.style.height).toBe('500px')

    // Live theme mutations post the updated theme into the iframe.
    env.triggerThemeMutation('dark')
    expect(iframe!.contentWindow!.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'kettu-genui-host',
        token,
        type: 'theme',
        theme: expect.objectContaining({ mode: 'dark' }),
      }),
      '*',
    )

    // Updating HTML closes the previous isolated URL and opens a fresh one.
    flushSync(() => {
      activeRoot!.render(
        createElement(GenUiHtmlFrame, {
          ...props,
          html: '<div id="app">Updated</div>',
        }),
      )
    })
    expect(closeFrame).toHaveBeenCalledWith(`kettu-genui://${'0'.repeat(31)}1/`)
    expect(openFrame).toHaveBeenCalledTimes(2)
    await flushMicrotasks()

    const updatedIframe = findIframe(env.container)
    expect(updatedIframe).not.toBeNull()
    expect(updatedIframe!.getAttribute('src')).toBe(`kettu-genui://${'0'.repeat(31)}2/`)
    expect(updatedIframe!.hasAttribute('srcdoc')).toBe(false)

    // Unmounting closes the active isolated URL.
    flushSync(() => {
      activeRoot!.unmount()
    })
    activeRoot = null
    expect(closeFrame).toHaveBeenCalledWith(`kettu-genui://${'0'.repeat(31)}2/`)
  })

  it('closes an in-flight desktop frame URL if unmounted before openFrame resolves and never falls back to srcDoc on error', async () => {
    let resolveOpen: ((url: string) => void) | null = null
    const openFrame = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveOpen = resolve
        }),
    )
    const closeFrame = vi.fn(async () => {})
    const env = createFakeEnv({
      client: 'desktop',
      genui: { openFrame, closeFrame },
    })

    activeRoot = createRoot(env.container as unknown as Element)
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, baseProps()))
    })
    flushSync(() => {
      activeRoot!.unmount()
    })
    activeRoot = null

    resolveOpen!(`kettu-genui://${'a'.repeat(32)}/`)
    await flushMicrotasks()
    expect(closeFrame).toHaveBeenCalledWith(`kettu-genui://${'a'.repeat(32)}/`)

    // When openFrame rejects on desktop, no srcDoc fallback iframe is ever rendered.
    const failingOpen = vi.fn(async () => {
      throw new Error('Rejected "genui:open-frame" call from untrusted sender')
    })
    const env2 = createFakeEnv({
      client: 'desktop',
      genui: { openFrame: failingOpen, closeFrame },
    })
    activeRoot = createRoot(env2.container as unknown as Element)
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, baseProps()))
    })
    await flushMicrotasks()
    expect(findIframe(env2.container)).toBeNull()
  })

  it('keeps using sandboxed srcDoc on the web client where no desktop IPC exists', () => {
    const env = createFakeEnv({ client: 'web' })
    const onStateChange = vi.fn()

    activeRoot = createRoot(env.container as unknown as Element)
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, baseProps({ onStateChange })))
    })

    const iframe = findIframe(env.container)
    expect(iframe).not.toBeNull()
    expect(iframe!.hasAttribute('src')).toBe(false)
    const srcDoc = iframe!.getAttribute('srcdoc') ?? iframe!.srcdoc
    expect(srcDoc).toContain('<div id="app">Hello</div>')
    expect(srcDoc).toContain('window.kettuGenUi')
    expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts')

    const token = extractToken(srcDoc!)
    env.window.dispatchMessage({
      source: iframe!.contentWindow,
      data: { channel: 'kettu-genui', token, type: 'saveState', state: { count: 3 } },
    })
    expect(onStateChange).toHaveBeenCalledWith({ count: 3 })
  })

  it('re-syncs state on iframe load if state changed while the desktop isolated frame was opening', async () => {
    let resolveOpen: ((url: string) => void) | null = null
    let openedDoc = ''
    const openFrame = vi.fn(
      (doc: string) =>
        new Promise<string>((resolve) => {
          openedDoc = doc
          resolveOpen = resolve
        }),
    )
    const closeFrame = vi.fn(async () => {})
    const env = createFakeEnv({
      client: 'desktop',
      genui: { openFrame, closeFrame },
    })

    const props = baseProps({ state: { count: 1 } })
    activeRoot = createRoot(env.container as unknown as Element)
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, props))
    })

    // State updates while openFrame is still resolving (iframe not mounted yet).
    flushSync(() => {
      activeRoot!.render(createElement(GenUiHtmlFrame, { ...props, state: { count: 7 } }))
    })

    resolveOpen!(`kettu-genui://${'b'.repeat(32)}/`)
    await flushMicrotasks()

    const iframe = findIframe(env.container)
    expect(iframe).not.toBeNull()
    iframe!.contentWindow!.postMessage.mockClear()

    // Triggering React's onLoad listener pushes the latest state that arrived mid-open.
    const token = extractToken(openedDoc)
    iframe!.dispatchEvent({ type: 'load' })
    expect(iframe!.contentWindow!.postMessage).toHaveBeenCalledWith(
      {
        channel: 'kettu-genui-host',
        token,
        type: 'state',
        state: { count: 7 },
        readOnly: false,
      },
      '*',
    )
  })
})
