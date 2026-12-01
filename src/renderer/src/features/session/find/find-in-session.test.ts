import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionFindMatch } from '@shared/agent-host'
import type { ThreadJumps } from '../thread'

const { hostMock, jumpToMock, mockBootstrap } = vi.hoisted(() => {
  if (typeof globalThis.document === 'undefined') {
    Object.assign(globalThis, {
      document: {
        oninput: null,
        createElement: () => ({ style: {} }),
      },
    })
  }
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        document: globalThis.document,
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
        getSelection: () => null,
        clearTimeout: (...args: Parameters<typeof clearTimeout>) =>
          globalThis.clearTimeout(...args),
        setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      },
    })
  }
  return {
    hostMock: vi.fn(),
    jumpToMock: vi.fn(),
    mockBootstrap: true,
  }
})

void mockBootstrap

vi.mock('@hugeicons/core-free-icons', () => ({
  ArrowDown01Icon: 'arrow-down',
  ArrowUp01Icon: 'arrow-up',
  Cancel01Icon: 'cancel',
  Search01Icon: 'search',
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => createElement('span'),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/components/copy-action', () => ({
  IconAction: ({
    label,
    disabled,
    onClick,
    children,
  }: {
    label: string
    disabled?: boolean
    onClick: () => void
    children?: ReactNode
  }) =>
    createElement(
      'button',
      { type: 'button', 'aria-label': label, disabled: !!disabled, onClick },
      children,
    ),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => createElement('span', { 'data-spinner': '' }),
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePaneFocused: () => true,
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorCode: () => null,
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('../outline/use-jump', () => ({
  useJumpToMessage: () => ({ jumpTo: jumpToMock, waiting: null }),
}))

import { emitAppEvent } from '@renderer/app/events'
import { useFindStore } from '@renderer/stores/find'
import { useThreadsStore } from '@renderer/stores/threads'
import { FindInSession } from './find-in-session'

interface FakeEvent {
  type: string
  target: FakeNode | null
  currentTarget: FakeNode | null
  bubbles: boolean
  defaultPrevented: boolean
  key?: string
  shiftKey?: boolean
  isComposing?: boolean
  preventDefault(): void
  stopPropagation(): void
}

function makeRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    left: 0,
    top,
    right: 600,
    bottom: top + height,
    width: 600,
    height,
    toJSON: () => ({}),
  } as DOMRect
}

class FakeNode {
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  ownerDocument: FakeDocument | null
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    ownerDocument: FakeDocument | null,
  ) {
    this.ownerDocument = ownerDocument
  }
  get isConnected(): boolean {
    const body: FakeNode | undefined = this.ownerDocument?.body
    if ((this as FakeNode) === body) return true
    let cur = this.parentNode
    while (cur) {
      if (cur === body) return true
      cur = cur.parentNode
    }
    return false
  }
}

class FakeText extends FakeNode {
  /** Absolute Y coordinate inside the scroll column for deterministic reveal assertions. */
  y: number
  height: number
  constructor(
    public data: string,
    ownerDocument: FakeDocument | null,
    y = 0,
    height = 20,
  ) {
    super(3, '#text', ownerDocument)
    this.y = y
    this.height = height
  }
  get nodeValue(): string {
    return this.data
  }
  set nodeValue(value: string) {
    this.data = value
  }
  get textContent(): string {
    return this.data
  }
  set textContent(value: string) {
    this.data = value
  }
  get length(): number {
    return this.data.length
  }
}

class FakeComment extends FakeNode {
  constructor(
    public data: string,
    ownerDocument: FakeDocument | null,
  ) {
    super(8, '#comment', ownerDocument)
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly attrs = new Map<string, string>()
  readonly classes = new Set<string>()
  readonly listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  scrollTop = 0
  scrollCalls: number[] = []
  y = 0
  height = 200
  private _value = ''
  private _viewport: FakeElement | null = null

  constructor(tagName: string, ownerDocument: FakeDocument | null) {
    super(1, tagName.toUpperCase(), ownerDocument)
    this.tagName = tagName.toUpperCase()
  }

  get value(): string {
    return this._value
  }

  set value(next: string) {
    this._value = next
  }

  get type(): string {
    return this.attrs.get('type') ?? (this.tagName === 'INPUT' ? 'text' : '')
  }

  set type(next: string) {
    this.attrs.set('type', next)
  }

  get defaultValue(): string {
    return ''
  }

  set defaultValue(_next: string) {}

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement)
  }

  get childElementCount(): number {
    return this.children.length
  }

  get textContent(): string {
    return this.childNodes
      .map((child) => {
        if (child instanceof FakeText) return child.data
        if (child instanceof FakeElement) return child.textContent
        return ''
      })
      .join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '') {
      this.appendChild(new FakeText(value, this.ownerDocument))
    }
  }

  get classList(): { contains: (name: string) => boolean } {
    return { contains: (name) => this.classes.has(name) }
  }

  setViewport(viewport: FakeElement): this {
    this._viewport = viewport
    return this
  }

  findViewport(): FakeElement | null {
    if (this._viewport) return this._viewport
    let cur = this.parentNode
    while (cur) {
      if (cur instanceof FakeElement && cur._viewport) return cur._viewport
      cur = cur.parentNode
    }
    return null
  }

  getBoundingClientRect(): DOMRect {
    if (this._viewport === this) return makeRect(0, this.height)
    const vp = this.findViewport()
    const scrollTop = vp ? vp.scrollTop : 0
    return makeRect(this.y - scrollTop, this.height)
  }

  scrollTo(options: { top?: number }): void {
    if (typeof options.top === 'number') {
      this.scrollTop = Math.max(0, options.top)
      this.scrollCalls.push(this.scrollTop)
    }
  }

  scrollIntoView(): void {
    const vp = this.findViewport()
    if (vp) vp.scrollTo({ top: this.y })
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }

  select(): void {}

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value)
    if (name === 'class') {
      this.classes.clear()
      for (const cls of value.split(/\s+/).filter(Boolean)) this.classes.add(cls)
    } else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[camel] = value
    } else if (name === 'value') {
      this._value = value
    }
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
    if (name === 'class') this.classes.clear()
    else if (name.startsWith('data-')) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      delete this.dataset[camel]
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) (child.parentNode as FakeElement).removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) (child.parentNode as FakeElement).removeChild(child)
    child.parentNode = this
    if (!ref) this.childNodes.push(child)
    else {
      const idx = this.childNodes.indexOf(ref)
      if (idx < 0) this.childNodes.push(child)
      else this.childNodes.splice(idx, 0, child)
    }
    return child
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  contains(target: FakeNode | null): boolean {
    let cur: FakeNode | null = target
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (part.startsWith('.')) return this.classes.has(part.slice(1))
        const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part)
        if (attrMatch) {
          const [, name, val] = attrMatch
          if (!this.attrs.has(name!)) return false
          return val === undefined ? true : this.attrs.get(name!) === val
        }
        return this.tagName === part.toUpperCase()
      })
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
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
    event.target = this
    const fireOn = (el: FakeElement): void => {
      event.currentTarget = el
      for (const fn of el.listeners.get(event.type) ?? []) fn(event)
    }
    fireOn(this)
    let cur = event.bubbles ? this.parentNode : null
    while (cur) {
      if (cur instanceof FakeElement) fireOn(cur)
      cur = event.bubbles ? cur.parentNode : null
    }
    if (event.bubbles && this.ownerDocument) {
      for (const fn of this.ownerDocument.listeners.get(event.type) ?? []) fn(event)
    }
    return !event.defaultPrevented
  }
}

class FakeRange {
  startContainer: FakeText | null = null
  startOffset = 0
  endContainer: FakeText | null = null
  endOffset = 0
  setStart(node: FakeText, offset: number): void {
    this.startContainer = node
    this.startOffset = offset
  }
  setEnd(node: FakeText, offset: number): void {
    this.endContainer = node
    this.endOffset = offset
  }
  text(): string {
    if (!this.startContainer || !this.endContainer) return ''
    if (this.startContainer === this.endContainer) {
      return this.startContainer.data.slice(this.startOffset, this.endOffset)
    }
    return `${this.startContainer.data.slice(this.startOffset)}|${this.endContainer.data.slice(0, this.endOffset)}`
  }
  getBoundingClientRect(): DOMRect {
    const node = this.startContainer
    if (!node) return makeRect(0, 0)
    let cur: FakeNode | null = node.parentNode
    let vp: FakeElement | null = null
    while (cur) {
      if (cur instanceof FakeElement) {
        vp = cur.findViewport()
        if (vp) break
      }
      cur = cur.parentNode
    }
    const scrollTop = vp ? vp.scrollTop : 0
    return makeRect(node.y - scrollTop, node.height)
  }
}

class FakeHighlight {
  readonly ranges: FakeRange[]
  constructor(...ranges: FakeRange[]) {
    this.ranges = ranges
  }
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  body: FakeElement
  activeElement: FakeElement | null
  defaultView: unknown
  oninput: null
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeElement
  createTextNode(text: string): FakeText
  createComment(text: string): FakeComment
  createTreeWalker(root: FakeElement): { nextNode(): FakeText | null }
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

function makeHarness() {
  const highlights = new Map<string, FakeHighlight>()
  const mutationCallbacks = new Set<() => void>()
  const rafQueue: Array<{ id: number; fn: FrameRequestCallback }> = []
  let rafSeq = 0

  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    body: null as unknown as FakeElement,
    activeElement: null,
    defaultView: null,
    oninput: null,
    listeners: new Map(),
    createElement(tag) {
      return new FakeElement(tag, doc)
    },
    createTextNode(text) {
      return new FakeText(text, doc)
    },
    createComment(text) {
      return new FakeComment(text, doc)
    },
    createTreeWalker(root) {
      const list: FakeText[] = []
      const walk = (node: FakeNode): void => {
        for (const child of node.childNodes) {
          if (child instanceof FakeText) list.push(child)
          else walk(child)
        }
      }
      walk(root)
      let idx = 0
      return {
        nextNode() {
          return idx < list.length ? list[idx++]! : null
        },
      }
    },
    addEventListener(type, fn) {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    },
  }
  doc.body = new FakeElement('BODY', doc)

  class FakeMutationObserver {
    constructor(private readonly callback: () => void) {}
    observe(): void {
      mutationCallbacks.add(this.callback)
    }
    disconnect(): void {
      mutationCallbacks.delete(this.callback)
    }
  }

  const requestAnimationFrame = (fn: FrameRequestCallback): number => {
    const id = ++rafSeq
    rafQueue.push({ id, fn })
    return id
  }
  const cancelAnimationFrame = (id: number): void => {
    const idx = rafQueue.findIndex((item) => item.id === id)
    if (idx >= 0) rafQueue.splice(idx, 1)
  }

  const win = {
    document: doc,
    navigator: { userAgent: 'vitest-node' },
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    Document: Object,
    HTMLIFrameElement: FakeElement,
    getSelection: () => null,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame,
    cancelAnimationFrame,
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    kettu: { platform: 'darwin' },
  }
  doc.defaultView = win

  const viewport = doc.createElement('div')
  viewport.height = 600
  viewport.setViewport(viewport)
  const content = doc.createElement('div')
  viewport.appendChild(content)
  doc.body.appendChild(viewport)

  /** Builds a mounted message element where each paragraph line has a distinct Y position. */
  const addMessage = (
    entryId: string,
    lines: Array<{ text: string; y: number }>,
    boxY = lines[0]?.y ?? 0,
    boxHeight = Math.max(100, (lines.at(-1)?.y ?? boxY) - boxY + 40),
  ): FakeElement => {
    const item = doc.createElement('div')
    item.setAttribute('data-message-id', entryId)
    item.y = boxY
    item.height = boxHeight
    const body = doc.createElement('div')
    body.setAttribute('data-agent-message', '')
    for (const line of lines) {
      const p = doc.createElement('p')
      p.y = line.y
      p.height = 20
      p.appendChild(new FakeText(line.text, doc, line.y, 20))
      body.appendChild(p)
    }
    item.appendChild(body)
    content.appendChild(item)
    return item
  }

  const flushRaf = (): void => {
    const batch = rafQueue.splice(0)
    act(() => {
      for (const item of batch) {
        item.fn(Date.now())
      }
    })
  }

  const flushMutations = (): void => {
    act(() => {
      for (const cb of [...mutationCallbacks]) {
        cb()
      }
    })
  }

  return {
    doc,
    win,
    viewport,
    content,
    highlights,
    FakeMutationObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    addMessage,
    flushRaf,
    flushMutations,
  }
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'NodeFilter',
  'Document',
  'HTMLIFrameElement',
  'Range',
  'CSS',
  'Highlight',
  'MutationObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

const savedGlobals: Record<string, unknown> = {}
const roots: Root[] = []

const noopJumps: ThreadJumps = {
  reveal: async () => undefined,
  hold: () => {},
}

function makeEvent(type: string, extra: Partial<FakeEvent> = {}): FakeEvent {
  return {
    type,
    target: null,
    currentTarget: null,
    bubbles: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {},
    ...extra,
  }
}

function setInputValue(input: FakeElement, value: string): void {
  const protoSetter = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value')!.set!
  protoSetter.call(input, value)
  act(() => {
    input.dispatchEvent(makeEvent('input'))
  })
}

function pressKey(target: FakeElement, key: string, shiftKey = false): void {
  act(() => {
    target.dispatchEvent(makeEvent('keydown', { key, shiftKey, isComposing: false }))
  })
}

function clickButton(button: FakeElement): void {
  act(() => {
    button.dispatchEvent(makeEvent('click'))
  })
}

function mountFind(harness: ReturnType<typeof makeHarness>, sessionId = 's1') {
  Object.assign(globalThis, {
    window: harness.win,
    document: harness.doc,
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    NodeFilter: { SHOW_TEXT: 4 },
    Document: Object,
    HTMLIFrameElement: FakeElement,
    Range: FakeRange,
    CSS: {
      escape: (v: string) => v,
      highlights: harness.highlights,
    },
    Highlight: FakeHighlight,
    MutationObserver: harness.FakeMutationObserver,
    requestAnimationFrame: harness.requestAnimationFrame,
    cancelAnimationFrame: harness.cancelAnimationFrame,
  })

  const hostContainer = harness.doc.createElement('div')
  harness.doc.body.appendChild(hostContainer)
  const root = createRoot(hostContainer as unknown as Element)
  roots.push(root)
  act(() => {
    root.render(
      createElement(FindInSession, {
        sessionId,
        viewport: { current: harness.viewport as unknown as HTMLDivElement },
        content: { current: harness.content as unknown as HTMLDivElement },
        jumps: noopJumps,
      }),
    )
  })

  const openBar = (): FakeElement => {
    act(() => emitAppEvent({ kind: 'find-in-session' }))
    const input = hostContainer.querySelector('input')
    if (!input) throw new Error('Expected find input after opening bar')
    return input
  }

  const countText = (): string => hostContainer.querySelector('[role="status"]')?.textContent ?? ''
  const nextButton = (): FakeElement => hostContainer.querySelector('[aria-label="find.next"]')!
  const prevButton = (): FakeElement => hostContainer.querySelector('[aria-label="find.previous"]')!

  const activeRanges = (): FakeRange[] => harness.highlights.get('find-current')?.ranges ?? []
  const matchRanges = (): FakeRange[] => harness.highlights.get('find-match')?.ranges ?? []

  return { hostContainer, openBar, countText, nextButton, prevButton, activeRanges, matchRanges }
}

async function runSearch(input: FakeElement, query: string): Promise<void> {
  setInputValue(input, query)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150)
  })
}

beforeEach(() => {
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers()
  hostMock.mockReset()
  jumpToMock.mockReset()
  useFindStore.setState({ shown: {}, asked: {}, revealed: {} })
  useThreadsStore.setState({ replicas: {} })
  for (const key of GLOBAL_KEYS) {
    savedGlobals[key] = (globalThis as Record<string, unknown>)[key]
  }
})

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount())
  }
  for (const key of GLOBAL_KEYS) {
    const prev = savedGlobals[key]
    if (prev === undefined) delete (globalThis as Record<string, unknown>)[key]
    else (globalThis as Record<string, unknown>)[key] = prev
  }
  delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT
  vi.useRealTimers()
})

describe('FindInSession occurrence-level counting, stepping, highlighting, and scrolling', () => {
  it('steps through all 3 occurrences in one long reply, highlights only the active one, and reveals each range', async () => {
    const harness = makeHarness()
    harness.addMessage(
      'long-1',
      [
        { text: '第一段说明缓存失效原因', y: 120 },
        { text: '第二段分析令牌失效细节', y: 1200 },
        { text: '第三段验证会话失效修复', y: 2400 },
      ],
      0,
      2600,
    )

    const matches: SessionFindMatch[] = [
      { pos: 0, entryId: 'long-1', role: 'agent', occurrences: 3 },
    ]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, '失效')
    harness.flushRaf()

    // Initial state: 1 / 3, only the first occurrence is in find-current, the other two in find-match.
    expect(ui.countText()).toBe('1 / 3')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(120)
    expect(ui.activeRanges()[0]!.text()).toBe('失效')
    expect(ui.matchRanges().map((r) => r.startContainer!.y)).toEqual([1200, 2400])

    // Enter -> 2 / 3, reveals the second occurrence at y=1200 (scrolled to y - height/3 = 1000).
    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('2 / 3')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(1200)
    expect(ui.matchRanges().map((r) => r.startContainer!.y)).toEqual([120, 2400])
    expect(harness.viewport.scrollTop).toBe(1000)

    // Enter -> 3 / 3, reveals the third occurrence at y=2400 (scrolled to 2200).
    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('3 / 3')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(2400)
    expect(ui.matchRanges().map((r) => r.startContainer!.y)).toEqual([120, 1200])
    expect(harness.viewport.scrollTop).toBe(2200)

    // Enter -> wraps around to 1 / 3 and scrolls back up to y=120 (clamped to scrollTop 0).
    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('1 / 3')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(120)
    expect(harness.viewport.scrollTop).toBe(0)

    // Shift+Enter from 1 / 3 -> wraps backward to 3 / 3 and scrolls to y=2400.
    pressKey(input, 'Enter', true)
    harness.flushRaf()
    expect(ui.countText()).toBe('3 / 3')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(2400)
    expect(harness.viewport.scrollTop).toBe(2200)
  })

  it('steps through every occurrence across multiple messages in both directions', async () => {
    const harness = makeHarness()
    harness.addMessage(
      'm1',
      [
        { text: 'alpha first', y: 80 },
        { text: 'alpha second', y: 160 },
        { text: 'alpha third', y: 240 },
      ],
      60,
      220,
    )
    harness.addMessage(
      'm2',
      [
        { text: 'alpha one', y: 320 },
        { text: 'alpha two', y: 360 },
        { text: 'alpha three', y: 400 },
        { text: 'alpha four', y: 440 },
      ],
      300,
      180,
    )

    const matches: SessionFindMatch[] = [
      { pos: 0, entryId: 'm1', role: 'user', occurrences: 3 },
      { pos: 1, entryId: 'm2', role: 'agent', occurrences: 4 },
    ]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'alpha')
    harness.flushRaf()

    // Starts on newest message (m2), first occurrence -> 4 / 7.
    expect(ui.countText()).toBe('4 / 7')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(320)
    expect(ui.matchRanges()).toHaveLength(6)

    // Step forward through m2 then across into m1 and back to m2.
    const expectedForward = [
      { count: '5 / 7', y: 360 },
      { count: '6 / 7', y: 400 },
      { count: '7 / 7', y: 440 },
      { count: '1 / 7', y: 80 },
      { count: '2 / 7', y: 160 },
      { count: '3 / 7', y: 240 },
      { count: '4 / 7', y: 320 },
    ]
    for (const step of expectedForward) {
      clickButton(ui.nextButton())
      harness.flushRaf()
      expect(ui.countText()).toBe(step.count)
      expect(ui.activeRanges()).toHaveLength(1)
      expect(ui.activeRanges()[0]!.startContainer!.y).toBe(step.y)
      expect(ui.matchRanges()).toHaveLength(6)
    }

    // Step backward from m2:0 (4 / 7) -> m1:2 (3 / 7) -> m1:1 (2 / 7) -> m1:0 (1 / 7) -> m2:3 (7 / 7).
    const expectedBackward = [
      { count: '3 / 7', y: 240 },
      { count: '2 / 7', y: 160 },
      { count: '1 / 7', y: 80 },
      { count: '7 / 7', y: 440 },
    ]
    for (const step of expectedBackward) {
      clickButton(ui.prevButton())
      harness.flushRaf()
      expect(ui.countText()).toBe(step.count)
      expect(ui.activeRanges()[0]!.startContainer!.y).toBe(step.y)
    }
  })

  it('reconciles mounted DOM counts against host counts and aligns backward jumps into newly mounted entries', async () => {
    const harness = makeHarness()
    // Only m2 is mounted initially; host reports 4 occurrences (e.g. markdown links), DOM renders 2.
    harness.addMessage(
      'm2',
      [
        { text: 'token alpha', y: 120 },
        { text: 'token beta', y: 200 },
      ],
      100,
      140,
    )

    // When jumping to unmounted m1, simulate mounting it with 4 rendered occurrences (host said 3).
    jumpToMock.mockImplementation(async ({ entryId }: { entryId: string }) => {
      if (entryId === 'm1') {
        harness.addMessage(
          'm1',
          [
            { text: 'token 1', y: 1000 },
            { text: 'token 2', y: 1300 },
            { text: 'token 3', y: 1600 },
            { text: 'token 4', y: 1900 },
          ],
          980,
          960,
        )
      }
      return true
    })

    const matches: SessionFindMatch[] = [
      { pos: 0, entryId: 'm1', role: 'agent', occurrences: 3 },
      { pos: 1, entryId: 'm2', role: 'agent', occurrences: 4 },
    ]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'token')
    harness.flushRaf()

    // m1 stays at host count (3) while mounted m2 reconciles down from 4 to 2 -> total 5, at 4 / 5.
    expect(ui.countText()).toBe('4 / 5')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(120)

    // Stepping backward from m2:0 loads unmounted m1 (4 actual DOM occurrences) and aligns to its last one.
    await act(async () => {
      clickButton(ui.prevButton())
      await Promise.resolve()
    })
    harness.flushRaf()

    expect(jumpToMock).toHaveBeenCalledWith({ entryId: 'm1', pos: 0 }, { instant: true })
    expect(ui.countText()).toBe('4 / 6')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(1900)
    expect(harness.viewport.scrollTop).toBe(1700)
  })

  it('keeps collapsed entries countable before expansion and reveals the target occurrence after async expansion', async () => {
    const harness = makeHarness()
    // Entry exists in DOM as a collapsed card with no rendered body text yet.
    const card = harness.doc.createElement('div')
    card.setAttribute('data-message-id', 'plan-1')
    card.y = 100
    card.height = 60
    const header = harness.doc.createElement('div')
    header.textContent = 'Plan (collapsed)'
    card.appendChild(header)
    harness.content.appendChild(card)

    const matches: SessionFindMatch[] = [
      { pos: 0, entryId: 'plan-1', role: 'agent', occurrences: 2 },
    ]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'checkpoint')
    harness.flushRaf()

    // Collapsed card has 0 DOM ranges, so host count (2) is preserved rather than overwritten to 0.
    expect(ui.countText()).toBe('1 / 2')

    // User steps to occurrence 2 while the card is still expanding asynchronously.
    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('2 / 2')

    // Async expansion renders the searchable body with 2 occurrences and triggers MutationObserver.
    const body = harness.doc.createElement('div')
    body.setAttribute('data-search-body', '')
    const p1 = harness.doc.createElement('p')
    p1.appendChild(new FakeText('first checkpoint', harness.doc, 140, 20))
    const p2 = harness.doc.createElement('p')
    p2.appendChild(new FakeText('second checkpoint', harness.doc, 1500, 20))
    body.appendChild(p1)
    body.appendChild(p2)
    card.appendChild(body)
    harness.flushMutations()

    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(1500)
    expect(ui.matchRanges().map((r) => r.startContainer!.y)).toEqual([140])
    expect(harness.viewport.scrollTop).toBe(1300)
  })

  it('preserves the current occurrence on live thread refresh and clears highlights on Escape', async () => {
    const harness = makeHarness()
    harness.addMessage(
      'm1',
      [
        { text: 'needle one', y: 100 },
        { text: 'needle two', y: 200 },
        { text: 'needle three', y: 300 },
      ],
      80,
      260,
    )

    const matches: SessionFindMatch[] = [{ pos: 0, entryId: 'm1', role: 'agent', occurrences: 3 }]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'needle')
    harness.flushRaf()

    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('2 / 3')

    // Simulate a thread update (e.g. streaming tick) triggering REFRESH_MS re-query for the same text.
    await act(async () => {
      useThreadsStore.setState({
        replicas: {
          s1: { seq: 2 } as never,
        },
      })
      await vi.advanceTimersByTimeAsync(700)
    })

    // Position stays at 2 / 3 instead of resetting to 1 / 3.
    expect(hostMock).toHaveBeenCalledTimes(2)
    expect(ui.countText()).toBe('2 / 3')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(200)

    // Pressing Escape closes the bar and removes both highlight sets.
    pressKey(input, 'Escape')
    expect(harness.highlights.size).toBe(0)
  })

  it('steps multi-word matches in document order and resets DOM counts cleanly when query changes or clears', async () => {
    const harness = makeHarness()
    harness.addMessage(
      'm1',
      [
        { text: 'First MENU item', y: 100 },
        { text: 'Second café item', y: 900 },
        { text: 'Third menu item', y: 1800 },
        { text: 'beta only once', y: 2100 },
      ],
      60,
      2200,
    )

    hostMock.mockImplementation(async (_method: string, params: { query: string }) => {
      if (params.query === 'cafe menu') {
        return {
          matches: [{ pos: 0, entryId: 'm1', role: 'agent', occurrences: 3 }],
          capped: false,
          indexing: null,
        }
      }
      if (params.query === 'beta') {
        return {
          matches: [{ pos: 0, entryId: 'm1', role: 'agent', occurrences: 1 }],
          capped: false,
          indexing: null,
        }
      }
      return { matches: [], capped: false, indexing: null }
    })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'Cafe MENU')
    harness.flushRaf()

    // Document order across both words: MENU (100) -> café (900) -> menu (1800).
    expect(ui.countText()).toBe('1 / 3')
    expect(ui.activeRanges()[0]!.text()).toBe('MENU')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(100)

    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('2 / 3')
    expect(ui.activeRanges()[0]!.text()).toBe('café')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(900)
    expect(harness.viewport.scrollTop).toBe(700)

    pressKey(input, 'Enter')
    harness.flushRaf()
    expect(ui.countText()).toBe('3 / 3')
    expect(ui.activeRanges()[0]!.text()).toBe('menu')
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(1800)

    // Changing query must discard the cached DOM count (3) from the previous query.
    await runSearch(input, 'beta')
    harness.flushRaf()
    expect(ui.countText()).toBe('1 / 1')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.text()).toBe('beta')
    expect(ui.matchRanges()).toHaveLength(0)

    // Clearing the query clears highlights and hides the count.
    setInputValue(input, '')
    expect(ui.countText()).toBe('')
    expect(harness.highlights.size).toBe(0)
  })

  it('clamps backward jump safely when a newly mounted entry renders fewer occurrences than the host reported', async () => {
    const harness = makeHarness()
    harness.addMessage('m2', [{ text: 'needle in m2', y: 120 }], 100, 80)

    jumpToMock.mockImplementation(async ({ entryId }: { entryId: string }) => {
      if (entryId === 'm1') {
        // Host reported 4 occurrences (e.g. hidden markdown URLs), but DOM only renders 2.
        harness.addMessage(
          'm1',
          [
            { text: 'needle visible 1', y: 800 },
            { text: 'needle visible 2', y: 1400 },
          ],
          760,
          700,
        )
      }
      return true
    })

    const matches: SessionFindMatch[] = [
      { pos: 0, entryId: 'm1', role: 'agent', occurrences: 4 },
      { pos: 1, entryId: 'm2', role: 'agent', occurrences: 1 },
    ]
    hostMock.mockResolvedValue({ matches, capped: false, indexing: null })

    const ui = mountFind(harness)
    const input = ui.openBar()
    await runSearch(input, 'needle')
    harness.flushRaf()
    expect(ui.countText()).toBe('5 / 5')

    // Stepping backward jumps to unmounted m1, reconciles 4 -> 2, and lands on occurrence index 1 (2 / 3).
    await act(async () => {
      clickButton(ui.prevButton())
      await Promise.resolve()
    })
    harness.flushRaf()

    expect(ui.countText()).toBe('2 / 3')
    expect(ui.activeRanges()).toHaveLength(1)
    expect(ui.activeRanges()[0]!.startContainer!.y).toBe(1400)
    expect(harness.viewport.scrollTop).toBe(1200)
  })
})
