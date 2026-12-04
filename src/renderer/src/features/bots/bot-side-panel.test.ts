// Regression tests for #4004: Bot sessions must never re-open the right side panel on subsequent
// messages, Bot store updates, remounts, or botPanel(botId) -> mainSessionId transitions after the
// user closed the side panel or its Work tab.

import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type BotRequest, type BotView } from '@shared/bots'
import { DEFAULT_SETTINGS } from '@shared/settings'

const { storage, narrowState, botsStoreHolder, sessionsState } = vi.hoisted(() => {
  const map = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size
    },
  })
  return {
    storage: map,
    narrowState: { narrow: false, phone: false },
    botsStoreHolder: {
      byId: {} as Record<string, BotView>,
      homes: {} as Record<string, string | null>,
      requestsById: {} as Record<string, BotRequest>,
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
      refresh: vi.fn(async () => {}),
      setAll: vi.fn(),
    },
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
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
  hostAt: vi.fn(async () => []),
  botHost: (botId: string) => botsStoreHolder.homes[botId] ?? null,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: Object.assign(
    (selector: (s: typeof botsStoreHolder) => unknown) => selector(botsStoreHolder),
    { getState: () => botsStoreHolder },
  ),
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
  useOtherHost: () => null,
  isAway: () => false,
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

vi.mock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))
vi.mock('@renderer/features/shell/header-tools', () => ({ SidePanelButton: () => null }))
vi.mock('@renderer/features/shell/host-away-action', () => ({ HostAwayAction: () => null }))
vi.mock('@renderer/features/shell/side-panel-area', () => ({
  SidePanelArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
vi.mock('@renderer/features/shell/top-bar', () => ({
  TopBar: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  NoDrag: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { className }, children),
}))
vi.mock('@renderer/features/session/session-view', () => ({
  SessionView: ({ sessionId, header }: { sessionId: string; header?: ReactNode }) =>
    createElement('div', { 'data-session-view': sessionId }, header),
}))
vi.mock('@renderer/features/session/session-states', () => ({
  ColumnScroller: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ThreadSkeleton: () => createElement('div', null),
  FirstMessage: () => createElement('div', null),
  StartingComposer: () => createElement('div', null),
}))
vi.mock('@renderer/components/affect/chat-composer', () => ({
  ChatComposer: ({ foot }: { foot?: ReactNode }) => createElement('div', null, foot),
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
  NARROW_WINDOW: '(max-width: 759px)',
  isNarrowWindow: () => narrowState.narrow,
  isPhoneWindow: () => narrowState.phone,
}))
vi.mock('@renderer/features/shell/project-icon', () => ({ ProjectMark: () => null }))
vi.mock('@renderer/lib/use-now', () => ({ useNow: () => 1_700_000_000_000 }))
vi.mock('./agent-model-picker', () => ({ AgentModelPicker: () => null }))
vi.mock('./bot-avatar', () => ({ BotAvatar: () => null }))

import { useSettingsStore } from '@renderer/stores/settings-store'
import {
  botPanel,
  closeSidePanel,
  leaveEmptySidePanel,
  removeSideTab,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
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

function makeSummary(id: string): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/tmp/bot-ws',
    acpSessionId: null,
    status: 'ready',
    title: 'Main Chat',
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
    bot: { botId: 'bot-1', role: 'main' },
  }
}

describe('BotWorkbench side panel seeding and reopen prevention (#4004)', () => {
  let doc: FakeDocument
  let container: FakeNode
  let root: Root

  beforeEach(() => {
    storage.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() {
        return storage.size
      },
    })
    narrowState.narrow = false
    narrowState.phone = false
    botsStoreHolder.byId = {}
    botsStoreHolder.homes = {}
    botsStoreHolder.requestsById = {}
    sessionsState.byId = {}
    useSettingsStore.setState({
      settings: structuredClone(DEFAULT_SETTINGS),
      loaded: true,
    })
    useViewStore.setState({
      botManage: null,
      botPagePanel: null,
      sidePane: {},
      sideLast: {},
      sideTabs: {},
      sideOrder: {},
      sideDocs: {},
      sideDoc: {},
      sideFile: {},
      bottomTerminalOpen: {},
      floatingBoardOpen: {},
      seededBotPanels: {},
      seededBots: {},
      sidePaneMaximized: false,
    })

    doc = new FakeDocument()
    const FakeIFrame = class extends FakeNode {}
    const FakeShadowRoot = class extends FakeNode {}
    const win = {
      document: doc,
      navigator: { userAgent: 'node' },
      location: { href: 'http://localhost/' },
      Node: FakeNode,
      Element: FakeNode,
      HTMLElement: FakeNode,
      SVGElement: FakeNode,
      Document: FakeDocument,
      HTMLIFrameElement: FakeIFrame,
      ShadowRoot: FakeShadowRoot,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      requestAnimationFrame: (cb: () => void) => {
        cb()
        return 0
      },
      cancelAnimationFrame: () => {},
    }
    doc.defaultView = win
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNode)
    vi.stubGlobal('Element', FakeNode)
    vi.stubGlobal('HTMLElement', FakeNode)
    vi.stubGlobal('SVGElement', FakeNode)
    vi.stubGlobal('Document', FakeDocument)
    vi.stubGlobal('HTMLIFrameElement', FakeIFrame)
    vi.stubGlobal('ShadowRoot', FakeShadowRoot)

    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
      await Promise.resolve()
    })
    vi.unstubAllGlobals()
  })

  async function renderBot(botId = 'bot-1'): Promise<void> {
    await act(async () => {
      root.render(createElement(BotWorkbench, { botId }))
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('opens botWork on initial visit when the Bot has work, and keeps collapsed without work or on narrow viewports', async () => {
    // 1. Without work: tabs are registered, side panel stays collapsed.
    botsStoreHolder.byId['bot-empty'] = makeBot({ id: 'bot-empty', todayCount: 0 })
    await renderBot('bot-empty')
    const emptyPanel = botPanel('bot-empty')
    expect(useViewStore.getState().sidePane[emptyPanel]).toBeUndefined()
    expect(useViewStore.getState().sideTabs[emptyPanel]).toEqual(['botWork', 'botMemory'])

    // 2. With work on a wide window: side panel opens on botWork and registers botMemory.
    botsStoreHolder.byId['bot-busy'] = makeBot({
      id: 'bot-busy',
      mainSessionId: 'sess-busy',
      todayCount: 2,
    })
    sessionsState.byId['sess-busy'] = makeSummary('sess-busy')
    await renderBot('bot-busy')
    expect(useViewStore.getState().sidePane['sess-busy']).toBe('botWork')
    expect(useViewStore.getState().sideTabs['sess-busy']).toEqual(['botWork', 'botMemory'])

    // 3. With work on a narrow window: tabs are registered, side panel stays collapsed.
    narrowState.narrow = true
    botsStoreHolder.byId['bot-narrow'] = makeBot({ id: 'bot-narrow', activeCount: 1 })
    await renderBot('bot-narrow')
    const narrowPanel = botPanel('bot-narrow')
    expect(useViewStore.getState().sidePane[narrowPanel]).toBeUndefined()
    expect(useViewStore.getState().sideTabs[narrowPanel]).toEqual(['botWork', 'botMemory'])
  })

  it('never re-opens the side panel on subsequent Bot updates or messages after the user collapses it or closes the botWork tab', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      todayCount: 1,
    })
    sessionsState.byId['sess-1'] = makeSummary('sess-1')
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBe('botWork')

    // Case A: User collapses the side panel.
    closeSidePanel('sess-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()

    // Sending a message updates the Bot object (status, updatedAt, activeCount, todayCount).
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      status: 'running',
      activeCount: 1,
      todayCount: 2,
      updatedAt: 200,
      lastActivityAt: 200,
    })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()

    // Case B: User closes the botWork tab and closes the last tab (with closeSidePanelWithLastTab).
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        appearance: { ...s.settings.appearance, closeSidePanelWithLastTab: true },
      },
    }))
    toggleSidePane('sess-1', 'botWork', true)
    removeSideTab('sess-1', 'botWork')
    removeSideTab('sess-1', 'botMemory')
    leaveEmptySidePanel('sess-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()
    expect(useViewStore.getState().sideTabs['sess-1']).toBeUndefined()

    // Next message arrives and updates BotView again: must NOT re-open or re-add botWork.
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      status: 'idle',
      activeCount: 0,
      todayCount: 3,
      updatedAt: 300,
      lastActivityAt: 300,
    })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()
    expect(useViewStore.getState().sideTabs['sess-1']).toBeUndefined()

    // Navigating away and returning (unmount + remount) must STILL keep the side panel closed.
    await act(async () => {
      root.unmount()
      await Promise.resolve()
    })
    root = createRoot(container as unknown as Element)
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()
    expect(useViewStore.getState().sideTabs['sess-1']).toBeUndefined()
  })

  it('inherits closed state across the botPanel(botId) -> mainSessionId transition on the first message', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: null,
      todayCount: 2,
    })
    const draft = botPanel('bot-1')

    // Initial visit opens botWork on the pre-session Bot panel.
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane[draft]).toBe('botWork')

    // User manually closes the side panel before sending their first message.
    closeSidePanel(draft)
    expect(useViewStore.getState().sidePane[draft]).toBeUndefined()

    // First message creates mainSessionId: panel switches from bot:bot-1 to sess-first.
    sessionsState.byId['sess-first'] = makeSummary('sess-first')
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-first',
      status: 'running',
      todayCount: 2,
      updatedAt: 50,
    })
    await renderBot('bot-1')

    const state = useViewStore.getState()
    expect(state.sidePane['sess-first']).toBeUndefined()
    expect(state.sideLast['sess-first']).toBe('botWork')
    expect(state.sideTabs['sess-first']).toEqual(['botWork', 'botMemory'])

    // Follow-up message updates Bot again: still stays closed.
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-first',
      status: 'running',
      activeCount: 1,
      todayCount: 3,
      updatedAt: 100,
    })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-first']).toBeUndefined()
  })

  it('does not re-open when starting without work, sending first message, and work arrives later', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({ id: 'bot-1', mainSessionId: null, todayCount: 0 })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane[botPanel('bot-1')]).toBeUndefined()

    // First message creates mainSessionId and the Bot immediately dispatches work (hasWork -> true).
    sessionsState.byId['sess-1'] = makeSummary('sess-1')
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      status: 'running',
      activeCount: 1,
      todayCount: 1,
      updatedAt: 10,
    })
    await renderBot('bot-1')

    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()
    expect(useViewStore.getState().sideTabs['sess-1']).toEqual(['botWork', 'botMemory'])
  })

  it('does not re-open the side panel across New topic (resetMain) and a second mainSessionId', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      todayCount: 2,
    })
    sessionsState.byId['sess-1'] = makeSummary('sess-1')
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBe('botWork')

    closeSidePanel('sess-1')
    expect(useViewStore.getState().sidePane['sess-1']).toBeUndefined()

    // Click New topic: mainSessionId resets to null (panel becomes bot:bot-1).
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: null,
      todayCount: 2,
      updatedAt: 20,
    })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane[botPanel('bot-1')]).toBeUndefined()
    expect(useViewStore.getState().sideTabs[botPanel('bot-1')]).toEqual(['botWork', 'botMemory'])

    // Send first message of the new topic: mainSessionId becomes sess-2.
    sessionsState.byId['sess-2'] = makeSummary('sess-2')
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-2',
      status: 'running',
      todayCount: 3,
      updatedAt: 30,
    })
    await renderBot('bot-1')
    expect(useViewStore.getState().sidePane['sess-2']).toBeUndefined()
    expect(useViewStore.getState().sideTabs['sess-2']).toEqual(['botWork', 'botMemory'])
  })

  it('preserves user-chosen open tabs (e.g. files) across botPanel(botId) -> mainSessionId handoff', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({ id: 'bot-1', mainSessionId: null, todayCount: 0 })
    const draft = botPanel('bot-1')
    await renderBot('bot-1')

    toggleSidePane(draft, 'files', true)
    expect(useViewStore.getState().sidePane[draft]).toBe('files')

    sessionsState.byId['sess-1'] = makeSummary('sess-1')
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      todayCount: 1,
      updatedAt: 40,
    })
    await renderBot('bot-1')

    const state = useViewStore.getState()
    expect(state.sidePane['sess-1']).toBe('files')
    expect(state.sidePane[draft]).toBeUndefined()
    expect(state.sideTabs['sess-1']).toEqual(['botWork', 'botMemory', 'files'])
  })

  it('clears stale persisted floatingBoardOpen on Bot mount without auto-opening the side panel', async () => {
    botsStoreHolder.byId['bot-1'] = makeBot({
      id: 'bot-1',
      mainSessionId: 'sess-1',
      todayCount: 0,
    })
    sessionsState.byId['sess-1'] = makeSummary('sess-1')
    useViewStore.setState({
      boardPlacement: 'floating',
      floatingBoardOpen: { 'sess-1': true },
    })

    await renderBot('bot-1')

    const state = useViewStore.getState()
    expect(state.floatingBoardOpen['sess-1']).toBeUndefined()
    expect(state.sidePane['sess-1']).toBeUndefined()
    expect(state.sideTabs['sess-1']).toEqual(['botWork', 'botMemory'])
  })
})
