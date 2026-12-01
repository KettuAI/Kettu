import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import enArtifacts from '@shared/locales/en/artifacts.json'
import zhArtifacts from '@shared/locales/zh-CN/artifacts.json'
import type { CommentsArtifact } from './comment-send'
import type { SendTargets } from './send-targets'

type LocaleId = 'en' | 'zh-CN'

const { localeRef, sendThreadsMock, hostMock } = vi.hoisted(() => {
  if (typeof globalThis.document === 'undefined') {
    Object.assign(globalThis, {
      document: {
        oninput: null,
        createElement: () => ({ oninput: () => {}, setAttribute() {}, style: {} }),
        documentElement: {},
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
    sendThreadsMock: vi.fn(),
    hostMock: vi.fn(),
  }
})

const DICTIONARIES = { en: enArtifacts, 'zh-CN': zhArtifacts } as const

function lookupKey(
  dict: Record<string, unknown>,
  path: string,
  count?: number,
): string | undefined {
  const resolve = (fullPath: string): string | undefined => {
    let cur: unknown = dict
    for (const part of fullPath.split('.')) {
      if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
      cur = (cur as Record<string, unknown>)[part]
    }
    return typeof cur === 'string' ? cur : undefined
  }
  if (typeof count === 'number') {
    const plural = localeRef.current === 'en' && count === 1 ? `${path}_one` : `${path}_other`
    const found = resolve(plural)
    if (found !== undefined) return found
  }
  return resolve(path)
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const clean = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
      const count = typeof params?.count === 'number' ? params.count : undefined
      let text = lookupKey(DICTIONARIES[localeRef.current] as Record<string, unknown>, clean, count)
      if (text === undefined) text = clean
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          text = text.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return text
    },
  }),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('./comment-send', () => ({
  sendThreads: (...args: unknown[]) => sendThreadsMock(...args),
}))

vi.mock('./anchors', () => ({
  anchorLabel: (anchor: CommentAnchor) => anchor.text || anchor.tag || 'The page',
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => 1_700_000_000_000,
}))

vi.mock('@renderer/lib/format', () => ({
  longAgo: () => '1m ago',
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (selector: (state: { byId: Record<string, never> }) => unknown) =>
    selector({ byId: {} }),
  hostOfSession: () => null,
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Agent',
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => createElement('span', { 'data-agent-mark': '' }),
}))

vi.mock('@renderer/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', { 'data-skeleton': '' }),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-icon': '' }),
  Dropdown: ({
    trigger,
    items,
  }: {
    trigger: (args: { open: boolean; toggle: () => void }) => ReactNode
    items?: Array<{ label: string; onSelect?: () => void; disabled?: boolean }>
  }) =>
    createElement(
      'div',
      { 'data-dropdown': '' },
      trigger({ open: false, toggle: () => {} }),
      items?.map((item, idx) =>
        createElement(
          'button',
          {
            key: idx,
            type: 'button',
            'data-menu-item': item.label,
            disabled: item.disabled,
            onClick: () => item.onSelect?.(),
          },
          item.label,
        ),
      ),
    ),
}))

vi.mock('@renderer/components/affect/button', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => {
    const rest: Record<string, unknown> = { type: 'button' }
    for (const [k, v] of Object.entries(props)) {
      if (k !== 'children' && k !== 'loading' && k !== 'variant' && k !== 'size' && k !== 'icon') {
        rest[k] = v
      }
    }
    if (props.loading) rest['data-loading'] = 'true'
    if (props.variant) rest['data-variant'] = props.variant
    return createElement('button', rest, props.children)
  },
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: ({
    value,
    onChange,
    options,
  }: {
    value: string
    onChange: (next: string) => void
    options: Array<{ value: string; label: string; count?: number }>
  }) =>
    createElement(
      'div',
      { role: 'tablist' },
      options.map((opt) =>
        createElement(
          'button',
          {
            key: opt.value,
            type: 'button',
            role: 'tab',
            'aria-selected': opt.value === value ? 'true' : 'false',
            'data-tab': opt.value,
            onClick: () => onChange(opt.value),
          },
          opt.count !== undefined ? `${opt.label} ${opt.count}` : opt.label,
        ),
      ),
    ),
}))

vi.mock('@renderer/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    indeterminate,
    onCheckedChange,
    onClick,
    disabled,
    ...rest
  }: {
    checked?: boolean
    indeterminate?: boolean
    disabled?: boolean
    onCheckedChange?: (checked: boolean) => void
    onClick?: (event: { stopPropagation(): void; shiftKey?: boolean }) => void
    [key: string]: unknown
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': indeterminate ? 'mixed' : Boolean(checked),
      disabled,
      ...rest,
      onClick: (event: { stopPropagation(): void; shiftKey?: boolean }) => {
        onClick?.(event)
        if (!disabled) onCheckedChange?.(!checked)
      },
    }),
}))

vi.mock('@renderer/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement('div', { role: 'alertdialog' }, children) : null,
  AlertDialogContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-alert-content': '' }, children),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-alert-header': '' }, children),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) =>
    createElement('h2', { 'data-alert-title': '' }, children),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('p', { 'data-alert-description': '' }, children),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-alert-footer': '' }, children),
  AlertDialogCancel: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) =>
    createElement(
      'button',
      { type: 'button', 'data-alert-cancel': '', disabled, onClick },
      children,
    ),
  AlertDialogAction: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) =>
    createElement(
      'button',
      { type: 'button', 'data-alert-confirm': '', disabled, onClick },
      children,
    ),
}))

vi.mock('./send-to', () => ({
  ToMenu: ({ target, onPick }: { target: string; onPick: (next: string) => void }) =>
    createElement(
      'div',
      { 'data-to-menu': target },
      createElement(
        'button',
        { type: 'button', 'data-pick-session': 'sess-2', onClick: () => onPick('sess-2') },
        `To ${target}`,
      ),
    ),
}))

vi.mock('./send-targets', () => ({
  NEW_SESSION: '__new__',
  useTargetName: () => (_targets: SendTargets, target: string) => `Session ${target}`,
}))

interface FakeEvent {
  type: string
  target: FakeDomNode | null
  currentTarget: FakeDomNode | null
  bubbles: boolean
  shiftKey: boolean
  key: string
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, string> = {}
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
    this.tagName = nodeType === 1 ? name.toUpperCase() : undefined
    this.namespaceURI = nodeType === 1 ? 'http://www.w3.org/1999/xhtml' : undefined
    this.nodeValue = nodeType === 3 || nodeType === 8 ? '' : undefined
    this.ownerDocument = owner
  }

  get disabled(): boolean {
    return this.attributes.has('disabled')
  }

  set disabled(value: boolean) {
    if (value) this.attributes.set('disabled', '')
    else this.attributes.delete('disabled')
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(value: string) {
    this.attributes.set('class', value)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()]
  }

  querySelector(): null {
    return null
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
    if (idx >= 0) this.childNodes.splice(idx, 0, child)
    else this.childNodes.push(child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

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
    const chain: FakeDomNode[] = [this]
    for (let cur = this.parentNode; cur; cur = cur.parentNode) chain.unshift(cur)
    const doc = this.ownerDocument
    for (const fn of doc?.captureListeners.get(event.type) ?? []) {
      if (event.propagationStopped) break
      fn(event)
    }
    for (const node of chain) {
      if (event.propagationStopped) break
      event.currentTarget = node
      for (const fn of node.captureListeners.get(event.type) ?? []) fn(event)
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      if (event.propagationStopped) break
      const node = chain[i]!
      event.currentTarget = node
      for (const fn of node.listeners.get(event.type) ?? []) fn(event)
      if (!event.bubbles) break
    }
    if (event.bubbles && !event.propagationStopped) {
      for (const fn of doc?.bubbleListeners.get(event.type) ?? []) fn(event)
    }
    return !event.defaultPrevented
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes = []
    if (value) {
      const text = new FakeDomNode('#text', 3, this.ownerDocument)
      text.nodeValue = value
      this.appendChild(text)
    }
  }

  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const found: FakeDomNode[] = []
    const walk = (node: FakeDomNode): void => {
      if (predicate(node)) found.push(node)
      for (const child of node.childNodes) walk(child)
    }
    walk(this)
    return found
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = 9
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: unknown = null
  activeElement: FakeDomNode | null = null
  captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  bubbleListeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor() {
    super()
    this.documentElement = new FakeDomNode('html', 1, this)
    this.head = new FakeDomNode('head', 1, this)
    this.body = new FakeDomNode('body', 1, this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }

  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    capture?: boolean | { capture?: boolean },
  ): void {
    const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
    const map = useCapture ? this.captureListeners : this.bubbleListeners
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
    const map = useCapture ? this.captureListeners : this.bubbleListeners
    map.get(type)?.delete(fn)
  }

  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(tag, 1, this)
  }

  createElementNS(_ns: string, tag: string): FakeDomNode {
    return new FakeDomNode(tag, 1, this)
  }

  createTextNode(text: string): FakeDomNode {
    const node = new FakeDomNode('#text', 3, this)
    node.nodeValue = text
    return node
  }

  createComment(text: string): FakeDomNode {
    const node = new FakeDomNode('#comment', 8, this)
    node.nodeValue = text
    return node
  }
}

function makeEvent(
  type: string,
  target: FakeDomNode,
  opts: { shiftKey?: boolean; key?: string; bubbles?: boolean } = {},
): FakeEvent {
  return {
    type,
    target,
    currentTarget: target,
    bubbles: opts.bubbles ?? true,
    shiftKey: opts.shiftKey ?? false,
    key: opts.key ?? '',
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopPropagation() {
      this.propagationStopped = true
    },
  }
}

function makeThread(
  id: string,
  body: string,
  opts: { createdAt?: number; sentAt?: number | null; resolvedAt?: number | null } = {},
): CommentThread {
  const createdAt = opts.createdAt ?? 100
  const sentAt = opts.sentAt ?? null
  return {
    id,
    anchor: {
      version: 1,
      path: 'index.html',
      page: null,
      offset: 10,
      tag: 'p',
      text: body,
      missing: false,
    },
    comments: [
      {
        n: 0,
        author: { person: 'owner', session: null },
        createdAt,
        sentAt,
        body,
      },
    ],
    resolvedAt: opts.resolvedAt ?? null,
    sentAt,
    sentTo: sentAt ? 'sess-1' : null,
  }
}

const ARTIFACT: CommentsArtifact = {
  id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
  title: 'Landing page',
  version: 2,
  project: '/repo',
}

const TARGETS: SendTargets = {
  sessions: [],
  beside: null,
  writing: new Set(),
}

describe('CommentsCard multi-select and batch operations (#2789)', () => {
  let CommentsCard!: (typeof import('./comments-card'))['CommentsCard']
  let DeleteCommentDialog!: (typeof import('./comment-pop'))['DeleteCommentDialog']
  let root: Root | null = null
  let stage: FakeDomNode

  beforeAll(async () => {
    const cardMod = await import('./comments-card')
    CommentsCard = cardMod.CommentsCard
    const popMod = await import('./comment-pop')
    DeleteCommentDialog = popMod.DeleteCommentDialog
  }, 15_000)

  beforeEach(() => {
    localeRef.current = 'en'
    sendThreadsMock.mockReset()
    hostMock.mockReset()
    const doc = new FakeDocument()
    const fakeWindow = {
      document: doc,
      navigator: { userAgent: 'node' },
      kettu: { platform: 'darwin', client: 'desktop' },
      HTMLElement: FakeElementBase,
      HTMLIFrameElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
      addEventListener() {},
      removeEventListener() {},
    }
    doc.defaultView = fakeWindow
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)

    stage = doc.createElement('div')
    doc.body.appendChild(stage)
  })

  afterEach(() => {
    if (root) {
      flushSync(() => root!.unmount())
      root = null
    }
    vi.unstubAllGlobals()
  })

  function renderCard(
    props: Partial<Parameters<typeof CommentsCard>[0]> & {
      threads: CommentThread[]
    },
  ) {
    const merged: Parameters<typeof CommentsCard>[0] = {
      artifact: ARTIFACT,
      error: null,
      versions: null,
      targets: TARGETS,
      target: 'sess-1',
      onTarget: vi.fn(),
      selected: null,
      tab: 'open',
      onTab: vi.fn(),
      pageFiles: null,
      onFocus: vi.fn(),
      canResolve: true,
      onResolve: vi.fn(),
      onDelete: vi.fn(),
      onDeleteBatch: vi.fn(),
      hint: 'Click to comment',
      emptyText: 'No comments',
      ...props,
    }
    if (!root) root = createRoot(stage as unknown as HTMLElement)
    flushSync(() => {
      root!.render(createElement(CommentsCard, merged))
    })
    return merged
  }

  const findSelectToggle = () =>
    stage.findAll((n) => n.tagName === 'BUTTON' && n.className.includes('k-vt-select-toggle'))[0]

  const findRows = () => stage.findAll((n) => n.getAttribute('data-thread') !== null)

  const findRowCheckboxes = () =>
    stage.findAll(
      (n) => n.getAttribute('role') === 'checkbox' && n.getAttribute('data-select-all') === null,
    )

  const findBatchBar = () => stage.findAll((n) => n.className.includes('k-vt-batch'))[0]

  const click = (node: FakeDomNode, opts: { shiftKey?: boolean } = {}) => {
    flushSync(() => {
      node.dispatchEvent(makeEvent('click', node, opts))
    })
  }

  const flushAsync = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    flushSync(() => {})
  }

  it('keeps existing single-thread quick actions and Send all pending UX intact outside select mode', () => {
    const t1 = makeThread('thr_01', 'Unsent comment', { createdAt: 300, sentAt: null })
    const t2 = makeThread('thr_02', 'Already sent comment', { createdAt: 200, sentAt: 210 })
    const props = renderCard({ threads: [t1, t2] })

    // No checkboxes or batch bar shown by default.
    expect(findRowCheckboxes()).toHaveLength(0)
    expect(findBatchBar()).toBeUndefined()

    // Clicking a row focuses it as before.
    const rows = findRows()
    expect(rows).toHaveLength(2)
    click(rows[0]!)
    expect(props.onFocus).toHaveBeenCalledWith(t1)

    // Footer shows existing "Send 1" for pending comments only.
    sendThreadsMock.mockResolvedValue('sent')
    const sendBtn = stage
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Send 1'))
    expect(sendBtn).toBeDefined()
    click(sendBtn!)
    expect(sendThreadsMock).toHaveBeenCalledWith(ARTIFACT, [t1], 'sess-1')
  })

  it('supports entering select mode, Shift-click range selection, Select all, Clear, and Escape to exit', () => {
    const t1 = makeThread('thr_01', 'Newest', { createdAt: 400 })
    const t2 = makeThread('thr_02', 'Second', { createdAt: 300 })
    const t3 = makeThread('thr_03', 'Third', { createdAt: 200 })
    const t4 = makeThread('thr_04', 'Oldest', { createdAt: 100 })
    const onFocus = vi.fn()
    renderCard({ threads: [t1, t2, t3, t4], onFocus })

    // Enter select mode from header toolbar toggle.
    const toggle = findSelectToggle()!
    expect(toggle).toBeDefined()
    click(toggle)
    expect(findRowCheckboxes()).toHaveLength(4)
    expect(findBatchBar()).toBeUndefined()

    // Clicking a row selects it instead of calling onFocus.
    const rows = findRows()
    click(rows[0]!)
    expect(onFocus).not.toHaveBeenCalled()
    expect(rows[0]!.getAttribute('data-checked')).not.toBeNull()
    expect(findBatchBar()).toBeDefined()

    // Shift-clicking row index 2 selects rows 0, 1, and 2.
    click(rows[2]!, { shiftKey: true })
    expect(findRows().map((r) => r.getAttribute('data-checked') !== null)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(stage.textContent).toContain('3 selected')

    // Select all selects all 4 visible rows.
    const selectAllBtn = stage
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.comments.selectAll)!
    expect(selectAllBtn).toBeDefined()
    click(selectAllBtn)
    expect(findRows().every((r) => r.getAttribute('data-checked') !== null)).toBe(true)
    expect(stage.textContent).toContain('4 selected')

    // Clear resets selection while staying in select mode.
    const clearBtn = stage
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.comments.clearSelection)!
    expect(clearBtn).toBeDefined()
    click(clearBtn)
    expect(findRows().every((r) => r.getAttribute('data-checked') === null)).toBe(true)
    expect(findBatchBar()).toBeUndefined()
    expect(findRowCheckboxes()).toHaveLength(4)

    // Pressing Escape exits select mode and marks the event prevented.
    const aside = stage.findAll((n) => n.tagName === 'ASIDE')[0]!
    const esc = makeEvent('keydown', aside, { key: 'Escape' })
    flushSync(() => {
      aside.dispatchEvent(esc)
    })
    expect(esc.defaultPrevented).toBe(true)
    expect(findRowCheckboxes()).toHaveLength(0)
  })

  it('batch-sends selected pending and already-sent comments together to the chosen session and retries on failure', async () => {
    const unsent = makeThread('thr_01', 'Fix spacing', { createdAt: 300, sentAt: null })
    const sent = makeThread('thr_02', 'Recheck header', { createdAt: 200, sentAt: 210 })
    const other = makeThread('thr_03', 'Leave alone', { createdAt: 100, sentAt: null })

    let currentTarget = 'sess-1'
    const onTarget = vi.fn((next: string) => {
      currentTarget = next
      renderCard({ threads: [unsent, sent, other], target: currentTarget, onTarget })
    })
    renderCard({ threads: [unsent, sent, other], target: currentTarget, onTarget })

    click(findSelectToggle()!)
    const rows = findRows()
    click(rows[0]!)
    click(rows[1]!)

    // Switch target session using ToMenu inside the batch bar.
    const pickSession = stage.findAll((n) => n.getAttribute('data-pick-session') === 'sess-2')[0]!
    click(pickSession)
    expect(onTarget).toHaveBeenCalledWith('sess-2')

    // First send fails: selection stays intact and Retry is offered.
    sendThreadsMock.mockRejectedValueOnce(new Error('offline'))
    const batchSendBtn = findBatchBar()!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('Send 2'))!
    expect(batchSendBtn).toBeDefined()
    click(batchSendBtn)
    await flushAsync()
    expect(sendThreadsMock).toHaveBeenCalledWith(ARTIFACT, [unsent, sent], 'sess-2')
    expect(stage.textContent).toContain("Couldn't send 2 comments")

    // Retry succeeds and exits select mode cleanly.
    sendThreadsMock.mockResolvedValueOnce('sent')
    const retryBtn = findBatchBar()!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.viewer.retry)!
    expect(retryBtn).toBeDefined()
    click(retryBtn)
    await flushAsync()
    expect(sendThreadsMock).toHaveBeenCalledTimes(2)
    expect(findRowCheckboxes()).toHaveLength(0)
  })

  it('supports batch resolve on Open tab, batch reopen on Resolved tab, and batch delete', async () => {
    const openA = makeThread('thr_01', 'Open A', { createdAt: 300 })
    const openB = makeThread('thr_02', 'Open B', { createdAt: 200 })
    const doneA = makeThread('thr_03', 'Done A', { createdAt: 150, resolvedAt: 400 })
    const doneB = makeThread('thr_04', 'Done B', { createdAt: 100, resolvedAt: 350 })

    const onResolveBatch = vi.fn().mockResolvedValue({
      succeededIds: ['thr_01', 'thr_02'],
      failedIds: [],
      firstError: null,
    })
    const onDeleteBatch = vi.fn()

    renderCard({
      threads: [openA, openB, doneA, doneB],
      tab: 'open',
      onResolveBatch,
      onDeleteBatch,
    })

    // Select both open threads and mark resolved.
    click(findSelectToggle()!)
    click(findRows()[0]!)
    click(findRows()[1]!)
    const resolveBtn = findBatchBar()!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.comments.resolve)!
    expect(resolveBtn).toBeDefined()
    click(resolveBtn)
    await flushAsync()
    expect(onResolveBatch).toHaveBeenCalledWith([openA, openB], true)
    expect(findRowCheckboxes()).toHaveLength(0)

    // Switch to Resolved tab: shows Reopen and Delete, without Send controls.
    onResolveBatch.mockResolvedValueOnce({
      succeededIds: ['thr_03', 'thr_04'],
      failedIds: [],
      firstError: null,
    })
    renderCard({
      threads: [openA, openB, doneA, doneB],
      tab: 'resolved',
      onResolveBatch,
      onDeleteBatch,
    })
    click(findSelectToggle()!)
    click(findRows()[0]!)
    click(findRows()[1]!)
    expect(stage.findAll((n) => n.getAttribute('data-to-menu') !== null)).toHaveLength(0)

    // Clicking Delete calls onDeleteBatch with the selected threads.
    const deleteBtn = findBatchBar()!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.comments.delete)!
    expect(deleteBtn).toBeDefined()
    click(deleteBtn)
    expect(onDeleteBatch).toHaveBeenCalledTimes(1)
    expect(onDeleteBatch.mock.calls[0]![0]).toEqual([doneA, doneB])

    // Partial delete removes deleted ids; finishing the remaining id exits select mode.
    const onDeleted = onDeleteBatch.mock.calls[0]![1] as (removedIds: readonly string[]) => void
    flushSync(() => onDeleted(['thr_03']))
    expect(findRowCheckboxes()).toHaveLength(2)
    expect(findRows().map((r) => r.getAttribute('data-checked') !== null)).toEqual([false, true])
    flushSync(() => onDeleted(['thr_04']))
    expect(findRowCheckboxes()).toHaveLength(0)

    // Re-enter select mode and click Reopen -> calls onResolveBatch(..., false).
    click(findSelectToggle()!)
    click(findRows()[0]!)
    click(findRows()[1]!)
    const reopenBtn = findBatchBar()!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent === enArtifacts.comments.reopen)!
    expect(reopenBtn).toBeDefined()
    click(reopenBtn)
    await flushAsync()
    expect(onResolveBatch).toHaveBeenLastCalledWith([doneA, doneB], false)
  })

  it('keeps failed threads selected on partial batch resolve failure and hides unsupported actions', async () => {
    const t1 = makeThread('thr_01', 'First', { createdAt: 300 })
    const t2 = makeThread('thr_02', 'Second', { createdAt: 200 })
    const onResolveBatch = vi.fn().mockResolvedValue({
      succeededIds: ['thr_01'],
      failedIds: ['thr_02'],
      firstError: 'permission denied',
    })

    renderCard({
      threads: [t1, t2],
      tab: 'open',
      canResolve: true,
      onResolveBatch,
      onDeleteBatch: null,
    })

    click(findSelectToggle()!)
    // Clicking the row checkbox directly with Shift selects range without double-toggling.
    const checkboxes = findRowCheckboxes()
    click(checkboxes[0]!)
    click(checkboxes[1]!, { shiftKey: true })
    expect(stage.textContent).toContain('2 selected')

    // Delete button is hidden when onDeleteBatch is null.
    const batchBtns = findBatchBar()!.findAll((n) => n.tagName === 'BUTTON')
    expect(batchBtns.some((b) => b.textContent === enArtifacts.comments.delete)).toBe(false)

    // Partial failure keeps only failed thread selected and shows alert.
    const resolveBtn = batchBtns.find((b) => b.textContent === enArtifacts.comments.resolve)!
    click(resolveBtn)
    await flushAsync()
    expect(findRows().map((r) => r.getAttribute('data-checked') !== null)).toEqual([false, true])
    expect(stage.textContent).toContain('Updated 1 of 2 comments. permission denied')
  })

  it('renders batch delete confirmation with explicit count and confirm action in en and zh-CN', () => {
    const t1 = makeThread('thr_01', 'First')
    const t2 = makeThread('thr_02', 'Second')
    const t3 = makeThread('thr_03', 'Third')
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    root = createRoot(stage as unknown as HTMLElement)
    flushSync(() => {
      root!.render(
        createElement(DeleteCommentDialog, {
          threads: [t1, t2, t3],
          busy: false,
          error: null,
          onCancel,
          onConfirm,
        }),
      )
    })

    const dialog = stage.findAll((n) => n.getAttribute('role') === 'alertdialog')[0]!
    expect(dialog).toBeDefined()
    expect(dialog.textContent).toContain('Delete 3 comments?')
    expect(dialog.textContent).toContain('3 selected comments')
    expect(dialog.textContent).toContain('main session conversation')

    const confirmBtn = dialog.findAll((n) => n.hasAttribute('data-alert-confirm'))[0]!
    expect(confirmBtn.textContent).toBe('Delete 3')
    click(confirmBtn)
    expect(onConfirm).toHaveBeenCalledTimes(1)

    // Also verify zh-CN localized batch confirmation copy.
    localeRef.current = 'zh-CN'
    flushSync(() => {
      root!.render(
        createElement(DeleteCommentDialog, {
          threads: [t1, t2, t3],
          busy: false,
          error: null,
          onCancel,
          onConfirm,
        }),
      )
    })
    const zhDialog = stage.findAll((n) => n.getAttribute('role') === 'alertdialog')[0]!
    expect(zhDialog.textContent).toContain(
      zhArtifacts.comments.deleteBatchTitle_other.replace('{{count}}', '3'),
    )
    expect(zhDialog.textContent).toContain(
      zhArtifacts.comments.deleteBatchDescription_other.replace('{{count}}', '3'),
    )
    expect(zhDialog.findAll((n) => n.hasAttribute('data-alert-confirm'))[0]!.textContent).toBe(
      zhArtifacts.comments.deleteBatchConfirm.replace('{{count}}', '3'),
    )
  })
})
