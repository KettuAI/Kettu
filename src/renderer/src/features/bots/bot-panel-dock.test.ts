// Interaction tests for the F2 bottom-docked not-done drawer, single-item bar, inline undo bar,
// done-today hover dismiss, and task detail error card / retry / dismiss actions.

import { createElement, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotRequest, type BotView } from '@shared/bots'

const NOW = new Date(2026, 11, 5, 14, 0, 0).getTime()

const {
  botsStoreHolder,
  toastMock,
  retryMock,
  cancelMock,
  cleanupMock,
  archiveMock,
  unarchiveMock,
} = vi.hoisted(() => {
  const retry = vi.fn<(id: string) => Promise<BotRequest>>()
  const cancel = vi.fn<(id: string) => Promise<BotRequest>>()
  const cleanup = vi.fn<(botId: string, ids: readonly string[]) => Promise<BotRequest[]>>()
  const archive = vi.fn<(botId: string, ids: readonly string[]) => Promise<BotRequest[]>>()
  const unarchive = vi.fn<(botId: string, ids: readonly string[]) => Promise<BotRequest[]>>()
  return {
    toastMock: vi.fn(),
    retryMock: retry,
    cancelMock: cancel,
    cleanupMock: cleanup,
    archiveMock: archive,
    unarchiveMock: unarchive,
    botsStoreHolder: {
      byId: {} as Record<string, BotView>,
      homes: {} as Record<string, string | null>,
      requestsById: {} as Record<string, BotRequest>,
      channels: [],
      remoteChannels: {},
      targets: [],
      memoryProposals: {} as Record<string, unknown[]>,
      syncedAt: {} as Record<string, number>,
      loadMemoryProposals: vi.fn(async () => {}),
      retryPending: retry,
      cancelRequest: cancel,
      cleanupRequests: cleanup,
      moveToFront: vi.fn(async (id: string) => botsStoreHolder.requestsById[id]!),
      moveRequest: vi.fn(async (id: string) => botsStoreHolder.requestsById[id]!),
      archiveRequests: archive,
      unarchiveRequests: unarchive,
      showChat: vi.fn(),
    },
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && Object.keys(params).length > 0 ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => NOW,
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/host-paths', () => ({
  hostOfPath: () => null,
  onHost: (_hostId: string | null, p: string) => p,
}))

vi.mock('@renderer/stores/bots', () => ({
  requestsOfBot: (requestsById: Record<string, BotRequest>, botId: string) =>
    Object.values(requestsById)
      .filter((req) => req.botId === botId)
      .sort((a, b) => b.createdAt - a.createdAt),
  useBotsStore: Object.assign(
    (selector: (s: typeof botsStoreHolder) => unknown) => selector(botsStoreHolder),
    { getState: () => botsStoreHolder },
  ),
}))

vi.mock('@renderer/stores/bot-panel', () => ({
  useBotPanelStore: (
    selector: (s: { view: Record<string, 'tasks' | 'memory' | 'space'>; focus: null }) => unknown,
  ) => selector({ view: {}, focus: null }),
  setBotPanelOpen: vi.fn(),
  setBotPanelOverlay: vi.fn(),
  setBotPanelView: vi.fn(),
  setBotRecord: vi.fn(),
  takeBotTaskFocus: vi.fn(),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/routines', () => ({
  useRoutinesStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/tasks', () => ({
  useTasksStore: (
    selector: (s: { summaries: Record<string, unknown>; hosts: Record<string, null> }) => unknown,
  ) => selector({ summaries: {}, hosts: {} }),
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: vi.fn(),
  openTask: vi.fn(),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) => createElement('span', { 'data-agent': agent }),
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: () => createElement('div', { 'data-seg': '' }),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuGroup: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
  DropdownMenuLabel: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
  DropdownMenuSeparator: () => createElement('hr'),
  DropdownMenuTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render ? createElement('span', null, render, children) : createElement('span', null, children),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))

vi.mock('@renderer/features/session/turn-dots', () => ({
  TurnDots: () => createElement('span', { 'data-turn-dots': '' }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => createElement('span', { 'data-glyph': '' }),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PanelButton: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
  PaneIcon: () => createElement('span'),
  PaneSpinner: () => createElement('span'),
}))

vi.mock('@renderer/features/tasks/task-menu', () => ({
  CancelTaskDialog: () => null,
}))

vi.mock('./bot-avatar', () => ({
  BotAvatar: () => createElement('span'),
}))

vi.mock('./bot-last-sync', () => ({
  useBotLastSync: () => ({ at: null }),
}))

vi.mock('./bot-last-sync-line', () => ({
  BotLastSyncShort: () => null,
}))

vi.mock('./bot-panel-views', () => ({
  BotMemoryView: () => null,
  BotSpaceView: () => null,
}))

vi.mock('./bot-space-store', () => ({
  useSpaceFileCount: () => null,
}))

vi.mock('./bot-task-extras', () => ({
  useBotTaskExtras: () => [],
}))

vi.mock('./copy-work-session-dialog', () => ({
  CopyWorkSessionDialog: () => null,
}))

vi.mock('./reveal-request', () => ({
  revealBotRequest: vi.fn(),
}))

import { BotPanel } from './bot-panel'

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
  disabled = false
  type = ''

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
    if (name === 'disabled') this.disabled = true
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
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

  closest(selector: string): FakeNode | null {
    const wanted = selector.toUpperCase()
    if (this.tagName === wanted) return this
    for (let cur = this.parentNode; cur; cur = cur.parentNode) {
      if (cur.tagName === wanted) return cur
    }
    return null
  }

  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    if (predicate(this)) out.push(this)
    for (const child of this.childNodes) out.push(...child.findAll(predicate))
    return out
  }

  find(predicate: (node: FakeNode) => boolean): FakeNode | null {
    return this.findAll(predicate)[0] ?? null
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

function reactProps(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'))
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {}
}

function hasClass(node: FakeNode, name: string): boolean {
  const cls = node.getAttribute('class') ?? (reactProps(node).className as string | undefined) ?? ''
  return cls.split(/\s+/).includes(name)
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

async function clickNode(node: FakeNode): Promise<void> {
  const onClick = reactProps(node).onClick as ((event: { target: FakeNode }) => void) | undefined
  if (!onClick) throw new Error(`No onClick handler on ${node.nodeName}`)
  flushSync(() => onClick({ target: node }))
  await flushMicrotasks()
}

function makeBot(): BotView {
  return {
    id: 'bot-dev',
    name: 'Dev',
    handle: 'dev',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: 'sess-main',
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 3,
    memoryCount: 0,
    lastActivityAt: null,
  }
}

function makeRequest(id: string, overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id,
    botId: 'bot-dev',
    title: `Job ${id}`,
    prompt: `Prompt ${id}`,
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'Studio Mac',
    targetPlatform: 'darwin',
    projectPath: '/work/kettu',
    projectName: 'kettu',
    agentId: 'claude-code',
    model: null,
    scope: { level: 'commands', web: true },
    worktree: false,
    branch: null,
    sessionId: `work-${id}`,
    status: 'failed',
    summary: null,
    error: "You've hit your usage limit.",
    dedupKey: null,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    startedAt: NOW - 55_000,
    endedAt: NOW - 30_000,
    archivedAt: null,
    ...overrides,
  }
}

describe('BotPanel F2 bottom-docked not-done drawer', () => {
  let doc: FakeDocument
  let container: FakeNode
  let root: Root
  const bot = makeBot()

  function renderPanel(): void {
    flushSync(() => {
      root.render(createElement(BotPanel, { bot, offlineHost: null, overlay: false }))
    })
  }

  beforeEach(() => {
    botsStoreHolder.byId = { [bot.id]: bot }
    botsStoreHolder.homes = { [bot.id]: null }
    botsStoreHolder.requestsById = {}
    toastMock.mockReset()
    retryMock.mockReset()
    cancelMock.mockReset()
    cleanupMock.mockReset()
    archiveMock.mockReset()
    unarchiveMock.mockReset()

    cancelMock.mockImplementation(async (id) => {
      const req = botsStoreHolder.requestsById[id]!
      const next: BotRequest = { ...req, status: 'cancelled', endedAt: NOW }
      botsStoreHolder.requestsById[id] = next
      return next
    })
    cleanupMock.mockImplementation(async (_botId, ids) => {
      const updated: BotRequest[] = []
      for (const id of ids) {
        const req = botsStoreHolder.requestsById[id]
        if (req) {
          const next: BotRequest = { ...req, archivedAt: NOW }
          botsStoreHolder.requestsById[id] = next
          updated.push(next)
        }
      }
      return updated
    })

    archiveMock.mockImplementation(async (_botId, ids) => {
      const updated: BotRequest[] = []
      for (const id of ids) {
        const req = botsStoreHolder.requestsById[id]
        if (req) {
          const next = { ...req, archivedAt: NOW }
          botsStoreHolder.requestsById[id] = next
          updated.push(next)
        }
      }
      return updated
    })
    unarchiveMock.mockImplementation(async (_botId, ids) => {
      const updated: BotRequest[] = []
      for (const id of ids) {
        const req = botsStoreHolder.requestsById[id]
        if (req) {
          const next = { ...req, archivedAt: null }
          botsStoreHolder.requestsById[id] = next
          updated.push(next)
        }
      }
      return updated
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
    }
    doc.defaultView = win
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
    flushSync(() => root.unmount())
    await flushMicrotasks()
    vi.unstubAllGlobals()
  })

  it('keeps not-done jobs out of the main list, expands the bottom sheet, dismisses all, and restores via undo', async () => {
    const done1 = makeRequest('d1', { status: 'delivered', error: null, title: 'Shipped fix' })
    const fail1 = makeRequest('f1', { error: "You've hit your usage limit." })
    const fail2 = makeRequest('f2', { error: 'git worktree add: already checked out' })
    botsStoreHolder.requestsById = { d1: done1, f1: fail1, f2: fail2 }
    renderPanel()

    // Main scroll area only contains the done-today group, never a top not-done section.
    const mainScroll = container.find((n) => hasClass(n, 'kbp-scroll'))!
    expect(mainScroll.textContent).toContain('Shipped fix')
    expect(mainScroll.textContent).not.toContain('tasks.groups.notDone')

    // Collapsed dock bar summarizes the two failures and starts closed.
    const body = container.find((n) => hasClass(n, 'kbp-body'))!
    expect(body.getAttribute('data-sheet')).toBe('closed')
    const dockBar = container.find((n) => hasClass(n, 'kbp-dock__bar'))!
    expect(dockBar.textContent).toContain('tasks.notDoneCount:{"count":2}')
    expect(dockBar.textContent).toContain('tasks.reasons.usageLimit')
    expect(dockBar.textContent).toContain('tasks.reasons.worktree')

    // Click "View" to expand upward sheet, then click scrim to close.
    const inspectBtn = container.find((n) => hasClass(n, 'kbp-dock__bar-act'))!
    await clickNode(inspectBtn)
    expect(body.getAttribute('data-sheet')).toBe('open')

    const scrim = container.find((n) => hasClass(n, 'kbp-scrim'))!
    await clickNode(scrim)
    expect(body.getAttribute('data-sheet')).toBe('closed')

    // Dismiss all via the collapsed bar's X button; dock vanishes and undo bar takes its place.
    const dismissAllBtn = container.find((n) => hasClass(n, 'kbp-dock__bar-x'))!
    await clickNode(dismissAllBtn)
    renderPanel()
    expect(archiveMock).toHaveBeenCalledWith('bot-dev', ['f1', 'f2'])
    expect(container.find((n) => hasClass(n, 'kbp-dock'))).toBeNull()

    const undoBar = container.find((n) => hasClass(n, 'kbp-toast-bar'))!
    expect(undoBar.textContent).toContain('tasks.dismissedNotDone:{"count":2}')

    // Click Undo to restore both not-done requests.
    const undoBtn = container.find((n) => hasClass(n, 'kbp-toast-bar__undo'))!
    await clickNode(undoBtn)
    renderPanel()
    expect(unarchiveMock).toHaveBeenCalledWith('bot-dev', ['f1', 'f2'])
    expect(container.find((n) => hasClass(n, 'kbp-toast-bar'))).toBeNull()
    expect(container.find((n) => hasClass(n, 'kbp-dock__bar'))).not.toBeNull()
  })

  it('shows the single-item dock directly for 1 failure and opens detail with error card, retry, and dismiss', async () => {
    const fail1 = makeRequest('f1', {
      title: 'Sync CNB mirror',
      error: 'BadRequestError: upstream 502',
    })
    botsStoreHolder.requestsById = { f1: fail1 }
    renderPanel()

    const single = container.find((n) => hasClass(n, 'kbp-dock__single'))!
    expect(single.textContent).toContain('Sync CNB mirror')
    expect(container.find((n) => hasClass(n, 'kbp-dock__sheet'))).toBeNull()

    // Clicking the single-item strip opens TaskDetail with the full error card and Retry / Dismiss.
    await clickNode(single)
    const errCard = container.find((n) => hasClass(n, 'kbp-err'))!
    expect(errCard.textContent).toContain('BadRequestError: upstream 502')

    const buttons = container.findAll((n) => n.tagName === 'BUTTON')
    const retryBtn = buttons.find((b) => b.textContent.includes('tasks.retry'))!
    retryMock.mockResolvedValueOnce({ ...fail1, status: 'queued' })
    await clickNode(retryBtn)
    expect(retryMock).toHaveBeenCalledWith('f1')

    const cleanupBtn = buttons.find((b) => b.textContent.includes('tasks.cleanup'))!
    await clickNode(cleanupBtn)
    renderPanel()
    expect(cleanupMock).toHaveBeenCalledWith('bot-dev', ['f1'])
    // 无未交付工作树的终态任务直接清理并返回列表，给出已清理提示。
    expect(container.find((n) => hasClass(n, 'kbp-err'))).toBeNull()
    expect(toastMock).toHaveBeenCalledWith('tasks.cleanedOne')
  })

  it('supports dismissing a done-today row via its hover X button', async () => {
    const done1 = makeRequest('d1', { status: 'delivered', error: null, title: 'Merged PR #4136' })
    botsStoreHolder.requestsById = { d1: done1 }
    renderPanel()

    const dismissX = container.find((n) => hasClass(n, 'kbp-mini-x'))!
    await clickNode(dismissX)
    renderPanel()
    expect(archiveMock).toHaveBeenCalledWith('bot-dev', ['d1'])
    expect(container.find((n) => hasClass(n, 'kbp-toast-bar'))).not.toBeNull()
  })

  it('带未交付工作树的失败任务清理前在底栏原地展开确认条，支持取消与二次确认', async () => {
    const failWt = makeRequest('f-wt', {
      title: 'Fix webhook 502',
      worktree: true,
      branch: 'bot/fix-502',
      error: 'APIError: 502 Bad Gateway',
    })
    botsStoreHolder.requestsById = { 'f-wt': failWt }
    renderPanel()

    const single = container.find((n) => hasClass(n, 'kbp-dock__single'))!
    await clickNode(single)

    // 顶栏应显示「打开会话」和「复制」，底栏显示「再试一次」和「清理任务」。
    const topTools = container.find((n) => hasClass(n, 'kbp-subbar__tools'))!
    expect(topTools.textContent).toContain('tasks.openSession')
    expect(topTools.textContent).toContain('tasks.copyShort')

    const cleanupBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.cleanup'))!
    await clickNode(cleanupBtn)

    // 尚未直接调用清理 RPC，先展示原地确认条且提示分支名。
    expect(cleanupMock).not.toHaveBeenCalled()
    const confirmBar = container.find((n) => hasClass(n, 'kbp-td-confirm'))!
    expect(confirmBar.textContent).toContain('tasks.cleanupConfirmWorktree')
    expect(confirmBar.textContent).toContain('bot/fix-502')

    // 点击取消收起确认条，恢复常规底栏。
    const cancelConfirm = confirmBar
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.cancelAction'))!
    await clickNode(cancelConfirm)
    expect(container.find((n) => hasClass(n, 'kbp-td-confirm'))).toBeNull()
    expect(cleanupMock).not.toHaveBeenCalled()

    // 再次点击清理并确认，调用 cleanupRequests 并返回列表。
    const cleanupAgain = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.cleanup'))!
    await clickNode(cleanupAgain)
    const confirmSubmit = container
      .find((n) => hasClass(n, 'kbp-td-confirm'))!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.confirmCleanup'))!
    await clickNode(confirmSubmit)
    renderPanel()

    expect(cleanupMock).toHaveBeenCalledWith('bot-dev', ['f-wt'])
    expect(container.find((n) => hasClass(n, 'kbp-td-shell'))).toBeNull()
  })

  it('无审批卡的中断待恢复任务显示续跑与停止清理入口，并支持确认清理', async () => {
    const interrupted = makeRequest('w-cut', {
      title: 'Migrate API schema',
      status: 'waiting_user',
      error: null,
      endedAt: null,
      worktree: true,
      branch: 'bot/schema',
    })
    botsStoreHolder.requestsById = { 'w-cut': interrupted }
    renderPanel()

    // 列表行展示「中断待恢复」与悬停「继续」按钮。
    const row = container.find((n) => hasClass(n, 'kbp-row'))!
    expect(row.textContent).toContain('tasks.interrupted')
    expect(row.textContent).toContain('tasks.resumeShort')

    // 点进详情页：展示中断说明卡、底栏「继续执行」和「停止并清理」。
    await clickNode(row)
    const alertCard = container.find((n) => hasClass(n, 'kbp-err'))!
    expect(alertCard.textContent).toContain('tasks.interruptedTitle')

    const resumeBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.resume'))!
    retryMock.mockResolvedValueOnce({ ...interrupted, status: 'running' })
    await clickNode(resumeBtn)
    expect(retryMock).toHaveBeenCalledWith('w-cut')

    const stopCleanupBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.stopAndCleanup'))!
    await clickNode(stopCleanupBtn)
    const confirmBtn = container
      .find((n) => hasClass(n, 'kbp-td-confirm'))!
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.confirmStopCleanup'))!
    await clickNode(confirmBtn)
    renderPanel()
    expect(cleanupMock).toHaveBeenCalledWith('bot-dev', ['w-cut'])
  })

  it('原会话丢失的失败任务自动隐藏顶栏打开会话，并提供重新发起与清理任务', async () => {
    const lost = makeRequest('f-lost', {
      title: 'Audit deps',
      status: 'failed',
      sessionId: null,
      error: 'Work session no longer exists.',
    })
    botsStoreHolder.requestsById = { 'f-lost': lost }
    renderPanel()

    const single = container.find((n) => hasClass(n, 'kbp-dock__single'))!
    await clickNode(single)

    // 原会话丢失时顶栏不出现「打开会话」和「复制」。
    const topTools = container.find((n) => hasClass(n, 'kbp-subbar__tools'))!
    expect(topTools.textContent).not.toContain('tasks.openSession')
    expect(topTools.textContent).not.toContain('tasks.copyShort')

    const alertCard = container.find((n) => hasClass(n, 'kbp-err'))!
    expect(alertCard.textContent).toContain('tasks.sessionLostTitle')

    const restartBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.restart'))!
    retryMock.mockResolvedValueOnce({ ...lost, status: 'queued' })
    await clickNode(restartBtn)
    expect(retryMock).toHaveBeenCalledWith('f-lost')
  })

  it('进行中任务详情提供仅停止与停止并清理，过期和已停止任务提供重试与清理', async () => {
    const running = makeRequest('r-1', {
      title: 'Run full CI',
      status: 'running',
      error: null,
      endedAt: null,
    })
    botsStoreHolder.requestsById = { 'r-1': running }
    renderPanel()

    await clickNode(container.find((n) => hasClass(n, 'kbp-row'))!)
    const stopOnlyBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.stopOnly'))!
    await clickNode(stopOnlyBtn)
    expect(cancelMock).toHaveBeenCalledWith('r-1')

    // 切换成已停止态后，底栏展示「再试一次」与「清理任务」。
    renderPanel()
    const retryBtn = container
      .findAll((n) => n.tagName === 'BUTTON')
      .find((b) => b.textContent.includes('tasks.retry'))!
    retryMock.mockResolvedValueOnce({ ...running, status: 'queued' })
    await clickNode(retryBtn)
    expect(retryMock).toHaveBeenCalledWith('r-1')
  })
})
