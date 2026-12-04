import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import { DEFAULT_SETTINGS, type SettingsFile, type SettingsPatch } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'

vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
})

const radioGroupHandlers: Array<(value: string) => void> = []
const openChangeHandlers: Array<(open: boolean) => void> = []
const readFirstOptionsMock = vi.fn<(hostId: string | null, agentId: AgentId) => Promise<void>>(
  async () => {},
)

vi.mock('@renderer/features/session/new-session/prepared', () => ({
  readFirstOptions: (hostId: string | null, agentId: AgentId) =>
    readFirstOptionsMock(hostId, agentId),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({
    children,
    onOpenChange,
  }: {
    children?: ReactNode
    onOpenChange?: (open: boolean) => void
  }) => {
    if (onOpenChange) openChangeHandlers.push(onOpenChange)
    return createElement('div', { 'data-dropdown-menu': '' }, children)
  },
  DropdownMenuTrigger: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('button', { type: 'button', ...rest }, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-content': '' }, children),
  DropdownMenuGroup: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-group': '' }, children),
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-label': '' }, children),
  DropdownMenuItem: ({ children, disabled }: { children?: ReactNode; disabled?: boolean }) =>
    createElement(
      'div',
      { 'data-dropdown-item': '', 'data-disabled': String(!!disabled) },
      children,
    ),
  DropdownMenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children?: ReactNode
    value?: string
    onValueChange?: (value: string) => void
  }) => {
    const index = radioGroupHandlers.length
    if (onValueChange) radioGroupHandlers.push(onValueChange)
    return createElement(
      'div',
      {
        'data-dropdown-radio-group': value ?? '',
        'data-radio-handler-index': onValueChange ? String(index) : '',
      },
      children,
    )
  },
  DropdownMenuRadioItem: ({ children, value }: { children?: ReactNode; value?: string }) =>
    createElement('div', { 'data-dropdown-radio-item': value ?? '' }, children),
  DropdownMenuSeparator: () => createElement('hr', { 'data-dropdown-separator': '' }),
  DropdownMenuSub: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub': '' }, children),
  DropdownMenuSubTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub-trigger': '' }, children),
  DropdownMenuSubContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-dropdown-sub-content': '' }, children),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-mark': agent }),
  AgentTile: ({ agent }: { agent: string }) => createElement('span', { 'data-agent-tile': agent }),
}))

import { i18n } from '@renderer/lib/i18n'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { createAgentsStore } from '@renderer/stores/agents'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import type { SettingsStore } from '@renderer/stores/settings'
import { matches, type RowDef } from './model'
import { DefaultStepAgentChoice } from './workflow-rows'

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
  [key: string]: unknown
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  documentElement: FakeNode
  head: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  addEventListener(): void
  removeEventListener(): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  matchMedia(query: string): { matches: boolean }
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  addEventListener(): void
  removeEventListener(): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase implements FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[] = []
  parentNode: FakeNode | null = null
  ownerDocument: FakeDocument | null
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>();
  [key: string]: unknown

  constructor(name: string, nodeType: number, owner: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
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

  getAttributeNames(): string[] {
    return [...this.attributes.keys()]
  }

  hasAttribute(attr: string): boolean {
    return this.attributes.has(attr)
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

  addEventListener(): void {}
  removeEventListener(): void {}

  getRootNode(): FakeDocument | FakeNode {
    return this.ownerDocument ?? this
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    if (this.tagName === 'STYLE') return ''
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

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const makeNode = (name: string, nodeType: number, owner: FakeDocument | null): FakeNode =>
    new FakeDomNode(name, nodeType, owner)
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    head: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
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
  const html = makeNode('html', 1, doc)
  const head = makeNode('head', 1, doc)
  const body = makeNode('body', 1, doc)
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body
  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    matchMedia: () => ({ matches: false }),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener(): void {},
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) walk(child)
  }
  walk(root)
  return out
}

function makeAgent(id: AgentId, name: string, overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    name,
    harnessId: harnessOf(id),
    harnessName: name,
    isDefault: !id.includes('~'),
    registered: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: null,
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: id,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: false,
      listSessions: false,
      resumeSession: false,
      closeSession: false,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

function makeScope(
  statuses: AgentStatus[],
  overrides?: {
    hostId?: string | null
    workflow?: Partial<SettingsFile['workflow']>
  },
): HostScope & { updateSpy: ReturnType<typeof vi.fn<(patch: SettingsPatch) => Promise<void>>> } {
  const request = vi.fn(() => Promise.resolve([])) as unknown as HostScope['request']
  const useScopedAgentsStore = createAgentsStore(request)
  useScopedAgentsStore.getState().setAll(statuses)
  const settings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  if (overrides?.workflow) {
    Object.assign(settings.workflow, overrides.workflow)
  }
  const updateSpy = vi.fn<(patch: SettingsPatch) => Promise<void>>(async () => {})
  const useScopedSettingsStore = create<SettingsStore>()(() => ({
    settings,
    loaded: true,
    update: updateSpy,
  }))
  return {
    ...LOCAL_SCOPE,
    hostId: overrides?.hostId ?? null,
    request,
    useAgentsStore: useScopedAgentsStore,
    useSettingsStore: useScopedSettingsStore,
    updateSpy,
  }
}

const CODEX_OPTIONS: AgentOptions = {
  agentId: 'codex',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.5',
      choices: [
        { value: 'gpt-5.5', name: 'GPT-5.5' },
        { value: 'gpt-5.5-mini', name: 'GPT-5.5 mini' },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1,
}

const CLAUDE_OPTIONS: AgentOptions = {
  agentId: 'claude-code',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-sonnet-4-6',
      choices: [
        { value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' },
        { value: 'claude-opus-4-6', name: 'Opus 4.6' },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1,
}

describe('agents.workflow.defaultStepAgent catalog, search and selector (#3466)', () => {
  const row: RowDef = {
    id: 'workflow-default-step-agent',
    setting: 'agents.workflow-default-step-agent',
    render: () => null,
  }
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedGlobals = {
    HTMLElement: globalThis.HTMLElement,
    HTMLButtonElement: globalThis.HTMLButtonElement,
    SVGElement: globalThis.SVGElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Document: globalThis.Document,
  }
  let container: FakeNode
  let root: Root | null = null

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    radioGroupHandlers.length = 0
    openChangeHandlers.length = 0
    readFirstOptionsMock.mockClear()
    await i18n.changeLanguage('en')
    useAgentOptionsStore.setState({ byId: {}, hosts: {}, firstReads: {} })
    const dom = createFakeDom()
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: FakeElementBase,
      HTMLButtonElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Element: FakeElementBase,
      Node: FakeNodeBase,
      Document: FakeDocumentBase,
    })
    container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    useAgentOptionsStore.setState({ byId: {}, hosts: {}, firstReads: {} })
    await i18n.changeLanguage('en')
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    Object.assign(globalThis, {
      window: savedWindow,
      document: savedDocument,
      ...savedGlobals,
    })
  })

  it('registers in settings-catalog and matches English and Simplified Chinese queries', async () => {
    expect(CATALOG['agents.workflow-default-step-agent']).toEqual({
      section: 'agents',
      row: 'workflow-default-step-agent',
      group: 'agents.workflow.group',
      name: 'agents.workflow.defaultStepAgent.name',
      description: 'agents.workflow.defaultStepAgent.description',
      keywords: 'agents.workflow.defaultStepAgent.keywords',
      part: 'host',
      kind: 'info',
    })

    await i18n.changeLanguage('en')
    for (const query of ['default step agent', 'workflow', 'follow starting session', 'pinned']) {
      expect(matches(row, query), `en query "${query}"`).toBe(true)
    }

    await i18n.changeLanguage('zh-CN')
    for (const query of ['步骤默认智能体', '工作流', '跟随发起会话', '固定指定', '自动挑选']) {
      expect(matches(row, query), `zh-CN query "${query}"`).toBe(true)
    }
  })

  it('defaults to Auto, lists every enabled harness including Antigravity/OpenCode/non-MCP Pi, and switches between auto, session and pinned', async () => {
    const AGY_OPTIONS: AgentOptions = {
      agentId: 'antigravity',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gemini-2.5-pro',
          choices: [{ value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    const OPENCODE_OPTIONS: AgentOptions = {
      agentId: 'opencode',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'deepseek-r1',
          choices: [{ value: 'deepseek-r1', name: 'DeepSeek R1' }],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: 1,
    }
    useAgentOptionsStore.setState({
      byId: {
        'claude-code': CLAUDE_OPTIONS,
        codex: CODEX_OPTIONS,
        antigravity: AGY_OPTIONS,
        opencode: OPENCODE_OPTIONS,
      },
    })
    const scope = makeScope([
      makeAgent('claude-code', 'Claude Code'),
      makeAgent('codex', 'Codex'),
      makeAgent('antigravity', 'Antigravity'),
      makeAgent('opencode', 'OpenCode'),
      makeAgent('pi', 'Pi', { kettuServer: { runs: false, active: false } }),
      makeAgent('cline', 'Cline', { disabled: true }),
    ])

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(DefaultStepAgentChoice, { label: 'Default step agent' }),
        ),
      )
    })

    const trigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(trigger.textContent).toContain(enSettings.agents.workflow.defaultStepAgent.auto)

    // Every enabled harness with cached models appears as a pinned submenu; disabled agents are hidden.
    const subTriggers = findAll(container, (node) =>
      node.hasAttribute('data-dropdown-sub-trigger'),
    ).map((node) => node.textContent)
    expect(subTriggers).toEqual(['Claude Code', 'Codex', 'OpenCode', 'Antigravity'])
    expect(container.textContent).toContain('Pi')
    expect(container.textContent).not.toContain('Cline')

    // Opening the menu triggers readFirstOptions for every enabled agent (including Pi without Kettu MCP).
    await act(async () => {
      openChangeHandlers.at(-1)?.(true)
    })
    expect(readFirstOptionsMock).toHaveBeenCalledWith(null, 'claude-code')
    expect(readFirstOptionsMock).toHaveBeenCalledWith(null, 'codex')
    expect(readFirstOptionsMock).toHaveBeenCalledWith(null, 'antigravity')
    expect(readFirstOptionsMock).toHaveBeenCalledWith(null, 'opencode')
    expect(readFirstOptionsMock).toHaveBeenCalledWith(null, 'pi')
    expect(readFirstOptionsMock).not.toHaveBeenCalledWith(null, 'cline')

    // Switch to Follow starting session via top-level radio group.
    const groups = findAll(container, (node) => node.hasAttribute('data-dropdown-radio-group'))
    const topHandler =
      radioGroupHandlers[Number(groups[0]!.getAttribute('data-radio-handler-index'))]
    await act(async () => {
      topHandler?.('session')
    })
    expect(scope.updateSpy).toHaveBeenCalledWith({
      workflow: { defaultStepAgent: { mode: 'session' } },
    })

    // Pick a dedicated pinned agent and model via Codex submenu radio group.
    const codexSubGroup = groups[2]!
    const codexHandler =
      radioGroupHandlers[Number(codexSubGroup.getAttribute('data-radio-handler-index'))]
    await act(async () => {
      codexHandler?.('codex\0gpt-5.5-mini')
    })
    expect(scope.updateSpy).toHaveBeenCalledWith({
      workflow: {
        defaultStepAgent: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      },
    })

    // Render pinned value in Chinese and verify reverting back to auto.
    await i18n.changeLanguage('zh-CN')
    const pinnedScope = makeScope([makeAgent('codex', 'Codex')], {
      workflow: {
        defaultStepAgent: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      },
    })
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: pinnedScope },
          createElement(DefaultStepAgentChoice, {
            label: zhSettings.agents.workflow.defaultStepAgent.name,
          }),
        ),
      )
    })

    const pinnedTrigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(pinnedTrigger.textContent).toContain('Codex · GPT-5.5 mini')
    expect(
      findAll(pinnedTrigger, (node) => node.getAttribute('data-agent-mark') === 'codex'),
    ).toHaveLength(1)

    const revertGroup = findAll(container, (node) =>
      node.hasAttribute('data-dropdown-radio-group'),
    )[0]!
    const revertHandler =
      radioGroupHandlers[Number(revertGroup.getAttribute('data-radio-handler-index'))]
    await act(async () => {
      revertHandler?.('auto')
    })
    expect(pinnedScope.updateSpy).toHaveBeenCalledWith({
      workflow: { defaultStepAgent: { mode: 'auto' } },
    })
  })

  it('uses the scoped remote host options and agents when editing a remote host', async () => {
    useAgentOptionsStore.setState({
      byId: {},
      hosts: {
        'remote-1': {
          'claude-code~work': { ...CLAUDE_OPTIONS, agentId: 'claude-code~work' },
        },
      },
    })
    const remoteScope = makeScope([makeAgent('claude-code~work', 'Remote Claude')], {
      hostId: 'remote-1',
      workflow: {
        defaultStepAgent: {
          mode: 'pinned',
          agentId: 'claude-code~work',
          model: 'claude-opus-4-6',
        },
      },
    })

    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: remoteScope },
          createElement(DefaultStepAgentChoice, { label: 'Default step agent' }),
        ),
      )
    })

    const trigger = findAll(container, (node) => node.tagName === 'BUTTON')[0]!
    expect(trigger.textContent).toContain('Remote Claude · Opus 4.6')

    await act(async () => {
      openChangeHandlers.at(-1)?.(true)
    })
    expect(readFirstOptionsMock).toHaveBeenCalledWith('remote-1', 'claude-code~work')
  })

  it('surfaces fallback warnings when the pinned agent or model becomes unavailable', async () => {
    const missingAgentScope = makeScope([makeAgent('claude-code', 'Claude Code')], {
      workflow: {
        defaultStepAgent: { mode: 'pinned', agentId: 'codex', model: 'gpt-5.5-mini' },
      },
    })
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: missingAgentScope },
          createElement(DefaultStepAgentChoice, { label: 'Default step agent' }),
        ),
      )
    })
    expect(container.textContent).toContain('Codex is unavailable — falls back to Auto')

    useAgentOptionsStore.setState({ byId: { codex: CODEX_OPTIONS } })
    const missingModelScope = makeScope([makeAgent('codex', 'Codex')], {
      workflow: {
        defaultStepAgent: { mode: 'pinned', agentId: 'codex', model: 'retired-model' },
      },
    })
    await act(async () => {
      root!.render(
        createElement(
          HostScopeContext.Provider,
          { value: missingModelScope },
          createElement(DefaultStepAgentChoice, { label: 'Default step agent' }),
        ),
      )
    })
    expect(container.textContent).toContain(
      'retired-model is unavailable on Codex — falls back to Auto',
    )
  })
})
