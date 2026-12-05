// Regression tests for BotWorkbench white-screen resilience:
// dangling or missing mainSessionId, startup races, offline remote Bots, legacy partial payloads,
// and render-error isolation keeping BotTopBar usable.

import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type BotView } from '@shared/bots'

const {
  hostAtMock,
  sessionsRefreshMock,
  sessionsSetAllMock,
  sessionViewState,
  botsState,
  sessionsState,
  hostsState,
  viewState,
} = vi.hoisted(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size
    },
  })
  const sessionsRefresh = vi.fn(async () => {})
  const sessionsSetAll = vi.fn()
  return {
    hostAtMock: vi.fn(async () => []),
    sessionsRefreshMock: sessionsRefresh,
    sessionsSetAllMock: sessionsSetAll,
    sessionViewState: { shouldThrow: false },
    botsState: {
      byId: {} as Record<string, BotView>,
      homes: {} as Record<string, string | null>,
      requestsById: {},
      channels: [],
      targets: [],
      avatars: {},
      pendingMain: {},
      loaded: true,
      error: null,
      refreshTargets: vi.fn(async () => []),
      listWorkspace: vi.fn(async () => ({
        botId: 'bot-1',
        displayPath: '/tmp/bot-ws',
        currentPath: '',
        totalBytes: 0,
        entries: [],
      })),
      resetMain: vi.fn(async () => {}),
      setPaused: vi.fn(async () => {}),
      sendMain: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
    },
    sessionsState: {
      byId: {} as Record<string, SessionSummary>,
      loaded: true,
      error: null as string | null,
      refresh: sessionsRefresh,
      setAll: sessionsSetAll,
    },
    hostsState: {
      otherHost: null as { id: string; name: string; connection: { state: string } } | null,
    },
    viewState: {
      botManage: null as { botId: string; page: string } | null,
      sideTabs: {} as Record<string, string[]>,
      sidePane: {} as Record<string, string>,
      sidebarCollapsed: false,
    },
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
    i18n: { language: 'en' },
  }),
}))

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
  modLabel: 'Cmd',
  shortcutKeys: (s: string) => s.split('+'),
  formatShortcut: (s: string) => s,
  isMod: () => false,
  fileManagerName: () => 'Finder',
}))

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(async () => []),
  hostAt: (...args: unknown[]) => hostAtMock(...(args as [])),
  botHost: (botId: string) => botsState.homes[botId] ?? null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: Object.assign((selector: (s: typeof botsState) => unknown) => selector(botsState), {
    getState: () => botsState,
  }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (selector: (s: typeof sessionsState) => unknown) => selector(sessionsState),
    { getState: () => sessionsState },
  ),
  archivedBotMainSessions: () => [],
  sessionTitle: (s: { title: string }) => s.title,
}))

vi.mock('@renderer/stores/hosts', () => ({
  useHostsStore: (selector: (s: { status: { self: { name: string } } | null }) => unknown) =>
    selector({ status: { self: { name: 'Local Mac' } } }),
  useLocalHostLabel: (fallback: string) => fallback,
  useOtherHost: () => hostsState.otherHost,
  isAway: (conn: { state: string }) => conn.state !== 'connected',
}))

vi.mock('@renderer/stores/web-host', () => ({
  useWebHostStore: (selector: (s: { host: null }) => unknown) => selector({ host: null }),
}))

vi.mock('@renderer/stores/agents', () => ({
  useAgentsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
  agentsOn: () => ({ byId: {} }),
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/settings', () => ({
  prefersReducedMotion: () => false,
  useSettingsStore: (selector: (s: { settings: { general: { sendKey: string } } }) => unknown) =>
    selector({ settings: { general: { sendKey: 'enter' } } }),
}))

vi.mock('@renderer/stores/view', () => ({
  useViewStore: Object.assign((selector: (s: typeof viewState) => unknown) => selector(viewState), {
    getState: () => viewState,
    setState: () => {},
  }),
  botPanel: (botId: string) => `bot:${botId}`,
  closeBotManage: vi.fn(),
  openBotEditor: vi.fn(),
  openBotManage: vi.fn(),
  seedBotSidePanel: vi.fn(),
}))

vi.mock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))
vi.mock('@renderer/features/shell/header-tools', () => ({ SidePanelButton: () => null }))
vi.mock('@renderer/features/shell/host-away-action', () => ({
  HostAwayAction: () => createElement('span', { 'data-away-action': '' }, 'reconnect'),
}))
vi.mock('@renderer/features/shell/side-panel-area', () => ({
  SidePanelArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
vi.mock('@renderer/features/shell/top-bar', () => ({
  TopBar: ({ children }: { children?: ReactNode }) =>
    createElement('header', { 'data-bot-topbar': '' }, children),
  NoDrag: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { className }, children),
}))
vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: ({ sessionId, header }: { sessionId: string; header?: ReactNode }) => {
    if (sessionViewState.shouldThrow) {
      throw new Error(`SessionView crashed for ${sessionId}`)
    }
    const summary = sessionsState.byId[sessionId]
    if (!summary) return null
    return createElement(
      'div',
      { 'data-session-view': sessionId },
      header,
      createElement('div', { 'data-thread-body': '' }, summary.title),
    )
  },
}))
vi.mock('@renderer/features/session/session-states', () => ({
  ColumnScroller: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-column-scroller': '' }, children),
  ThreadSkeleton: () => createElement('div', { 'data-thread-skeleton': '' }, 'loading-skeleton'),
  FirstMessage: () => createElement('div', { 'data-first-message': '' }),
  StartingComposer: () => createElement('div', { 'data-starting-composer': '' }),
}))
vi.mock('@renderer/components/affect/chat-composer', () => ({
  ChatComposer: ({ foot }: { foot?: ReactNode }) =>
    createElement('div', { 'data-chat-composer': '' }, 'empty-composer', foot),
}))
vi.mock('@renderer/features/session/attachments/drop-overlay', () => ({ DropOverlay: () => null }))
vi.mock('@renderer/features/session/attachments/use-file-drop', () => ({
  useFileDrop: () => ({ handlers: {}, active: false }),
}))
vi.mock('@renderer/features/session/composer/add-menu', () => ({
  useAddMenu: () => ({ sections: [], onAttach: vi.fn() }),
}))
vi.mock('@renderer/features/session/composer/affect-styles', () => ({ TrayStyles: () => null }))
vi.mock('@renderer/features/session/composer/attachments', () => ({ attachmentsBlock: () => null }))
vi.mock('@renderer/features/session/composer/host-chip', () => ({ HostChip: () => null }))
vi.mock('@renderer/features/session/composer/prompt-box', () => ({ PromptBox: () => null }))
vi.mock('@renderer/features/session/composer/send-button', () => ({ SendButton: () => null }))
vi.mock('@renderer/features/session/composer/session-place', () => ({
  BotChatLevelMenu: () => null,
}))
vi.mock('@renderer/features/session/composer/use-blocked-enter', () => ({
  useBlockedEnter: () => ({ refused: null, enter: vi.fn() }),
}))
vi.mock('@renderer/features/session/composer/use-prompt-box', () => ({
  usePromptBox: () => ({
    attachments: [],
    artifacts: [],
    editor: { current: null },
    source: { text: '' },
    error: null,
    addRequest: 0,
    focus: vi.fn(),
    update: vi.fn(),
    take: vi.fn(() => ({ text: '', attachments: [], artifacts: [] })),
    restore: vi.fn(() => () => {}),
  }),
  useBoxText: () => false,
}))
vi.mock('@renderer/features/session/composer/use-slash-commands', () => ({
  useSlashCommands: () => [],
}))
vi.mock('@renderer/hooks/use-scrollbar-gutter', () => ({ useScrollbarGutter: () => 0 }))
vi.mock('@renderer/features/shell/narrow', () => ({
  isNarrowWindow: () => false,
  isPhoneWindow: () => false,
  useNarrowWindow: () => false,
  usePhoneWindow: () => false,
}))
vi.mock('./bot-panel', () => ({ BotPanel: () => null, BotPanelOpenButton: () => null }))
vi.mock('@renderer/features/shell/project-icon', () => ({ ProjectMark: () => null }))
vi.mock('@renderer/lib/use-now', () => ({ useNow: () => 1_700_000_000_000 }))
vi.mock('./agent-model-picker', () => ({ AgentModelPicker: () => null }))
vi.mock('./bot-avatar', () => ({
  BotAvatar: ({ name }: { name: string }) => createElement('span', { 'data-bot-avatar': name }),
}))

import BotWorkbench from './bot-workbench'

class FakeNode {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9

  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  ownerDocument: FakeDocument | null
  attrs = new Map<string, string>()
  style: Record<string, unknown> = {
    setProperty(name: string, value: string) {
      this[name] = value
    },
    removeProperty(name: string) {
      delete this[name]
    },
  }
  dataset: Record<string, string> = {}
  listeners = new Map<string, Set<(event: unknown) => void>>()
  text = ''

  constructor(nodeType: number, nodeName: string, doc: FakeDocument | null) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    if (nodeType === FakeNode.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    this.ownerDocument = doc
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get textContent(): string {
    if (this.nodeType === FakeNode.TEXT_NODE) return this.text
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    if (this.nodeType === FakeNode.TEXT_NODE) {
      this.text = value
      return
    }
    this.childNodes = []
    if (value) this.appendChild(new FakeNode(FakeNode.TEXT_NODE, '#text', this.ownerDocument))
    if (this.childNodes[0]) this.childNodes[0].text = value
  }

  get nodeValue(): string {
    return this.text
  }

  set nodeValue(value: string) {
    this.text = value
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const index = before ? this.childNodes.indexOf(before) : -1
    if (index === -1) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    return child
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child)
    if (index !== -1) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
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

  hasAttr(attr: string): boolean {
    if (this.attrs.has(attr)) return true
    return this.childNodes.some((child) => child.hasAttr(attr))
  }
}

class FakeDocument extends FakeNode {
  body: FakeNode
  documentElement: FakeNode
  activeElement: FakeNode
  defaultView: unknown = null

  constructor() {
    super(FakeNode.DOCUMENT_NODE, '#document', null)
    this.ownerDocument = this
    this.documentElement = new FakeNode(FakeNode.ELEMENT_NODE, 'HTML', this)
    this.body = new FakeNode(FakeNode.ELEMENT_NODE, 'BODY', this)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(FakeNode.ELEMENT_NODE, tag.toUpperCase(), this)
  }

  createElementNS(ns: string, tag: string): FakeNode {
    const node = new FakeNode(FakeNode.ELEMENT_NODE, tag, this)
    node.namespaceURI = ns
    node.tagName = tag
    return node
  }

  createTextNode(value: string): FakeNode {
    const node = new FakeNode(FakeNode.TEXT_NODE, '#text', this)
    node.text = value
    return node
  }

  createComment(value: string): FakeNode {
    const node = new FakeNode(FakeNode.COMMENT_NODE, '#comment', this)
    node.text = value
    return node
  }
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-1',
    name: 'Ops Bot',
    handle: 'ops',
    description: 'Handles ops',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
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

function makeSummary(id: string, title = 'Main Chat'): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/tmp/bot-ws',
    acpSessionId: null,
    status: 'ready',
    title,
    createdAt: 1,
    updatedAt: 2,
    parentId: null,
    origin: 'bot_main',
    description: null,
    routine: null,
    scratch: false,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('BotWorkbench white-screen resilience', () => {
  let doc: FakeDocument
  let container: FakeNode
  let root: Root

  beforeEach(() => {
    doc = new FakeDocument()
    const win = {
      document: doc,
      Node: FakeNode,
      Element: FakeNode,
      HTMLElement: FakeNode,
      SVGElement: FakeNode,
      Document: FakeDocument,
      HTMLIFrameElement: class FakeIFrame extends FakeNode {},
      ShadowRoot: class FakeShadowRoot extends FakeNode {},
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => {
        cb()
        return 0
      },
    }
    doc.defaultView = win
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNode)
    vi.stubGlobal('Element', FakeNode)
    vi.stubGlobal('HTMLElement', FakeNode)
    vi.stubGlobal('SVGElement', FakeNode)
    vi.stubGlobal('Document', FakeDocument)
    vi.stubGlobal('HTMLIFrameElement', win.HTMLIFrameElement)
    vi.stubGlobal('ShadowRoot', win.ShadowRoot)
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as HTMLElement)

    botsState.byId = {}
    botsState.homes = {}
    sessionsState.byId = {}
    sessionsState.loaded = true
    hostsState.otherHost = null
    viewState.botManage = null
    sessionViewState.shouldThrow = false
    hostAtMock.mockReset()
    hostAtMock.mockResolvedValue([])
    sessionsRefreshMock.mockReset()
    sessionsRefreshMock.mockResolvedValue(undefined)
    sessionsSetAllMock.mockReset()
  })

  afterEach(async () => {
    flushSync(() => root.unmount())
    await new Promise((resolve) => setImmediate(resolve))
    vi.unstubAllGlobals()
  })

  it('never renders a blank screen when bot.mainSessionId is missing from sessions store', async () => {
    botsState.byId['bot-dangling'] = makeBot({
      id: 'bot-dangling',
      name: 'Dangling Bot',
      mainSessionId: 'sess-missing',
    })

    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-dangling' }))
    })

    // During one-shot sync, top bar and loading skeleton render (never blank null).
    expect(container.hasAttr('data-bot-topbar')).toBe(true)
    expect(container.textContent).toContain('Dangling Bot')
    expect(container.hasAttr('data-thread-skeleton')).toBe(true)
    expect(sessionsRefreshMock).toHaveBeenCalledTimes(1)

    // After sync completes and session is still gone, falls back to empty composer with top bar intact.
    await flushMicrotasks()
    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-dangling' }))
    })
    expect(container.hasAttr('data-bot-topbar')).toBe(true)
    expect(container.hasAttr('data-chat-composer')).toBe(true)
    expect(container.textContent).toContain('Dangling Bot')
  })

  it('shows top bar + skeleton during startup race and transitions to SessionView once session arrives', () => {
    sessionsState.loaded = false
    botsState.byId['bot-race'] = makeBot({
      id: 'bot-race',
      name: 'Race Bot',
      mainSessionId: 'sess-live',
    })

    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-race' }))
    })
    expect(container.hasAttr('data-bot-topbar')).toBe(true)
    expect(container.hasAttr('data-thread-skeleton')).toBe(true)
    expect(sessionsRefreshMock).not.toHaveBeenCalled()

    // Session summary arrives: switches seamlessly to SessionView.
    sessionsState.loaded = true
    sessionsState.byId['sess-live'] = makeSummary('sess-live', 'Recovered Chat')
    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-race' }))
    })
    expect(container.hasAttr('data-session-view')).toBe(true)
    expect(container.textContent).toContain('Recovered Chat')
  })

  it('shows top bar and offline away banner for an offline remote Bot missing its cached main session', () => {
    botsState.homes['bot-remote'] = 'remote-host-1'
    hostsState.otherHost = {
      id: 'remote-host-1',
      name: 'Office Mac',
      connection: { state: 'offline' },
    }
    botsState.byId['bot-remote'] = makeBot({
      id: 'bot-remote',
      name: 'Remote Bot',
      mainSessionId: 'sess-remote-uncached',
    })

    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-remote' }))
    })

    expect(container.hasAttr('data-bot-topbar')).toBe(true)
    expect(container.hasAttr('data-away-action')).toBe(true)
    expect(container.textContent).toContain('Remote Bot')
    expect(hostAtMock).not.toHaveBeenCalled()
  })

  it('renders cleanly even when passed a partial legacy BotView missing grants and description', () => {
    botsState.byId['bot-partial'] = {
      ...makeBot({ id: 'bot-partial', name: 'Legacy Bot' }),
      description: undefined,
      grants: undefined,
      limits: undefined,
    } as unknown as BotView

    flushSync(() => {
      root.render(createElement(BotWorkbench, { botId: 'bot-partial' }))
    })
    expect(container.hasAttr('data-bot-topbar')).toBe(true)
    expect(container.hasAttr('data-chat-composer')).toBe(true)
    expect(container.textContent).toContain('Legacy Bot')
  })

  it('isolates SessionView render crashes inside ErrorBoundary while keeping BotTopBar usable', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      sessionViewState.shouldThrow = true
      sessionsState.byId['sess-boom'] = makeSummary('sess-boom', 'Broken Thread')
      botsState.byId['bot-boom'] = makeBot({
        id: 'bot-boom',
        name: 'Crash Bot',
        mainSessionId: 'sess-boom',
      })
      botsState.byId['bot-good'] = makeBot({
        id: 'bot-good',
        name: 'Good Bot',
        mainSessionId: null,
      })

      flushSync(() => {
        root.render(createElement(BotWorkbench, { botId: 'bot-boom' }))
      })
      expect(container.hasAttr('data-bot-topbar')).toBe(true)
      expect(container.hasAttr('data-error-boundary')).toBe(true)
      expect(container.textContent).toContain('SessionView crashed for sess-boom')

      // Switching to another Bot automatically clears the boundary.
      sessionViewState.shouldThrow = false
      flushSync(() => {
        root.render(createElement(BotWorkbench, { botId: 'bot-good' }))
      })
      expect(container.hasAttr('data-error-boundary')).toBe(false)
      expect(container.hasAttr('data-chat-composer')).toBe(true)
      expect(container.textContent).toContain('Good Bot')
    } finally {
      errorSpy.mockRestore()
    }
  })
})
