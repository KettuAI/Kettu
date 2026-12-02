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
import type { TaskSummary } from '@shared/workflow'
import type { SessionNode } from '@renderer/stores/sessions'

const openSessionMock = vi.fn()
const openTaskMock = vi.fn()
const openStepSessionMock = vi.fn()
const toastMock = vi.fn()
const sessionMenuRenderMock = vi.fn()

const mockViewStore = create<{
  main: { kind: 'new'; agentId: null; noProject: false }
  settings: { open: boolean }
  sidebarDrawer: boolean
  expandedParents: Record<string, boolean>
}>()(() => ({
  main: { kind: 'new', agentId: null, noProject: false },
  settings: { open: false },
  sidebarDrawer: true,
  expandedParents: { 'task-1': true },
}))

const mockSessionsStore = create<{
  byId: Record<string, SessionSummary>
}>()(() => ({
  byId: {},
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  ArrowDown01Icon: 'ArrowDown01Icon',
  ArrowRight01Icon: 'ArrowRight01Icon',
  BubbleChatIcon: 'BubbleChatIcon',
  Copy01Icon: 'Copy01Icon',
  LinkSquare02Icon: 'LinkSquare02Icon',
  MoreHorizontalIcon: 'MoreHorizontalIcon',
  PinIcon: 'PinIcon',
  PinOffIcon: 'PinOffIcon',
  UserIcon: 'UserIcon',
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

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => children,
  ContextMenuTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render && isValidElement(render)
      ? cloneElement(render, {}, children ?? (render.props as { children?: ReactNode }).children)
      : children,
  ContextMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-context-menu-content': '' }, children),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    children?: ReactNode
  }) =>
    createElement(
      'div',
      { 'data-dropdown-open': open ? 'true' : 'false' },
      Array.isArray(children)
        ? children.map((child, idx) =>
            isValidElement(child) &&
            (child.type as { displayName?: string })?.displayName === 'DropdownMenuTrigger'
              ? cloneElement(child as ReactElement<{ onToggle?: () => void }>, {
                  key: idx,
                  onToggle: () => onOpenChange?.(!open),
                })
              : child,
          )
        : children,
    ),
  DropdownMenuTrigger: Object.assign(
    ({
      render,
      children,
      onToggle,
    }: {
      render?: ReactElement
      children?: ReactNode
      onToggle?: () => void
    }) =>
      render && isValidElement(render)
        ? cloneElement(
            render as ReactElement<{ onClick?: () => void }>,
            { onClick: onToggle },
            children,
          )
        : createElement('button', { type: 'button', onClick: onToggle }, children),
    { displayName: 'DropdownMenuTrigger' },
  ),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-menu-content': '' }, children),
  DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', 'data-menu-item': '', onClick }, children),
}))

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children?: ReactNode }) => children,
  HoverCardTrigger: ({ render }: { render?: ReactElement }) => render ?? null,
  HoverCardContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-hover-card': '' }, children),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
  MenuGlyph: () => null,
}))

vi.mock('@renderer/features/tasks/model', () => ({
  latestRound: () => undefined,
  openStepSession: (...args: unknown[]) => openStepSessionMock(...args),
  stepRowStatus: () => ({
    waiting: 0,
    failed: false,
    running: false,
    interrupted: false,
    background: null,
    starting: false,
    unread: false,
  }),
  stepTitle: (_wf: unknown, _id: string, fallback?: string) => fallback ?? _id,
  taskRowStatus: () => ({
    waiting: 0,
    failed: false,
    running: false,
    interrupted: false,
    background: null,
    starting: false,
    unread: false,
  }),
}))

vi.mock('@renderer/features/tasks/task-card', () => ({
  TaskCard: () => null,
}))

vi.mock('@renderer/features/tasks/task-menu', () => ({
  CancelTaskDialog: () => null,
  DeleteTaskDialog: () => null,
  TaskMenuItems: () => createElement('div', { 'data-task-menu-items': '' }),
  TaskTitleField: () => null,
}))

vi.mock('@renderer/features/tasks/actions', () => ({
  updateTask: vi.fn(),
}))

vi.mock('@renderer/features/tasks/task-ring', () => ({
  TaskRing: () => null,
}))

vi.mock('@renderer/features/tasks/use-task', () => ({
  useTaskSessions: () => undefined,
  useTaskView: () => ({ view: undefined }),
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => String(error),
}))

vi.mock('@renderer/lib/host-paths', () => ({
  hostOfPath: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
}))

vi.mock('@renderer/stores/hosts', () => ({
  isAway: () => false,
  useLocalHostLabel: (fallback: string) => fallback,
  useOtherHost: () => null,
}))

vi.mock('@renderer/stores/sessions', () => ({
  sessionTitle: (summary: SessionSummary) => summary.title ?? summary.id,
  useSessionsStore: mockSessionsStore,
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: (...args: unknown[]) => openSessionMock(...args),
  openTask: (...args: unknown[]) => openTaskMock(...args),
  useViewStore: mockViewStore,
}))

vi.mock('./rename-hints', () => ({ RenameHints: () => null }))
vi.mock('./rename-scope', () => ({ useRenameHints: () => false }))
vi.mock('./row-badges', () => ({ badgeInUse: () => false }))
vi.mock('./row-exit', () => ({
  isReturning: () => false,
  rowVariants: () => ({}),
}))
vi.mock('./session-card', () => ({ SessionCard: () => null }))
vi.mock('./session-cache', () => ({ useSessionCache: () => null }))
vi.mock('./session-prs', () => ({ sessionPullRequests: () => [] }))
vi.mock('./pr-badge', () => ({ PullRequestsBadge: () => null }))
vi.mock('./use-hover-prefetch', () => ({
  useHoverOutputsPrefetch: () => ({
    onPointerEnter: () => undefined,
    onPointerLeave: () => undefined,
    cancel: () => undefined,
  }),
}))
vi.mock('./use-renaming', () => ({
  useRenaming: () => ({
    renaming: false,
    start: () => undefined,
    finish: () => undefined,
    menu: {
      onRename: () => undefined,
      onOpenChangeComplete: () => undefined,
      finalFocus: () => false,
    },
  }),
}))
vi.mock('./session-row', () => ({
  INDENT_PAD: 30,
  NESTED_STEP: 22,
  ROW_PAD: 6,
  TreeLine: () => null,
}))
vi.mock('./session-menu', () => ({
  DeleteSessionDialog: () => null,
  SessionMenuItems: (props: { summary: SessionSummary }) => {
    sessionMenuRenderMock(props.summary.id)
    return createElement('div', { 'data-session-menu-items': props.summary.id })
  },
}))
vi.mock('./session-menu-model', () => ({
  runSessionMenuAccelerator: () => undefined,
}))

interface FakeEvent {
  type: string
  target: FakeDomNode
  currentTarget: FakeDomNode
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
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
    if (attr === 'class') this.className = String(value)
    this.attributes.set(attr, String(value))
  }
  removeAttribute(attr: string): void {
    if (attr === 'class') this.className = ''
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

function dispatchClick(node: FakeDomNode): void {
  const event: FakeEvent = {
    type: 'click',
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    button: 0,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
  }
  const path: FakeDomNode[] = []
  let cursor: FakeDomNode | null = node
  while (cursor) {
    path.unshift(cursor)
    cursor = cursor.parentNode
  }
  const doc = node.ownerDocument
  if (doc) {
    for (const fn of [...(doc.captureListeners.get('click') ?? [])]) fn(event)
  }
  for (const el of path) {
    if (event.propagationStopped) break
    event.currentTarget = el
    for (const fn of [...(el.captureListeners.get('click') ?? [])]) fn(event)
  }
  for (let i = path.length - 1; i >= 0; i--) {
    if (event.propagationStopped) break
    const el = path[i]!
    event.currentTarget = el
    for (const fn of [...(el.listeners.get('click') ?? [])]) fn(event)
  }
  if (doc && !event.propagationStopped) {
    for (const fn of [...(doc.bubbleListeners.get('click') ?? [])]) fn(event)
  }
}

function findNodes(root: FakeDomNode, test: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = []
  const visit = (node: FakeDomNode) => {
    if (test(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function closestClass(node: FakeDomNode | undefined, cls: string): FakeDomNode | null {
  let cursor: FakeDomNode | null = node ?? null
  while (cursor) {
    if (cursor.className.split(/\s+/).includes(cls)) return cursor
    cursor = cursor.parentNode
  }
  return null
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Title ${id}`,
    agentId: 'codex',
    projectPath: '/repo',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    parentId: null,
    origin: 'task',
    createdAt: 1_000,
    updatedAt: 2_000,
    pinnedAt: null,
    archivedAt: null,
    worktree: null,
    pr: null,
    prs: [],
    acpSessionId: `acp-${id}`,
    task: { taskId: 'task-1', stepId: 'step-local' },
    ...overrides,
  } as SessionSummary
}

function makeTask(): TaskSummary {
  return {
    id: 'task-1',
    projectPath: '/repo',
    title: 'Remote workflow task',
    workflowId: 'wf-1',
    workflowName: 'Ship',
    status: 'done',
    end: 'done',
    steps: [
      {
        id: 'step-local',
        name: 'Local Step',
        state: 'done',
        rounds: 1,
        agentId: 'codex',
        sessionId: 'sess-local-step',
        startedAt: 1_100,
        endedAt: 1_500,
      },
      {
        id: 'step-remote',
        name: 'Remote Step',
        state: 'done',
        rounds: 1,
        agentId: 'claude-code',
        sessionId: 'sess-remote-step',
        hostId: 'host-linux',
        hostName: 'Linux Dev',
        projectPath: '/srv/repo',
        startedAt: 1_600,
        endedAt: 2_000,
      },
      {
        id: 'step-human',
        name: 'Approval',
        state: 'done',
        rounds: 1,
        agentId: null,
        sessionId: null,
        startedAt: 2_100,
        endedAt: 2_200,
      },
    ],
    at: 3,
    needsYou: false,
    needKinds: [],
    error: false,
    running: false,
    branch: null,
    worktreePath: null,
    agents: ['codex', 'claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: 1_000,
    updatedAt: 2_500,
    endedAt: 2_500,
    from: { sessionId: 'sess-origin' },
  }
}

describe('TaskRow nested workflow session menus (#3317)', () => {
  let container: FakeDomNode
  let root: Root
  const writeTextMock = vi.fn(async () => undefined)
  const previousGlobals = new Map<string, unknown>()

  const setGlobal = (key: string, value: unknown) => {
    if (!previousGlobals.has(key))
      previousGlobals.set(key, (globalThis as Record<string, unknown>)[key])
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  beforeEach(() => {
    const fake = createFakeDom()
    container = fake.container
    const fakeWin = {
      document: fake.doc,
      navigator: { userAgent: 'node', clipboard: { writeText: writeTextMock } },
      HTMLElement: FakeElementBase,
      SVGElement: FakeElementBase,
      HTMLIFrameElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn: TimerHandler, delay?: number) =>
        globalThis.setTimeout(fn as () => void, delay),
      clearTimeout: (id?: number) => globalThis.clearTimeout(id),
    }
    fake.doc.defaultView = fakeWin
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setGlobal('window', fakeWin)
    setGlobal('document', fake.doc)
    setGlobal('navigator', fakeWin.navigator)
    setGlobal('HTMLElement', FakeElementBase)
    setGlobal('SVGElement', FakeElementBase)
    setGlobal('HTMLIFrameElement', FakeElementBase)
    setGlobal('Element', FakeElementBase)
    setGlobal('Node', FakeNodeBase)
    setGlobal('Document', FakeDocumentBase)

    openSessionMock.mockReset()
    openTaskMock.mockReset()
    openStepSessionMock.mockReset()
    toastMock.mockReset()
    sessionMenuRenderMock.mockReset()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    mockViewStore.setState({ expandedParents: { 'task-1': true } })
    mockSessionsStore.setState({
      byId: {
        'sess-origin': makeSummary('sess-origin', { origin: 'user', task: null }),
        'sess-local-step': makeSummary('sess-local-step'),
      },
    })
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    for (const [key, value] of previousGlobals) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key]
      else Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    }
    previousGlobals.clear()
  })

  it('exposes hover More menus on origin and step sessions, including unloaded remote step copySessionId, while skipping human steps', async () => {
    const { TaskRow } = await import('./task-row')
    const originNode: SessionNode = {
      summary: mockSessionsStore.getState().byId['sess-origin']!,
      children: [],
      subagents: [],
      permissionCount: 0,
      running: false,
      own: { permissionCount: 0, running: false },
    }

    await act(async () => {
      root.render(
        createElement(
          'ul',
          null,
          createElement(TaskRow, {
            task: makeTask(),
            origin: originNode,
            tabStopId: null,
          }),
        ),
      )
    })

    const originButton = findNodes(
      container,
      (n) => n.getAttribute('data-session-id') === 'sess-origin',
    )[0]
    const localStepButton = findNodes(
      container,
      (n) => n.getAttribute('data-session-id') === 'sess-local-step',
    )[0]
    const remoteStepButton = findNodes(
      container,
      (n) => n.getAttribute('data-session-id') === 'sess-remote-step',
    )[0]
    const humanButton = findNodes(
      container,
      (n) => n.hasAttribute('data-sidebar-row') && n.textContent.includes('Approval'),
    )[0]

    const originRow = closestClass(originButton, 'ui-as-chat-row')
    const localStepRow = closestClass(localStepButton, 'ui-as-chat-row')
    const remoteStepRow = closestClass(remoteStepButton, 'ui-as-chat-row')
    const humanRow = closestClass(humanButton, 'ui-as-chat-row')

    expect(originRow?.hasAttribute('data-has-tools')).toBe(true)
    expect(localStepRow?.hasAttribute('data-has-tools')).toBe(true)
    expect(remoteStepRow?.hasAttribute('data-has-tools')).toBe(true)
    expect(humanRow?.hasAttribute('data-has-tools')).toBe(false)

    // Opening the origin row's hover More button mounts SessionMenuItems for the origin session.
    const originMore = findNodes(originRow!, (n) =>
      n.className.split(/\s+/).includes('ui-as-chat-row__tool'),
    )[0]
    expect(originMore).toBeDefined()
    await act(async () => {
      dispatchClick(originMore!)
    })
    expect(sessionMenuRenderMock).toHaveBeenCalledWith('sess-origin')

    // Opening the local step's hover More button mounts SessionMenuItems for that step session.
    const localMore = findNodes(localStepRow!, (n) =>
      n.className.split(/\s+/).includes('ui-as-chat-row__tool'),
    )[0]
    expect(localMore).toBeDefined()
    await act(async () => {
      dispatchClick(localMore!)
    })
    expect(sessionMenuRenderMock).toHaveBeenCalledWith('sess-local-step')
    expect(
      findNodes(
        localStepRow!,
        (n) => n.getAttribute('data-session-menu-items') === 'sess-local-step',
      ),
    ).toHaveLength(1)

    // Opening the unloaded remote step's hover More button offers Copy session ID and writes it to clipboard.
    const remoteMore = findNodes(remoteStepRow!, (n) =>
      n.className.split(/\s+/).includes('ui-as-chat-row__tool'),
    )[0]
    expect(remoteMore).toBeDefined()
    await act(async () => {
      dispatchClick(remoteMore!)
    })
    const copyBtn = findNodes(
      remoteStepRow!,
      (n) => n.hasAttribute('data-menu-item') && n.textContent.includes('row.copySessionId'),
    )[0]
    expect(copyBtn).toBeDefined()
    await act(async () => {
      dispatchClick(copyBtn!)
    })
    expect(writeTextMock).toHaveBeenCalledWith('sess-remote-step')
    expect(toastMock).toHaveBeenCalledWith('row.copiedSessionId')
  })
})
