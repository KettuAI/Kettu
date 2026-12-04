import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, Project } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { WireWorkflowEntry } from '@shared/workflow'

let capturedPromptKeyDown: ((event: KeyboardEvent) => void) | null = null
let capturedApprovalCycle: (() => boolean) | undefined = undefined
let mockConfig: ConfigOption[] | null = null
const setOptionMock = vi.fn()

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
  ChatComposer: ({
    field,
    onApprovalCycle,
  }: {
    field?: ReactNode
    onApprovalCycle?: () => boolean
  }) => {
    capturedApprovalCycle = onApprovalCycle
    return createElement('div', { 'data-chat-composer': '' }, field)
  },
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
  SendButton: () => null,
}))

vi.mock('@renderer/features/session/composer/prompt-box', () => ({
  PromptBox: ({ onKeyDown }: { onKeyDown: (event: KeyboardEvent) => void }) => {
    capturedPromptKeyDown = onKeyDown
    return createElement('div', { 'data-prompt-box': '' })
  },
}))

vi.mock('@renderer/features/session/composer/affect-styles', () => ({
  StartStyles: () => null,
  TrayStyles: () => null,
}))

vi.mock('@renderer/features/session/composer/drafts', () => ({
  NEW_SESSION_DRAFT: 'new',
  hasMessage: () => false,
  newSessionDraftId: (target?: { projectPath?: string | null }) =>
    target?.projectPath ? `new:project:${target.projectPath}` : 'new',
  readDraft: () => '',
  readDraftArtifacts: () => [],
  readDraftAttachments: () => [],
}))

vi.mock('@renderer/features/session/composer/attachments', () => ({
  attachmentContent: () => [],
  attachmentsBlock: () => null,
}))

vi.mock('@renderer/features/session/composer/chips', () => ({
  mentionResolver: () => () => null,
  NO_SURFACES: [],
  pluginRefs: () => [],
  surfaceRefs: () => [],
}))

vi.mock('@renderer/features/session/composer/plugin-mentions', () => ({
  draftMentions: () => [],
}))

vi.mock('@renderer/features/session/composer/mention-surfaces', () => ({
  mentionSurfacesOf: () => [],
}))

vi.mock('@renderer/features/session/composer/use-prompt-box', () => ({
  usePromptBox: () => ({
    artifacts: [],
    artifactPickerOpen: false,
    setArtifactPickerOpen: () => undefined,
    openArtifactPicker: () => undefined,
    attachArtifact: () => undefined,
    removeArtifact: () => undefined,
    attachments: [],
    editor: { current: null },
    source: { text: '' },
    error: null,
    focus: () => undefined,
    addRequest: null,
    setError: () => undefined,
    take: () => ({ prompt: '' }),
    restore: () => () => undefined,
  }),
  useBoxText: () => false,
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
  useStartConfig: () => mockConfig,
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
  setOption: (...args: unknown[]) => setOptionMock(...args),
  settleOptions: () => Promise.resolve(),
}))

vi.mock('@renderer/app/actions', () => ({
  startNewSession: vi.fn(),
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
  errorCode: () => null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  host: vi.fn(),
  hostAt: vi.fn(),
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

  addEventListener() {}
  removeEventListener() {}
  getRootNode() {
    return this.ownerDocument ?? this
  }
  get firstChild() {
    return this.childNodes[0] ?? null
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null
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
  createElement(tag: string): FakeDomNode
  createElementNS(ns: string, tag: string): FakeDomNode
  createTextNode(text: string): FakeDomNode
  createComment(text: string): FakeDomNode
  addEventListener(): void
  removeEventListener(): void
}

function setupDom() {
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
  const win = {
    document: doc,
    kettu: { client: 'desktop' },
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    },
    cancelAnimationFrame() {},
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
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  })
  return { doc, container }
}

function makeKeyEvent(init: {
  key: string
  code?: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
}) {
  let prevented = false
  const event = {
    key: init.key,
    code: init.code ?? init.key,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    get defaultPrevented() {
      return prevented
    },
    preventDefault() {
      prevented = true
    },
  }
  return event as unknown as KeyboardEvent
}

const PROJECT_A: Project = {
  path: '/tmp/project-a',
  name: 'project-a',
  lastOpenedAt: 1,
  missing: false,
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

function claudeConfig(modeValue = 'default', effortValue = 'medium'): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Permission mode',
      category: 'mode',
      type: 'select',
      value: modeValue,
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: effortValue,
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'default', name: 'Default (Medium)' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

const SAMPLE_WORKFLOW: WireWorkflowEntry = {
  id: 'wf-build',
  hash: 'abc123',
  source: 'library',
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

let root: Root | null = null
let NewSessionViewComponent!: typeof import('@renderer/features/session/new-session').NewSessionView

beforeAll(async () => {
  ;({ NewSessionView: NewSessionViewComponent } =
    await import('@renderer/features/session/new-session'))
}, 15_000)

beforeEach(() => {
  vi.useFakeTimers()
  capturedPromptKeyDown = null
  capturedApprovalCycle = undefined
  mockConfig = claudeConfig()
  setOptionMock.mockReset()
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function setupStores({
  agentId = 'claude-code' as AgentId | null,
  workflowMode = false,
  modelPolicy = 'auto' as 'auto' | 'manual',
}: {
  agentId?: AgentId | null
  workflowMode?: boolean
  modelPolicy?: 'auto' | 'manual'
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
    order: agentId ? [status.id] : [],
    byId: agentId ? { [status.id]: status } : {},
    hosts: {},
  })

  const layout = createLayout({
    kind: 'new',
    agentId,
    projectPath: PROJECT_A.path,
    noProject: false,
  })
  const paneId = layout.focus
  useViewStore.setState({ layout, projectPath: PROJECT_A.path })

  useWorkflowsStore.setState({
    byHost: {
      '': {
        entries: workflowMode ? [SAMPLE_WORKFLOW] : [],
        settings: null,
        loaded: true,
        error: null,
      },
    },
  })

  useWorkflowChoice.setState({
    chosen: workflowMode ? { [PROJECT_A.path]: SAMPLE_WORKFLOW.id } : {},
    modes: { [PROJECT_A.path]: workflowMode ? 'workflow' : 'chat' },
    selections: workflowMode
      ? { [PROJECT_A.path]: { kind: 'library', workflowId: SAMPLE_WORKFLOW.id } }
      : {},
    modelPolicy,
    permissionMode: null,
    stepPins: {},
  })

  return { paneId, useWorkflowChoice }
}

describe('NewSessionView keyboard cycling shortcuts (#3553)', () => {
  it('cycles permission modes on Shift+Tab (skipping Full access) and effort levels on Alt+E in Chat mode', async () => {
    const { container } = setupDom()
    const { paneId } = await setupStores({ agentId: 'claude-code' })
    const NewSessionView = NewSessionViewComponent

    // Keep mockConfig in sync when setOption is called, mirroring useStartConfig updates.
    setOptionMock.mockImplementation(
      (_hostId: string | null, _agentId: AgentId, optionId: string, value: string | boolean) => {
        mockConfig =
          mockConfig?.map((opt) => (opt.id === optionId ? { ...opt, value } : opt)) ?? null
      },
    )

    root = createRoot(container as unknown as Element)
    const renderView = () =>
      act(() => {
        root!.render(
          createElement(NewSessionView, {
            paneId,
            project: PROJECT_A,
            noProject: false,
          }),
        )
      })
    renderView()
    expect(capturedPromptKeyDown).toBeTypeOf('function')

    // Shift+Tab cycles default -> acceptEdits -> plan -> auto -> default, skipping bypassPermissions.
    for (const expected of ['acceptEdits', 'plan', 'auto', 'default']) {
      const event = makeKeyEvent({ key: 'Tab', shiftKey: true })
      act(() => {
        capturedPromptKeyDown!(event)
      })
      expect(event.defaultPrevented).toBe(true)
      expect(setOptionMock).toHaveBeenLastCalledWith(null, 'claude-code', 'mode', expected)
      renderView()
    }

    // From Full access, Shift+Tab returns to the first non-full-access mode.
    mockConfig = claudeConfig('bypassPermissions', 'medium')
    renderView()
    const exitFullEvent = makeKeyEvent({ key: 'Tab', shiftKey: true })
    act(() => {
      capturedPromptKeyDown!(exitFullEvent)
    })
    expect(exitFullEvent.defaultPrevented).toBe(true)
    expect(setOptionMock).toHaveBeenLastCalledWith(null, 'claude-code', 'mode', 'default')

    // Alt+E cycles thought_level in dial order: medium -> high -> default -> low -> medium.
    mockConfig = claudeConfig('default', 'medium')
    renderView()
    for (const expected of ['high', 'default', 'low', 'medium']) {
      const event = makeKeyEvent({ key: 'e', code: 'KeyE', altKey: true })
      act(() => {
        capturedPromptKeyDown!(event)
      })
      expect(event.defaultPrevented).toBe(true)
      expect(setOptionMock).toHaveBeenLastCalledWith(null, 'claude-code', 'thought_level', expected)
      renderView()
    }

    // The approval menu Shift+Tab handler cycles the same permission mode sequence.
    expect(capturedApprovalCycle).toBeTypeOf('function')
    act(() => {
      expect(capturedApprovalCycle!()).toBe(true)
    })
    expect(setOptionMock).toHaveBeenLastCalledWith(null, 'claude-code', 'mode', 'acceptEdits')
  })

  it('cycles workflow permission modes on Shift+Tab while gating Alt+E on manual model policy', async () => {
    const { container } = setupDom()
    const { paneId, useWorkflowChoice } = await setupStores({
      agentId: 'claude-code',
      workflowMode: true,
      modelPolicy: 'auto',
    })
    const NewSessionView = NewSessionViewComponent

    root = createRoot(container as unknown as Element)
    const renderView = () =>
      act(() => {
        root!.render(
          createElement(NewSessionView, {
            paneId,
            project: PROJECT_A,
            noProject: false,
          }),
        )
      })
    renderView()

    // Workflow mode excludes `plan` and skips Full access: default -> accept-edits -> auto -> ask.
    for (const expected of ['accept-edits', 'auto', 'ask'] as const) {
      const event = makeKeyEvent({ key: 'Tab', shiftKey: true })
      act(() => {
        capturedPromptKeyDown!(event)
      })
      expect(event.defaultPrevented).toBe(true)
      expect(useWorkflowChoice.getState().permissionMode).toBe(expected)
      renderView()
    }

    // Approval menu Shift+Tab cycles workflow permission mode too.
    act(() => {
      expect(capturedApprovalCycle!()).toBe(true)
    })
    expect(useWorkflowChoice.getState().permissionMode).toBe('accept-edits')

    // In Workflow Auto model policy, ModelMenu is hidden so Alt+E is not intercepted.
    const autoEffortEvent = makeKeyEvent({ key: 'e', code: 'KeyE', altKey: true })
    act(() => {
      capturedPromptKeyDown!(autoEffortEvent)
    })
    expect(autoEffortEvent.defaultPrevented).toBe(false)
    expect(setOptionMock).not.toHaveBeenCalled()

    // In Workflow Manual model policy, ModelMenu is shown so Alt+E cycles thought_level.
    act(() => {
      useWorkflowChoice.setState({ modelPolicy: 'manual' })
    })
    const manualEffortEvent = makeKeyEvent({ key: 'e', code: 'KeyE', altKey: true })
    act(() => {
      capturedPromptKeyDown!(manualEffortEvent)
    })
    expect(manualEffortEvent.defaultPrevented).toBe(true)
    expect(setOptionMock).toHaveBeenCalledWith(null, 'claude-code', 'thought_level', 'high')

    // Synthetic workflow permission mode (when agent config has no mode option) also cycles safely.
    mockConfig = []
    act(() => {
      useWorkflowChoice.setState({ permissionMode: null })
    })
    renderView()
    for (const expected of ['accept-edits', 'auto', 'ask'] as const) {
      const event = makeKeyEvent({ key: 'Tab', shiftKey: true })
      act(() => {
        capturedPromptKeyDown!(event)
      })
      expect(event.defaultPrevented).toBe(true)
      expect(useWorkflowChoice.getState().permissionMode).toBe(expected)
      renderView()
    }
  })

  it('does not intercept Shift+Tab or Alt+E when no agent or option is available', async () => {
    const { container } = setupDom()
    const { paneId } = await setupStores({ agentId: null })
    mockConfig = null
    const NewSessionView = NewSessionViewComponent

    root = createRoot(container as unknown as Element)
    act(() => {
      root!.render(
        createElement(NewSessionView, {
          paneId,
          project: PROJECT_A,
          noProject: false,
        }),
      )
    })

    const shiftTab = makeKeyEvent({ key: 'Tab', shiftKey: true })
    const altE = makeKeyEvent({ key: 'e', code: 'KeyE', altKey: true })
    act(() => {
      capturedPromptKeyDown!(shiftTab)
      capturedPromptKeyDown!(altE)
    })
    expect(shiftTab.defaultPrevented).toBe(false)
    expect(altE.defaultPrevented).toBe(false)
    expect(capturedApprovalCycle).toBeUndefined()
    expect(setOptionMock).not.toHaveBeenCalled()
  })
})
