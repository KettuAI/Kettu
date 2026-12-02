// Unit and interaction tests for Bot editor model choice resolution and persistence (#3587):
// - Preserves real `choice.value` (including third-party provider prefixes such as `<route>/<model>`)
//   instead of bare `choice.modelId`.
// - Keeps distinct routes that share the same bare `modelId` separate without deduplicating them away.
// - Matches legacy Bots saved with a bare `modelId` to the real dropdown item when unique, and
//   upgrades them to `choice.value` on save.
// - Refuses to guess when multiple routes expose the same bare `modelId`, falling back to custom input.

import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type BotHostTarget, type BotView } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'
import { buildBotModelChoices, resolveBotModelChoice } from './bot-model-choices'

function lookup(
  catalog: Record<string, unknown>,
  key: string,
  vars?: Record<string, unknown>,
): string {
  const cleanKey = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const value = cleanKey.split('.').reduce<unknown>((current, part) => {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      return (current as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  let text = typeof value === 'string' ? value : cleanKey
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{{${k}}}`, String(v))
    }
  }
  return text
}

const mockAgentOptionsById: Record<string, AgentOptions> = {}

const mockBotsState = {
  byId: {} as Record<string, BotView>,
  homes: {} as Record<string, string | null>,
  requestsById: {},
  channels: [],
  targets: [] as BotHostTarget[],
  avatars: {},
  loaded: true,
  error: null,
  refreshTargets: vi.fn(async () => []),
  checkFolder: vi.fn(),
  create: vi.fn(async (input: Record<string, unknown>) => ({
    id: 'bot-created',
    ...input,
  })),
  update: vi.fn(async (botId: string, changes: Record<string, unknown>) => ({
    id: botId,
    ...changes,
  })),
  remove: vi.fn(),
  uploadAvatar: vi.fn(),
  setPaused: vi.fn(),
  resetMain: vi.fn(),
  sendMain: vi.fn(),
  dispatch: vi.fn(),
  retryPending: vi.fn(),
  cancelRequest: vi.fn(),
  archiveDone: vi.fn(),
  detachSession: vi.fn(),
}

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  windowFrame: 'mac',
  hasBand: false,
  menuCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  hostPlatform: () => 'darwin',
  modLabel: '⌘',
  shortcutKeys: (s: string) => s.split('+'),
  formatShortcut: (s: string) => s,
  isMod: () => false,
  fileManagerName: () => 'Finder',
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      lookup(enBots as unknown as Record<string, unknown>, key, vars),
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(async () => []),
  hostAt: vi.fn(async () => []),
  attachmentHost: () => null,
  artifactHost: () => null,
  learnAttachmentHost: () => {},
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}))

vi.mock('@renderer/stores/agent-options', () => ({
  useAgentOptionsStore: (selector: (s: { byId: Record<string, AgentOptions> }) => unknown) =>
    selector({ byId: mockAgentOptionsById }),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: Object.assign(
    (selector: (s: typeof mockBotsState) => unknown) => selector(mockBotsState),
    { getState: () => mockBotsState },
  ),
  sortedBots: () => [],
  requestsOfBot: () => [],
  isBotBoundToChannel: () => false,
  countBotHistoricalSessions: () => 0,
}))

vi.mock('@renderer/stores/agents', () => ({
  useAgentsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({
      byId: {
        deepseek: {
          id: 'deepseek',
          name: 'DeepSeek Harness',
          disabled: false,
          uninstalled: false,
          capabilities: { mcpHttp: true },
        },
      },
    }),
  agentsOn: () => ({ byId: {} }),
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
  archivedBotMainSessions: () => [],
  sessionTitle: () => 'Main thread',
}))

vi.mock('@renderer/stores/view', () => ({
  useViewStore: (selector: (s: { sidebarCollapsed: boolean; main: { kind: string } }) => unknown) =>
    selector({ sidebarCollapsed: false, main: { kind: 'bot' } }),
  shownSidePane: () => null,
  toggleSidebar: vi.fn(),
  openBot: vi.fn(),
  openBotEditor: vi.fn(),
  openMarketplace: vi.fn(),
  openNewSession: vi.fn(),
  openRoutine: vi.fn(),
  openSession: vi.fn(),
  openArtifact: vi.fn(),
  openArtifactTab: vi.fn(),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown': 'true' }, children),
  DropdownMenuTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown-trigger': 'true' }, render, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-dropdown-content': 'true' }, children),
  DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement(
      'button',
      { type: 'button', 'data-mock-dropdown-item': 'true', onClick },
      children,
    ),
  DropdownMenuSeparator: () => createElement('hr'),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

import BotEditorPage from './bot-editor'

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
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<(event: unknown) => void>>()
  value = ''
  type = ''
  checked = false
  disabled = false

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName
    if (nodeType === FakeNodeBase.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    this.ownerDocument = ownerDocument
  }

  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes = []
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value))
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeDomNode, before: FakeDomNode | null): FakeDomNode {
    if (!before) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(before)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: string): void {
    const str = String(value)
    this.attributes.set(name, str)
    if (name === 'disabled') this.disabled = true
    if (name === 'value') this.value = str
    if (name === 'type') this.type = str
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[key] = str
    }
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'disabled') this.disabled = false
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

  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type)
    const evt = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      target: this as FakeDomNode,
      currentTarget: this as FakeDomNode | FakeDocument,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {},
      ...event,
    }
    let current: FakeDomNode | FakeDocument | null = evt.target
    while (current) {
      evt.currentTarget = current
      const listeners = current.listeners.get(type)
      if (listeners) {
        for (const listener of [...listeners]) listener(evt)
      }
      current =
        current instanceof FakeDomNode ? (current.parentNode ?? current.ownerDocument) : null
    }
    return !evt.defaultPrevented
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: Record<string, unknown> | null = null
  activeElement: FakeDomNode | null = null
  listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor() {
    super()
    this.documentElement = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'html', this)
    this.head = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'head', this)
    this.body = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
  }

  createElementNS(_ns: string, tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
  }

  createTextNode(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this)
    node.nodeValue = text
    return node
  }

  createComment(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.COMMENT_NODE, '#comment', this)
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

function findNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = []
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

const DSH_OPTIONS: AgentOptions = {
  agentId: 'deepseek',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-6.2-astra',
      choices: [
        { value: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', modelId: 'gpt-6.2-astra' },
        {
          value: 'magpie/Responses/deepseek-v4.1-flash-1017',
          name: 'DeepSeek V4.1 Flash',
          modelId: 'Responses/deepseek-v4.1-flash-1017',
        },
        {
          value: 'magpie/deepseek-r1',
          name: 'DeepSeek R1 (Magpie)',
          modelId: 'deepseek-r1',
        },
        {
          value: 'openrouter/deepseek-r1',
          name: 'DeepSeek R1 (OpenRouter)',
          modelId: 'deepseek-r1',
        },
        {
          value: 'legacy/old-model',
          name: 'Old Model',
          modelId: 'old-model',
          older: true,
        },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1000,
}

const CLAUDE_OPTIONS: AgentOptions = {
  agentId: 'claude-code',
  config: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default',
      choices: [
        {
          value: 'default',
          name: 'Default (recommended)',
          modelId: 'claude-opus-4-6',
          shownAs: 'opus',
        },
        { value: 'opus', name: 'Opus', modelId: 'claude-opus-4-6' },
        { value: 'sonnet', name: 'Sonnet', modelId: 'claude-sonnet-4-6' },
      ],
    },
  ],
  levels: {},
  remembered: {},
  observedAt: 1000,
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-3587-ui',
    name: 'DeepSeek Helper',
    handle: 'dshelper',
    description: 'Uses Magpie DeepSeek',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'deepseek',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: DEFAULT_BOT_LIMITS,
    paused: false,
    mainSessionId: null,
    createdAt: 1000,
    updatedAt: 1000,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

describe('buildBotModelChoices and resolveBotModelChoice', () => {
  it('stores real choice.value including third-party route prefixes and keeps duplicate bare modelIds separate', () => {
    const choices = buildBotModelChoices(DSH_OPTIONS)
    expect(choices).toEqual([
      { value: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', modelId: 'gpt-6.2-astra' },
      {
        value: 'magpie/Responses/deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash',
        modelId: 'Responses/deepseek-v4.1-flash-1017',
      },
      {
        value: 'magpie/deepseek-r1',
        name: 'DeepSeek R1 (Magpie)',
        modelId: 'deepseek-r1',
      },
      {
        value: 'openrouter/deepseek-r1',
        name: 'DeepSeek R1 (OpenRouter)',
        modelId: 'deepseek-r1',
      },
    ])
  })

  it('skips shownAs duplicate aliases and matches legacy bare modelId or alias to canonical choice', () => {
    const choices = buildBotModelChoices(CLAUDE_OPTIONS)
    expect(choices.map((c) => c.value)).toEqual(['opus', 'sonnet'])
    expect(resolveBotModelChoice(CLAUDE_OPTIONS, choices, 'claude-opus-4-6')?.value).toBe('opus')
    expect(resolveBotModelChoice(CLAUDE_OPTIONS, choices, 'default')?.value).toBe('opus')
  })

  it('matches a unique legacy bare modelId but refuses ambiguous multi-route bare modelId', () => {
    const choices = buildBotModelChoices(DSH_OPTIONS)
    expect(
      resolveBotModelChoice(DSH_OPTIONS, choices, 'Responses/deepseek-v4.1-flash-1017')?.value,
    ).toBe('magpie/Responses/deepseek-v4.1-flash-1017')
    expect(resolveBotModelChoice(DSH_OPTIONS, choices, 'deepseek-r1')).toBeUndefined()
  })
})

describe('BotEditorPage model selection (#3587)', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    mockBotsState.byId = {}
    mockBotsState.targets = [
      {
        hostId: null,
        name: 'Local Mac',
        platform: 'darwin',
        online: true,
        self: true,
        projects: [],
        agents: [{ id: 'deepseek', name: 'DeepSeek Harness', ready: true, mcp: true }],
        load: { cpuPct: null, memPct: null, workingSessions: 0 },
      },
    ]
    mockAgentOptionsById.deepseek = DSH_OPTIONS

    doc = new FakeDocument()
    const win: Record<string, unknown> = {
      document: doc,
      navigator: { userAgent: 'vitest' },
      innerHeight: 800,
      Node: FakeNodeBase,
      Element: FakeElementBase,
      HTMLElement: FakeElementBase,
      HTMLInputElement: FakeElementBase,
      SVGElement: FakeElementBase,
      Document: FakeDocumentBase,
      HTMLIFrameElement: FakeElementBase,
      ShadowRoot: FakeNodeBase,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('HTMLInputElement', FakeElementBase)
    vi.stubGlobal('SVGElement', FakeElementBase)
    vi.stubGlobal('Document', FakeDocumentBase)
    vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
    vi.stubGlobal('ShadowRoot', FakeNodeBase)
    container = doc.createElement('div')
    doc.body.appendChild(container)
  })

  afterEach(async () => {
    if (root) {
      flushSync(() => root!.unmount())
      root = null
    }
    await new Promise((resolve) => setImmediate(resolve))
    vi.unstubAllGlobals()
  })

  it('saves the real provider-prefixed choice.value when picking a third-party route model', async () => {
    const bot = makeBotView({ model: null })
    mockBotsState.byId[bot.id] = bot

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotEditorPage, { botId: bot.id }))
    })

    const optionButton = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        n.getAttribute('data-mock-dropdown-item') === 'true' &&
        n.textContent.includes('magpie/Responses/deepseek-v4.1-flash-1017'),
    )[0]
    expect(optionButton).toBeDefined()

    flushSync(() => {
      optionButton!.dispatchEvent({ type: 'click' })
    })

    const form = findNodes(container, (n) => n.tagName === 'FORM')[0]!
    flushSync(() => {
      form.dispatchEvent({ type: 'submit' })
    })
    await Promise.resolve()

    expect(mockBotsState.update).toHaveBeenCalledWith(
      bot.id,
      expect.objectContaining({
        agentId: 'deepseek',
        model: 'magpie/Responses/deepseek-v4.1-flash-1017',
      }),
    )
  })

  it('displays a legacy bare modelId as its matched dropdown choice and upgrades it to choice.value on save', async () => {
    const bot = makeBotView({ model: 'Responses/deepseek-v4.1-flash-1017' })
    mockBotsState.byId[bot.id] = bot

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotEditorPage, { botId: bot.id }))
    })

    // Matched to dropdown rather than showing the custom text input.
    const customInputs = findNodes(
      container,
      (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === enBots.editor.model,
    )
    expect(customInputs).toHaveLength(0)

    const modelDropdown = findNodes(
      container,
      (n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === enBots.editor.model,
    )[0]
    expect(modelDropdown).toBeDefined()
    expect(container.textContent).toContain('DeepSeek V4.1 Flash')

    const form = findNodes(container, (n) => n.tagName === 'FORM')[0]!
    flushSync(() => {
      form.dispatchEvent({ type: 'submit' })
    })
    await Promise.resolve()

    expect(mockBotsState.update).toHaveBeenCalledWith(
      bot.id,
      expect.objectContaining({
        model: 'magpie/Responses/deepseek-v4.1-flash-1017',
      }),
    )
  })

  it('keeps an ambiguous legacy bare modelId in custom model input instead of guessing a route', () => {
    const bot = makeBotView({ model: 'deepseek-r1' })
    mockBotsState.byId[bot.id] = bot

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotEditorPage, { botId: bot.id }))
    })

    const customInputs = findNodes(
      container,
      (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === enBots.editor.model,
    )
    expect(customInputs).toHaveLength(1)
    expect(customInputs[0]!.value).toBe('deepseek-r1')
  })
})
