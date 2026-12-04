import { createContext, createElement, useContext, useEffect, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import { onAppEvent, type AppEvent } from '@renderer/app/events'
import type { ComposerEditorHandle } from './composer/editor'

type LocaleId = 'en' | 'zh-CN'

const {
  localeRef,
  paneRef,
  sideOnRef,
  popoverOnOpenChangeRef,
  openSideChatMock,
  addCommentMock,
  readDraftMock,
  writeDraftMock,
  flushDraftMock,
  clearDraftMock,
} = vi.hoisted(() => {
  if (typeof globalThis.document === 'undefined') {
    Object.assign(globalThis, {
      document: {
        oninput: null,
        createElement: () => ({ oninput: () => {}, setAttribute() {}, style: {} }),
        documentElement: { style: {} },
      },
    })
  }
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        document: globalThis.document,
        kettu: { platform: 'darwin', client: 'desktop' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  return {
    localeRef: { current: 'en' as LocaleId },
    paneRef: {
      current: { paneId: 'pane-1', focused: true } as { paneId: string; focused: boolean } | null,
    },
    sideOnRef: { current: true },
    popoverOnOpenChangeRef: {
      current: null as
        | ((
            next: boolean,
            details: { reason: string; event?: FakeEvent; cancel: () => void },
          ) => void)
        | null,
    },
    openSideChatMock: vi.fn(),
    addCommentMock: vi.fn(),
    readDraftMock: vi.fn(() => ''),
    writeDraftMock: vi.fn(),
    flushDraftMock: vi.fn(),
    clearDraftMock: vi.fn(),
  }
})

function lookup(dict: Record<string, unknown>, path: string): string | undefined {
  let cur: unknown = dict
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' ? cur : undefined
}

function translate(key: string): string {
  const dict = (localeRef.current === 'zh-CN' ? zhSession : enSession) as Record<string, unknown>
  return lookup(dict, key) ?? key
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: translate }),
}))

const PopoverCtx = createContext<{ open: boolean }>({ open: false })

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({
    open = false,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (
      next: boolean,
      details: { reason: string; event?: FakeEvent; cancel: () => void },
    ) => void
    children?: ReactNode
  }) => {
    popoverOnOpenChangeRef.current = onOpenChange ?? null
    return createElement(PopoverCtx.Provider, { value: { open } }, children)
  },
  PopoverContent: ({ children }: { children?: ReactNode }) => {
    const { open } = useContext(PopoverCtx)
    return open ? createElement('div', { 'data-slot': 'popover-content' }, children) : null
  },
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => {
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      if (k !== 'children' && k !== 'variant' && k !== 'size') rest[k] = v
    }
    return createElement('button', rest, props.children)
  },
}))

vi.mock('@renderer/components/ui/textarea', () => ({
  Textarea: (props: Record<string, unknown>) => createElement('textarea', props),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    render ? createElement('span', null, render, children) : createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => paneRef.current,
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: (
    selector: (s: { settings: { general: { sendKey: 'enter' | 'mod-enter' } } }) => unknown,
  ) => selector({ settings: { general: { sendKey: 'enter' } } }),
}))

vi.mock('@renderer/stores/reply-comments', () => ({
  addComment: addCommentMock,
}))

vi.mock('@renderer/stores/side-chat', () => ({
  openSideChat: openSideChatMock,
}))

const threadsState = () => ({
  replicas: {
    'session-1': {
      older: null,
      state: {
        order: ['user-1', 'entry-1'],
        byId: {
          'user-1': { kind: 'user' as const },
          'entry-1': { kind: 'agent' as const },
        },
        session: sideOnRef.current ? { sideChat: { route: 'native' } } : {},
      },
    },
  },
})

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: Object.assign(
    (selector: (s: ReturnType<typeof threadsState>) => unknown) => selector(threadsState()),
    { getState: threadsState },
  ),
}))

vi.mock('./passage-range', () => ({
  passageOffsets: () => ({ start: 0, end: 12 }),
}))

vi.mock('./composer/drafts', () => ({
  readDraft: readDraftMock,
  writeDraft: writeDraftMock,
  readDraftQuotes: () => [],
  writeDraftQuotes: () => undefined,
  flushDraft: flushDraftMock,
  clearDraft: clearDraftMock,
}))

vi.mock('./composer/artifact-attachments', () => ({
  draftArtifactAttachments: () => [],
  hydrateDraftArtifactAttachments: () => undefined,
  restoreDraftArtifactAttachments: () => undefined,
  setDraftArtifactAttachments: () => undefined,
  useDraftArtifactAttachments: () => [],
}))

vi.mock('./composer/browser-annotations', () => ({
  draftBrowserAnnotations: () => [],
  hydrateDraftBrowserAnnotations: () => undefined,
  restoreDraftBrowserAnnotations: () => undefined,
  setDraftBrowserAnnotations: () => undefined,
  useDraftBrowserAnnotations: () => [],
}))

vi.mock('./composer/delegation', () => ({
  draftDelegateTarget: () => null,
  hydrateDraftDelegateTarget: () => undefined,
  restoreDraftDelegateTarget: () => undefined,
  setDraftDelegateTarget: () => undefined,
  useDraftDelegateTarget: () => null,
}))

vi.mock('./composer/plugin-mentions', () => ({
  draftMentions: () => [],
  hydrateDraftMentions: () => undefined,
  restoreDraftMentions: () => undefined,
  setDraftMentions: () => undefined,
}))

vi.mock('./composer/use-input-history', () => ({
  useInputHistory: () => ({
    position: null,
    move: () => false,
    close: () => undefined,
    leave: () => undefined,
  }),
}))

vi.mock('@renderer/stores/attachments', () => ({
  selectDraft: () => () => [],
  setDraftAttachments: () => undefined,
  useAttachmentsStore: (selector: (s: unknown) => unknown) => selector({}),
}))

vi.mock('@renderer/stores/browser', () => ({
  useBrowserStore: { getState: () => ({ bySession: {} }) },
}))

vi.mock('@renderer/app/actions', () => ({
  putBackDraft: () => undefined,
}))

vi.mock('./composer/attachments', () => ({
  attachBrowserPage: vi.fn(),
  attachFiles: vi.fn(),
  attachImages: vi.fn(),
  attachPastedFiles: vi.fn(),
  attachPastedText: vi.fn(),
  pastedImages: () => [],
  pastedText: () => null,
  pasteAsText: vi.fn(),
  pickAttachments: vi.fn(),
}))

// Minimal DOM harness matching Kettu's node-environment UI tests.
class FakeStyle {
  private readonly props = new Map<string, string>()
  userSelect = ''
  setProperty(name: string, value: string): void {
    this.props.set(name, value)
    if (name === 'user-select') this.userSelect = value
  }
  getPropertyValue(name: string): string {
    if (name === 'user-select') return this.userSelect || (this.props.get(name) ?? '')
    return this.props.get(name) ?? ''
  }
  removeProperty(name: string): void {
    this.props.delete(name)
    if (name === 'user-select') this.userSelect = ''
  }
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

interface FakeEvent {
  type: string
  target: FakeDomNode | null
  currentTarget: FakeDomNode | null
  bubbles: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  key?: string
  preventDefault(): void
  stopPropagation(): void
}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style = new FakeStyle()
  attributes = new Map<string, string>()
  dataset: Record<string, string | undefined> = {}
  rect: DOMRect = {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 600,
    bottom: 600,
    width: 600,
    height: 600,
    toJSON: () => ({}),
  }
  private readonly listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  private readonly captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument | null,
    nodeValue?: string,
  ) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
    if (nodeType === FakeNodeBase.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    if (nodeValue !== undefined) this.nodeValue = nodeValue
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes.at(-1) ?? null
  }
  get parentElement(): FakeDomNode | null {
    return this.parentNode && this.parentNode.nodeType === FakeNodeBase.ELEMENT_NODE
      ? this.parentNode
      : null
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value) {
      this.appendChild(new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this.ownerDocument, value))
    }
  }
  get isConnected(): boolean {
    return this.parentNode !== null
  }
  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }
  contains(node: FakeDomNode | null): boolean {
    let cur = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  get isContentEditable(): boolean {
    if (this.attributes.has('contenteditable')) {
      return this.attributes.get('contenteditable') !== 'false'
    }
    return this.parentNode?.isContentEditable ?? false
  }
  private matchesPart(part: string): boolean {
    if (this.nodeType !== FakeNodeBase.ELEMENT_NODE) return false
    const sel = part.trim()
    if (!sel) return false
    if (sel === '[contenteditable]:not([contenteditable="false"])') {
      return (
        this.attributes.has('contenteditable') && this.attributes.get('contenteditable') !== 'false'
      )
    }
    if (sel.startsWith('[') && sel.endsWith(']')) {
      return this.attributes.has(sel.slice(1, -1))
    }
    if (sel.startsWith('.')) {
      return this.className.split(/\s+/).includes(sel.slice(1))
    }
    return this.tagName === sel.toUpperCase()
  }
  closest(selector: string): FakeDomNode | null {
    const parts = selector.split(',')
    if (parts.some((part) => this.matchesPart(part))) return this
    return this.parentNode?.closest(selector) ?? null
  }
  getBoundingClientRect(): DOMRect {
    return this.rect
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    if (name === 'data-entry-id') this.dataset.entryId = String(value)
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'data-entry-id') delete this.dataset.entryId
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }
  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(v: string) {
    this.attributes.set('class', v)
  }
  focus(): void {}
  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    capture?: boolean | { capture?: boolean },
  ): void {
    const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
    const map = useCapture ? this.captureListeners : this.listeners
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }
  removeEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    capture?: boolean | { capture?: boolean },
  ): void {
    const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
    const map = useCapture ? this.captureListeners : this.listeners
    map.get(type)?.delete(fn)
  }
  dispatchEvent(event: FakeEvent): boolean {
    return dispatchOnNode(this, event)
  }
  getListeners(capture: boolean, type: string): Set<(event: FakeEvent) => void> | undefined {
    return (capture ? this.captureListeners : this.listeners).get(type)
  }
  findAll(predicate: (node: FakeDomNode) => boolean, out: FakeDomNode[] = []): FakeDomNode[] {
    if (predicate(this)) out.push(this)
    for (const child of this.childNodes) child.findAll(predicate, out)
    return out
  }
}

function dispatchOnNode(target: FakeDomNode, event: FakeEvent): boolean {
  event.target = target
  const path: FakeDomNode[] = []
  let cur: FakeDomNode | null = target
  while (cur) {
    path.push(cur)
    cur = cur.parentNode
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i]!
    event.currentTarget = node
    for (const fn of [...(node.getListeners(true, event.type) ?? [])]) fn(event)
    if (event.propagationStopped) return !event.defaultPrevented
  }
  for (let i = 0; i < path.length; i++) {
    const node = path[i]!
    if (i > 0 && !event.bubbles) break
    event.currentTarget = node
    for (const fn of [...(node.getListeners(false, event.type) ?? [])]) fn(event)
    if (event.propagationStopped) break
  }
  return !event.defaultPrevented
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  body: FakeDomNode
  head: FakeDomNode
  defaultView: unknown
  activeElement: FakeDomNode | null = null
  private readonly listeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor() {
    super()
    this.documentElement = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'html', this)
    this.head = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'head', this)
    this.body = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }

  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
  }
  createTextNode(text: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this, text)
  }
  createComment(text: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.COMMENT_NODE, '#comment', this, text)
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
  dispatchDocEvent(event: FakeEvent): void {
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn(event)
  }
}

function makeEvent(type: string, extra: Partial<FakeEvent> = {}): FakeEvent {
  const event: FakeEvent = {
    type,
    target: null,
    currentTarget: null,
    bubbles: true,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
    ...extra,
  }
  return event
}

function getReactProps(node: FakeDomNode): Record<string, ((e: unknown) => void) | undefined> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
  return key
    ? (node as unknown as Record<string, Record<string, ((e: unknown) => void) | undefined>>)[key]!
    : {}
}

describe('formatSelectionQuote', () => {
  it('formats a single-line selection as a Markdown blockquote with a trailing blank line', async () => {
    const { formatSelectionQuote } = await import('./selection-quote')
    expect(formatSelectionQuote('Check the cache invalidation path')).toBe(
      '> Check the cache invalidation path\n\n',
    )
    expect(formatSelectionQuote('  trimmed single line  ')).toBe('> trimmed single line\n\n')
  })

  it('prefixes every line of a multi-line selection and preserves blank-line breaks', async () => {
    const { formatSelectionQuote } = await import('./selection-quote')
    expect(formatSelectionQuote('Line one\nLine two\nLine three')).toBe(
      '> Line one\n> Line two\n> Line three\n\n',
    )
    expect(formatSelectionQuote('Paragraph A\n\nParagraph B')).toBe(
      '> Paragraph A\n>\n> Paragraph B\n\n',
    )
    expect(formatSelectionQuote('Paragraph A\n   \nParagraph B')).toBe(
      '> Paragraph A\n>\n> Paragraph B\n\n',
    )
    expect(formatSelectionQuote('Paragraph A\n\n\n\nParagraph B')).toBe(
      '> Paragraph A\n>\n> Paragraph B\n\n',
    )
    expect(formatSelectionQuote('first\n  indented second')).toBe(
      '> first\n>   indented second\n\n',
    )
  })

  it('normalizes CRLF and lone CR line endings cleanly', async () => {
    const { formatSelectionQuote } = await import('./selection-quote')
    expect(formatSelectionQuote('Alpha\r\nBeta\r\n\r\nGamma')).toBe(
      '> Alpha\n> Beta\n>\n> Gamma\n\n',
    )
    expect(formatSelectionQuote('First\rSecond')).toBe('> First\n> Second\n\n')
  })

  it('returns an empty string for empty or whitespace-only input', async () => {
    const { formatSelectionQuote } = await import('./selection-quote')
    expect(formatSelectionQuote('')).toBe('')
    expect(formatSelectionQuote('   ')).toBe('')
    expect(formatSelectionQuote('\n\r\n\t  ')).toBe('')
  })
})

describe('appendComposerText', () => {
  it('inserts directly into an empty or whitespace-only draft without leading blank lines', async () => {
    const { appendComposerText } = await import('./composer/use-prompt-box')
    expect(appendComposerText('', '> First quote\n\n')).toBe('> First quote\n\n')
    expect(appendComposerText('   \n\t ', '> First quote\n\n')).toBe('> First quote\n\n')
  })

  it('appends cleanly after existing draft text and supports multiple sequential quotes', async () => {
    const { appendComposerText } = await import('./composer/use-prompt-box')
    const afterText = appendComposerText('Please compare these:', '> First quote\n\n')
    expect(afterText).toBe('Please compare these:\n\n> First quote\n\n')

    const afterSecond = appendComposerText(afterText, '> Second quote\n\n')
    expect(afterSecond).toBe('Please compare these:\n\n> First quote\n\n> Second quote\n\n')

    const chained = appendComposerText('> One\n\n', '> Two\n\n')
    expect(chained).toBe('> One\n\n> Two\n\n')
  })
})

describe('ReplyToSelection Quote action and composer integration', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root
  let rafQueue: FrameRequestCallback[]
  let currentSelectionText: string
  let currentSelectionNode: FakeDomNode | null
  let removeAllRangesMock: ReturnType<typeof vi.fn>
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    CSS: globalThis.CSS,
    Highlight: (globalThis as { Highlight?: unknown }).Highlight,
  }

  function flushFrames(): void {
    const queued = rafQueue.splice(0, rafQueue.length)
    for (const cb of queued) {
      flushSync(() => cb(16))
    }
  }

  function selectPassage(messageEl: FakeDomNode, text: string): void {
    currentSelectionNode = messageEl
    currentSelectionText = text
    doc.dispatchDocEvent(makeEvent('pointerup'))
    flushFrames()
  }

  beforeEach(() => {
    localeRef.current = 'en'
    paneRef.current = { paneId: 'pane-1', focused: true }
    sideOnRef.current = true
    popoverOnOpenChangeRef.current = null
    openSideChatMock.mockReset()
    addCommentMock.mockReset()
    readDraftMock.mockReset()
    readDraftMock.mockReturnValue('')
    writeDraftMock.mockReset()
    flushDraftMock.mockReset()
    clearDraftMock.mockReset()

    rafQueue = []
    currentSelectionText = ''
    currentSelectionNode = null
    removeAllRangesMock = vi.fn(() => {
      currentSelectionText = ''
      currentSelectionNode = null
      doc.dispatchDocEvent(makeEvent('selectionchange'))
    })

    doc = new FakeDocument()
    const FakeIFrameElement = class {}
    const makeRange = () => ({
      collapsed: false,
      commonAncestorContainer: currentSelectionNode!,
      cloneRange: () => makeRange(),
      getBoundingClientRect: (): DOMRect => ({
        x: 20,
        y: 80,
        left: 20,
        top: 80,
        right: 220,
        bottom: 100,
        width: 200,
        height: 20,
        toJSON: () => ({}),
      }),
    })
    const win = {
      document: doc,
      HTMLIFrameElement: FakeIFrameElement,
      kettu: { platform: 'darwin', client: 'desktop' },
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: (el: FakeDomNode) => {
        let cur: FakeDomNode | null = el
        while (cur) {
          if (cur.style.userSelect) {
            const resolved = cur.style.userSelect
            return {
              userSelect: resolved,
              getPropertyValue: (name: string) =>
                name === 'user-select' || name === '-webkit-user-select' ? resolved : '',
            }
          }
          cur = cur.parentNode
        }
        return { userSelect: '', getPropertyValue: () => '' }
      },
      getSelection: () =>
        currentSelectionText && currentSelectionNode
          ? {
              isCollapsed: false,
              rangeCount: 1,
              getRangeAt: () => makeRange(),
              toString: () => currentSelectionText,
              removeAllRanges: removeAllRangesMock,
            }
          : {
              isCollapsed: true,
              rangeCount: 0,
              toString: () => '',
              removeAllRanges: removeAllRangesMock,
            },
    }
    doc.defaultView = win
    Object.assign(globalThis, {
      document: doc,
      window: win,
      HTMLElement: FakeDomNode,
      HTMLIFrameElement: FakeIFrameElement,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      },
      cancelAnimationFrame: () => {},
      CSS: { highlights: new Map() },
      Highlight: class {
        constructor(public range: unknown) {}
      },
    })
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    Object.assign(globalThis, saved)
  })

  it('orders the selection toolbar pills as Quote | Reply | Side chat in both EN and zh-CN', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    contentEl.appendChild(msgEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })

    selectPassage(msgEl, 'Refactor the store selector')
    const enLabels = container
      .findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
      .map((n) => n.textContent)
    expect(enLabels).toEqual(['Quote', 'Reply', 'Side chat'])

    // Verify zh-CN labels and ordering as well.
    localeRef.current = 'zh-CN'
    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })
    const zhLabels = container
      .findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
      .map((n) => n.textContent)
    expect(zhLabels).toEqual(['\u5f15\u7528', '\u56de\u590d', '\u4fa7\u804a'])

    // Verify existing reply.quote aria-label key remains intact in both locales.
    expect(enSession.reply.quoteButton).toBe('Quote')
    expect(enSession.reply.quote).toBe('Quoted text')
    expect(zhSession.reply.quoteButton).toBe('\u5f15\u7528')
    expect(zhSession.reply.quote).toBe('\u5f15\u7528\u7684\u6587\u5b57')
  })

  it('hides Quote and Reply when commenting is disabled and hides Side chat when sideOn is false', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    contentEl.appendChild(msgEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: false,
        }),
      )
    })
    selectPassage(msgEl, 'Read-only passage')
    expect(
      container
        .findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
        .map((n) => n.textContent),
    ).toEqual(['Side chat'])

    sideOnRef.current = false
    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })
    selectPassage(msgEl, 'Editable passage without side chat')
    expect(
      container
        .findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
        .map((n) => n.textContent),
    ).toEqual(['Quote', 'Reply'])
  })

  it('clicking Quote inserts an inline quote chip at caret, supports multiple inline quotes on the same line, and serializes to Markdown on send (#3558)', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    const { usePromptBox } = await import('./composer/use-prompt-box')
    const { draftQuotes, serializeComposerQuotes, setDraftQuotes } =
      await import('./composer/draft-quotes')
    setDraftQuotes('session-1', [])

    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    contentEl.appendChild(msgEl)

    let docText = ''
    let caretPos = 0
    const focusMock = vi.fn()
    const insertMock = vi.fn((snippet: string) => {
      docText = `${docText.slice(0, caretPos)}${snippet}${docText.slice(caretPos)}`
      caretPos += snippet.length
    })
    const setTextMock = vi.fn((next: string, caret = next.length) => {
      docText = next
      caretPos = caret
    })
    const fakeEditor: ComposerEditorHandle = {
      focus: focusMock,
      text: () => docText,
      selection: () => ({ from: caretPos, to: caretPos }),
      atBoundary: () => false,
      insert: insertMock,
      setText: setTextMock,
      keepAsText: vi.fn(),
      chipElement: () => null,
      rectOf: () => null,
      scrollElement: () => null,
      measure: () => ({ height: 40, least: 40 }),
    }

    const events: AppEvent[] = []
    const unsub = onAppEvent((event) => events.push(event))

    function Harness() {
      const box = usePromptBox({
        draft: 'session-1',
        sessionId: 'session-1',
        projectPath: '/repo',
        hostId: null,
        disabled: false,
      })
      useEffect(() => {
        box.editor.current = fakeEditor
      }, [box.editor])
      return createElement(ReplyToSelection, {
        sessionId: 'session-1',
        agentName: 'Claude',
        content: { current: contentEl as unknown as HTMLElement },
        viewport: { current: viewportEl as unknown as HTMLElement },
        commenting: true,
      })
    }

    try {
      flushSync(() => {
        root.render(createElement(Harness))
      })

      // First quote (multi-line with CRLF).
      selectPassage(msgEl, 'Line A\r\nLine B')
      const quoteBtn1 = container.findAll((n) =>
        n.className.split(/\s+/).includes('ks-reply-pill'),
      )[0]!
      const mouseDown1 = makeEvent('mousedown')
      getReactProps(quoteBtn1).onMouseDown?.(mouseDown1)
      expect(mouseDown1.defaultPrevented).toBe(true)

      flushSync(() => {
        getReactProps(quoteBtn1).onClick?.(makeEvent('click'))
      })
      expect(removeAllRangesMock).toHaveBeenCalledTimes(1)
      expect(
        container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
      ).toHaveLength(0)
      expect(events).toEqual([
        {
          kind: 'quote-into-composer',
          sessionId: 'session-1',
          paneId: 'pane-1',
          quote: {
            text: 'Line A\nLine B',
            entryId: 'entry-1',
            start: 0,
            end: 12,
            turnNumber: 1,
          },
        },
      ])
      const quotesAfterFirst = draftQuotes('session-1')
      expect(quotesAfterFirst).toHaveLength(1)
      const q1 = quotesAfterFirst[0]!
      expect(docText).toBe(`[[quote:${q1.id}]] `)
      expect(docText).not.toContain('\n')
      expect(caretPos).toBe(docText.length)
      expect(writeDraftMock).toHaveBeenLastCalledWith('session-1', `[[quote:${q1.id}]] `)

      flushFrames()
      expect(focusMock).toHaveBeenCalledTimes(1)
      expect(openSideChatMock).not.toHaveBeenCalled()
      expect(addCommentMock).not.toHaveBeenCalled()

      // Continue typing inline on the same line, then insert a second quote chip inline.
      docText = `${docText}compare with`
      caretPos = docText.length
      selectPassage(msgEl, 'Follow-up detail')
      const quoteBtn2 = container.findAll((n) =>
        n.className.split(/\s+/).includes('ks-reply-pill'),
      )[0]!
      flushSync(() => {
        getReactProps(quoteBtn2).onClick?.(makeEvent('click'))
      })
      expect(removeAllRangesMock).toHaveBeenCalledTimes(2)
      const quotesAfterSecond = draftQuotes('session-1')
      expect(quotesAfterSecond).toHaveLength(2)
      const q2 = quotesAfterSecond[1]!
      expect(docText).toBe(`[[quote:${q1.id}]] compare with [[quote:${q2.id}]] `)
      expect(docText).not.toContain('\n')
      expect(caretPos).toBe(docText.length)
      expect(serializeComposerQuotes(docText, quotesAfterSecond)).toBe(
        '> Line A\n> Line B\n\ncompare with\n\n> Follow-up detail',
      )
      flushFrames()
      expect(focusMock).toHaveBeenCalledTimes(2)

      // Quote events targeting another pane for the same session are ignored.
      const prevDoc = docText
      const prevCount = draftQuotes('session-1').length
      const { emitAppEvent } = await import('@renderer/app/events')
      emitAppEvent({
        kind: 'quote-into-composer',
        sessionId: 'session-1',
        paneId: 'pane-other',
        quote: { text: 'Ignored from another pane', entryId: 'entry-1', start: 0, end: 5 },
      })
      expect(docText).toBe(prevDoc)
      expect(draftQuotes('session-1')).toHaveLength(prevCount)
    } finally {
      setDraftQuotes('session-1', [])
      unsub()
    }
  })

  it('appends cleanly to existing draft content, ignores whitespace-only drafts, and routes by paneId', async () => {
    const { emitAppEvent } = await import('@renderer/app/events')
    const { usePromptBox } = await import('./composer/use-prompt-box')

    let docText = 'Draft intro\n'
    let caretPos = docText.length
    const focusMock = vi.fn()
    const fakeEditor: ComposerEditorHandle = {
      focus: focusMock,
      text: () => docText,
      selection: () => ({ from: caretPos, to: caretPos }),
      atBoundary: () => false,
      insert: vi.fn(),
      setText: vi.fn((next: string, caret = next.length) => {
        docText = next
        caretPos = caret
      }),
      keepAsText: vi.fn(),
      chipElement: () => null,
      rectOf: () => null,
      scrollElement: () => null,
      measure: () => ({ height: 40, least: 40 }),
    }

    function BoxOnly() {
      const box = usePromptBox({
        draft: 'session-1',
        sessionId: 'session-1',
        projectPath: '/repo',
        hostId: null,
        disabled: false,
      })
      useEffect(() => {
        box.editor.current = fakeEditor
      }, [box.editor])
      return null
    }

    flushSync(() => {
      root.render(createElement(BoxOnly))
    })

    // Events targeting another pane for the same session are ignored.
    emitAppEvent({
      kind: 'insert-into-composer',
      sessionId: 'session-1',
      paneId: 'pane-other',
      text: '> Ignored\n\n',
    })
    expect(docText).toBe('Draft intro\n')

    // Matching pane appends after existing draft text cleanly.
    emitAppEvent({
      kind: 'insert-into-composer',
      sessionId: 'session-1',
      paneId: 'pane-1',
      text: '> Quoted line\n\n',
    })
    expect(docText).toBe('Draft intro\n\n> Quoted line\n\n')
    expect(caretPos).toBe(docText.length)
    flushFrames()
    expect(focusMock).toHaveBeenCalledTimes(1)

    // Whitespace-only draft is replaced cleanly with no leading blank lines.
    docText = '   \n  '
    emitAppEvent({
      kind: 'insert-into-composer',
      sessionId: 'session-1',
      text: '> Clean start\n\n',
    })
    expect(docText).toBe('> Clean start\n\n')
    expect(caretPos).toBe(docText.length)
    flushFrames()
    expect(focusMock).toHaveBeenCalledTimes(2)
  })

  it('preserves existing Reply inline comment popover and Side chat behaviors', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    contentEl.appendChild(msgEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })

    // Reply opens the inline comment popover with blockquote and textarea.
    selectPassage(msgEl, 'Check edge case')
    const pills = container.findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
    flushSync(() => {
      getReactProps(pills[1]!).onClick?.(makeEvent('click'))
    })
    expect(container.findAll((n) => n.tagName === 'TEXTAREA')).toHaveLength(1)
    expect(container.findAll((n) => n.tagName === 'BLOCKQUOTE')[0]?.textContent).toBe(
      'Check edge case',
    )

    // Re-mount cleanly to verify Side chat clears selection, dismisses popover, and opens side chat.
    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          key: 'side-check',
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })
    selectPassage(msgEl, 'Explain this algorithm')
    const pills2 = container.findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))
    flushSync(() => {
      getReactProps(pills2[2]!).onClick?.(makeEvent('click'))
    })
    expect(removeAllRangesMock).toHaveBeenCalledTimes(1)
    expect(openSideChatMock).toHaveBeenCalledWith('session-1', 'Explain this algorithm')
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)
  })

  it('clears the selection and stays dismissed when clicking non-selectable whitespace outside the selection', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    doc.body.style.userSelect = 'none'
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const blankChromeEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-selectable', '')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    msgEl.style.userSelect = 'text'
    contentEl.appendChild(msgEl)
    doc.body.appendChild(blankChromeEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })

    selectPassage(msgEl, 'Selected passage text')
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(1)

    // Case 1: outside-press fires on pointerdown, followed immediately by pointerup -> settle().
    const cancel = vi.fn()
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('pointerdown', { target: blankChromeEl }),
        cancel,
      })
    })
    expect(cancel).not.toHaveBeenCalled()
    expect(removeAllRangesMock).toHaveBeenCalledTimes(1)
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Trailing pointerup must not reopen the popover.
    doc.dispatchDocEvent(makeEvent('pointerup', { target: blankChromeEl }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Re-selecting the same passage later opens the toolbar normally again.
    selectPassage(msgEl, 'Selected passage text')
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(1)

    // Case 2: intentional mouse timing where pointerup queues rAF before click fires outside-press.
    doc.dispatchDocEvent(makeEvent('pointerup', { target: blankChromeEl }))
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('click', { target: blankChromeEl }),
        cancel,
      })
    })
    expect(removeAllRangesMock).toHaveBeenCalledTimes(2)
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Case 3: non-selectable button inside a selectable message still clears selection on outside-press.
    const inlineButton = doc.createElement('button')
    inlineButton.style.userSelect = 'none'
    msgEl.appendChild(inlineButton)
    selectPassage(msgEl, 'Inside message button check')
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('click', { target: inlineButton }),
        cancel,
      })
    })
    expect(removeAllRangesMock).toHaveBeenCalledTimes(3)
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)
  })

  it('keeps editable focus intact and allows starting a fresh drag selection in selectable text', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    doc.body.style.userSelect = 'none'
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const msg1 = doc.createElement('div')
    msg1.setAttribute('data-selectable', '')
    msg1.setAttribute('data-agent-message', '')
    msg1.setAttribute('data-entry-id', 'entry-1')
    msg1.style.userSelect = 'text'
    const msg2 = doc.createElement('div')
    msg2.setAttribute('data-selectable', '')
    msg2.setAttribute('data-agent-message', '')
    msg2.setAttribute('data-entry-id', 'entry-2')
    msg2.style.userSelect = 'text'
    contentEl.appendChild(msg1)
    contentEl.appendChild(msg2)

    const composerEl = doc.createElement('div')
    composerEl.setAttribute('contenteditable', 'true')
    const composerChild = doc.createElement('span')
    composerEl.appendChild(composerChild)
    doc.body.appendChild(composerEl)

    const inputEl = doc.createElement('input')
    doc.body.appendChild(inputEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })

    // Clicking a contenteditable composer dismisses without clearing ranges or reopening on pointerup.
    selectPassage(msg1, 'First passage')
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('pointerdown', { target: composerChild }),
        cancel: vi.fn(),
      })
    })
    expect(removeAllRangesMock).not.toHaveBeenCalled()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)
    doc.dispatchDocEvent(makeEvent('pointerup', { target: composerChild }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Clicking an input element also preserves ranges without reopening.
    currentSelectionText = ''
    currentSelectionNode = null
    doc.dispatchDocEvent(makeEvent('selectionchange'))
    selectPassage(msg1, 'Second passage')
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('pointerdown', { target: inputEl }),
        cancel: vi.fn(),
      })
    })
    expect(removeAllRangesMock).not.toHaveBeenCalled()
    doc.dispatchDocEvent(makeEvent('pointerup', { target: inputEl }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Pressing on another selectable message dismisses without clearing ranges, suppresses a no-op
    // pointerup on the old selection, and lets a fresh drag selection open the toolbar cleanly.
    currentSelectionText = ''
    currentSelectionNode = null
    doc.dispatchDocEvent(makeEvent('selectionchange'))
    selectPassage(msg1, 'Passage in first message')
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('pointerdown', { target: msg2 }),
        cancel: vi.fn(),
      })
    })
    expect(removeAllRangesMock).not.toHaveBeenCalled()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // If the selection did not change before pointerup, the old toolbar stays closed.
    doc.dispatchDocEvent(makeEvent('pointerup', { target: msg2 }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Dragging a new passage in msg2 updates selection and opens the toolbar for the new text.
    currentSelectionNode = msg2
    currentSelectionText = 'Freshly dragged passage'
    doc.dispatchDocEvent(makeEvent('selectionchange'))
    doc.dispatchDocEvent(makeEvent('pointerup', { target: msg2 }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(1)

    const sideBtn = container.findAll((n) => n.className.split(/\s+/).includes('ks-reply-pill'))[2]!
    flushSync(() => {
      getReactProps(sideBtn).onClick?.(makeEvent('click'))
    })
    expect(openSideChatMock).toHaveBeenCalledWith('session-1', 'Freshly dragged passage')
  })

  it('preserves Escape dismissal without clearing the selection and keeps non-empty reply drafts open on outside press', async () => {
    const { ReplyToSelection } = await import('./reply-selection')
    doc.body.style.userSelect = 'none'
    const contentEl = doc.createElement('div')
    const viewportEl = doc.createElement('div')
    const blankEl = doc.createElement('div')
    const msgEl = doc.createElement('div')
    msgEl.setAttribute('data-selectable', '')
    msgEl.setAttribute('data-agent-message', '')
    msgEl.setAttribute('data-entry-id', 'entry-1')
    msgEl.style.userSelect = 'text'
    contentEl.appendChild(msgEl)
    doc.body.appendChild(blankEl)

    flushSync(() => {
      root.render(
        createElement(ReplyToSelection, {
          sessionId: 'session-1',
          agentName: 'Claude',
          content: { current: contentEl as unknown as HTMLElement },
          viewport: { current: viewportEl as unknown as HTMLElement },
          commenting: true,
        }),
      )
    })

    // Escape dismisses the popover while keeping the selection highlighted and prevents reopen.
    selectPassage(msgEl, 'Escape keeps selection')
    flushSync(() => {
      doc.dispatchDocEvent(makeEvent('keydown', { key: 'Escape' }))
    })
    expect(removeAllRangesMock).not.toHaveBeenCalled()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    doc.dispatchDocEvent(makeEvent('pointerup', { target: blankEl }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(0)

    // Selecting a different passage after Escape opens the toolbar again.
    currentSelectionText = 'Another selected text'
    doc.dispatchDocEvent(makeEvent('selectionchange'))
    doc.dispatchDocEvent(makeEvent('pointerup', { target: msgEl }))
    flushFrames()
    expect(
      container.findAll((n) => n.getAttribute('data-slot') === 'popover-content'),
    ).toHaveLength(1)

    // Enter writing mode with a non-empty draft: outside-press cancels dismissal and keeps draft.
    const replyBtn = container.findAll((n) =>
      n.className.split(/\s+/).includes('ks-reply-pill'),
    )[1]!
    flushSync(() => {
      getReactProps(replyBtn).onClick?.(makeEvent('click'))
    })
    const textarea = container.findAll((n) => n.tagName === 'TEXTAREA')[0]!
    flushSync(() => {
      getReactProps(textarea).onChange?.({ target: { value: 'Unsaved note' } })
    })
    const cancel = vi.fn()
    flushSync(() => {
      popoverOnOpenChangeRef.current?.(false, {
        reason: 'outside-press',
        event: makeEvent('click', { target: blankEl }),
        cancel,
      })
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(removeAllRangesMock).not.toHaveBeenCalled()
    expect(container.findAll((n) => n.tagName === 'TEXTAREA')).toHaveLength(1)
  })
})
