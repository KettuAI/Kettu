import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionView as SessionThreadView } from '@shared/thread'

const hostMock = vi.fn().mockResolvedValue(undefined)

const mockViewStore = create<{
  sidebarDrawer: boolean
  sidePane: Record<string, string | undefined>
  floatingBoardOpen: Record<string, boolean>
}>(() => ({
  sidebarDrawer: false,
  sidePane: {},
  floatingBoardOpen: {},
}))

const RUNNING_SUMMARY = {
  id: 'session-run-1',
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

const RUNNING_SESSION = {
  id: 'session-run-1',
  status: 'running',
  waitingBackground: false,
  queue: [],
} as unknown as SessionThreadView

vi.mock('@hugeicons/core-free-icons', () => ({ AlertCircleIcon: 'AlertCircleIcon' }))
vi.mock('@hugeicons/react', () => ({ HugeiconsIcon: () => null }))
vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
}))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@renderer/components/ui/alert', () => ({
  Alert: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  AlertAction: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  AlertDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
vi.mock('@renderer/components/control/surface-light', () => ({ SurfaceLight: () => null }))
vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
}))
vi.mock('@renderer/features/files/file-refs', () => ({
  ProjectPathContext: ({ children }: { children?: ReactNode }) => children,
}))
vi.mock('@renderer/features/agents/problem-fix', () => ({ harnessAtFault: () => false }))
vi.mock('@renderer/features/settings/host-sections', () => ({ openHostSettings: vi.fn() }))
vi.mock('@renderer/features/board/board-pane', () => ({ FloatingBoardRail: () => null }))
vi.mock('@renderer/features/board/floating-board-glide', () => ({
  clearFloatingBoardGlideDom: vi.fn(),
  finishFloatingBoardGlideState: (s: unknown) => s,
  FLOATING_BOARD_EASING: 'ease',
  FLOATING_BOARD_GLIDE_MS: 200,
  FLOATING_CARD_SELECTOR: '.card',
  initialFloatingBoardGlideState: () => ({ held: false, open: false, glide: null }),
  nextFloatingBoardGlideState: (s: unknown) => s,
  prepareFloatingBoardGlideDom: () => ({ ready: false, contentFromX: 0 }),
  readCssOpacity: () => 1,
  readCssTranslateX: () => 0,
}))
vi.mock('@renderer/features/shell/narrow', () => ({ usePhoneWindow: () => true }))
vi.mock('@renderer/features/shell/sheet', () => ({ SHEET_INSIDE_RADIUS: 0 }))
vi.mock('@renderer/features/split/pane-context', () => ({ usePane: () => ({ focused: true }) }))
vi.mock('@renderer/features/tasks/step-crumb', () => ({ StepSentBack: () => null }))
vi.mock('@renderer/hooks/use-scrollbar-gutter', () => ({ useScrollbarGutter: () => 0 }))
vi.mock('@renderer/lib/host', () => ({
  errorMessage: (e: unknown) => String(e),
  host: (...args: unknown[]) => hostMock(...args),
}))
vi.mock('@renderer/lib/platform', () => ({ isMac: true, isWeb: true }))
vi.mock('@renderer/features/settings/harness-install', () => ({ useMissingCopy: () => null }))
vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Agent',
  agentsOn: () => ({ byId: {} }),
  isAgentRemoved: () => false,
  useAgentsStore: <T>(selector: (state: Record<string, never>) => T) => selector({}),
}))
vi.mock('@renderer/stores/files', () => ({
  ensureFiles: vi.fn(),
  ensureFreshFiles: vi.fn(),
}))
vi.mock('@renderer/stores/hosts', () => ({
  isAway: () => false,
  useOtherHost: () => undefined,
}))
vi.mock('@renderer/stores/projects', () => ({
  findProjectForSession: () => null,
  isProjectArchived: () => false,
  useProjectsStore: <T>(selector: (state: { projects: [] }) => T) => selector({ projects: [] }),
}))
vi.mock('@renderer/stores/sessions', () => ({
  hostOfSession: () => null,
  sessionArchived: () => false,
  useSessionsStore: <T>(selector: (state: { byId: Record<string, SessionSummary> }) => T) =>
    selector({ byId: { [RUNNING_SUMMARY.id]: RUNNING_SUMMARY } }),
}))
vi.mock('@renderer/stores/settings', () => ({ prefersReducedMotion: () => true }))
vi.mock('@renderer/stores/threads', () => ({
  focusSession: vi.fn().mockResolvedValue(undefined),
  reloadSession: vi.fn(),
  useThreadsStore: <T>(
    selector: (state: {
      replicas: Record<string, { status: string; error: null; state: { order: string[] } }>
    }) => T,
  ) =>
    selector({
      replicas: {
        [RUNNING_SUMMARY.id]: { status: 'ready', error: null, state: { order: ['m1'] } },
      },
    }),
}))
vi.mock('@renderer/stores/view', () => ({
  isBoardFloatingNow: () => false,
  isBoardOverlayNow: () => false,
  isFloatingBoardOpen: () => false,
  MIN_FLOATING_BOARD_STAGE_PX: 700,
  openAgentSettings: vi.fn(),
  openHarnessSettings: vi.fn(),
  addSideTab: vi.fn(),
  setPanelBoardNarrow: vi.fn(),
  shownPanel: () => null,
  useViewStore: mockViewStore,
}))
vi.mock('./attachments/drop-overlay', () => ({ DropOverlay: () => null }))
vi.mock('./attachments/use-file-drop', () => ({
  useFileDrop: () => ({ over: false, handlers: {} }),
}))
vi.mock('./composer/composer', () => ({
  Composer: () => createElement('div', { 'data-composer': '' }),
}))
vi.mock('./composer/drafts', () => ({ readDraft: () => '' }))
vi.mock('./extension-ui', () => ({ ExtensionStatusBar: () => null, ExtensionWidgets: () => null }))
vi.mock('./markdown/preload', () => ({ preloadRenderers: vi.fn(), useRenderersReady: () => true }))
vi.mock('./open-link', () => ({
  LinkSessionContext: ({ children }: { children?: ReactNode }) => children,
}))
vi.mock('./queue-stack', () => ({ QueueStack: () => null }))
vi.mock('./session-header', () => ({ SessionHeader: () => null }))
vi.mock('./session-live-dock', () => ({ SessionLiveDock: () => null }))
vi.mock('./session-states', () => ({
  ArchivedComposer: () => null,
  ArchivedProjectComposer: () => null,
  ColumnScroller: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ComposerPlaceholder: () => null,
  FailedState: () => null,
  HostAway: () => null,
  StartingAgent: () => null,
  ThreadSkeleton: () => null,
}))
vi.mock('./sign-in', () => ({ SignIn: () => null }))
vi.mock('./subagent-bar', () => ({ SubagentBar: () => null }))
vi.mock('./thread', () => ({ Thread: () => createElement('div', { 'data-thread': '' }) }))
vi.mock('./thread-width-grips', () => ({ ThreadWidthGrips: () => null }))
vi.mock('./turn-phase', () => ({ awaitsAnswer: () => false }))
vi.mock('./use-thread', () => ({ useSessionView: () => RUNNING_SESSION }))
vi.mock('./waiting-card', () => ({ firstWaiting: () => null, pressWaitingCard: () => false }))
vi.mock('@renderer/lib/session-folder', () => ({ sessionFolder: () => '/tmp/project' }))
vi.mock('./worktree/worktree-state', () => ({
  WorktreeGoneComposer: () => null,
  WorktreeState: () => null,
}))
vi.mock('./session-state-row', () => ({
  AccountMovedRow: () => null,
  ActionErrorRow: () => null,
  AgentGoneRow: () => null,
  FailedRow: () => null,
  SignInRow: () => null,
}))
vi.mock('./interrupted-row', () => ({ InterruptedRow: () => null }))

interface FakeKeyEvent {
  type: 'keydown'
  key: string
  target: FakeDomNode | null
  defaultPrevented: boolean
  preventDefault(): void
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
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void
    removeProperty: (k: string) => void
  } = Object.assign({} as Record<string, string>, {
    setProperty(this: Record<string, string>, k: string, v: string) {
      this[k] = v
    },
    removeProperty(this: Record<string, string>, k: string) {
      delete this[k]
    },
  })
  isContentEditable = false
  clientWidth = 390
  dataset: Record<string, string> = {}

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
  addEventListener(): void {}
  removeEventListener(): void {}
  getRootNode(): FakeDocument | FakeDomNode {
    return this.ownerDocument ?? this
  }
  closest(selector: string): FakeDomNode | null {
    if (matchesSimpleSelector(this, selector)) return this
    for (let cur: FakeDomNode | null = this.parentNode; cur; cur = cur.parentNode) {
      if (matchesSimpleSelector(cur, selector)) return cur
    }
    return null
  }
  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): FakeDomNode[] {
    const matches: FakeDomNode[] = []
    const walk = (node: FakeDomNode) => {
      for (const child of node.childNodes) {
        if (matchesSimpleSelector(child, selector)) matches.push(child)
        walk(child)
      }
    }
    walk(this)
    return matches
  }
  checkVisibility(): boolean {
    return true
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 390, height: 600, right: 390, bottom: 600 }
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
}

function matchesSingleSelector(node: FakeDomNode, selector: string): boolean {
  if (node.nodeType !== 1) return false
  let rest = selector.trim()
  const notMatch = rest.match(/:not\(([^)]+)\)/)
  if (notMatch) {
    if (matchesSingleSelector(node, notMatch[1]!)) return false
    rest = rest.replace(notMatch[0], '')
  }
  const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)]
  for (const m of classMatches) {
    if (!node.className.split(/\s+/).includes(m[1]!)) return false
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, '')
  const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)]
  for (const m of attrMatches) {
    const attr = m[1]!
    const expected = m[2]
    if (!node.hasAttribute(attr)) return false
    if (expected !== undefined && node.getAttribute(attr) !== expected) return false
  }
  rest = rest.replace(/\[[^\]]+\]/g, '').trim()
  if (rest && node.tagName !== rest.toUpperCase()) return false
  return true
}

function matchesSimpleSelector(node: FakeDomNode, selectorList: string): boolean {
  return selectorList
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .some((single) => matchesSingleSelector(node, single))
}

interface FakeDocument {
  nodeType: 9
  nodeName: '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  activeElement: FakeDomNode | null
  defaultView: unknown
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  querySelector(selector: string): FakeDomNode | null
  querySelectorAll(selector: string): FakeDomNode[]
  addEventListener(): void
  removeEventListener(): void
}

function createFakeDom(): { doc: FakeDocument; main: FakeDomNode; shell: FakeDomNode } {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeDomNode,
    head: null as unknown as FakeDomNode,
    body: null as unknown as FakeDomNode,
    activeElement: null,
    defaultView: null,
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
    querySelector: (selector: string) => doc.documentElement.querySelector(selector),
    querySelectorAll: (selector: string) => doc.documentElement.querySelectorAll(selector),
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

  const shell = doc.createElement('div')
  shell.className = 'ui-as ui-as-app'
  const main = doc.createElement('main')
  main.className = 'ui-as-main'
  shell.appendChild(main)
  body.appendChild(shell)
  return { doc, main, shell }
}

let root: Root | null = null

beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  hostMock.mockReset().mockResolvedValue(undefined)
  mockViewStore.setState({ sidebarDrawer: false, sidePane: {}, floatingBoardOpen: {} })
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

describe('SessionView useEscapeToCancel narrow overlay isolation (#3398)', () => {
  it('never cancels a running session on Escape while narrow drawers, panels, guide, or inert wrappers are active', async () => {
    const { doc, main, shell } = createFakeDom()
    const windowListeners = new Map<string, Set<(event: FakeKeyEvent) => void>>()
    const win = {
      document: doc,
      navigator: { userAgent: 'node' },
      HTMLElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
      HTMLIFrameElement: FakeElementBase,
      addEventListener(type: string, fn: (event: FakeKeyEvent) => void) {
        let set = windowListeners.get(type)
        if (!set) {
          set = new Set()
          windowListeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type: string, fn: (event: FakeKeyEvent) => void) {
        windowListeners.get(type)?.delete(fn)
      },
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('Document', FakeDocumentBase)
    vi.stubGlobal('HTMLIFrameElement', FakeElementBase)

    const { SessionView } = await import('./session-view')
    root = createRoot(main as unknown as Element)
    act(() => {
      root!.render(createElement(SessionView, { sessionId: RUNNING_SUMMARY.id }))
    })

    const pressEscape = () => {
      const event: FakeKeyEvent = {
        type: 'keydown',
        key: 'Escape',
        target: doc.body,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true
        },
      }
      for (const fn of [...(windowListeners.get('keydown') ?? [])]) fn(event)
    }

    // 1. Open narrow sidebar drawer via store.
    act(() => {
      mockViewStore.setState({ sidebarDrawer: true })
    })
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    act(() => {
      mockViewStore.setState({ sidebarDrawer: false })
    })

    // 2. Open narrow sidebar drawer via AppShell data-drawer attribute.
    shell.setAttribute('data-drawer', 'true')
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    shell.removeAttribute('data-drawer')

    // 3. Narrow right panel open via AppShell data-overlay="panel".
    shell.setAttribute('data-overlay', 'panel')
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    shell.removeAttribute('data-overlay')

    // 4. Drawer exit transition still active.
    shell.setAttribute('data-overlay-closing', 'true')
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    shell.removeAttribute('data-overlay-closing')

    // 5. Setup guide open.
    const guide = doc.createElement('div')
    guide.className = 'ui-as-guide'
    guide.setAttribute('data-open', 'true')
    shell.appendChild(guide)
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    shell.removeChild(guide)

    // 6. Phone / maximized right workspace side panel open.
    const sidePanel = doc.createElement('div')
    sidePanel.setAttribute('data-side-panel', RUNNING_SUMMARY.id)
    sidePanel.setAttribute('data-maximized', 'true')
    shell.appendChild(sidePanel)
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    shell.removeChild(sidePanel)

    // 7. SessionView sitting inside an inert <main> wrapper.
    main.setAttribute('inert', '')
    pressEscape()
    expect(hostMock).not.toHaveBeenCalled()
    main.removeAttribute('inert')

    // 8. With no overlays active, Escape cancels the running session as expected.
    pressEscape()
    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(hostMock).toHaveBeenCalledWith('sessions.cancel', { sessionId: RUNNING_SUMMARY.id })
  })
})
