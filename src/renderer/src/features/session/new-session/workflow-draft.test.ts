import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { TaskView, WireWorkflowEntry } from '@shared/workflow'
import type { PromptBoxState } from '@renderer/features/session/composer/use-prompt-box'

const { hostMock, hostAtMock, storageMap } = vi.hoisted(() => {
  const storageMap = new Map<string, string>()
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => void storageMap.set(key, value),
    removeItem: (key: string) => void storageMap.delete(key),
    key: (index: number) => [...storageMap.keys()][index] ?? null,
    get length() {
      return storageMap.size
    },
  }
  Object.assign(globalThis, { localStorage: storage })
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        localStorage: storage,
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
        requestAnimationFrame: (cb: () => void) => {
          cb()
          return 1
        },
        cancelAnimationFrame: () => undefined,
      },
    })
  }
  return {
    hostMock: vi.fn(),
    hostAtMock: vi.fn(),
    storageMap,
  }
})

let latestBox: PromptBoxState | null = null
let capturedPromptKeyDown: ((event: KeyboardEvent) => void) | null = null
let capturedSendClick: (() => void) | null = null

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@hugeicons/core-free-icons', () => ({
  Alert02Icon: null,
  FlowIcon: null,
  GitBranchIcon: null,
  GitCommitIcon: null,
  Message01Icon: null,
  PencilEdit01Icon: null,
  PlayIcon: null,
  SecurityCheckIcon: null,
  Shield01Icon: null,
  SparklesIcon: null,
  ViewIcon: null,
}))

vi.mock('@renderer/features/shell/project-icon', () => ({
  ProjectMark: () => null,
}))

vi.mock('@renderer/features/shell/header-tools', () => ({
  HeaderTools: () => null,
  ClosePaneButton: () => null,
}))

vi.mock('@renderer/features/shell/top-bar', () => ({
  TopBar: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  NoDrag: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/features/split/pane-context', () => ({
  usePane: () => ({ paneId: 'pane-1', focused: true, cornered: false, split: false }),
}))

vi.mock('@renderer/features/session/session-header', () => ({
  ParentLink: () => null,
}))

vi.mock('@renderer/features/session/session-states', () => ({
  ColumnScroller: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/features/github-star/star-prompts', () => ({
  StarLine: () => null,
}))

vi.mock('@renderer/features/session/attachments/drop-overlay', () => ({
  DropOverlay: () => null,
}))

vi.mock('@renderer/features/session/attachments/use-file-drop', () => ({
  useFileDrop: () => ({ over: false, handlers: {} }),
}))

vi.mock('@renderer/components/affect/chat-composer', () => ({
  ChatComposer: ({ field, send }: { field?: ReactNode; send?: ReactNode }) =>
    createElement('div', { 'data-chat-composer': '' }, field, send),
}))

vi.mock('@renderer/components/affect/assistant-home', () => ({
  FolderMark: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => null,
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: () => null,
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/features/agents/fix-button', () => ({
  FixButton: () => null,
}))

vi.mock('@renderer/features/agents/harness-problem', () => ({
  FIX_URLS: {},
  reasonLabel: () => '',
}))

vi.mock('@renderer/features/settings/harness-install', () => ({
  openInstall: vi.fn(),
}))

vi.mock('@renderer/features/session/composer/host-chip', () => ({
  HostChip: () => null,
}))

vi.mock('@renderer/features/session/composer/model-menu', () => ({
  ModelMenu: () => null,
  ModelMenuLoading: () => null,
}))

vi.mock('@renderer/features/session/composer/send-button', () => ({
  SendButton: ({ onClick, disabled }: { onClick?: () => void; disabled?: boolean }) => {
    capturedSendClick = disabled ? null : (onClick ?? null)
    return createElement('button', { type: 'button', disabled, onClick }, 'Send')
  },
}))

vi.mock('@renderer/features/session/composer/prompt-box', () => ({
  PromptBox: ({
    box,
    onKeyDown,
  }: {
    box: PromptBoxState
    onKeyDown: (event: KeyboardEvent) => void
  }) => {
    latestBox = box
    capturedPromptKeyDown = onKeyDown
    return createElement('div', { 'data-prompt-box': '', 'data-draft': box.draft })
  },
}))

vi.mock('@renderer/features/session/composer/affect-styles', () => ({
  StartStyles: () => null,
  TrayStyles: () => null,
}))

vi.mock('@renderer/features/session/composer/use-blocked-enter', () => ({
  useBlockedEnter: () => ({ refused: null, enter: () => undefined }),
}))

vi.mock('@renderer/features/session/composer/use-slash-commands', () => ({
  useSlashCommands: () => [],
}))

vi.mock('@renderer/features/session/composer/add-menu', () => ({
  useAddMenu: () => ({ sections: [], onAttach: () => undefined, disabled: false }),
}))

vi.mock('@renderer/features/session/new-session/agent-picker', () => ({
  AgentPicker: () => null,
}))

vi.mock('@renderer/features/session/new-session/host-menu', () => ({
  HostMenu: () => null,
}))

vi.mock('@renderer/features/session/new-session/project-menu', () => ({
  ProjectMenu: () => null,
}))

vi.mock('@renderer/features/session/new-session/source-folder-menu', () => ({
  SourceFolderMenu: () => null,
}))

vi.mock('@renderer/features/session/new-session/recent-artifacts', () => ({
  RecentArtifacts: () => null,
}))

vi.mock('@renderer/features/session/new-session/agent-guide', () => ({
  AgentGuide: () => null,
}))

vi.mock('@renderer/features/session/new-session/workflow-menu', () => ({
  WorkflowMenu: () => null,
  TaskWorktreeNote: () => null,
  TaskWorktreeTag: () => null,
}))

vi.mock('@renderer/features/session/new-session/workflow-launch-card', () => ({
  WorkflowLaunchCard: () => null,
}))

vi.mock('@renderer/features/session/new-session/workflow-model-picker', () => ({
  WorkflowModelPicker: () => null,
}))

vi.mock('@renderer/features/session/new-session/worktree-menu', () => ({
  WorktreeMenu: () => null,
  WorktreeNote: () => null,
}))

vi.mock('@renderer/features/session/worktree/worktree-tag', () => ({
  WorktreeTrayTag: () => null,
}))

vi.mock('@renderer/features/session/turn-dots', () => ({
  TurnDots: () => null,
}))

vi.mock('@renderer/features/session/new-session/guide-statuses', () => ({
  useGuideStatuses: () => null,
}))

vi.mock('@renderer/features/session/new-session/use-start-config', () => ({
  useStartConfig: () => claudeConfig(),
}))

vi.mock('@renderer/features/session/new-session/worktree-base', () => ({
  currentBase: () => null,
  useWorktreeRepoCandidates: () => [],
  useWorktreeStatus: () => null,
}))

vi.mock('@renderer/features/session/new-session/greeting', () => ({
  greetingMoment: () => 'first',
  greetingPeriod: () => 'morning',
  lastStartedAt: () => undefined,
  lineShown: () => undefined,
  pickLine: () => 0,
}))

vi.mock('@renderer/features/session/new-session/prepared', () => ({
  enterNewSession: () => undefined,
  leaveNewSession: () => undefined,
  noteActivity: () => undefined,
  prepareFor: () => undefined,
  readFirstOptions: () => Promise.resolve(),
  refreshOnMenu: () => undefined,
  sessionStarted: () => undefined,
  setOption: () => undefined,
  settleOptions: () => Promise.resolve(),
}))

vi.mock('@renderer/features/session/markdown/preload', () => ({
  loadMarkdown: vi.fn(async () => {}),
  preloadRenderers: vi.fn(),
}))

vi.mock('@renderer/stores/threads', () => ({
  focusSession: vi.fn(async () => {}),
  forgetSession: vi.fn(),
  useThreadsStore: (selector: (s: { replicas: Record<string, undefined> }) => unknown) =>
    selector({ replicas: {} }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/features/shell/no-project-icon', () => ({
  NO_PROJECT_ICON: null,
}))

vi.mock('@renderer/features/sidebar/host-label', () => ({
  useHostLabel: () => '',
}))

vi.mock('@renderer/lib/cloud', () => ({
  useCloudOff: () => true,
}))

vi.mock('@renderer/lib/use-now', () => ({
  useClock: () => 'morning:first',
  useNow: () => 0,
}))

vi.mock('@renderer/lib/host', () => ({
  artifactHost: () => null,
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  forgetSessionHost: vi.fn(),
  host: (...args: unknown[]) => hostMock(...args),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
  learnTaskHost: vi.fn(),
  routeOf: () => null,
  sessionHost: () => null,
  taskHost: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

vi.mock('@renderer/features/shell/narrow', () => ({
  NARROW_WINDOW: '(max-width: 720px)',
  PHONE_WINDOW: '(max-width: 540px)',
  isPhoneWindow: () => false,
}))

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
  listeners = new Map<string, Set<(event: unknown) => void>>()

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

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    if (!ref) {
      this.childNodes.push(child)
      return child
    }
    const idx = this.childNodes.indexOf(ref)
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx !== -1) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value) this.appendChild(new FakeDomNode('#text', 3, this.ownerDocument))
    if (this.childNodes[0]) this.childNodes[0].nodeValue = value
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: { type: string; target?: unknown; currentTarget?: unknown }): boolean {
    const path: FakeDomNode[] = [this]
    let cursor = this.parentNode
    while (cursor) {
      path.push(cursor)
      cursor = cursor.parentNode
    }
    event.target = this
    for (const node of path) {
      event.currentTarget = node
      for (const listener of node.listeners.get(event.type) ?? []) listener(event)
    }
    if (this.ownerDocument) {
      event.currentTarget = this.ownerDocument
      for (const listener of this.ownerDocument.listeners.get(event.type) ?? []) listener(event)
    }
    return true
  }

  findAll(predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = []
    if (predicate(this)) out.push(this)
    for (const child of this.childNodes) out.push(...child.findAll(predicate))
    return out
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = 9
  nodeName = '#document'
  defaultView: Record<string, unknown> = {}
  body: FakeDomNode
  documentElement: FakeDomNode
  listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor() {
    super()
    this.documentElement = new FakeDomNode('html', 1, this)
    this.body = new FakeDomNode('body', 1, this)
    this.documentElement.appendChild(this.body)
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

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
}

function setupDom() {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const fakeWindow = {
    document: doc,
    kettu: { platform: 'darwin' },
    localStorage: globalThis.localStorage,
    HTMLElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    navigator: { userAgent: 'node' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    requestAnimationFrame: (cb: () => void) => {
      cb()
      return 1
    },
    cancelAnimationFrame: () => undefined,
  }
  doc.defaultView = fakeWindow
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Element', FakeElementBase)
  vi.stubGlobal('HTMLElement', FakeElementBase)
  vi.stubGlobal('Document', FakeDocumentBase)
  vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
  vi.stubGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame)
  vi.stubGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame)
  return { doc, container }
}

const PROJECT_A: Project = {
  path: '/work/project-a',
  name: 'Project A',
  missing: false,
  lastOpenedAt: 200,
  pinnedAt: null,
  archivedAt: null,
  order: null,
}

const PROJECT_B: Project = {
  path: '/work/project-b',
  name: 'Project B',
  missing: false,
  lastOpenedAt: 100,
  pinnedAt: null,
  archivedAt: null,
  order: null,
}

function claudeConfig(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]
}

function readyClaudeStatus(): AgentStatus {
  return {
    id: 'claude-code' as AgentId,
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    name: 'Claude Code',
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: { name: '@anthropic-ai/claude-code', version: '1.0.0', installed: true },
    cli: null,
    requires: [],
    limits: [],
    account: null,
    installed: true,
    disabled: false,
    registered: true,
    capabilities: {
      reports: false,
      context: false,
      liveContext: false,
      steering: false,
      workflowSteps: true,
    },
  } as unknown as AgentStatus
}

const SAMPLE_WORKFLOW: WireWorkflowEntry = {
  id: 'wf-build',
  hash: 'hash-1',
  approval: 'approved',
  problems: [],
  workflow: {
    version: 1,
    id: 'wf-build',
    name: 'Build',
    description: 'Build workflow',
    locales: {},
    steps: [{ id: 's1', name: 'Implement', by: 'agent', prompt: 'Implement' }],
  },
} as unknown as WireWorkflowEntry

function makeTaskView(id: string, projectPath: string): TaskView {
  return {
    id,
    projectPath,
    workflowId: SAMPLE_WORKFLOW.id,
    title: 'Build task',
    status: 'running',
    createdAt: 1,
    updatedAt: 1,
    pinnedAt: null,
    archivedAt: null,
    needsYou: false,
    steps: [],
  } as unknown as TaskView
}

function makeSessionSummary(id: string, projectPath: string): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath,
    scratch: false,
    status: 'ready',
    title: 'Workflow Planning',
    createdAt: 1,
    updatedAt: 1,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    pinned: false,
    unread: false,
    description: null,
    branch: null,
    attention: null,
    permissionCount: 0,
  } as unknown as SessionSummary
}

let root: Root | null = null
let NewSessionViewComponent!: typeof import('@renderer/features/session/new-session').NewSessionView

beforeAll(async () => {
  ;({ NewSessionView: NewSessionViewComponent } =
    await import('@renderer/features/session/new-session'))
}, 15_000)

beforeEach(async () => {
  vi.useFakeTimers()
  hostMock.mockReset()
  hostAtMock.mockReset()
  storageMap.clear()
  latestBox = null
  capturedPromptKeyDown = null
  capturedSendClick = null
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

  const { clearDraft, draftIds } = await import('@renderer/features/session/composer/drafts')
  for (const id of draftIds()) clearDraft(id)

  const { usePendingSession } = await import('@renderer/app/actions')
  usePendingSession.setState({ pending: null })

  const { useTasksStore } = await import('@renderer/stores/tasks')
  useTasksStore.setState({ summaries: {}, views: {}, hosts: {}, loaded: true, error: null })

  const { useSessionsStore } = await import('@renderer/stores/sessions')
  useSessionsStore.setState({ byId: {}, loaded: true })

  const { useProjectsStore } = await import('@renderer/stores/projects')
  useProjectsStore.setState({ projects: [PROJECT_A, PROJECT_B] })
})

afterEach(async () => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  const { clearDraft, draftIds } = await import('@renderer/features/session/composer/drafts')
  for (const id of draftIds()) clearDraft(id)
  storageMap.clear()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function setupStores({
  project = PROJECT_A,
  mode = 'workflow' as 'chat' | 'workflow',
  selection = { kind: 'library', workflowId: SAMPLE_WORKFLOW.id } as
    { kind: 'library'; workflowId: string } | { kind: 'ai' },
}: {
  project?: Project
  mode?: 'chat' | 'workflow'
  selection?: { kind: 'library'; workflowId: string } | { kind: 'ai' }
} = {}) {
  const { useAgentsStore } = await import('@renderer/stores/agents')
  const { useViewStore } = await import('@renderer/stores/view')
  const { createLayout } = await import('@renderer/features/split/layout')
  const { useWorkflowsStore } = await import('@renderer/stores/workflows')
  const { useWorkflowChoice } =
    await import('@renderer/features/session/new-session/workflow-choice')

  const status = readyClaudeStatus()
  useAgentsStore.setState({
    loaded: true,
    order: [status.id],
    byId: { [status.id]: status },
    hosts: {},
  })

  const layout = createLayout({
    kind: 'new',
    agentId: 'claude-code' as AgentId,
    projectPath: project.path,
    noProject: false,
  })
  const paneId = layout.focus
  useViewStore.setState({ layout, projectPath: project.path, newSessionDraft: null })

  useWorkflowsStore.setState({
    byHost: {
      '': {
        entries: selection.kind === 'library' ? [SAMPLE_WORKFLOW] : [],
        settings: null,
        loaded: true,
        error: null,
      },
    },
  })

  useWorkflowChoice.setState({
    chosen: selection.kind === 'library' ? { [project.path]: selection.workflowId } : {},
    modes: { [project.path]: mode },
    selections: mode === 'workflow' ? { [project.path]: selection } : {},
    modelPolicy: 'auto',
    permissionMode: null,
    stepPins: {},
  })

  return { paneId, useViewStore }
}

function pressEnterToSubmit(): void {
  if (!capturedPromptKeyDown) throw new Error('PromptBox onKeyDown not captured')
  const event = {
    key: 'Enter',
    code: 'Enter',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true
    },
  }
  capturedPromptKeyDown(event as unknown as KeyboardEvent)
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe('NewSessionView workflow launch draft clearing and project isolation (#3962)', () => {
  it('clears Project A draft on library workflow launch and does not leak it into Project B', async () => {
    const { container } = setupDom()
    const { paneId, useViewStore } = await setupStores({
      project: PROJECT_A,
      mode: 'workflow',
      selection: { kind: 'library', workflowId: SAMPLE_WORKFLOW.id },
    })
    const { draftIds, newSessionDraftId, readDraft, writeDraft, flushDraft } =
      await import('@renderer/features/session/composer/drafts')
    const { setDraftMentions } = await import('@renderer/features/session/composer/plugin-mentions')

    const draftA = newSessionDraftId({ projectPath: PROJECT_A.path })
    const draftB = newSessionDraftId({ projectPath: PROJECT_B.path })

    // Project B already has its own unsent draft.
    writeDraft(draftB, 'Unsent work for Project B')
    flushDraft(draftB)

    // Mount Project A NewSessionView and enter a workflow prompt + auxiliary draft state.
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    expect(latestBox?.draft).toBe(draftA)

    act(() => {
      latestBox!.changed('Migrate auth service in Project A')
      setDraftMentions(draftA, [
        { pluginId: 'p1', source: 's1', item: 'i1', word: 'auth', name: 'Auth' },
      ])
    })
    expect(readDraft(draftA)).toBe('Migrate auth service in Project A')

    hostAtMock.mockResolvedValueOnce(makeTaskView('task-1', PROJECT_A.path))

    // Submit the workflow prompt.
    await act(async () => {
      pressEnterToSubmit()
      await flushMicrotasks()
    })

    expect(hostAtMock).toHaveBeenCalledWith(
      null,
      'tasks.start',
      expect.objectContaining({
        projectPath: PROJECT_A.path,
        workflowId: SAMPLE_WORKFLOW.id,
        text: 'Migrate auth service in Project A',
      }),
    )
    expect(useViewStore.getState().main).toEqual({ kind: 'task', taskId: 'task-1', flow: true })

    // Unmount Project A (as TaskPage replaces SplitView) and advance timers past WRITE_DELAY_MS.
    act(() => {
      root!.unmount()
    })
    root = null
    vi.advanceTimersByTime(1000)

    // Project A's draft must be completely cleared from memory and localStorage.
    expect(readDraft(draftA)).toBe('')
    expect(storageMap.has(`draft:${draftA}`)).toBe(false)
    expect(draftIds()).not.toContain(draftA)

    // Opening New Session on Project B restores ONLY Project B's own unsent draft.
    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_B }))
    })
    expect(latestBox?.draft).toBe(draftB)
    expect(latestBox?.source.text).toBe('Unsent work for Project B')

    // Reopening New Session on Project A is empty.
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    expect(latestBox?.draft).toBe(draftA)
    expect(latestBox?.source.text).toBe('')
  })

  it('clears Project A draft on AI-generated workflow launch despite synthetic prompt header and isolates Project B', async () => {
    const { container } = setupDom()
    const { paneId } = await setupStores({
      project: PROJECT_A,
      mode: 'workflow',
      selection: { kind: 'ai' },
    })
    const { newSessionDraftId, readDraft } =
      await import('@renderer/features/session/composer/drafts')

    const draftA = newSessionDraftId({ projectPath: PROJECT_A.path })
    const draftB = newSessionDraftId({ projectPath: PROJECT_B.path })

    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    expect(latestBox?.draft).toBe(draftA)

    act(() => {
      latestBox!.changed('Build release checklist workflow for Project A')
    })
    vi.advanceTimersByTime(400)
    expect(storageMap.has(`draft:${draftA}`)).toBe(true)

    hostMock.mockResolvedValueOnce(makeSessionSummary('sess-ai-wf', PROJECT_A.path))

    await act(async () => {
      pressEnterToSubmit()
      await flushMicrotasks()
    })

    // Confirm the AI-generate prompt wrapper was sent to sessions.create.
    expect(hostMock).toHaveBeenCalledWith(
      'sessions.create',
      expect.objectContaining({
        projectPath: PROJECT_A.path,
        prompt: [
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('Build release checklist workflow for Project A'),
          }),
        ],
      }),
    )
    const sentPrompt = (
      hostMock.mock.calls[0]![1] as { prompt: Array<{ type: string; text: string }> }
    ).prompt[0]!.text
    expect(sentPrompt).toContain('newSession.workflow.aiGeneratePromptHeader')

    // Unmount Project A (as PendingSessionView / SessionView takes over) and flush timers.
    act(() => {
      root!.unmount()
    })
    root = null
    vi.advanceTimersByTime(1000)

    // Submitted workflow prompt must NOT remain in Project A or leak to Project B.
    expect(readDraft(draftA)).toBe('')
    expect(storageMap.has(`draft:${draftA}`)).toBe(false)

    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_B }))
    })
    expect(latestBox?.draft).toBe(draftB)
    expect(latestBox?.source.text).toBe('')
  })

  it('restores clean user text (without AI workflow header) only to Project A when AI workflow launch fails, and clears it on retry', async () => {
    const { container } = setupDom()
    const { paneId } = await setupStores({
      project: PROJECT_A,
      mode: 'workflow',
      selection: { kind: 'ai' },
    })
    const { newSessionDraftId, readDraft } =
      await import('@renderer/features/session/composer/drafts')
    const { retryPendingSession } = await import('@renderer/app/actions')

    const draftA = newSessionDraftId({ projectPath: PROJECT_A.path })
    const draftB = newSessionDraftId({ projectPath: PROJECT_B.path })

    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    act(() => {
      latestBox!.changed('Design migration workflow for A')
    })

    hostMock
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce(makeSessionSummary('sess-retry-ok', PROJECT_A.path))

    await act(async () => {
      pressEnterToSubmit()
      await flushMicrotasks()
    })

    // Failure puts back ONLY the user's original text to Project A, never the synthetic header or Project B.
    expect(readDraft(draftA)).toBe('Design migration workflow for A')
    expect(readDraft(draftB)).toBe('')

    // Retry succeeds and clears Project A's restored draft.
    await act(async () => {
      retryPendingSession()
      await flushMicrotasks()
    })

    expect(readDraft(draftA)).toBe('')
    expect(storageMap.has(`draft:${draftA}`)).toBe(false)
    expect(readDraft(draftB)).toBe('')
  })

  it('keeps separate unsent drafts when switching between Project A and Project B and restores each on return', async () => {
    const { container } = setupDom()
    const { paneId } = await setupStores({
      project: PROJECT_A,
      mode: 'chat',
    })
    const { newSessionDraftId, readDraft } =
      await import('@renderer/features/session/composer/drafts')

    const draftA = newSessionDraftId({ projectPath: PROJECT_A.path })
    const draftB = newSessionDraftId({ projectPath: PROJECT_B.path })

    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    act(() => {
      latestBox!.changed('Draft A in progress')
    })

    // Switch to Project B -> Project A's draft is flushed and does not bleed into Project B.
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_B }))
    })
    expect(latestBox?.draft).toBe(draftB)
    expect(latestBox?.source.text).toBe('')
    expect(readDraft(draftA)).toBe('Draft A in progress')

    // Write a separate draft in Project B.
    act(() => {
      latestBox!.changed('Draft B in progress')
    })

    // Return to Project A -> restores Project A's draft cleanly.
    act(() => {
      root!.render(createElement(NewSessionViewComponent, { paneId, project: PROJECT_A }))
    })
    expect(latestBox?.draft).toBe(draftA)
    expect(latestBox?.source.text).toBe('Draft A in progress')
    expect(readDraft(draftB)).toBe('Draft B in progress')

    // Confirm regular chat send clears Project A's draft without touching Project B's draft.
    hostMock.mockResolvedValueOnce(makeSessionSummary('sess-chat-a', PROJECT_A.path))
    expect(capturedSendClick).toBeTypeOf('function')
    await act(async () => {
      capturedSendClick!()
      await flushMicrotasks()
    })
    expect(readDraft(draftA)).toBe('')
    expect(readDraft(draftB)).toBe('Draft B in progress')
  })
})
