import { act, cloneElement, createElement, Fragment, isValidElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { FOLDED_LINES, FOLD_OVER } from './code-meta'
import { LiveContext } from './live'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'count' in params ? `${key}:${String(params.count)}` : key,
  }),
}))

vi.mock('streamdown', () => ({
  useIsCodeFenceIncomplete: () => false,
  CodeBlock: ({
    code,
    language,
    lineNumbers,
  }: {
    code: string
    language?: string
    lineNumbers?: boolean
  }) =>
    createElement(
      'div',
      {
        'data-streamdown': 'code-block-body',
        'data-language': language ?? '',
        'data-line-numbers': lineNumbers ? 'true' : 'false',
      },
      createElement('pre', null, createElement('code', null, code)),
    ),
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  ArrowExpand01Icon: 'ArrowExpand01Icon',
  Copy01Icon: 'Copy01Icon',
  TextWrapIcon: 'TextWrapIcon',
  Tick02Icon: 'Tick02Icon',
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => null,
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children),
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    isValidElement<{ children?: ReactNode }>(render)
      ? cloneElement(render, undefined, children)
      : createElement(Fragment, null, children),
  TooltipContent: () => null,
}))

vi.mock('@renderer/features/files/file-type-icon', () => ({
  FileTypeIcon: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

vi.mock('./command-bar', () => ({
  CommandBar: () => null,
}))

vi.mock('./svg-block', () => ({
  SvgBlock: () => null,
}))

class FakeNodeBase {}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

interface FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  target: FakeNode | null
  currentTarget: FakeNode | null
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className?: string
  ownerDocument: FakeDocument | null
  parentNode: FakeNode | null
  childNodes: FakeNode[]
  attributes: Map<string, string>
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
  setAttribute(attr: string, value: string): void
  removeAttribute(attr: string): void
  getAttribute(attr: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
  dispatchEvent(event: FakeEvent): boolean
  getRootNode(): FakeDocument | FakeNode
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
}

interface FakeDocument {
  nodeType: number
  nodeName: string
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
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

class FakeDomNode extends FakeElementBase implements FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  className?: string
  ownerDocument: FakeDocument | null
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  } = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  private readonly listeners = new Map<string, Set<(event: FakeEvent) => void>>()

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

  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this
    let current: FakeNode | null = event.target
    while (current) {
      event.currentTarget = current
      if (current instanceof FakeDomNode) {
        for (const fn of [...(current.listeners.get(event.type) ?? [])]) fn(event)
      }
      if (!event.bubbles || event.propagationStopped) break
      current = current.parentNode
    }
    return !event.defaultPrevented
  }

  getRootNode(): FakeDocument | FakeNode {
    return this.ownerDocument ?? this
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
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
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

function walkNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const visit = (node: FakeNode) => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function findFrames(root: FakeNode): FakeNode[] {
  return walkNodes(root, (node) => node.getAttribute('data-block-frame') !== null)
}

function findButton(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode | undefined {
  return walkNodes(root, (node) => node.tagName === 'BUTTON' && predicate(node))[0]
}

function findCodeBody(root: FakeNode): FakeNode | undefined {
  return walkNodes(root, (node) => node.getAttribute('data-streamdown') === 'code-block-body')[0]
}

function click(node: FakeNode): void {
  const event: FakeEvent = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    target: node,
    currentTarget: null,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {
      this.propagationStopped = true
    },
  }
  node.dispatchEvent(event)
}

function setAppearance(patch: Partial<typeof DEFAULT_SETTINGS.appearance>): void {
  useSettingsStore.setState((state) => ({
    settings: {
      ...state.settings,
      appearance: {
        ...state.settings.appearance,
        ...patch,
      },
    },
  }))
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, idx) => `const line${idx + 1} = ${idx + 1}`).join('\n')
}

describe('CodeFrame default wrap and expand preferences', () => {
  let container: FakeNode
  let root: Root | null = null

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true })
    const dom = createFakeDom()
    container = dom.container
    const win = {
      document: dom.doc,
      navigator: { userAgent: 'node' },
      HTMLElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
      HTMLIFrameElement: FakeElementBase,
      addEventListener() {},
      removeEventListener() {},
    }
    dom.doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', dom.doc)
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
    useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: false })
    vi.unstubAllGlobals()
  })

  it('defaults wrap to off for standard and compact blocks and allows per-block toggle', async () => {
    const { CodeFrame } = await import('./code-frame')
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(CodeFrame, {
            code: lines(5),
            language: 'ts',
            isIncomplete: false,
          }),
          createElement(CodeFrame, {
            code: 'echo a very long single line command without a file name',
            language: 'txt',
            isIncomplete: false,
          }),
        ),
      )
    })

    const [standard, compact] = findFrames(container)
    expect(standard?.getAttribute('data-compact')).toBeNull()
    expect(standard?.getAttribute('data-wrap')).toBeNull()
    expect(compact?.getAttribute('data-compact')).not.toBeNull()
    expect(compact?.getAttribute('data-wrap')).toBeNull()

    const wrapBtn = findButton(
      standard!,
      (node) => node.getAttribute('aria-label') === 'block.wrap',
    )
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(
      findButton(compact!, (node) => node.getAttribute('aria-label') === 'block.wrap'),
    ).toBeUndefined()

    act(() => {
      click(wrapBtn!)
    })
    expect(standard?.getAttribute('data-wrap')).not.toBeNull()
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true')
  })

  it('wraps all blocks including compact blocks when codeBlockWrap is enabled and preserves per-block override', async () => {
    setAppearance({ codeBlockWrap: true })
    const { CodeFrame } = await import('./code-frame')
    root = createRoot(container as unknown as Element)

    act(() => {
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(CodeFrame, {
            code: lines(5),
            language: 'ts',
            isIncomplete: false,
          }),
          createElement(CodeFrame, {
            code: 'curl https://example.com/very/long/compact/command',
            language: 'txt',
            isIncomplete: false,
          }),
        ),
      )
    })

    const [standard, compact] = findFrames(container)
    expect(standard?.getAttribute('data-wrap')).not.toBeNull()
    expect(compact?.getAttribute('data-compact')).not.toBeNull()
    expect(compact?.getAttribute('data-wrap')).not.toBeNull()

    const wrapBtn = findButton(
      standard!,
      (node) => node.getAttribute('aria-label') === 'block.wrap',
    )
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true')

    // Local per-block toggle disables wrap for this block only.
    act(() => {
      click(wrapBtn!)
    })
    expect(standard?.getAttribute('data-wrap')).toBeNull()
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(compact?.getAttribute('data-wrap')).not.toBeNull()

    // Toggling the global setting updates untouched blocks while respecting explicit overrides.
    act(() => {
      setAppearance({ codeBlockWrap: false })
    })
    expect(compact?.getAttribute('data-wrap')).toBeNull()
    expect(standard?.getAttribute('data-wrap')).toBeNull()

    act(() => {
      setAppearance({ codeBlockWrap: true })
    })
    expect(compact?.getAttribute('data-wrap')).not.toBeNull()
    expect(standard?.getAttribute('data-wrap')).toBeNull()
  })

  it('expands long code blocks by default when codeBlockExpand is enabled and keeps manual collapse override', async () => {
    const longCode = lines(FOLD_OVER + 5)
    const { CodeFrame } = await import('./code-frame')
    root = createRoot(container as unknown as Element)

    // Default behavior: folded to the first FOLDED_LINES lines.
    act(() => {
      root!.render(
        createElement(CodeFrame, {
          code: longCode,
          language: 'ts',
          isIncomplete: false,
        }),
      )
    })

    const frame = findFrames(container)[0]!
    const foldBtn = () => findButton(frame, (node) => node.getAttribute('aria-expanded') !== null)
    const shownLines = () => findCodeBody(frame)!.textContent.split('\n')

    expect(shownLines()).toHaveLength(FOLDED_LINES)
    expect(foldBtn()?.getAttribute('aria-expanded')).toBe('false')
    expect(foldBtn()?.textContent).toBe(`block.showMore:${FOLD_OVER + 5 - FOLDED_LINES}`)

    // Toggling the global setting expands an untouched mounted block immediately.
    act(() => {
      setAppearance({ codeBlockExpand: true })
    })
    expect(shownLines()).toHaveLength(FOLD_OVER + 5)
    expect(foldBtn()?.getAttribute('aria-expanded')).toBe('true')
    expect(foldBtn()?.textContent).toBe('block.showLess')

    // Per-block collapse button still collapses this block and keeps the local override.
    act(() => {
      click(foldBtn()!)
    })
    expect(shownLines()).toHaveLength(FOLDED_LINES)
    expect(foldBtn()?.getAttribute('aria-expanded')).toBe('false')

    act(() => {
      setAppearance({ codeBlockExpand: false })
    })
    act(() => {
      setAppearance({ codeBlockExpand: true })
    })
    expect(shownLines()).toHaveLength(FOLDED_LINES)
    expect(foldBtn()?.getAttribute('aria-expanded')).toBe('false')
  })

  it('starts expanded on mount when codeBlockExpand is already true and keeps live blocks open after streaming finishes', async () => {
    const longCode = lines(FOLD_OVER + 6)
    const { CodeFrame } = await import('./code-frame')
    root = createRoot(container as unknown as Element)

    setAppearance({ codeBlockExpand: true })
    act(() => {
      root!.render(
        createElement(CodeFrame, {
          code: longCode,
          language: 'ts',
          isIncomplete: false,
        }),
      )
    })

    const mountedExpanded = findFrames(container)[0]!
    expect(findCodeBody(mountedExpanded)!.textContent.split('\n')).toHaveLength(FOLD_OVER + 6)
    expect(
      findButton(
        mountedExpanded,
        (node) => node.getAttribute('aria-expanded') !== null,
      )?.getAttribute('aria-expanded'),
    ).toBe('true')

    // A block that arrives during a live reply stays open once the reply finishes even when
    // codeBlockExpand is false, while still offering manual collapse.
    act(() => {
      setAppearance({ codeBlockExpand: false })
      root!.render(
        createElement(
          LiveContext.Provider,
          { value: true },
          createElement(CodeFrame, {
            key: 'live-block',
            code: longCode,
            language: 'ts',
            isIncomplete: true,
          }),
        ),
      )
    })

    act(() => {
      root!.render(
        createElement(
          LiveContext.Provider,
          { value: false },
          createElement(CodeFrame, {
            key: 'live-block',
            code: longCode,
            language: 'ts',
            isIncomplete: false,
          }),
        ),
      )
    })

    const liveFrame = findFrames(container)[0]!
    expect(findCodeBody(liveFrame)!.textContent.split('\n')).toHaveLength(FOLD_OVER + 6)
    const collapseBtn = findButton(liveFrame, (node) => node.getAttribute('aria-expanded') !== null)
    expect(collapseBtn?.getAttribute('aria-expanded')).toBe('true')

    act(() => {
      click(collapseBtn!)
    })
    expect(findCodeBody(liveFrame)!.textContent.split('\n')).toHaveLength(FOLDED_LINES)
    expect(collapseBtn?.getAttribute('aria-expanded')).toBe('false')
  })
})
