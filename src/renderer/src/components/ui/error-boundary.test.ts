// Tests for ErrorBoundary: catches render throws, resets on Retry or navigation resetKey change.

import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

import { ErrorBoundary } from './error-boundary'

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
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  dataset: Record<string, string> = {}
  listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  text = ''

  constructor(nodeType: number, nodeName: string, doc: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    if (nodeType === FakeNode.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    this.ownerDocument = doc
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get textContent(): string {
    if (this.nodeType === FakeNode.TEXT_NODE) return this.text
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    if (this.nodeType === FakeNode.TEXT_NODE) {
      this.text = value
      return
    }
    this.childNodes = []
    if (value) this.appendChild(new FakeNode(FakeNode.TEXT_NODE, '#text', this.ownerDocument))
    if (this.childNodes[0]) this.childNodes[0].text = value
  }

  get nodeValue(): string {
    return this.text
  }

  set nodeValue(value: string) {
    this.text = value
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index === -1) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    return child
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child)
    if (index !== -1) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this
    event.currentTarget = this
    for (const listener of this.listeners.get(event.type) ?? []) listener(event)
    if (!event.bubbles) return !event.defaultPrevented
    let cur: FakeNode | null = this.parentNode
    while (cur) {
      event.currentTarget = cur
      for (const listener of cur.listeners.get(event.type) ?? []) listener(event)
      cur = cur.parentNode
    }
    return !event.defaultPrevented
  }

  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    if (predicate(this)) out.push(this)
    for (const child of this.childNodes) out.push(...child.findAll(predicate))
    return out
  }
}

class FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented = false
  target: FakeNode | null = null
  currentTarget: FakeNode | null = null

  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type
    this.bubbles = init?.bubbles ?? false
    this.cancelable = init?.cancelable ?? false
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }

  stopPropagation(): void {}
}

class FakeDocument extends FakeNode {
  body: FakeNode
  documentElement: FakeNode
  activeElement: FakeNode
  defaultView: unknown = null

  constructor() {
    super(FakeNode.DOCUMENT_NODE, '#document', null)
    this.ownerDocument = this
    this.documentElement = new FakeNode(FakeNode.ELEMENT_NODE, 'HTML', this)
    this.body = new FakeNode(FakeNode.ELEMENT_NODE, 'BODY', this)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(FakeNode.ELEMENT_NODE, tag.toUpperCase(), this)
  }

  createElementNS(ns: string, tag: string): FakeNode {
    const node = new FakeNode(FakeNode.ELEMENT_NODE, tag, this)
    node.namespaceURI = ns
    node.tagName = tag
    return node
  }

  createTextNode(value: string): FakeNode {
    const node = new FakeNode(FakeNode.TEXT_NODE, '#text', this)
    node.text = value
    return node
  }

  createComment(value: string): FakeNode {
    const node = new FakeNode(FakeNode.COMMENT_NODE, '#comment', this)
    node.text = value
    return node
  }
}

function Bomb({ shouldThrow, label }: { shouldThrow: () => boolean; label: string }): ReactNode {
  if (shouldThrow()) throw new Error(`Boom: ${label}`)
  return createElement('div', { 'data-ok': label }, `ok:${label}`)
}

describe('ErrorBoundary', () => {
  let doc: FakeDocument
  let container: FakeNode
  let root: Root
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    doc = new FakeDocument()
    const win = {
      document: doc,
      Node: FakeNode,
      Element: FakeNode,
      HTMLElement: FakeNode,
      SVGElement: FakeNode,
      Document: FakeDocument,
      HTMLIFrameElement: class FakeIFrame extends FakeNode {},
      ShadowRoot: class FakeShadowRoot extends FakeNode {},
      Event: FakeEvent,
      location: { reload: vi.fn() },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNode)
    vi.stubGlobal('Element', FakeNode)
    vi.stubGlobal('HTMLElement', FakeNode)
    vi.stubGlobal('SVGElement', FakeNode)
    vi.stubGlobal('Document', FakeDocument)
    vi.stubGlobal('HTMLIFrameElement', win.HTMLIFrameElement)
    vi.stubGlobal('ShadowRoot', win.ShadowRoot)
    vi.stubGlobal('Event', FakeEvent)
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as HTMLElement)
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    flushSync(() => root.unmount())
    await new Promise((resolve) => setImmediate(resolve))
    consoleErrorSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it('catches render errors, shows recovery UI, and resets on Retry', () => {
    let fail = true
    const onRecover = vi.fn()

    const renderView = () =>
      flushSync(() => {
        root.render(
          createElement(
            ErrorBoundary,
            { label: 'test-boundary', resetKey: 'view-a', onRecover },
            createElement(Bomb, { shouldThrow: () => fail, label: 'alpha' }),
          ),
        )
      })

    renderView()

    expect(container.textContent).toContain('errors.viewCrashedTitle')
    expect(container.textContent).toContain('Boom: alpha')
    expect(consoleErrorSpy).toHaveBeenCalled()

    // Resolving the underlying throw and clicking Retry restores the child view.
    fail = false
    const buttons = container.findAll((node) => node.nodeName === 'BUTTON')
    const retryBtn = buttons.find((btn) => btn.textContent.includes('actions.retry'))
    expect(retryBtn).toBeDefined()
    flushSync(() => {
      retryBtn!.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(container.textContent).toContain('ok:alpha')
  })

  it('automatically resets when resetKey changes after navigation', () => {
    flushSync(() => {
      root.render(
        createElement(
          ErrorBoundary,
          { label: 'nav-boundary', resetKey: 'bot:broken' },
          createElement(Bomb, { shouldThrow: () => true, label: 'broken' }),
        ),
      )
    })
    expect(container.textContent).toContain('Boom: broken')

    flushSync(() => {
      root.render(
        createElement(
          ErrorBoundary,
          { label: 'nav-boundary', resetKey: 'bot:healthy' },
          createElement(Bomb, { shouldThrow: () => false, label: 'healthy' }),
        ),
      )
    })
    expect(container.textContent).toContain('ok:healthy')
    expect(container.textContent).not.toContain('errors.viewCrashedTitle')
  })
})
