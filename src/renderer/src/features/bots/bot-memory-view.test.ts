// Interaction tests for the redesigned BotMemoryView (#4122 / #4123): creating, reading,
// editing (in-place update by id), confirming deletion, inline error reporting, and the
// interactive memory priority footer popover.

import { createElement, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotView } from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'

const { hostMock, openSettingsMock, openBotChatMock, openSessionMock, botsStoreHolder, toastMock } =
  vi.hoisted(() => ({
    hostMock: vi.fn(),
    openSettingsMock: vi.fn(),
    openBotChatMock: vi.fn(),
    openSessionMock: vi.fn(),
    toastMock: vi.fn(),
    botsStoreHolder: {
      homes: {} as Record<string, string | null>,
      requestsById: {},
      answerMemoryProposal: vi.fn(async () => {}),
      load: vi.fn(async () => {}),
    },
  }))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && Object.keys(params).length > 0 ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/memory-errors', () => ({
  memoryErrorText: (error: unknown) => {
    const reason = (error as { data?: { reason?: string } } | null)?.data?.reason
    if (reason) return `refusal:${reason}`
    return error instanceof Error ? error.message : String(error)
  },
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
  modLabel: '⌘',
  shortcutKeys: (s: string) => s.split('+'),
  formatShortcut: (s: string) => s,
  isMod: () => false,
  fileManagerName: () => 'Finder',
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => Date.UTC(2026, 11, 5, 10, 0, 0),
}))

vi.mock('@renderer/stores/bots', () => ({
  requestsOfBot: () => [],
  useBotsStore: Object.assign(
    (selector: (s: typeof botsStoreHolder) => unknown) => selector(botsStoreHolder),
    { getState: () => botsStoreHolder },
  ),
}))

vi.mock('@renderer/stores/memory', () => ({
  useMemoryChanges: () => 0,
}))

vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector({ byId: {} }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: (id: string) => id,
}))

vi.mock('@renderer/stores/view', () => ({
  openSettings: (...args: unknown[]) => openSettingsMock(...args),
  openSession: (...args: unknown[]) => openSessionMock(...args),
}))

vi.mock('./open-bot-chat', () => ({
  openBotChat: (...args: unknown[]) => openBotChatMock(...args),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: ({ agent }: { agent: string }) => createElement('span', { 'data-agent': agent }),
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) =>
    createElement('div', { 'data-markdown': '' }, markdown),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({
    render,
    children,
  }: {
    render?: ReactElement<Record<string, unknown>>
    children?: ReactNode
  }) =>
    render
      ? createElement(render.type, render.props, children)
      : createElement('span', null, children),
  TooltipContent: () => null,
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({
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
      { 'data-popover-root': '' },
      Array.isArray(children)
        ? children.map((child, idx) =>
            child && typeof child === 'object' && 'type' in child
              ? createElement((child as ReactElement<Record<string, unknown>>).type, {
                  ...(child as ReactElement<Record<string, unknown>>).props,
                  key: idx,
                  __open: open,
                  __toggle: () => onOpenChange?.(!open),
                })
              : child,
          )
        : children,
    ),
  PopoverTrigger: ({
    render,
    children,
    __toggle,
  }: {
    render?: ReactElement<Record<string, unknown>>
    children?: ReactNode
    __toggle?: () => void
  }) =>
    render
      ? createElement(render.type, { ...render.props, onClick: __toggle }, children)
      : createElement('button', { type: 'button', onClick: __toggle }, children),
  PopoverContent: ({ children, __open }: { children?: ReactNode; __open?: boolean }) =>
    __open ? createElement('div', { 'data-popover-content': '' }, children) : null,
}))

vi.mock('@renderer/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { role: 'alertdialog' }, children) : null,
  AlertDialogContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('p', null, children),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  AlertDialogCancel: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
  AlertDialogAction: ({
    children,
    disabled,
    onClick,
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
  }) =>
    createElement(
      'button',
      { type: 'button', disabled, onClick, 'data-confirm-delete': '' },
      children,
    ),
}))

import { BotMemoryView } from './bot-panel-views'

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
  value = ''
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

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this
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
  const onClick = reactProps(node).onClick as (() => void) | undefined
  if (!onClick) throw new Error(`No onClick handler on ${node.nodeName}`)
  flushSync(() => onClick())
  await flushMicrotasks()
}

async function changeNode(node: FakeNode, value: string): Promise<void> {
  const onChange = reactProps(node).onChange as
    ((event: { target: { value: string } }) => void) | undefined
  if (!onChange) throw new Error(`No onChange handler on ${node.nodeName}`)
  node.value = value
  flushSync(() => onChange({ target: { value } }))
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
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: 'sess-main',
    chats: [
      {
        id: 'main',
        kind: 'main',
        title: 'Main chat',
        sessionId: 'sess-main',
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 1,
    lastActivityAt: null,
    createdAt: 1,
    updatedAt: 1,
  }
}

function makeEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const now = Date.UTC(2026, 11, 5, 9, 0, 0)
  return {
    id: 'user-profile',
    title: 'User identity & stack',
    description: 'Amigoer is a Golang engineer.',
    body: 'Prefer `errgroup` and `log/slog`.',
    createdAt: now,
    updatedAt: now,
    source: { agentId: 'claude-code', sessionId: 'sess-main' },
    ...overrides,
  }
}

describe('BotMemoryView', () => {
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
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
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
    vi.clearAllMocks()
  })

  afterEach(async () => {
    flushSync(() => root.unmount())
    await new Promise((resolve) => setImmediate(resolve))
    vi.unstubAllGlobals()
  })

  it('drills into a memory detail view, edits it in place by id, and persists via memory.save', async () => {
    let entries = [makeEntry()]
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'memory.list') return entries
      if (method === 'memory.save') {
        const draft = params.draft as { title: string; description: string; body: string }
        const updated = makeEntry({
          id: (params.id as string | null) ?? 'new-id',
          ...draft,
          updatedAt: Date.UTC(2026, 11, 5, 9, 30, 0),
        })
        entries = [updated]
        return updated
      }
      return undefined
    })

    flushSync(() => root.render(createElement(BotMemoryView, { bot: makeBot(), proposals: [] })))
    await flushMicrotasks()

    // Click row to drill into detail view.
    const rowHit = container.find((node) => hasClass(node, 'kbm-row__hit'))
    expect(rowHit).not.toBeNull()
    await clickNode(rowHit!)

    expect(container.find((node) => hasClass(node, 'kbm-detail__title'))?.textContent).toBe(
      'User identity & stack',
    )
    expect(
      container.find((node) => node.getAttribute('data-markdown') !== null)?.textContent,
    ).toContain('errgroup')

    // Click frameless Edit button to open the document-style editor.
    const editBtn = container.find(
      (node) => node.tagName === 'BUTTON' && node.textContent.includes('memory.edit'),
    )
    expect(editBtn).not.toBeNull()
    await clickNode(editBtn!)

    const titleInput = container.find((node) => hasClass(node, 'kbm-ed-title'))!
    const bodyInput = container.find((node) => hasClass(node, 'kbm-ed-textarea'))!
    const saveBtn = container.find(
      (node) => node.tagName === 'BUTTON' && node.getAttribute('data-variant') === 'primary',
    )!
    expect(saveBtn.disabled).toBe(true)

    await changeNode(titleInput, 'Amigoer Go conventions')
    await changeNode(bodyInput, 'Always use errgroup and table-driven tests.')
    expect(saveBtn.disabled).toBe(false)

    await clickNode(saveBtn)

    expect(hostMock).toHaveBeenCalledWith('memory.save', {
      scope: { layer: 'bot', botId: 'bot-dev' },
      id: 'user-profile',
      draft: {
        title: 'Amigoer Go conventions',
        description: 'Amigoer is a Golang engineer.',
        body: 'Always use errgroup and table-driven tests.',
      },
    })
    expect(container.find((node) => hasClass(node, 'kbm-detail__title'))?.textContent).toBe(
      'Amigoer Go conventions',
    )
  })

  it('creates a new memory manually and renders inline localized error on secret refusal', async () => {
    const entries: MemoryEntry[] = []
    let failNext = true
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'memory.list') return entries
      if (method === 'memory.save') {
        if (failNext) {
          failNext = false
          throw Object.assign(new Error('secret'), { data: { reason: 'memory_secret' } })
        }
        const draft = params.draft as { title: string; description: string; body: string }
        const created = makeEntry({ id: 'local-ports', ...draft })
        entries.push(created)
        return created
      }
      return undefined
    })

    flushSync(() => root.render(createElement(BotMemoryView, { bot: makeBot(), proposals: [] })))
    await flushMicrotasks()

    // Empty state offers primary CTA to create the first memory.
    const emptyBox = container.find((node) => hasClass(node, 'kbm-empty'))
    expect(emptyBox).not.toBeNull()
    const addFirst = emptyBox!.find((node) => node.tagName === 'BUTTON')!
    await clickNode(addFirst)

    const titleInput = container.find((node) => hasClass(node, 'kbm-ed-title'))!
    const bodyInput = container.find((node) => hasClass(node, 'kbm-ed-textarea'))!
    const saveBtn = container.find(
      (node) => node.tagName === 'BUTTON' && node.getAttribute('data-variant') === 'primary',
    )!

    await changeNode(titleInput, 'Local ports')
    await changeNode(bodyInput, 'GITHUB_TOKEN=secret')
    await clickNode(saveBtn)

    expect(container.find((node) => node.getAttribute('role') === 'alert')?.textContent).toContain(
      'refusal:memory_secret',
    )

    // Editing clears the error and succeeds on retry.
    await changeNode(bodyInput, 'Backend listens on 8080.')
    expect(container.find((node) => node.getAttribute('role') === 'alert')).toBeNull()

    await clickNode(saveBtn)

    expect(hostMock).toHaveBeenCalledWith('memory.save', {
      scope: { layer: 'bot', botId: 'bot-dev' },
      id: null,
      draft: {
        title: 'Local ports',
        description: '',
        body: 'Backend listens on 8080.',
      },
    })
    expect(container.find((node) => hasClass(node, 'kbm-detail__title'))?.textContent).toBe(
      'Local ports',
    )
  })

  it('requires confirmation before deleting and opens Settings > Memory from the layers popover', async () => {
    let entries = [makeEntry()]
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'memory.list') return entries
      if (method === 'memory.remove') {
        entries = []
        return undefined
      }
      return undefined
    })

    flushSync(() => root.render(createElement(BotMemoryView, { bot: makeBot(), proposals: [] })))
    await flushMicrotasks()

    // Open interactive memory layers footer popover and click Manage all.
    const layersBtn = container.find((node) => hasClass(node, 'kbm-foot__btn'))!
    await clickNode(layersBtn)
    const manageBtn = container.find((node) => hasClass(node, 'kbm-layers-pop__link'))
    expect(manageBtn).not.toBeNull()
    await clickNode(manageBtn!)
    expect(openSettingsMock).toHaveBeenCalledWith('memory')

    // Drill into detail and click Delete -> confirmation dialog appears before any RPC.
    await clickNode(container.find((node) => hasClass(node, 'kbm-row__hit'))!)
    const deleteBtn = container.find((node) => hasClass(node, 'kbm-tool-btn--danger'))!
    await clickNode(deleteBtn)
    expect(container.find((node) => node.getAttribute('role') === 'alertdialog')).not.toBeNull()
    expect(hostMock).not.toHaveBeenCalledWith('memory.remove', expect.anything())

    const confirmBtn = container.find((node) => node.getAttribute('data-confirm-delete') !== null)!
    await clickNode(confirmBtn)
    expect(hostMock).toHaveBeenCalledWith('memory.remove', {
      scope: { layer: 'bot', botId: 'bot-dev' },
      id: 'user-profile',
    })
    expect(container.find((node) => hasClass(node, 'kbm-empty'))).not.toBeNull()
  })
})
