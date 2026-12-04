import { readFileSync } from 'node:fs'
import path from 'node:path'
import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button, css as buttonCss } from '@renderer/components/affect/button'

class FakeNodeBase {}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className: string
  ownerDocument: FakeDocument | null
  parentNode: FakeNode | null
  childNodes: FakeNode[]
  attributes: Map<string, string>
  style: Record<string, string>
  rectWidth: number
  animateCalls: Array<{ keyframes: unknown; options: unknown }>
  setAttribute(attr: string, value: string): void
  removeAttribute(attr: string): void
  getAttribute(attr: string): string | null
  hasAttribute(attr: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
  getRootNode(): FakeDocument | FakeNode
  getBoundingClientRect(): { width: number; height: number }
  animate(keyframes: unknown, options: unknown): Record<string, never>
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
}

interface FakeDocument {
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeNode
  head: FakeNode
  body: FakeNode
  activeElement: FakeNode | null
  defaultView: unknown
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  addEventListener(): void
  removeEventListener(): void
}

class FakeDomNode extends FakeElementBase implements FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className = ''
  ownerDocument: FakeDocument | null
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  rectWidth = 80
  animateCalls: Array<{ keyframes: unknown; options: unknown }> = []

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
    if (attr === 'class') this.className = String(value)
  }

  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
    if (attr === 'class') this.className = ''
  }

  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
  }

  hasAttribute(attr: string): boolean {
    return this.attributes.has(attr)
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const idx = ref ? this.childNodes.indexOf(ref) : -1
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  getRootNode(): FakeDocument | FakeNode {
    if (this.ownerDocument) return this.ownerDocument
    let cur = this.parentNode
    if (!cur) return this
    while (cur.parentNode) cur = cur.parentNode
    return cur
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: this.rectWidth, height: 28 }
  }

  animate(keyframes: unknown, options: unknown): Record<string, never> {
    this.animateCalls.push({ keyframes, options })
    return {}
  }

  querySelector(): FakeNode | null {
    return null
  }

  querySelectorAll(): FakeNode[] {
    return []
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes = []
    if (value && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

function createFakeDom(): { doc: FakeDocument; container: FakeNode } {
  const makeNode = (name: string, nodeType: number, owner: FakeDocument | null): FakeNode =>
    new FakeDomNode(name, nodeType, owner)
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    head: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    activeElement: null,
    defaultView: null,
    createElement(tag: string) {
      return makeNode(tag, 1, doc)
    },
    createElementNS(ns: string, tag: string) {
      const node = makeNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode(text: string) {
      const node = makeNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment(text: string) {
      const node = makeNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    addEventListener() {},
    removeEventListener() {},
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

function findByClass(root: FakeNode, name: string): FakeNode[] {
  const out: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    const classes = (node.className || node.getAttribute('class') || '').split(/\s+/)
    if (classes.includes(name)) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function FirstIcon() {
  return createElement('svg', { 'data-icon': 'first' })
}

function SecondIcon() {
  return createElement('svg', { 'data-icon': 'second' })
}

function RightIconA() {
  return createElement('svg', { 'data-icon': 'right-a' })
}

function RightIconB() {
  return createElement('svg', { 'data-icon': 'right-b' })
}

const AFFECT_CSS = readFileSync(
  path.resolve(import.meta.dirname, '../../styles/affect.css'),
  'utf8',
)

describe('affectUI Button mount and morph motion', () => {
  let doc: FakeDocument
  let container: FakeNode
  let root: Root | null = null
  let prefersReducedMotion = false

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    prefersReducedMotion = false
    const dom = createFakeDom()
    doc = dom.doc
    container = dom.container
    const win = {
      document: doc,
      navigator: { userAgent: 'node' },
      HTMLElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
      HTMLIFrameElement: FakeElementBase,
      matchMedia: (query: string) => ({
        matches: query.includes('prefers-reduced-motion') ? prefersReducedMotion : false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
      addEventListener() {},
      removeEventListener() {},
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('SVGElement', FakeElementBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Document', FakeDocumentBase)
  })

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount()
      })
      root = null
    }
    vi.unstubAllGlobals()
  })

  it('does not trigger label or icon enter animations on initial mount (including under StrictMode)', () => {
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(
        createElement(
          StrictMode,
          null,
          createElement(
            Button,
            {
              variant: 'secondary',
              icon: createElement(FirstIcon),
              iconRight: createElement(RightIconA),
            },
            'Sign out',
          ),
        ),
      )
    })

    const [button] = findByClass(container, 'ui-buttonc')
    const [label] = findByClass(container, 'ui-buttonc__label')
    const icons = findByClass(container, 'ui-buttonc__icon')

    expect(button.hasAttribute('data-ready')).toBe(false)
    expect(label.hasAttribute('data-enter')).toBe(false)
    expect(icons).toHaveLength(2)
    expect(icons[0].hasAttribute('data-enter')).toBe(false)
    expect(icons[1].hasAttribute('data-enter')).toBe(false)
    expect(button.animateCalls).toHaveLength(0)

    // Re-rendering with unchanged content (e.g. toggling disabled) still stays still.
    act(() => {
      root!.render(
        createElement(
          StrictMode,
          null,
          createElement(
            Button,
            {
              variant: 'secondary',
              disabled: true,
              icon: createElement(FirstIcon),
              iconRight: createElement(RightIconA),
            },
            'Sign out',
          ),
        ),
      )
    })

    expect(findByClass(container, 'ui-buttonc__label')[0].hasAttribute('data-enter')).toBe(false)
    expect(findByClass(container, 'ui-buttonc__icon')[0].hasAttribute('data-enter')).toBe(false)
    expect(findByClass(container, 'ui-buttonc__icon')[1].hasAttribute('data-enter')).toBe(false)
  })

  it('only animates the specific part whose key changes after mount', () => {
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(
        createElement(
          Button,
          {
            variant: 'secondary',
            icon: createElement(FirstIcon),
            iconRight: createElement(RightIconA),
          },
          'Copy',
        ),
      )
    })

    const initialLabel = findByClass(container, 'ui-buttonc__label')[0]
    const initialIcons = findByClass(container, 'ui-buttonc__icon')

    // Change only the label: label remounts with data-enter; both icons stay untouched.
    act(() => {
      root!.render(
        createElement(
          Button,
          {
            variant: 'secondary',
            icon: createElement(FirstIcon),
            iconRight: createElement(RightIconA),
          },
          'Copied',
        ),
      )
    })

    const updatedLabel = findByClass(container, 'ui-buttonc__label')[0]
    const afterLabelIcons = findByClass(container, 'ui-buttonc__icon')
    expect(updatedLabel).not.toBe(initialLabel)
    expect(updatedLabel.hasAttribute('data-enter')).toBe(true)
    expect(afterLabelIcons[0]).toBe(initialIcons[0])
    expect(afterLabelIcons[0].hasAttribute('data-enter')).toBe(false)
    expect(afterLabelIcons[1]).toBe(initialIcons[1])
    expect(afterLabelIcons[1].hasAttribute('data-enter')).toBe(false)

    // Change label back to the original value: it still remounts with data-enter.
    act(() => {
      root!.render(
        createElement(
          Button,
          {
            variant: 'secondary',
            icon: createElement(FirstIcon),
            iconRight: createElement(RightIconA),
          },
          'Copy',
        ),
      )
    })

    const revertedLabel = findByClass(container, 'ui-buttonc__label')[0]
    expect(revertedLabel).not.toBe(updatedLabel)
    expect(revertedLabel.hasAttribute('data-enter')).toBe(true)

    // Swap only the left icon: left icon remounts with data-enter; right icon stays untouched.
    act(() => {
      root!.render(
        createElement(
          Button,
          {
            variant: 'secondary',
            icon: createElement(SecondIcon),
            iconRight: createElement(RightIconA),
          },
          'Copy',
        ),
      )
    })

    const afterLeftIcons = findByClass(container, 'ui-buttonc__icon')
    expect(afterLeftIcons[0]).not.toBe(initialIcons[0])
    expect(afterLeftIcons[0].hasAttribute('data-enter')).toBe(true)
    expect(afterLeftIcons[1]).toBe(initialIcons[1])
    expect(afterLeftIcons[1].hasAttribute('data-enter')).toBe(false)

    // Swap only the right icon: right icon remounts with data-enter.
    act(() => {
      root!.render(
        createElement(
          Button,
          {
            variant: 'secondary',
            icon: createElement(SecondIcon),
            iconRight: createElement(RightIconB),
          },
          'Copy',
        ),
      )
    })

    const afterRightIcons = findByClass(container, 'ui-buttonc__icon')
    expect(afterRightIcons[1]).not.toBe(initialIcons[1])
    expect(afterRightIcons[1].hasAttribute('data-enter')).toBe(true)
  })

  it('animates an icon that appears after mount or switches to the loading spinner', () => {
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(Button, { variant: 'secondary' }, 'Save'))
    })

    expect(findByClass(container, 'ui-buttonc__icon')).toHaveLength(0)
    expect(findByClass(container, 'ui-buttonc__label')[0].hasAttribute('data-enter')).toBe(false)

    // Icon appears after mount: only the newly mounted icon gets data-enter.
    act(() => {
      root!.render(
        createElement(Button, { variant: 'secondary', icon: createElement(FirstIcon) }, 'Save'),
      )
    })

    const [appearedIcon] = findByClass(container, 'ui-buttonc__icon')
    expect(appearedIcon.hasAttribute('data-enter')).toBe(true)
    expect(findByClass(container, 'ui-buttonc__label')[0].hasAttribute('data-enter')).toBe(false)

    // Entering loading swaps icon to spinner and remounts with data-enter.
    act(() => {
      root!.render(
        createElement(
          Button,
          { variant: 'secondary', loading: true, icon: createElement(FirstIcon) },
          'Save',
        ),
      )
    })

    const [spinnerIcon] = findByClass(container, 'ui-buttonc__icon')
    expect(spinnerIcon).not.toBe(appearedIcon)
    expect(spinnerIcon.hasAttribute('data-enter')).toBe(true)
  })

  it('skips width glide animation when reduce-motion is always or OS reduced motion is active', () => {
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(Button, { variant: 'secondary' }, 'Star'))
    })

    const [button] = findByClass(container, 'ui-buttonc')
    expect(button.animateCalls).toHaveLength(0)

    // Normal motion: content + width change glides width.
    button.rectWidth = 124
    act(() => {
      root!.render(createElement(Button, { variant: 'secondary' }, 'Starred'))
    })
    expect(button.animateCalls).toHaveLength(1)

    // App-level Reduce motion = Always skips width glide.
    doc.documentElement.setAttribute('data-reduce-motion', 'always')
    button.rectWidth = 80
    act(() => {
      root!.render(createElement(Button, { variant: 'secondary' }, 'Star'))
    })
    expect(button.animateCalls).toHaveLength(1)

    // OS prefers-reduced-motion skips width glide too.
    doc.documentElement.removeAttribute('data-reduce-motion')
    prefersReducedMotion = true
    button.rectWidth = 124
    act(() => {
      root!.render(createElement(Button, { variant: 'secondary' }, 'Starred'))
    })
    expect(button.animateCalls).toHaveLength(1)
  })

  it('gates CSS blur-in rules on [data-enter] and disables button motion under data-reduce-motion=always', () => {
    expect(buttonCss).not.toContain('.ui-buttonc[data-ready]')
    expect(buttonCss).toMatch(
      /\.ui-buttonc \.ui-buttonc__label\[data-enter\]\s*\{\s*animation:\s*ui-buttonc-label-in/,
    )
    expect(buttonCss).toMatch(
      /\.ui-buttonc \.ui-buttonc__icon\[data-enter\]\s*\{\s*animation:\s*ui-buttonc-icon-in/,
    )
    expect(buttonCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.ui-buttonc \.ui-buttonc__label\[data-enter\],\s*\.ui-buttonc \.ui-buttonc__icon\[data-enter\]\s*\{\s*animation:\s*none;\s*\}/s,
    )

    expect(AFFECT_CSS).toMatch(
      /:root\[data-reduce-motion='always'\] \.ui-buttonc,\s*:root\[data-reduce-motion='always'\] \.ui-buttonc \.ui-buttonc__icon\s*\{\s*transition-duration:\s*1ms;\s*\}/,
    )
    expect(AFFECT_CSS).toMatch(
      /:root\[data-reduce-motion='always'\] \.ui-buttonc \.ui-buttonc__label,\s*:root\[data-reduce-motion='always'\] \.ui-buttonc \.ui-buttonc__icon\s*\{\s*animation:\s*none;\s*\}/,
    )
    expect(AFFECT_CSS).toMatch(
      /:root\[data-reduce-motion='always'\] \.ui-buttonc\[data-loading\] \.ui-buttonc__label::after\s*\{\s*animation:\s*none;\s*opacity:\s*0;\s*\}/,
    )
  })
})
