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
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionNode } from '@renderer/stores/sessions'

interface ContextMenuCapture {
  open: boolean | undefined
  onOpenChange?: (open: boolean, details?: { event?: { type?: string } }) => void
  onOpenChangeComplete?: (open: boolean) => void
}

interface DropdownMenuCapture {
  open: boolean | undefined
  onOpenChange?: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
}

interface HoverCardCapture {
  open: boolean | undefined
  onOpenChange?: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
}

interface HoverCardTriggerCapture {
  onPointerEnter?: (event?: { pointerType?: string }) => void
  onPointerLeave?: () => void
}

interface BadgePopupCapture {
  onPopupOpenChange?: (open: boolean) => void
}

const contextMenuRef: { current: ContextMenuCapture | null } = { current: null }
const dropdownMenuRef: { current: DropdownMenuCapture | null } = { current: null }
const hoverCardRef: { current: HoverCardCapture | null } = { current: null }
const hoverCardTriggerRef: { current: HoverCardTriggerCapture | null } = { current: null }
const worktreeBadgeRef: { current: BadgePopupCapture | null } = { current: null }
const prBadgeRef: { current: BadgePopupCapture | null } = { current: null }
const subagentBadgeRef: { current: BadgePopupCapture | null } = { current: null }
const openSessionMock = vi.fn()
const prefetchOutputsMock = vi.fn()

interface MockViewState {
  main: { kind: 'session'; sessionId: string } | { kind: 'new'; agentId: null; noProject: false }
  settings: { open: boolean }
  sidebarDrawer: boolean
  showFinishedSubagents: boolean
  expandedParents: Record<string, boolean>
  layout: {
    kind: 'pane'
    id: string
    view: { kind: 'new'; agentId: null; projectPath: null; noProject: false }
  }
  visiblePanes: string[]
}

const mockViewStore = create<MockViewState>()(() => ({
  main: { kind: 'new', agentId: null, noProject: false },
  settings: { open: false },
  sidebarDrawer: true,
  showFinishedSubagents: false,
  expandedParents: {},
  layout: {
    kind: 'pane',
    id: 'pane-1',
    view: { kind: 'new', agentId: null, projectPath: null, noProject: false },
  },
  visiblePanes: ['pane-1'],
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  ArrowDown01Icon: 'ArrowDown01Icon',
  ArrowRight01Icon: 'ArrowRight01Icon',
  MoreHorizontalIcon: 'MoreHorizontalIcon',
  PinIcon: 'PinIcon',
  PinOffIcon: 'PinOffIcon',
}))

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  motion: {
    li: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('li', { className }, children),
  },
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/app/actions', () => ({
  pinSession: vi.fn(),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({
    open,
    onOpenChange,
    onOpenChangeComplete,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean, details?: { event?: { type?: string } }) => void
    onOpenChangeComplete?: (open: boolean) => void
    children?: ReactNode
  }) => {
    contextMenuRef.current = { open, onOpenChange, onOpenChangeComplete }
    return createElement('div', { 'data-context-menu': open ? 'open' : 'closed' }, children)
  },
  ContextMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-context-content': '' }, children),
  ContextMenuTrigger: ({ render }: { render?: ReactElement }) => render ?? null,
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({
    open,
    onOpenChange,
    onOpenChangeComplete,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    onOpenChangeComplete?: (open: boolean) => void
    children?: ReactNode
  }) => {
    dropdownMenuRef.current = { open, onOpenChange, onOpenChangeComplete }
    return createElement('div', { 'data-dropdown-menu': open ? 'open' : 'closed' }, children)
  },
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-content': '' }, children),
  DropdownMenuTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render && isValidElement(render) ? cloneElement(render, undefined, children) : null,
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({
    open,
    onOpenChange,
    onOpenChangeComplete,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    onOpenChangeComplete?: (open: boolean) => void
    children?: ReactNode
  }) => {
    hoverCardRef.current = { open, onOpenChange, onOpenChangeComplete }
    return createElement('div', { 'data-hover-card': open ? 'open' : 'closed' }, children)
  },
  HoverCardContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-hover-card-content': '' }, children),
  HoverCardTrigger: ({
    render,
    onPointerEnter,
    onPointerLeave,
  }: {
    render?: ReactElement
    onPointerEnter?: (event?: { pointerType?: string }) => void
    onPointerLeave?: () => void
  }) => {
    hoverCardTriggerRef.current = { onPointerEnter, onPointerLeave }
    return render ?? null
  },
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isMod: () => false,
}))

vi.mock('@renderer/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter((p) => typeof p === 'string').join(' '),
}))

vi.mock('@renderer/stores/hosts', () => ({
  awayHosts: () => new Set(),
  isAway: () => false,
  sidebarHosts: () => [],
  useLocalHostLabel: () => 'This computer',
  useOtherHost: () => undefined,
}))

vi.mock('@renderer/stores/project-repos', () => ({
  sessionDirectoryTag: () => null,
}))

vi.mock('@renderer/stores/projects', () => ({
  findProjectForSession: () => undefined,
  useProjectsStore: Object.assign(
    <T>(selector: (state: { projects: []; noProjects: [] }) => T) =>
      selector({ projects: [], noProjects: [] }),
    { getState: () => ({ projects: [], noProjects: [] }) },
  ),
}))

vi.mock('@renderer/stores/session-selection', () => ({
  clearSelection: vi.fn(),
  selectionFor: () => null,
  selectRange: vi.fn(),
  toggleSelected: vi.fn(),
  useSessionSelection: Object.assign(
    <T>(selector: (state: { ids: string[] }) => T) => selector({ ids: [] }),
    { getState: () => ({ ids: [] }) },
  ),
}))

const regeneratingTitlesRef: { current: Record<string, true> } = { current: {} }

vi.mock('@renderer/features/session/turn-dots', () => ({
  TurnDots: ({ phase }: { phase: string }) =>
    createElement('span', { 'data-turn-dots': '', 'data-phase': phase }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  hostOfSession: () => null,
  sessionTitle: (summary: SessionSummary) => summary.title ?? summary.id,
  useSessionsStore: Object.assign(
    <T>(
      selector: (state: {
        byId: Record<string, SessionSummary>
        regeneratingTitles: Record<string, true>
      }) => T,
    ) => selector({ byId: {}, regeneratingTitles: regeneratingTitlesRef.current }),
    { getState: () => ({ byId: {}, regeneratingTitles: regeneratingTitlesRef.current }) },
  ),
  visibleOrder: () => [],
}))

vi.mock('@renderer/features/split/session-drag-model', () => ({
  useSessionDragSource: () => ({ ref: () => undefined }),
}))

vi.mock('@renderer/features/split/layout', () => ({
  allPanes: () => [],
  paneWithSession: () => null,
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (...args: unknown[]) => {
    openSessionMock(...args)
    const [sessionId] = args as [string, string]
    mockViewStore.setState({
      main: { kind: 'session', sessionId },
      sidebarDrawer: false,
    })
  },
  useViewStore: mockViewStore,
}))

vi.mock('./rename-hints', () => ({ RenameHints: () => null }))
vi.mock('./rename-scope', () => ({ useRenameHints: () => false }))
vi.mock('./row-exit', () => ({ isReturning: () => false, rowVariants: () => ({}) }))
vi.mock('./row-badges', () => ({ badgeInUse: () => false }))
vi.mock('./row-status', () => ({
  hasSessionIndicator: (status: { running?: boolean } | null | undefined) =>
    Boolean(status?.running),
  rowStatus: () => ({
    waiting: 0,
    failed: false,
    running: true,
    background: null,
    starting: false,
    unread: false,
  }),
}))
vi.mock('./session-cache', () => ({
  cacheGone: () => false,
  useGoneLabel: () => null,
  useSessionCache: () => null,
}))
vi.mock('./session-card', () => ({
  SessionCard: () => createElement('div', { 'data-session-card': '' }),
}))
vi.mock('./session-indicator', () => ({
  RowBody: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  RowEnd: ({ children, empty }: { children?: ReactNode; empty?: boolean }) =>
    createElement('span', { 'data-row-end': '', 'data-empty': empty ? '' : undefined }, children),
  SessionIndicator: () => null,
}))
vi.mock('./session-menu', () => ({
  DeleteSessionDialog: () => null,
  MultiSessionMenuItems: () => createElement('div', { 'data-menu-items': 'multi' }),
  SessionMenuItems: () => createElement('div', { 'data-menu-items': 'single' }),
  SessionTitleField: () => null,
}))
vi.mock('./session-menu-model', () => ({
  runSessionMenuAccelerator: vi.fn(),
}))
vi.mock('@renderer/features/session/worktree/worktree-tag', () => ({
  WorktreeRowMark: ({ onPopupOpenChange }: { onPopupOpenChange?: (open: boolean) => void }) => {
    worktreeBadgeRef.current = { onPopupOpenChange }
    return createElement('span', { 'data-worktree-mark': '' })
  },
}))
vi.mock('./pr-badge', () => ({
  PrBadge: ({ onPopupOpenChange }: { onPopupOpenChange?: (open: boolean) => void }) => {
    prBadgeRef.current = { onPopupOpenChange }
    return createElement('span', { 'data-pr-badge': '' })
  },
}))
vi.mock('./subagent-badge', () => ({
  SubagentBadge: ({ onPopupOpenChange }: { onPopupOpenChange?: (open: boolean) => void }) => {
    subagentBadgeRef.current = { onPopupOpenChange }
    return createElement('span', { 'data-subagent-badge': '' })
  },
}))
vi.mock('./use-outputs', () => ({
  prefetchOutputs: (...args: unknown[]) => prefetchOutputsMock(...args),
}))
vi.mock('./use-renaming', () => ({
  useRenaming: () => ({
    renaming: false,
    start: vi.fn(),
    finish: vi.fn(),
    menu: {
      onRename: vi.fn(),
      onLeave: vi.fn(),
      onOpenChangeComplete: vi.fn(),
      finalFocus: () => true,
    },
  }),
}))

interface FakeEvent {
  type: string
  target: FakeDomNode | null
  currentTarget: FakeDomNode | FakeDocument | null
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  pointerType?: string
  button?: number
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
  captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()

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
  bubbleListeners: Map<string, Set<(event: FakeEvent) => void>>
  captureListeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  addEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void, capture?: boolean): void
}

function createFakeDom(): { doc: FakeDocument; container: FakeDomNode } {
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

function dispatch(node: FakeDomNode, type: string, init: Partial<FakeEvent> = {}): FakeEvent {
  const event: FakeEvent = {
    type,
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    button: 0,
    ...init,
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

  if (doc) {
    for (const fn of [...(doc.captureListeners.get(type) ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const cur = path[i]!
    for (const fn of [...(cur.captureListeners.get(type) ?? [])]) {
      event.currentTarget = cur
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  for (let i = 0; i < path.length; i++) {
    const cur = path[i]!
    for (const fn of [...(cur.listeners.get(type) ?? [])]) {
      event.currentTarget = cur
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  if (doc) {
    for (const fn of [...(doc.bubbleListeners.get(type) ?? [])]) {
      event.currentTarget = doc
      fn(event)
      if (event.propagationStopped) return event
    }
  }
  return event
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

function makeNode(id = 'session-run-1'): SessionNode {
  const summary = {
    id,
    acpSessionId: 'acp-1',
    agentId: 'claude-code',
    projectPath: '/tmp/project',
    title: 'Running session',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinnedAt: null,
    attention: null,
    pr: null,
  } as unknown as SessionSummary
  return {
    summary,
    children: [],
    subagents: [],
    permissionCount: 0,
    running: true,
    own: { permissionCount: 0, running: true },
  }
}

let root: Root | null = null

beforeEach(() => {
  vi.useFakeTimers()
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  contextMenuRef.current = null
  dropdownMenuRef.current = null
  hoverCardRef.current = null
  hoverCardTriggerRef.current = null
  worktreeBadgeRef.current = null
  prBadgeRef.current = null
  subagentBadgeRef.current = null
  openSessionMock.mockReset()
  prefetchOutputsMock.mockReset()
  mockViewStore.setState({
    main: { kind: 'new', agentId: null, noProject: false },
    settings: { open: false },
    sidebarDrawer: true,
    showFinishedSubagents: false,
    expandedParents: {},
  })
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

describe('SessionRow mobile drawer menu and touch long-press guards (#3398)', () => {
  it('closes both ContextMenu and More DropdownMenu when sidebarDrawer closes or main view changes', async () => {
    const { doc, container } = createFakeDom()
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

    const { SessionRow } = await import('./session-row')
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(SessionRow, { node: makeNode(), tabStopId: null }))
    })

    // Open ContextMenu (must be controlled so external close works).
    act(() => {
      contextMenuRef.current?.onOpenChange?.(true, { event: { type: 'contextmenu' } })
    })
    expect(contextMenuRef.current?.open).toBe(true)

    // Closing the sidebar drawer must dismiss the open ContextMenu.
    act(() => {
      mockViewStore.setState({ sidebarDrawer: false })
    })
    expect(contextMenuRef.current?.open).toBe(false)

    // Reopen drawer and open the More dropdown menu, then switch main view.
    act(() => {
      mockViewStore.setState({ sidebarDrawer: true })
    })
    act(() => {
      dropdownMenuRef.current?.onOpenChange?.(true)
    })
    expect(dropdownMenuRef.current?.open).toBe(true)

    act(() => {
      mockViewStore.setState({ main: { kind: 'session', sessionId: 'other-session' } })
    })
    expect(dropdownMenuRef.current?.open).toBe(false)
  })

  it('suppresses synthesized row click right after touch long-press opens ContextMenu without breaking normal clicks', async () => {
    const { doc, container } = createFakeDom()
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

    const { SessionRow } = await import('./session-row')
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(SessionRow, { node: makeNode('run-1'), tabStopId: null }))
    })

    const rowButton = findNode(container, (node) => node.hasAttribute('data-sidebar-row'))
    expect(rowButton).toBeDefined()

    // Simulate touch long-press opening ContextMenu followed by synthesized click on touchend.
    act(() => {
      dispatch(rowButton!, 'touchstart')
      contextMenuRef.current?.onOpenChange?.(true, { event: { type: 'touchstart' } })
      dispatch(rowButton!, 'touchend')
    })
    expect(contextMenuRef.current?.open).toBe(true)

    act(() => {
      dispatch(rowButton!, 'click')
    })
    expect(openSessionMock).not.toHaveBeenCalled()
    expect(contextMenuRef.current?.open).toBe(true)

    // Once the user dismisses the menu and performs a normal tap, openSession works normally.
    act(() => {
      contextMenuRef.current?.onOpenChange?.(false)
      dispatch(rowButton!, 'touchstart')
      dispatch(rowButton!, 'touchend')
      dispatch(rowButton!, 'click')
    })
    expect(openSessionMock).toHaveBeenCalledTimes(1)
    expect(openSessionMock).toHaveBeenCalledWith('run-1', '/tmp/project')
  })
})

function setupFakeWindow() {
  const { doc, container } = createFakeDom()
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
  return { doc, container }
}

describe('SessionRow hover prefetch debounce, row data attributes, and lazy popovers (#3498)', () => {
  it('cancels outputs prefetch on fast cursor sweeps and fires once after hovering past the dwell delay', async () => {
    const { container } = setupFakeWindow()
    const { SessionRow } = await import('./session-row')
    const { HOVER_OUTPUTS_PREFETCH_DELAY_MS } = await import('./use-hover-prefetch')

    root = createRoot(container as unknown as Element)
    const node = makeNode('sess-sweep')
    node.summary.updatedAt = 4200
    act(() => {
      root!.render(createElement(SessionRow, { node, tabStopId: null }))
    })

    // Fast sweep across the row: entering and leaving before dwell delay fires zero RPCs.
    act(() => {
      hoverCardTriggerRef.current?.onPointerEnter?.({ pointerType: 'mouse' })
      vi.advanceTimersByTime(HOVER_OUTPUTS_PREFETCH_DELAY_MS - 50)
      hoverCardTriggerRef.current?.onPointerLeave?.()
      vi.advanceTimersByTime(500)
    })
    expect(prefetchOutputsMock).not.toHaveBeenCalled()

    // Touch pointer enter never triggers hover outputs prefetch.
    act(() => {
      hoverCardTriggerRef.current?.onPointerEnter?.({ pointerType: 'touch' })
      vi.advanceTimersByTime(500)
    })
    expect(prefetchOutputsMock).not.toHaveBeenCalled()

    // Clicking the row cancels any pending dwell prefetch.
    const rowButton = findNode(container, (el) => el.hasAttribute('data-sidebar-row'))
    act(() => {
      hoverCardTriggerRef.current?.onPointerEnter?.({ pointerType: 'mouse' })
      vi.advanceTimersByTime(HOVER_OUTPUTS_PREFETCH_DELAY_MS - 50)
      dispatch(rowButton!, 'pointerdown', { pointerType: 'mouse' })
      vi.advanceTimersByTime(500)
    })
    expect(prefetchOutputsMock).not.toHaveBeenCalled()

    // Dwelling on the row triggers prefetchOutputs exactly once at the delay threshold.
    act(() => {
      hoverCardTriggerRef.current?.onPointerEnter?.({ pointerType: 'mouse' })
      vi.advanceTimersByTime(HOVER_OUTPUTS_PREFETCH_DELAY_MS - 1)
    })
    expect(prefetchOutputsMock).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(prefetchOutputsMock).toHaveBeenCalledTimes(1)
    expect(prefetchOutputsMock).toHaveBeenCalledWith({ id: 'sess-sweep', updatedAt: 4200 })

    // Unmounting cancels any subsequent pending prefetch.
    prefetchOutputsMock.mockReset()
    act(() => {
      hoverCardTriggerRef.current?.onPointerEnter?.({ pointerType: 'mouse' })
      vi.advanceTimersByTime(50)
      root!.unmount()
      root = null
      vi.advanceTimersByTime(500)
    })
    expect(prefetchOutputsMock).not.toHaveBeenCalled()
  })

  it('sets explicit data-has-tools, data-has-badges, and data-badge-open attributes and mounts popover content lazily', async () => {
    const { container } = setupFakeWindow()
    const { SessionRow } = await import('./session-row')

    root = createRoot(container as unknown as Element)
    const plainNode = makeNode('sess-plain')
    act(() => {
      root!.render(createElement(SessionRow, { node: plainNode, tabStopId: null }))
    })

    const isChatRow = (el: FakeDomNode) =>
      (el.getAttribute('class') ?? el.className).split(/\s+/).includes('ui-as-chat-row')

    const plainRow = findNode(container, isChatRow)
    expect(plainRow?.hasAttribute('data-has-tools')).toBe(true)
    expect(plainRow?.hasAttribute('data-has-badges')).toBe(false)
    expect(plainRow?.hasAttribute('data-badge-open')).toBe(false)

    // Popover and menu contents stay unmounted while closed.
    expect(findNode(container, (el) => el.hasAttribute('data-hover-card-content'))).toBeUndefined()
    expect(findNode(container, (el) => el.hasAttribute('data-session-card'))).toBeUndefined()
    expect(findNode(container, (el) => el.hasAttribute('data-context-content'))).toBeUndefined()
    expect(findNode(container, (el) => el.hasAttribute('data-dropdown-content'))).toBeUndefined()

    // Opening the HoverCard mounts its content; completing close unmounts it again.
    act(() => {
      hoverCardRef.current?.onOpenChange?.(true)
    })
    expect(findNode(container, (el) => el.hasAttribute('data-hover-card-content'))).toBeDefined()
    expect(findNode(container, (el) => el.hasAttribute('data-session-card'))).toBeDefined()

    act(() => {
      hoverCardRef.current?.onOpenChange?.(false)
      hoverCardRef.current?.onOpenChangeComplete?.(false)
    })
    expect(findNode(container, (el) => el.hasAttribute('data-hover-card-content'))).toBeUndefined()
    expect(findNode(container, (el) => el.hasAttribute('data-session-card'))).toBeUndefined()

    // Badged row with worktree + PR exposes data-has-badges and tracks overlapping badge popups.
    const badgedNode = makeNode('sess-badged')
    badgedNode.summary = {
      ...badgedNode.summary,
      worktree: { path: '/tmp/wt', branch: 'feat/perf' },
      prs: [
        {
          url: 'https://github.com/KettuAI/Kettu/pull/3498',
          owner: 'KettuAI',
          repo: 'Kettu',
          number: 3498,
          state: 'open',
          failing: false,
        },
      ],
    } as SessionSummary
    act(() => {
      root!.render(createElement(SessionRow, { node: badgedNode, tabStopId: null }))
    })
    const badgedRow = findNode(container, isChatRow)
    expect(badgedRow?.hasAttribute('data-has-badges')).toBe(true)
    expect(badgedRow?.hasAttribute('data-badge-open')).toBe(false)

    act(() => {
      worktreeBadgeRef.current?.onPopupOpenChange?.(true)
    })
    expect(badgedRow?.hasAttribute('data-badge-open')).toBe(true)

    // Switching from one badge popup to another keeps data-badge-open until all close.
    act(() => {
      prBadgeRef.current?.onPopupOpenChange?.(true)
      worktreeBadgeRef.current?.onPopupOpenChange?.(false)
    })
    expect(badgedRow?.hasAttribute('data-badge-open')).toBe(true)

    act(() => {
      prBadgeRef.current?.onPopupOpenChange?.(false)
    })
    expect(badgedRow?.hasAttribute('data-badge-open')).toBe(false)

    // Finished-only subagents set data-has-badges only when showFinishedSubagents is enabled.
    const subagentNode = makeNode('sess-sub')
    subagentNode.subagents = [{ ...makeNode('sub-1').summary, status: 'ready' } as SessionSummary]
    act(() => {
      root!.render(createElement(SessionRow, { node: subagentNode, tabStopId: null }))
    })
    const subRow = findNode(container, isChatRow)
    expect(subRow?.hasAttribute('data-has-badges')).toBe(false)

    act(() => {
      mockViewStore.setState({ showFinishedSubagents: true })
    })
    expect(subRow?.hasAttribute('data-has-badges')).toBe(true)
  })

  it('shows 3x3 TurnDots and regenerating label on the sidebar row while title regeneration runs (#3827)', async () => {
    const { container } = setupFakeWindow()
    const { SessionRow } = await import('./session-row')
    root = createRoot(container as unknown as Element)
    const node = makeNode('sess-regen')
    regeneratingTitlesRef.current = { 'sess-regen': true }
    try {
      act(() => {
        root!.render(createElement(SessionRow, { node, tabStopId: null }))
      })
      const regenerating = findNode(
        container,
        (el) => el.tagName === 'SPAN' && el.hasAttribute('data-regenerating-title'),
      )
      expect(regenerating).not.toBeNull()
      expect(regenerating?.textContent).toContain('row.regeneratingTitle')
      const dots = findNode(
        regenerating!,
        (el) => el.tagName === 'SPAN' && el.hasAttribute('data-turn-dots'),
      )
      expect(dots).not.toBeNull()
      expect(dots?.getAttribute('data-phase')).toBe('working')
    } finally {
      regeneratingTitlesRef.current = {}
    }
  })
})
