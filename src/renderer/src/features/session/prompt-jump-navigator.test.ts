import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  act,
  createElement,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment, ThreadEntry, ThreadState } from '@shared/thread'
import enSession from '@shared/locales/en/session.json'
import zhSession from '@shared/locales/zh-CN/session.json'
import enShell from '@shared/locales/en/shell.json'
import zhShell from '@shared/locales/zh-CN/shell.json'
import { emitAppEvent } from '@renderer/app/events'
import { shortcutList } from '@renderer/features/shell/shortcuts'
import {
  buildRailTicks,
  extractPromptContent,
  extractPromptTurns,
  filterPromptTurns,
  hasRightRailRoom,
  HIGHLIGHT_PULSE_MS,
  MAX_EXCERPT_CHARS,
  maxRailTicks,
  MIN_TURNS_FOR_RAIL,
  nextHighlightIndex,
  PROMPT_JUMP_SHORTCUT,
  promptTurnsSignature,
  shouldShowPromptJumpRail,
  type PromptTurn,
} from './prompt-jump-model'
import type { ThreadJumps } from './thread'

const { jumpToMock, stateBag } = vi.hoisted(() => ({
  jumpToMock: vi.fn().mockResolvedValue(true),
  stateBag: {
    focused: true,
    phone: false,
    replicas: {} as Record<string, { state: Pick<ThreadState, 'order' | 'byId'> }>,
  },
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key
      const serialized = Object.entries(params)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(',')
      return `${key}(${serialized})`
    },
  }),
}))

vi.mock('@renderer/features/session/prompt-jump.css', () => ({}))
vi.mock('./prompt-jump.css', () => ({}))

vi.mock('@renderer/features/shell/narrow', () => ({
  usePhoneWindow: () => stateBag.phone,
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePaneFocused: () => stateBag.focused,
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWeb: false,
  isRelayPage: false,
  platform: 'darwin',
  formatShortcut: (keys: string) => keys,
  shortcutKeys: (keys: string) => keys.split('+'),
}))

vi.mock('@renderer/lib/format', () => ({
  clockTime: (at: number) => {
    const d = new Date(at)
    const hh = String(d.getUTCHours()).padStart(2, '0')
    const mm = String(d.getUTCMinutes()).padStart(2, '0')
    return `${hh}:${mm}`
  },
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: Object.assign(
    (selector: (state: { replicas: typeof stateBag.replicas }) => unknown) =>
      selector({ replicas: stateBag.replicas }),
    {
      getState: () => ({ replicas: stateBag.replicas }),
    },
  ),
}))

vi.mock('./outline/use-jump', () => ({
  useJumpToMessage: () => ({
    jumpTo: (...args: unknown[]) => jumpToMock(...args),
    waiting: null,
  }),
}))

import { PromptJumpNavigator } from './prompt-jump-navigator'

// Minimal DOM stub matching the node Vitest environment used across session component tests.
interface FakeElement {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeElement | null
  parentElement: FakeElement | null
  childNodes: FakeElement[]
  children: FakeElement[]
  attributes: Map<string, string>
  dataset: Record<string, string>
  style: Record<string, string>
  className: string
  id: string
  value: string
  textContent: string
  isConnected: boolean
  clientHeight: number
  clientWidth: number
  listeners: Map<string, Set<(event: unknown) => void>>
  focused: boolean
  addEventListener: (type: string, listener: (event: unknown) => void) => void
  removeEventListener: (type: string, listener: (event: unknown) => void) => void
  appendChild: (child: FakeElement) => FakeElement
  insertBefore: (child: FakeElement, ref: FakeElement | null) => FakeElement
  removeChild: (child: FakeElement) => FakeElement
  setAttribute: (name: string, value: string) => void
  setAttributeNS: (ns: string | null, name: string, value: string) => void
  removeAttribute: (name: string) => void
  getAttribute: (name: string) => string | null
  contains: (target: unknown) => boolean
  focus: () => void
  scrollIntoView: () => void
  getBoundingClientRect: () => {
    left: number
    right: number
    top: number
    bottom: number
    width: number
    height: number
  }
  querySelector: (selector: string) => FakeElement | null
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  body: FakeElement
  defaultView: unknown
  activeElement: FakeElement | null
  listeners: Map<string, Set<(event: unknown) => void>>
  createElement: (tag: string) => FakeElement
  createElementNS: (ns: string, tag: string) => FakeElement
  createTextNode: (text: string) => FakeElement
  createComment: () => FakeElement
  addEventListener: (type: string, listener: (event: unknown) => void) => void
  removeEventListener: (type: string, listener: (event: unknown) => void) => void
  dispatchPointerDown: (target: FakeElement) => void
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  const msgMatch = /^\[data-message-id="([^"]+)"\]$/.exec(selector)
  if (msgMatch) return el.getAttribute('data-message-id') === msgMatch[1]
  if (selector === '.ks-user__bubble') return el.className.split(/\s+/).includes('ks-user__bubble')
  if (selector === '[data-highlighted="true"]')
    return el.getAttribute('data-highlighted') === 'true'
  return false
}

function findFirst(root: FakeElement, predicate: (el: FakeElement) => boolean): FakeElement | null {
  for (const child of root.childNodes) {
    if (predicate(child)) return child
    const nested = findFirst(child, predicate)
    if (nested) return nested
  }
  return null
}

function createFakeDom(): {
  doc: FakeDocument
  win: Record<string, unknown>
  makeEl: (tag: string) => FakeElement
} {
  const docListeners = new Map<string, Set<(event: unknown) => void>>()

  const makeEl = (tag: string, ownerDocument: FakeDocument): FakeElement => {
    const el: FakeElement = {
      nodeType: tag === '#text' ? 3 : tag === '#comment' ? 8 : 1,
      nodeName: tag.startsWith('#') ? tag : tag.toUpperCase(),
      tagName: tag.startsWith('#') ? '' : tag.toUpperCase(),
      ownerDocument,
      parentNode: null,
      parentElement: null,
      childNodes: [],
      children: [],
      attributes: new Map(),
      dataset: {},
      style: {},
      className: '',
      id: '',
      value: '',
      textContent: '',
      isConnected: true,
      clientHeight: 600,
      clientWidth: 960,
      listeners: new Map(),
      focused: false,
      addEventListener(type, listener) {
        let set = this.listeners.get(type)
        if (!set) this.listeners.set(type, (set = new Set()))
        set.add(listener)
      },
      removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener)
      },
      appendChild(child) {
        child.parentNode = this
        child.parentElement = this
        this.childNodes.push(child)
        if (child.nodeType === 1) this.children.push(child)
        return child
      },
      insertBefore(child, ref) {
        child.parentNode = this
        child.parentElement = this
        const idx = ref ? this.childNodes.indexOf(ref) : -1
        if (idx >= 0) this.childNodes.splice(idx, 0, child)
        else this.childNodes.push(child)
        if (child.nodeType === 1) {
          const elIdx = ref ? this.children.indexOf(ref) : -1
          if (elIdx >= 0) this.children.splice(elIdx, 0, child)
          else this.children.push(child)
        }
        return child
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child)
        if (idx >= 0) this.childNodes.splice(idx, 1)
        const elIdx = this.children.indexOf(child)
        if (elIdx >= 0) this.children.splice(elIdx, 1)
        child.parentNode = null
        child.parentElement = null
        return child
      },
      setAttribute(name, value) {
        this.attributes.set(name, value)
        if (name === 'class') this.className = value
        if (name === 'id') this.id = value
        if (name === 'value') this.value = value
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          this.dataset[key] = value
        }
      },
      setAttributeNS(_ns, name, value) {
        this.setAttribute(name, value)
      },
      removeAttribute(name) {
        this.attributes.delete(name)
        if (name === 'class') this.className = ''
        if (name === 'id') this.id = ''
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
          delete this.dataset[key]
        }
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null
      },
      contains(target) {
        if (target === this) return true
        for (const child of this.childNodes) {
          if (child.contains(target)) return true
        }
        return false
      },
      focus() {
        this.focused = true
        ownerDocument.activeElement = this
      },
      scrollIntoView() {},
      getBoundingClientRect() {
        return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
      },
      querySelector(selector) {
        return findFirst(this, (node) => matchesSimpleSelector(node, selector))
      },
    }
    return el
  }

  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    body: null as unknown as FakeElement,
    defaultView: null,
    activeElement: null,
    listeners: docListeners,
    createElement(tag) {
      return makeEl(tag, doc)
    },
    createElementNS(_ns, tag) {
      return makeEl(tag, doc)
    },
    createTextNode(text) {
      const node = makeEl('#text', doc)
      node.textContent = text
      return node
    },
    createComment() {
      return makeEl('#comment', doc)
    },
    addEventListener(type, listener) {
      let set = docListeners.get(type)
      if (!set) docListeners.set(type, (set = new Set()))
      set.add(listener)
    },
    removeEventListener(type, listener) {
      docListeners.get(type)?.delete(listener)
    },
    dispatchPointerDown(target) {
      for (const listener of docListeners.get('pointerdown') ?? []) {
        listener({ target })
      }
    },
  }
  doc.body = makeEl('body', doc)

  class StubElement {}
  const win: Record<string, unknown> = {
    document: doc,
    HTMLElement: StubElement,
    Element: StubElement,
    Node: StubElement,
    Document: StubElement,
    HTMLIFrameElement: StubElement,
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { doc, win, makeEl: (tag: string) => makeEl(tag, doc) }
}

function collectText(el: FakeElement): string {
  if (el.nodeType === 3) return el.textContent
  if (el.childNodes.length === 0) return el.textContent
  return el.childNodes.map(collectText).join('')
}

function findElements(
  root: FakeElement,
  predicate: (el: FakeElement) => boolean,
  out: FakeElement[] = [],
): FakeElement[] {
  if (predicate(root)) out.push(root)
  for (const child of root.childNodes) findElements(child, predicate, out)
  return out
}

function hasClass(el: FakeElement, name: string): boolean {
  return el.className.split(/\s+/).includes(name)
}

function reactPropsOf(el: FakeElement): Record<string, unknown> {
  for (const key of Object.keys(el as unknown as Record<string, unknown>)) {
    if (key.startsWith('__reactProps$')) {
      return (el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}
    }
  }
  return {}
}

function makeAttachment(id: string, name: string, type: Attachment['type'] = 'image'): Attachment {
  return {
    id,
    type,
    name,
    uri: null,
    mimeType: type === 'image' ? 'image/png' : 'text/markdown',
    size: 1024,
    sent: type === 'image' ? 'image' : 'embedded',
    thumb: null,
    blob: null,
  }
}

function userEntry(
  id: string,
  text: string,
  extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {},
): ThreadEntry {
  return {
    kind: 'user',
    id,
    content: text ? [{ type: 'text', text }] : [],
    ...extra,
  }
}

function makeThreadState(entries: ThreadEntry[]): Pick<ThreadState, 'order' | 'byId'> {
  const byId: Record<string, ThreadEntry> = {}
  const order: string[] = []
  for (const entry of entries) {
    order.push(entry.id)
    byId[entry.id] = entry
  }
  return { order, byId }
}

function flattenBaseKeys(obj: Record<string, unknown>, prefix = ''): Set<string> {
  const keys = new Set<string>()
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const nested of flattenBaseKeys(value as Record<string, unknown>, full)) {
        keys.add(nested)
      }
    } else {
      keys.add(full.replace(/_(zero|one|two|few|many|other)$/, ''))
    }
  }
  return keys
}

describe('prompt-jump-model pure extraction and geometry', () => {
  it('hides the right-edge rail for short sessions (< 3 turns) and shows it at >= 3 turns', () => {
    expect(MIN_TURNS_FOR_RAIL).toBe(3)
    expect(shouldShowPromptJumpRail(0)).toBe(false)
    expect(shouldShowPromptJumpRail(1)).toBe(false)
    expect(shouldShowPromptJumpRail(2)).toBe(false)
    expect(shouldShowPromptJumpRail(3)).toBe(true)
    expect(shouldShowPromptJumpRail(12)).toBe(true)
  })

  it('extracts user turns directly from replica order + byId without RPC and ignores non-user entries', () => {
    const state = makeThreadState([
      userEntry('u1', 'First prompt\nwith multiple\nlines', { at: 1_700_000_000_000 }),
      { kind: 'agent', id: 'a1', markdown: 'Reply 1', attachments: [], streaming: false },
      {
        kind: 'user',
        id: 'u-approval',
        content: [{ type: 'text', text: 'Approved' }],
        approval: true,
      },
      {
        kind: 'user',
        id: 'u-kettu',
        content: [{ type: 'text', text: 'Workflow reminder' }],
        kettu: true,
      },
      {
        kind: 'user',
        id: 'u-from',
        content: [{ type: 'text', text: 'From another session' }],
        from: { sessionId: 'other', title: 'Other session' },
      },
      userEntry('u2', 'Second prompt', { at: 1_700_000_060_000 }),
      userEntry('u3', 'Third prompt'),
    ])

    const turns = extractPromptTurns(state, { working: false })
    expect(turns).toHaveLength(3)
    expect(turns.map((t) => ({ id: t.entryId, index: t.index, excerpt: t.excerpt }))).toEqual([
      { id: 'u1', index: 1, excerpt: 'First prompt with multiple lines' },
      { id: 'u2', index: 2, excerpt: 'Second prompt' },
      { id: 'u3', index: 3, excerpt: 'Third prompt' },
    ])
    expect(turns[0]!.at).toBe(1_700_000_000_000)
    expect(turns[2]!.at).toBeNull()
    expect(turns.every((t) => !t.running)).toBe(true)
  })

  it('truncates long prompts and extracts attachment-only and link-only prompts cleanly', () => {
    const longText = 'a'.repeat(MAX_EXCERPT_CHARS + 30)
    const longExtracted = extractPromptContent([{ type: 'text', text: longText }])
    expect(Array.from(longExtracted.excerpt).length).toBeLessThanOrEqual(MAX_EXCERPT_CHARS + 2)
    expect(longExtracted.excerpt.endsWith('...')).toBe(true)

    const attachmentOnly = extractPromptContent([
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: makeAttachment('att1', 'wireframe.png', 'image'),
        },
      },
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: makeAttachment('att2', 'spec.md', 'file'),
        },
      },
    ])
    expect(attachmentOnly.excerpt).toBe('wireframe.png, spec.md')
    expect(attachmentOnly.attachmentCount).toBe(2)
    expect(attachmentOnly.attachmentNames).toEqual(['wireframe.png', 'spec.md'])

    const unnamedAttachment = extractPromptContent([
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: makeAttachment('att3', '   ', 'image'),
        },
      },
    ])
    expect(unnamedAttachment.excerpt).toBe('')
    expect(unnamedAttachment.attachmentCount).toBe(1)

    const linkOnly = extractPromptContent([
      {
        type: 'ref',
        ref: { kind: 'link', name: 'Design Doc', uri: 'https://example.com/design' },
      },
    ])
    expect(linkOnly.excerpt).toBe('Design Doc')
  })

  it('marks the latest non-steered user turn as running only when working is true', () => {
    const state = makeThreadState([
      userEntry('u1', 'Turn one'),
      userEntry('u2', 'Turn two'),
      userEntry('u3', 'Steered note', { steered: true }),
    ])

    const idleTurns = extractPromptTurns(state, { working: false })
    expect(idleTurns.some((t) => t.running)).toBe(false)

    const workingTurns = extractPromptTurns(state, { working: true })
    expect(workingTurns.map((t) => ({ id: t.entryId, running: t.running }))).toEqual([
      { id: 'u1', running: false },
      { id: 'u2', running: true },
      { id: 'u3', running: false },
    ])
  })

  it('filters turns by text, multiple tokens, turn number (#N), and attachment names', () => {
    const state = makeThreadState([
      userEntry('u1', 'Fix login redirect loop'),
      {
        kind: 'user',
        id: 'u2',
        content: [
          { type: 'text', text: 'Update header layout' },
          {
            type: 'ref',
            ref: {
              kind: 'attachment',
              attachment: makeAttachment('a1', 'mockup-dark.png', 'image'),
            },
          },
        ],
      },
      userEntry('u3', 'Add unit tests for login flow'),
    ])
    const turns = extractPromptTurns(state)

    expect(filterPromptTurns(turns, '')).toHaveLength(3)
    expect(filterPromptTurns(turns, 'LOGIN').map((t) => t.entryId)).toEqual(['u1', 'u3'])
    expect(filterPromptTurns(turns, 'login tests').map((t) => t.entryId)).toEqual(['u3'])
    expect(filterPromptTurns(turns, '#2').map((t) => t.entryId)).toEqual(['u2'])
    expect(filterPromptTurns(turns, 'mockup-dark').map((t) => t.entryId)).toEqual(['u2'])
    expect(filterPromptTurns(turns, 'nonexistent')).toEqual([])
  })

  it('buckets long turn lists into bounded ticks while preserving active and running highlights', () => {
    const entries = Array.from({ length: 60 }, (_, i) => userEntry(`u${i + 1}`, `Prompt ${i + 1}`))
    const turns = extractPromptTurns(makeThreadState(entries), { working: true })

    const ticks = buildRailTicks(turns, 'u25', 15)
    expect(ticks).toHaveLength(15)
    expect(ticks.filter((tick) => tick.active)).toHaveLength(1)
    expect(ticks.find((tick) => tick.active)?.entryId).toBe('u25')
    expect(ticks.filter((tick) => tick.running)).toHaveLength(1)
    expect(ticks.find((tick) => tick.running)?.entryId).toBe('u60')

    expect(maxRailTicks(0)).toBeGreaterThanOrEqual(MIN_TURNS_FOR_RAIL)
    expect(hasRightRailRoom(28, 32)).toBe(true)
    expect(hasRightRailRoom(10, 8)).toBe(false)
    expect(nextHighlightIndex(0, 3, -1)).toBe(2)
    expect(nextHighlightIndex(2, 3, 1)).toBe(0)
    expect(nextHighlightIndex(-1, 3, 1)).toBe(0)
    expect(nextHighlightIndex(0, 0, 1)).toBe(-1)
  })

  it('keeps promptTurnsSignature stable while non-user streaming entries change', () => {
    const stateA = makeThreadState([
      userEntry('u1', 'Hello', { at: 100 }),
      { kind: 'agent', id: 'a1', markdown: 'Hel', attachments: [], streaming: true },
    ])
    const stateB = makeThreadState([
      userEntry('u1', 'Hello', { at: 100 }),
      { kind: 'agent', id: 'a1', markdown: 'Hello world!', attachments: [], streaming: true },
    ])
    expect(promptTurnsSignature(stateA)).toBe(promptTurnsSignature(stateB))
  })
})

describe('PromptJumpNavigator component interactions', () => {
  let doc: FakeDocument
  let makeEl: (tag: string) => FakeElement
  let container: FakeElement
  let root: Root | null = null
  let viewportRef: RefObject<HTMLDivElement | null>
  let contentRef: RefObject<HTMLDivElement | null>
  let jumps: ThreadJumps

  const mount = (
    props: {
      sessionId?: string
      working?: boolean
      onSelectTurn?: (turn: PromptTurn) => void
    } = {},
  ) => {
    act(() => {
      root?.render(
        createElement(PromptJumpNavigator, {
          sessionId: props.sessionId ?? 's1',
          working: props.working ?? false,
          viewport: viewportRef,
          content: contentRef,
          jumps,
          onSelectTurn: props.onSelectTurn,
        }),
      )
    })
  }

  beforeEach(() => {
    vi.useFakeTimers()
    jumpToMock.mockReset()
    jumpToMock.mockResolvedValue(true)
    stateBag.focused = true
    stateBag.phone = false
    stateBag.replicas = {}

    const fake = createFakeDom()
    doc = fake.doc
    makeEl = fake.makeEl
    vi.stubGlobal('window', fake.win)
    vi.stubGlobal('document', fake.doc)
    vi.stubGlobal('HTMLElement', fake.win.HTMLElement)
    vi.stubGlobal('Element', fake.win.Element)
    vi.stubGlobal('Node', fake.win.Node)
    vi.stubGlobal('HTMLIFrameElement', fake.win.HTMLIFrameElement)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    container = makeEl('div')
    doc.body.appendChild(container)
    const viewportEl = makeEl('div')
    const contentEl = makeEl('div')
    viewportEl.appendChild(contentEl)
    viewportRef = { current: viewportEl as unknown as HTMLDivElement }
    contentRef = { current: contentEl as unknown as HTMLDivElement }
    jumps = {
      reveal: vi.fn(async (key: string) => key),
      hold: vi.fn(),
    }
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    act(() => {
      root?.unmount()
    })
    root = null
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('hides the right-edge tick rail when the session has fewer than 3 user turns', () => {
    stateBag.replicas = {
      s1: {
        state: makeThreadState([userEntry('u1', 'One'), userEntry('u2', 'Two')]),
      },
    }
    mount()
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-rail'))).toHaveLength(0)
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(0)
  })

  it('renders ticks for >= 3 turns, opens via click/hover/shortcut, filters, navigates via keyboard, and jumps with highlight pulse', async () => {
    stateBag.replicas = {
      s1: {
        state: makeThreadState([
          userEntry('u1', 'Build authentication middleware', { at: Date.UTC(2026, 0, 1, 9, 15) }),
          userEntry('u2', 'Refactor sidebar navigation', { at: Date.UTC(2026, 0, 1, 9, 30) }),
          userEntry('u3', 'Write integration tests', { at: Date.UTC(2026, 0, 1, 9, 45) }),
        ]),
      },
    }

    // Attach target message DOM nodes inside contentRef so highlight pulse can be verified.
    const targetMsg = makeEl('div')
    targetMsg.setAttribute('data-message-id', 'u2')
    const bubble = makeEl('div')
    bubble.setAttribute('class', 'ks-user__bubble')
    targetMsg.appendChild(bubble)
    ;(contentRef.current as unknown as FakeElement).appendChild(targetMsg)

    const onSelectTurn = vi.fn()
    mount({ onSelectTurn })

    const rail = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-rail'))[0]
    expect(rail).toBeDefined()
    const ticks = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-rail__tick'))
    expect(ticks).toHaveLength(3)

    // Hover opens the popover after the hover dwell delay.
    act(() => {
      ;(reactPropsOf(rail!).onPointerEnter as (() => void) | undefined)?.()
      vi.advanceTimersByTime(160)
    })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(1)

    // Leaving rail closes hover-opened popover after close delay.
    act(() => {
      ;(reactPropsOf(rail!).onPointerLeave as (() => void) | undefined)?.()
      vi.advanceTimersByTime(260)
    })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(0)

    // Shortcut event opens the popover pinned and focuses the filter input.
    act(() => {
      emitAppEvent({ kind: 'toggle-prompt-jump' })
    })
    let popover = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))[0]
    expect(popover).toBeDefined()
    const input = findElements(popover!, (el) => el.tagName === 'INPUT')[0]!
    expect(input.focused).toBe(true)

    // Filtering narrows items and updates the turn count badge.
    act(() => {
      ;(reactPropsOf(input).onChange as (e: Partial<ChangeEvent<HTMLInputElement>>) => void)?.({
        target: { value: 'sidebar' } as HTMLInputElement,
      })
    })
    let options = findElements(popover!, (el) => el.getAttribute('role') === 'option')
    expect(options).toHaveLength(1)
    expect(collectText(options[0]!)).toContain('#2')
    expect(collectText(options[0]!)).toContain('Refactor sidebar navigation')
    const badge = findElements(popover!, (el) => el.attributes.has('data-turn-count-badge'))[0]!
    expect(collectText(badge)).toContain('matched=1,total=3')

    // Non-matching query displays the empty state.
    act(() => {
      ;(reactPropsOf(input).onChange as (e: Partial<ChangeEvent<HTMLInputElement>>) => void)?.({
        target: { value: 'zzz-no-hit' } as HTMLInputElement,
      })
    })
    expect(findElements(popover!, (el) => el.getAttribute('role') === 'option')).toHaveLength(0)
    expect(
      findElements(popover!, (el) => hasClass(el, 'ks-prompt-jump-popover__empty')),
    ).toHaveLength(1)

    // Clear filter restores all 3 turns.
    const clearBtn = findElements(popover!, (el) =>
      hasClass(el, 'ks-prompt-jump-popover__clear'),
    )[0]!
    act(() => {
      ;(reactPropsOf(clearBtn).onClick as () => void)?.()
    })
    options = findElements(popover!, (el) => el.getAttribute('role') === 'option')
    expect(options).toHaveLength(3)

    // Keyboard navigation: start on active u3 (index 2), ArrowUp -> u2 (index 1), Enter selects u2.
    act(() => {
      ;(
        reactPropsOf(popover!).onKeyDown as (e: Partial<ReactKeyboardEvent<HTMLDivElement>>) => void
      )?.({
        key: 'ArrowUp',
        keyCode: 38,
        nativeEvent: { isComposing: false } as KeyboardEvent,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })
    options = findElements(popover!, (el) => el.getAttribute('role') === 'option')
    expect(options[1]!.getAttribute('data-highlighted')).toBe('true')

    // IME composing Enter must be ignored.
    act(() => {
      ;(
        reactPropsOf(popover!).onKeyDown as (e: Partial<ReactKeyboardEvent<HTMLDivElement>>) => void
      )?.({
        key: 'Enter',
        keyCode: 229,
        nativeEvent: { isComposing: true } as KeyboardEvent,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })
    expect(onSelectTurn).not.toHaveBeenCalled()

    // Non-composing Enter selects u2, closes popover, invokes jumpTo, and triggers ~850ms pulse.
    await act(async () => {
      ;(
        reactPropsOf(popover!).onKeyDown as (e: Partial<ReactKeyboardEvent<HTMLDivElement>>) => void
      )?.({
        key: 'Enter',
        keyCode: 13,
        nativeEvent: { isComposing: false } as KeyboardEvent,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
      await Promise.resolve()
    })

    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(0)
    expect(onSelectTurn).toHaveBeenCalledTimes(1)
    expect(onSelectTurn.mock.calls[0]![0].entryId).toBe('u2')
    expect(jumpToMock).toHaveBeenCalledWith({ entryId: 'u2', pos: null })
    expect(targetMsg.getAttribute('data-prompt-jump-pulse')).toBe('bubble')

    // Pulse clears automatically after HIGHLIGHT_PULSE_MS.
    act(() => {
      vi.advanceTimersByTime(HIGHLIGHT_PULSE_MS + 10)
    })
    expect(targetMsg.getAttribute('data-prompt-jump-pulse')).toBeNull()

    // Clicking a tick opens popover; Escape closes it.
    act(() => {
      ;(reactPropsOf(ticks[0]!).onClick as () => void)?.()
    })
    popover = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))[0]
    expect(popover).toBeDefined()
    act(() => {
      ;(
        reactPropsOf(popover!).onKeyDown as (e: Partial<ReactKeyboardEvent<HTMLDivElement>>) => void
      )?.({
        key: 'Escape',
        keyCode: 27,
        nativeEvent: { isComposing: false } as KeyboardEvent,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(0)
  })

  it('renders native 3x3 9-dot TurnDots for the running turn and never renders a circular spinner', () => {
    stateBag.replicas = {
      s1: {
        state: makeThreadState([
          userEntry('u1', 'First prompt'),
          userEntry('u2', 'Second prompt'),
          userEntry('u3', 'Active running prompt'),
        ]),
      },
    }
    mount({ working: true })

    act(() => {
      emitAppEvent({ kind: 'toggle-prompt-jump' })
    })
    const popover = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))[0]!
    const options = findElements(popover, (el) => el.getAttribute('role') === 'option')
    expect(options).toHaveLength(3)

    const runningRow = options[2]!
    expect(runningRow.getAttribute('data-running')).toBe('true')

    // Native 3x3 TurnDots container with 9 inner dot spans.
    const turnDots = findElements(runningRow, (el) => el.attributes.has('data-turn-dots'))
    expect(turnDots).toHaveLength(1)
    expect(turnDots[0]!.children).toHaveLength(9)
    expect(turnDots[0]!.className).toContain('grid-cols-3')
    expect(turnDots[0]!.className).toContain('grid-rows-3')

    // Never render generic circular spinner classes or SVG circles inside the running badge.
    const runningBadge = findElements(runningRow, (el) =>
      hasClass(el, 'ks-prompt-jump-item__running'),
    )[0]!
    expect(findElements(runningBadge, (el) => el.tagName === 'SVG')).toHaveLength(0)
    expect(findElements(runningBadge, (el) => el.className.includes('animate-spin'))).toHaveLength(
      0,
    )
  })

  it('supports clicking a prompt row, pulsing attachment-only rows, outside click close, and hides rail on phone viewports', async () => {
    stateBag.replicas = {
      s1: {
        state: makeThreadState([
          {
            kind: 'user',
            id: 'u1',
            content: [
              {
                type: 'ref',
                ref: {
                  kind: 'attachment',
                  attachment: makeAttachment('att1', 'capture.png', 'image'),
                },
              },
            ],
          },
          userEntry('u2', 'Second prompt'),
          userEntry('u3', 'Third prompt'),
        ]),
      },
    }

    // Attachment-only user entry has no .ks-user__bubble element, so it receives row-level pulse.
    const attachmentMsg = makeEl('div')
    attachmentMsg.setAttribute('data-message-id', 'u1')
    const userRow = makeEl('div')
    userRow.setAttribute('class', 'ks-user')
    attachmentMsg.appendChild(userRow)
    ;(contentRef.current as unknown as FakeElement).appendChild(attachmentMsg)

    const onSelectTurn = vi.fn()
    mount({ onSelectTurn })

    // Open via shortcut, then dismiss by clicking outside the popover and rail.
    act(() => {
      emitAppEvent({ kind: 'toggle-prompt-jump' })
    })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(1)
    act(() => {
      doc.dispatchPointerDown(doc.body)
    })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))).toHaveLength(0)

    // Re-open and click the first option (attachment-only prompt).
    act(() => {
      emitAppEvent({ kind: 'toggle-prompt-jump' })
    })
    const popover = findElements(container, (el) => hasClass(el, 'ks-prompt-jump-popover'))[0]!
    const firstOption = findElements(popover, (el) => el.getAttribute('role') === 'option')[0]!
    expect(collectText(firstOption)).toContain('capture.png')

    await act(async () => {
      ;(reactPropsOf(firstOption).onClick as () => void)?.()
      await Promise.resolve()
    })
    expect(onSelectTurn).toHaveBeenCalledTimes(1)
    expect(jumpToMock).toHaveBeenCalledWith({ entryId: 'u1', pos: null })
    expect(attachmentMsg.getAttribute('data-prompt-jump-pulse')).toBe('row')

    // Hide rail on compact/phone viewports (pass a fresh callback so memo re-evaluates mocked hook).
    stateBag.phone = true
    mount({ onSelectTurn: vi.fn() })
    expect(findElements(container, (el) => hasClass(el, 'ks-prompt-jump-rail'))).toHaveLength(0)
  })
})

describe('prompt jump keybinding collision and locale/CSS contracts', () => {
  it('registers Mod+Shift+J without colliding with Mod+J (sideChat) or any other app shortcut', () => {
    for (const sendKey of ['enter', 'mod-enter'] as const) {
      const list = shortcutList(sendKey)
      const jump = list.find((s) => s.action === 'jumpToPrompt')
      const sideChat = list.find((s) => s.action === 'sideChat')

      expect(jump).toEqual({
        group: 'sessions',
        action: 'jumpToPrompt',
        keys: PROMPT_JUMP_SHORTCUT,
      })
      expect(sideChat?.keys).toBe('Mod+J')
      expect(jump?.keys).not.toBe(sideChat?.keys)

      // Ensure Mod+Shift+J is unique across the entire shortcut catalog.
      const matches = list.filter((s) => s.keys === PROMPT_JUMP_SHORTCUT)
      expect(matches).toHaveLength(1)
    }
  })

  it('keeps en and zh-CN promptJump and shortcut locale keys synchronized', () => {
    expect([...flattenBaseKeys(zhSession.thread.promptJump)].sort()).toEqual(
      [...flattenBaseKeys(enSession.thread.promptJump)].sort(),
    )
    expect([...flattenBaseKeys(zhShell.shortcuts)].sort()).toEqual(
      [...flattenBaseKeys(enShell.shortcuts)].sort(),
    )
    expect(enShell.shortcuts.jumpToPrompt).toBe('Jump to prompt')
    expect(zhShell.shortcuts.jumpToPrompt).toBe('跳转到提问')
  })

  it('keeps stable popover scrollbar gutter and uses semantic CSS tokens only', () => {
    const cssPath = fileURLToPath(new URL('./prompt-jump.css', import.meta.url))
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toContain('scrollbar-gutter: stable;')
    expect(css).toContain('var(--thread-fox)')
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/\brgba?\s*\(/i)
  })
})
