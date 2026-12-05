import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  act,
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { limitsForModel } from '@shared/plan-limits'
import type { ContextEstimates, ContextReport } from '@shared/context'
import type { McpToolChanges, SessionMcpServer } from '@shared/mcp-insight'
import type { LastRequest } from '@shared/model-requests'
import {
  cacheExpiry,
  cachePhase,
  endingWindow,
  type CacheExpiry,
  type KnownExpiry,
} from '@shared/prompt-cache'
import enCommon from '@shared/locales/en/common.json'
import enComposer from '@shared/locales/en/composer.json'
import type { SessionUsage } from '@shared/thread'

let mockMcpChanged: string[] | undefined = undefined
let mockMcpServers: SessionMcpServer[] = []
let mockContextReports: Record<string, ContextReport | undefined> = {}
let mockContextEstimates: ContextEstimates | null = null
let mockLimitView: 'left' | 'used' = 'used'
let mockNow = 1_700_000_000_000
let mockReduceMotion: 'system' | 'always' = 'system'
let capturedPopoverContentProps: Record<string, unknown> | null = null
let capturedReviewDialogProps: {
  server: { id: string; title: string }
  changes: McpToolChanges | null
  open: boolean
  onOpenChange: (open: boolean) => void
} | null = null

const {
  mockCollisionPadding,
  mockHost,
  mockLoadContext,
  mockOpenMarketplace,
  mockRefreshLimits,
  mockUpdateSettings,
} = vi.hoisted(() => ({
  mockCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  mockHost: vi.fn<(...args: unknown[]) => Promise<unknown>>(async (method: unknown) => {
    if (method === 'sessions.mcpServers') return mockMcpServers
    if (method === 'sessions.contextEstimates') return mockContextEstimates
    return undefined
  }),
  mockRefreshLimits: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
  mockLoadContext: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
  mockOpenMarketplace: vi.fn(),
  mockUpdateSettings: vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined),
}))

function lookup(catalog: Record<string, unknown>, key: string): string {
  const value = key.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  return typeof value === 'string' ? value : key
}

function translate(
  key: string,
  values?: Record<string, unknown>,
  defaultNs: string = 'composer',
): string {
  const [ns, keyPath] = key.includes(':') ? key.split(':', 2) : [defaultNs, key]
  const catalog = (ns === 'common' ? enCommon : enComposer) as Record<string, unknown>
  let resolved = keyPath!
  if (values && typeof values.count === 'number') {
    const suffix = values.count === 1 ? '_one' : '_other'
    const plural = lookup(catalog, `${resolved}${suffix}`)
    if (plural !== `${resolved}${suffix}`) resolved = `${resolved}${suffix}`
  }
  let text = lookup(catalog, resolved)
  if (values) {
    for (const [name, val] of Object.entries(values)) {
      text = text.replaceAll(`{{${name}}}`, String(val))
    }
  }
  return text
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: (ns?: string | string[]) => {
    const defaultNs = Array.isArray(ns) ? (ns[0] ?? 'composer') : (ns ?? 'composer')
    return {
      t: (key: string, values?: Record<string, unknown>) => translate(key, values, defaultNs),
    }
  },
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) =>
    createElement('span', null, translate(i18nKey, values)),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock': 'popover' }, children),
  PopoverTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement(
      'div',
      { 'data-mock': 'popover-trigger' },
      isValidElement(render) ? cloneElement(render as ReactElement, {}, children) : children,
    ),
  PopoverContent: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => {
    capturedPopoverContentProps = props
    return createElement(
      'div',
      { 'data-mock': 'popover-content', className: props.className },
      children,
    )
  },
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock': 'dropdown-menu' }, children),
  DropdownMenuTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    isValidElement(render)
      ? cloneElement(render as ReactElement, {}, children)
      : createElement('button', { type: 'button' }, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock': 'dropdown-content' }, children),
  DropdownMenuItem: ({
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
      { type: 'button', 'data-mock': 'dropdown-item', disabled, onClick },
      children,
    ),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('span', null, render ?? children),
  TooltipContent: () => null,
}))

const CollapsibleMockContext = createContext<{ open: boolean; toggle: () => void }>({
  open: false,
  toggle: () => {},
})

vi.mock('@renderer/components/ui/collapsible', () => ({
  Collapsible: ({
    open,
    defaultOpen = false,
    onOpenChange,
    children,
    ...props
  }: {
    open?: boolean
    defaultOpen?: boolean
    onOpenChange?: (next: boolean) => void
    children?: ReactNode
  } & Record<string, unknown>) => {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen)
    const isOpen = open ?? uncontrolledOpen
    const toggle = () => {
      const next = !isOpen
      if (open === undefined) setUncontrolledOpen(next)
      onOpenChange?.(next)
    }
    return createElement(
      CollapsibleMockContext.Provider,
      { value: { open: isOpen, toggle } },
      createElement('div', { 'data-collapsible': isOpen ? 'open' : 'closed', ...props }, children),
    )
  },
  CollapsibleTrigger: ({
    children,
    onClick,
    ...props
  }: { children?: ReactNode; onClick?: () => void } & Record<string, unknown>) => {
    const ctx = useContext(CollapsibleMockContext)
    return createElement(
      'button',
      {
        type: 'button',
        onClick: () => {
          ctx.toggle()
          onClick?.()
        },
        ...props,
      },
      children,
    )
  },
  CollapsibleContent: ({
    children,
    keepMounted = false,
    ...props
  }: { children?: ReactNode; keepMounted?: boolean } & Record<string, unknown>) => {
    const ctx = useContext(CollapsibleMockContext)
    if (!ctx.open && !keepMounted) return null
    return createElement('div', { 'data-slot': 'collapsible-content', ...props }, children)
  },
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('button', { type: 'button', ...props }, children),
}))

vi.mock('@renderer/components/ui/skeleton', () => ({
  Skeleton: () => createElement('span', null),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => createElement('span', { 'data-mock': 'spinner' }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => createElement('span', { 'data-mock': 'agent-mark' }),
}))

vi.mock('@renderer/features/marketplace/mcp-tool-changes', () => ({
  McpToolChangesTag: ({ changes }: { changes: McpToolChanges }) =>
    createElement(
      'span',
      { className: 'k-mcp-held-tag', 'data-mock': 'mcp-held-tag' },
      `${changes.added.length + changes.changed.length} held`,
    ),
  McpToolChangesDialog: (props: {
    server: { id: string; title: string }
    changes: McpToolChanges | null
    open: boolean
    onOpenChange: (open: boolean) => void
  }) => {
    capturedReviewDialogProps = props
    return createElement('div', { 'data-mock': 'mcp-review-dialog' }, props.server.title)
  },
}))

vi.mock('@renderer/features/marketplace/model', () => ({
  itemKey: ({ kind, id }: { kind: string; id: string }) => `${kind}:${id}`,
}))

vi.mock('@renderer/features/marketplace/tiles', () => ({
  ItemTile: ({
    subject,
    size,
    surface,
  }: {
    subject: { id: string; name?: string | null }
    size?: string
    surface?: string
  }) =>
    createElement('span', {
      'data-mock': 'item-tile',
      'data-id': subject.id,
      'data-name': subject.name ?? '',
      'data-size': size ?? '',
      'data-surface': surface ?? '',
    }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: ({ className }: { className?: string }) =>
    createElement('span', { 'data-mock': 'glyph', className }),
}))

vi.mock('@renderer/features/requests/icon', () => ({
  REQUESTS_ICON: 'requests',
}))

vi.mock('@renderer/features/requests/support', () => ({
  readsModelRequests: () => true,
}))

vi.mock('@renderer/features/prompt-cache/cache-phase', () => ({
  useCacheLeft: <T>(expiresAt: number | null, select: (left: number) => T): T | null =>
    expiresAt === null ? null : select(Math.max(0, expiresAt - mockNow)),
  useCachePhase: (expiry: KnownExpiry | null) =>
    expiry === null ? null : cachePhase(expiry.expiresAt, endingWindow(expiry.ttl), mockNow),
}))

vi.mock('@renderer/features/session/use-thread', () => ({
  useSessionView: () => undefined,
}))

vi.mock('@renderer/hooks/use-limit-view', () => ({
  useLimitView: () => mockLimitView,
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => mockNow,
}))

vi.mock('@renderer/lib/platform', () => ({
  menuCollisionPadding: mockCollisionPadding,
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => String(error),
  host: (...args: unknown[]) => mockHost(...args),
  sessionHost: () => 'local',
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: {
    getState: () => ({
      settings: { appearance: { reduceMotion: mockReduceMotion } },
      update: mockUpdateSettings,
    }),
  },
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: <T>(
    selector: (state: {
      replicas: Record<string, { state?: { session: { mcpChanged?: string[] } } }>
    }) => T,
  ) =>
    selector({
      replicas: {
        s1: {
          state: {
            session: {
              mcpChanged: mockMcpChanged,
            },
          },
        },
      },
    }),
}))

vi.mock('@renderer/stores/usage', () => ({
  loadContext: (...args: unknown[]) => mockLoadContext(...args),
  refreshLimits: (...args: unknown[]) => mockRefreshLimits(...args),
  useUsageStore: <T>(selector: (state: { context: typeof mockContextReports }) => T) =>
    selector({ context: mockContextReports }),
}))

vi.mock('@renderer/stores/view', () => ({
  openMarketplace: (...args: unknown[]) => mockOpenMarketplace(...args),
  toggleSidePane: vi.fn(),
}))

import { CacheButton, ContextButton, PlanPart } from './usage'
import { SpeedButton } from './speed'
import type { OutputSpeed } from '@shared/output-speed'
import type { TurnCacheTotals } from '@shared/prompt-cache'

// Minimal DOM harness so React 19 `createRoot` interaction tests run directly in Node.
class FakeNodeBase {
  static readonly ELEMENT_NODE = 1
  static readonly TEXT_NODE = 3
  static readonly COMMENT_NODE = 8
  static readonly DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeStyle {
  [key: string]: unknown
  setProperty(name: string, value: string): void {
    this[name] = String(value)
  }
  removeProperty(name: string): void {
    delete this[name]
  }
  getPropertyValue(name: string): string {
    return typeof this[name] === 'string' ? this[name] : ''
  }
}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = new FakeStyle()
  listeners = new Map<string, Set<(event: unknown) => void>>()
  nodeValue: string | null = null
  disabled = false
  type = ''

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName.toUpperCase()
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(next: string) {
    this.attributes.set('class', String(next))
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }
  set textContent(next: string) {
    this.childNodes = []
    if (next) this.appendChild(this.ownerDocument.createTextNode(next))
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeDomNode, before: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    if (!before) return this.appendChild(child)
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
    const visit = (node: FakeDomNode | FakeDocument | null): void => {
      let current = node
      while (current) {
        evt.currentTarget = current
        const set = current.listeners.get(type)
        if (set) {
          for (const fn of [...set]) fn(evt)
        }
        if (!evt.bubbles) break
        current = current instanceof FakeDomNode ? current.parentNode : null
      }
    }
    visit(this)
    return !evt.defaultPrevented
  }
  click(): void {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click', bubbles: true })
  }
  focus(): void {
    this.ownerDocument.activeElement = this
  }
  contains(other: FakeDomNode | null): boolean {
    let cur = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  hasClass(name: string): boolean {
    return this.className.split(/\s+/).includes(name)
  }
  findAll(predicate: (el: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = []
    const walk = (node: FakeDomNode) => {
      if (node.nodeType === FakeNodeBase.ELEMENT_NODE && predicate(node)) out.push(node)
      for (const child of node.childNodes) walk(child)
    }
    walk(this)
    return out
  }
  find(predicate: (el: FakeDomNode) => boolean): FakeDomNode | null {
    return this.findAll(predicate)[0] ?? null
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: Record<string, unknown> | null = null
  listeners = new Map<string, Set<(event: unknown) => void>>()
  activeElement: FakeDomNode | null = null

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
    return this.createElement(tag)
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

function installFakeDom(): { container: FakeDomNode } {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const win = {
    document: doc,
    navigator: { userAgent: 'vitest' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  }
  doc.defaultView = win
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    window: win,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    Node: FakeNodeBase,
    Element: FakeElementBase,
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
  })
  return { container }
}

const BASE_USAGE: SessionUsage = {
  used: 120_000,
  size: 512_000,
  tokens: {
    total: 125_000,
    input: 20_000,
    output: 5_000,
    thought: null,
    cacheRead: 100_000,
    cacheWrite: null,
  },
  cost: null,
}

const ACCOUNT_WITH_PLAN: AgentAccount = {
  kind: 'account',
  label: 'Antigravity',
  email: null,
  tier: 'Pro',
}

const SAMPLE_LIMIT: PlanLimit = {
  window: 'five_hour',
  label: '5-hour',
  usedPercent: 42,
  resetsAt: 1_700_010_000_000,
  state: 'ok',
  observedAt: 1_700_000_000_000,
}

function makeServer(overrides: Partial<SessionMcpServer> = {}): SessionMcpServer {
  return {
    serverId: 'srv-github',
    name: 'github',
    title: 'GitHub',
    site: 'https://github.com',
    state: { state: 'running', instances: 1 },
    tools: 12,
    tokens: 1500,
    off: false,
    routed: true,
    ...overrides,
  }
}

function baseProps(
  overrides: Partial<Parameters<typeof ContextButton>[0]> = {},
): Parameters<typeof ContextButton>[0] {
  return {
    sessionId: 's1',
    agentId: 'antigravity',
    idle: true,
    closed: false,
    reports: true,
    direct: true,
    live: true,
    usage: BASE_USAGE,
    limits: [],
    holding: [],
    account: ACCOUNT_WITH_PLAN,
    model: 'Gemini 4 Neon',
    ...overrides,
  }
}

function renderContextButton(overrides: Partial<Parameters<typeof ContextButton>[0]> = {}): string {
  return renderToStaticMarkup(createElement(ContextButton, baseProps(overrides)))
}

let mountedRoot: Root | null = null

async function mountContextButton(
  overrides: Partial<Parameters<typeof ContextButton>[0]> = {},
): Promise<FakeDomNode> {
  const { container } = installFakeDom()
  mountedRoot = createRoot(container as unknown as Element)
  await act(async () => {
    mountedRoot!.render(createElement(ContextButton, baseProps(overrides)))
    await Promise.resolve()
  })
  return container
}

describe('ContextButton popover', () => {
  beforeEach(() => {
    mockMcpChanged = undefined
    mockMcpServers = []
    mockContextReports = {}
    mockContextEstimates = null
    mockLimitView = 'used'
    mockNow = 1_700_000_000_000
    mockReduceMotion = 'system'
    capturedPopoverContentProps = null
    capturedReviewDialogProps = null
    mockHost.mockClear()
    mockRefreshLimits.mockClear()
    mockLoadContext.mockClear()
    mockOpenMarketplace.mockClear()
    mockUpdateSettings.mockClear()
  })

  afterEach(async () => {
    if (mountedRoot) {
      await act(async () => {
        mountedRoot?.unmount()
      })
      mountedRoot = null
    }
  })

  it('omits the MCP section when both mcpChanged and session servers are empty', async () => {
    mockMcpChanged = []
    mockMcpServers = []
    const root = await mountContextButton()

    expect(mockHost).toHaveBeenCalledWith('sessions.mcpServers', { sessionId: 's1' })
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp'))).toBeNull()
    expect(root.textContent).not.toContain('MCP servers')
    expect(root.textContent).not.toContain('Manage')
    expect(root.textContent).not.toContain('Use now')
  })

  it('renders MCP servers collapsed by default and reveals server rows and actions when expanded', async () => {
    const held: McpToolChanges = {
      serverId: 'srv-local',
      guard: 'hold',
      added: ['dangerous_tool'],
      changed: [],
      removed: [],
      since: 1_700_000_000_000,
    }
    mockMcpServers = [
      makeServer(),
      makeServer({
        serverId: 'srv-off',
        name: 'linear',
        title: 'Linear',
        off: true,
        tools: 4,
        tokens: 800,
      }),
      makeServer({
        serverId: 'srv-auth',
        name: 'notion',
        title: 'Notion',
        state: { state: 'needs-sign-in' },
        tools: null,
        tokens: null,
      }),
      makeServer({
        serverId: 'srv-local',
        name: 'local-db',
        title: 'Local DB',
        site: null,
        project: true,
        changes: held,
        tools: 3,
        tokens: 400,
      }),
      makeServer({
        serverId: 'srv-err',
        name: 'broken',
        title: 'Broken',
        state: { state: 'error', reason: 'Connection refused', at: 1_700_000_000_000 },
        tools: null,
        tokens: null,
      }),
    ]

    const root = await mountContextButton()
    const head = root.find((el) => el.hasClass('kettu-ctx__mcp-head'))
    expect(head).not.toBeNull()

    const toggle = head!.find((el) => el.hasClass('kettu-ctx__mcp-toggle'))
    const manage = head!.find((el) => el.hasClass('kettu-ctx__mcp-manage'))
    expect(toggle).not.toBeNull()
    expect(manage).not.toBeNull()
    expect(toggle!.tagName).toBe('BUTTON')
    expect(manage!.tagName).toBe('BUTTON')
    // Ensure Manage is a sibling of the toggle, never nested inside another button.
    expect(toggle!.find((el) => el.tagName === 'BUTTON' && el !== toggle)).toBeNull()
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(toggle!.getAttribute('aria-controls')).toBeTruthy()
    expect(toggle!.textContent).toContain('MCP servers')
    expect(toggle!.textContent).toContain('5')

    // List and rows stay hidden until expanded.
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-list'))).toBeNull()
    expect(root.findAll((el) => el.hasClass('kettu-ctx__mcp-row'))).toHaveLength(0)

    // Clicking Manage from the collapsed header opens the MCP tab.
    await act(async () => {
      manage!.click()
    })
    expect(mockOpenMarketplace).toHaveBeenCalledWith({ tab: 'mcp', hostId: 'local' })

    // Expanding reveals the list with matching aria-controls id and all rows.
    await act(async () => {
      toggle!.click()
    })
    expect(toggle!.getAttribute('aria-expanded')).toBe('true')

    const list = root.find((el) => el.hasClass('kettu-ctx__mcp-list'))
    expect(list).not.toBeNull()
    expect(list!.getAttribute('id')).toBe(toggle!.getAttribute('aria-controls'))

    const rows = list!.findAll((el) => el.hasClass('kettu-ctx__mcp-row'))
    expect(rows).toHaveLength(5)

    // Connected server shows compact neutral tile, status dot, tool count, compact tokens/turn, and dropdown actions.
    const tile = rows[0]!.find((el) => el.getAttribute('data-mock') === 'item-tile')
    expect(tile?.getAttribute('data-size')).toBe('compact')
    expect(tile?.getAttribute('data-surface')).toBe('neutral')
    expect(tile?.getAttribute('data-name')).toBe('github')
    expect(
      rows[0]!.find((el) => el.hasClass('kettu-ctx__mcp-state-dot'))?.getAttribute('data-tone'),
    ).toBe('on')
    expect(rows[0]!.textContent).toContain('github')
    expect(rows[0]!.textContent).toContain('Connected · 12 tools')
    expect(rows[0]!.textContent).toContain('~1.5K/turn')
    const tokenEl = rows[0]!.find((el) => el.hasClass('kettu-ctx__mcp-tokens'))
    expect(tokenEl?.getAttribute('title')).toBe('~1,500 tokens / turn')
    const reconnectBtn = rows[0]!.find((el) => el.textContent === 'Reconnect')
    const turnOffBtn = rows[0]!.find((el) => el.textContent === 'Turn off for this session')
    const openPageBtn = rows[0]!.find((el) => el.textContent === 'Open server page')
    expect(reconnectBtn).not.toBeNull()
    expect(turnOffBtn).not.toBeNull()
    expect(openPageBtn).not.toBeNull()

    await act(async () => {
      reconnectBtn!.click()
      await Promise.resolve()
    })
    expect(mockHost).toHaveBeenCalledWith('sessions.mcpServer', {
      sessionId: 's1',
      serverId: 'srv-github',
      action: 'reconnect',
    })

    await act(async () => {
      turnOffBtn!.click()
      await Promise.resolve()
    })
    expect(mockHost).toHaveBeenCalledWith('sessions.mcpServer', {
      sessionId: 's1',
      serverId: 'srv-github',
      action: 'off',
    })

    await act(async () => {
      openPageBtn!.click()
    })
    expect(mockOpenMarketplace).toHaveBeenCalledWith({ item: 'mcp:srv-github', hostId: 'local' })

    // Off server shows Turn on action.
    expect(rows[1]!.textContent).toContain('Off for this session')
    const turnOnBtn = rows[1]!.find((el) => el.textContent === 'Turn on')
    expect(turnOnBtn).not.toBeNull()
    await act(async () => {
      turnOnBtn!.click()
      await Promise.resolve()
    })
    expect(mockHost).toHaveBeenCalledWith('sessions.mcpServer', {
      sessionId: 's1',
      serverId: 'srv-off',
      action: 'on',
    })

    // Needs-sign-in server shows Sign in action linking to its server page.
    expect(rows[2]!.textContent).toContain('Needs sign-in')
    const signInBtn = rows[2]!.find((el) => el.textContent === 'Sign in')
    expect(signInBtn).not.toBeNull()
    await act(async () => {
      signInBtn!.click()
    })
    expect(mockOpenMarketplace).toHaveBeenCalledWith({ item: 'mcp:srv-auth', hostId: 'local' })

    // Project server with held tool changes shows tag and Review action opening the dialog.
    expect(rows[3]!.textContent).toContain('This project’s')
    expect(rows[3]!.find((el) => el.getAttribute('data-mock') === 'mcp-held-tag')).not.toBeNull()
    const reviewBtn = rows[3]!.find((el) => el.textContent === 'Review')
    expect(reviewBtn).not.toBeNull()
    await act(async () => {
      reviewBtn!.click()
    })
    expect(capturedReviewDialogProps?.server).toEqual({ id: 'srv-local', title: 'Local DB' })
    expect(capturedReviewDialogProps?.changes).toEqual(held)
    expect(capturedReviewDialogProps?.open).toBe(true)

    // Error server shows its failure reason.
    expect(rows[4]!.textContent).toContain('Connection refused')

    // Collapsing again hides the server rows.
    await act(async () => {
      toggle!.click()
    })
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-list'))).toBeNull()
  })

  it('uses native 3x3 TurnDots for starting servers and highlights heavy token counts neutrally', async () => {
    mockMcpServers = [
      makeServer({
        serverId: 'srv-start',
        name: 'supabase',
        title: 'Supabase',
        state: { state: 'starting' },
        tools: null,
        tokens: null,
      }),
      makeServer({
        serverId: 'srv-heavy',
        name: 'github',
        title: 'GitHub',
        tools: 46,
        tokens: 32_140,
      }),
    ]
    const root = await mountContextButton()
    const toggle = root.find((el) => el.hasClass('kettu-ctx__mcp-toggle'))
    await act(async () => {
      toggle!.click()
    })
    const rows = root.findAll((el) => el.hasClass('kettu-ctx__mcp-row'))
    expect(rows).toHaveLength(2)
    expect(rows[0]!.find((el) => el.getAttribute('data-turn-dots') !== null)).not.toBeNull()
    expect(rows[0]!.find((el) => el.getAttribute('data-mock') === 'spinner')).toBeNull()
    expect(rows[0]!.textContent).toContain('Starting…')

    const heavy = rows[1]!.find((el) => el.hasClass('kettu-ctx__mcp-tokens'))
    expect(heavy?.getAttribute('data-heavy')).toBe('')
    expect(heavy?.textContent).toBe('~32.1K/turn')
  })

  it('shows an attention dot on the collapsed header for active error, needs-sign-in, or held changes', async () => {
    // Healthy active servers produce no attention dot.
    mockMcpServers = [
      makeServer({ state: { state: 'running', instances: 1 } }),
      makeServer({ serverId: 'srv-2', name: 'docs', state: { state: 'idle' } }),
    ]
    let root = await mountContextButton()
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))).toBeNull()

    // Error, sign-in, and held states on off servers are ignored.
    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })
    mockMcpServers = [
      makeServer({
        serverId: 'srv-off-err',
        off: true,
        state: { state: 'error', reason: 'Boom', at: 1_700_000_000_000 },
      }),
      makeServer({
        serverId: 'srv-off-auth',
        off: true,
        state: { state: 'needs-sign-in' },
      }),
      makeServer({
        serverId: 'srv-off-held',
        off: true,
        project: true,
        changes: {
          serverId: 'srv-off-held',
          guard: 'hold',
          added: ['x'],
          changed: [],
          removed: [],
          since: 1_700_000_000_000,
        },
      }),
    ]
    root = await mountContextButton()
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))).toBeNull()

    // Needs-sign-in on an active server yields a warn dot while collapsed.
    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })
    mockMcpServers = [makeServer({ state: { state: 'needs-sign-in' } })]
    root = await mountContextButton()
    let dot = root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))
    expect(dot).not.toBeNull()
    expect(dot!.getAttribute('data-tone')).toBe('warn')

    // Held project tool changes on an active server also yield a warn dot while collapsed.
    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })
    mockMcpServers = [
      makeServer({
        project: true,
        changes: {
          serverId: 'srv-github',
          guard: 'hold',
          added: [],
          changed: ['list_issues'],
          removed: [],
          since: 1_700_000_000_000,
        },
      }),
    ]
    root = await mountContextButton()
    dot = root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))
    expect(dot).not.toBeNull()
    expect(dot!.getAttribute('data-tone')).toBe('warn')

    // Active error takes precedence over warn and disappears once expanded.
    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })
    mockMcpServers = [
      makeServer({ serverId: 'srv-auth', state: { state: 'needs-sign-in' } }),
      makeServer({
        serverId: 'srv-err',
        state: { state: 'error', reason: 'Timed out', at: 1_700_000_000_000 },
      }),
    ]
    root = await mountContextButton()
    dot = root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))
    expect(dot).not.toBeNull()
    expect(dot!.getAttribute('data-tone')).toBe('error')

    const toggle = root.find((el) => el.hasClass('kettu-ctx__mcp-toggle'))
    await act(async () => {
      toggle!.click()
    })
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-dot'))).toBeNull()
  })

  it('keeps the Use now notice visible outside the collapsed list when mcpChanged is non-empty', async () => {
    mockMcpChanged = ['github', 'linear']
    mockMcpServers = [makeServer()]

    const root = await mountContextButton({ idle: true })
    const toggle = root.find((el) => el.hasClass('kettu-ctx__mcp-toggle'))
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(root.find((el) => el.hasClass('kettu-ctx__mcp-list'))).toBeNull()

    const notice = root.find((el) => el.hasClass('kettu-ctx__mcp-notice'))
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain(
      'github, linear were added or changed since this session started.',
    )

    const useNow = notice!.find((el) => el.hasClass('kettu-ctx__mcp-use'))
    expect(useNow).not.toBeNull()
    expect(useNow!.disabled).toBe(false)
    await act(async () => {
      useNow!.click()
      await Promise.resolve()
    })
    expect(mockHost).toHaveBeenCalledWith('sessions.applyMcp', { sessionId: 's1' })

    // While a turn is running, Use now is disabled with an explanatory title.
    const busyHtml = renderContextButton({ idle: false })
    expect(busyHtml).toContain('kettu-ctx__mcp-notice')
    expect(busyHtml).toContain('disabled=""')
    expect(busyHtml).toContain('Available once the turn ends')
  })

  it('hides PlanLimits when limits is empty even if account.kind is account', () => {
    const emptyLimitsHtml = renderContextButton({
      account: ACCOUNT_WITH_PLAN,
      limits: [],
    })
    expect(emptyLimitsHtml).not.toContain('kettu-ctx__plan')
    expect(emptyLimitsHtml).not.toContain('Plan limits')

    const withLimitsHtml = renderContextButton({
      account: ACCOUNT_WITH_PLAN,
      limits: [SAMPLE_LIMIT],
    })
    expect(withLimitsHtml).toContain('kettu-ctx__plan')
    expect(withLimitsHtml).toContain('Plan limits')

    const apiKeyHtml = renderContextButton({
      account: { kind: 'api_key', label: 'API key', email: null },
      limits: [SAMPLE_LIMIT],
    })
    expect(apiKeyHtml).not.toContain('kettu-ctx__plan')
  })

  it('preserves popover overflow scrolling rules and bounds the expanded MCP server list', () => {
    renderContextButton()
    expect(capturedPopoverContentProps?.collisionPadding).toEqual(mockCollisionPadding)
    expect(String(capturedPopoverContentProps?.className)).toContain(
      'max-h-[calc(var(--available-height)-8px)]',
    )
    expect(String(capturedPopoverContentProps?.className)).toContain('overflow-y-auto')
    expect(String(capturedPopoverContentProps?.className)).toContain('overscroll-contain')

    const css = readFileSync(
      path.resolve(import.meta.dirname, '../../../styles/affect.css'),
      'utf8',
    )
    const ctxBlock = /\.kettu-ctx\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(ctxBlock).toContain('flex: none;')

    const partsBlock = /\.kettu-ctx__parts\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(partsBlock).not.toContain('max-height:')
    expect(partsBlock).not.toContain('overflow-y:')

    const partItemsBlock = /\.kettu-ctx__part-items\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(partItemsBlock).toContain('max-height: calc(6 * 20px + 4px);')
    expect(partItemsBlock).toContain('overflow-y: auto;')
    expect(partItemsBlock).toContain('overscroll-behavior: contain;')

    const partItemRowBlock = /\.kettu-ctx__part-items\s*>\s*li\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(partItemRowBlock).toContain('flex: none;')

    const tileBlock = /\.k-mkt-tile\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(tileBlock).toContain('display: grid;')
    expect(tileBlock).toContain('place-items: center;')

    const mcpListBlock = /\.kettu-ctx__mcp-list\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(mcpListBlock).toContain('max-height: calc(5 * 44px + 8px);')
    expect(mcpListBlock).toContain('overflow-y: auto;')
    expect(mcpListBlock).toContain('overscroll-behavior: contain;')

    const mcpRowBlock = /\.kettu-ctx__mcp-row\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(mcpRowBlock).toContain('flex: none;')
  })

  it('collapses context breakdown by default, reveals rows and nested lists on Details, and hides again on Hide', async () => {
    const breakdownReport: ContextReport = {
      key: '198800/512000',
      loading: false,
      error: null,
      breakdown: {
        model: 'Gemini 4 Neon',
        used: 198_800,
        size: 512_000,
        observedAt: 1_700_000_000_000,
        categories: [
          { name: 'Messages', tokens: 169_300, share: 33.1 },
          { name: 'Memory files', tokens: 14_200, share: 2.8 },
          { name: 'System tools', tokens: 10_100, share: 2.0 },
          { name: 'MCP tools', tokens: 5_200, share: 1.0 },
          { name: 'Free space', tokens: 313_200, share: 61.1 },
        ],
        lists: [
          {
            name: 'Memory files',
            items: [{ name: '/Users/dev/project/CLAUDE.md', detail: null, tokens: '14.2k' }],
          },
        ],
      },
    }
    const root = await mountContextButton({
      usage: { ...BASE_USAGE, used: 198_800, size: 512_000 },
      context: breakdownReport,
    })

    // Segmented progress bar and summary metrics stay visible while breakdown rows are collapsed.
    const segments = root.findAll((el) => el.hasClass('kettu-ctx__seg'))
    expect(segments).toHaveLength(4)
    expect(root.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    expect(root.find((el) => el.hasClass('kettu-ctx__parts'))).toBeNull()

    const stat = root.find((el) => el.hasClass('kettu-ctx__stat'))
    expect(stat).not.toBeNull()
    expect(stat!.textContent).toContain('39%')
    expect(stat!.textContent).toContain('198.8K / 512K')
    expect(stat!.getAttribute('title')).toContain('198,800 / 512,000 tokens')
    expect(stat!.getAttribute('title')).toContain('313.2K free')

    const toggle = root.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(toggle!.getAttribute('aria-controls')).toBeTruthy()
    expect(toggle!.textContent).toBe('Details')
    expect(root.find((el) => el.hasClass('kettu-ctx__free'))).toBeNull()

    // Expanding reveals the breakdown panel linked via aria-controls and switches label to Hide.
    await act(async () => {
      toggle!.click()
    })
    expect(toggle!.getAttribute('aria-expanded')).toBe('true')
    expect(toggle!.textContent).toBe('Hide')

    const details = root.find((el) => el.hasClass('kettu-ctx__details'))
    expect(details).not.toBeNull()
    expect(details!.getAttribute('id')).toBe(toggle!.getAttribute('aria-controls'))

    const rows = details!.findAll((el) => el.hasClass('kettu-ctx__part'))
    expect(rows).toHaveLength(4)
    expect(rows[0]!.textContent).toContain('Messages')
    expect(rows[1]!.textContent).toContain('Memory files')

    // Nested expandable sub-lists (e.g. Memory files) still toggle inside the expanded panel.
    const memoryRowBtn = rows[1]!.find((el) => el.tagName === 'BUTTON')
    expect(memoryRowBtn).not.toBeNull()
    expect(memoryRowBtn!.getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      memoryRowBtn!.click()
    })
    expect(memoryRowBtn!.getAttribute('aria-expanded')).toBe('true')
    const subList = rows[1]!.find((el) => el.hasClass('kettu-ctx__part-items'))
    expect(subList).not.toBeNull()
    expect(subList!.textContent).toContain('CLAUDE.md')

    // Clicking Hide collapses the details panel back.
    await act(async () => {
      toggle!.click()
    })
    expect(toggle!.getAttribute('aria-expanded')).toBe('false')
    expect(toggle!.textContent).toBe('Details')
    expect(root.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
  })

  it('swaps the left metric in-place when hovering a bar segment while collapsed', async () => {
    const breakdownReport: ContextReport = {
      key: '198800/512000',
      loading: false,
      error: null,
      breakdown: {
        model: 'Gemini 4 Neon',
        used: 198_800,
        size: 512_000,
        observedAt: 1_700_000_000_000,
        categories: [
          { name: 'Messages', tokens: 169_300, share: 33.1 },
          { name: 'Memory files', tokens: 29_500, share: 5.8 },
          { name: 'Free space', tokens: 313_200, share: 61.1 },
        ],
        lists: [],
      },
    }
    const root = await mountContextButton({
      usage: { ...BASE_USAGE, used: 198_800, size: 512_000 },
      context: breakdownReport,
    })

    const bar = root.find((el) => el.hasClass('kettu-ctx__bar'))!
    const firstSegment = bar.findAll((el) => el.hasClass('kettu-ctx__seg'))[0]!

    // Hovering a bar segment previews its swatch, name, tokens, and share without expanding details.
    await act(async () => {
      firstSegment.dispatchEvent({
        type: 'pointerover',
        pointerType: 'mouse',
        relatedTarget: null,
        bubbles: true,
      })
    })
    expect(root.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    expect(root.find((el) => el.hasClass('kettu-ctx__stat'))).toBeNull()
    const hoverPreview = root.find((el) => el.hasClass('kettu-ctx__hover'))
    expect(hoverPreview).not.toBeNull()
    expect(hoverPreview!.find((el) => el.hasClass('kettu-ctx__swatch'))).not.toBeNull()
    expect(hoverPreview!.textContent).toContain('Messages')
    expect(hoverPreview!.textContent).toContain('169.3K (33%)')
    expect(bar.getAttribute('data-hot')).toBe('')
    expect(firstSegment.getAttribute('data-on')).toBe('')

    // Leaving the bar restores the summary metrics.
    await act(async () => {
      firstSegment.dispatchEvent({
        type: 'pointerout',
        pointerType: 'mouse',
        relatedTarget: root,
        bubbles: true,
      })
    })
    expect(root.find((el) => el.hasClass('kettu-ctx__hover'))).toBeNull()
    expect(root.find((el) => el.hasClass('kettu-ctx__stat'))!.textContent).toContain('39%')
  })

  it('collapses estimate-only agents behind Details by default and reveals estimates on expand', async () => {
    mockContextEstimates = {
      skills: [{ name: 'frontend-design', tokens: 2_600 }],
      mcpServers: [{ name: 'github', tokens: 5_100 }],
    }
    const root = await mountContextButton({
      agentId: 'codex',
      agentName: 'Codex',
      reports: false,
      direct: false,
      live: false,
      estimates: true,
    })

    // Collapsed by default: estimates section stays hidden behind Details.
    expect(root.find((el) => el.hasClass('kettu-ctx__defs'))).toBeNull()
    expect(mockHost).not.toHaveBeenCalledWith('sessions.contextEstimates', { sessionId: 's1' })
    const toggle = root.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(toggle).not.toBeNull()
    expect(toggle!.textContent).toBe('Details')

    // Expanding fetches and displays the estimates inside the details container.
    await act(async () => {
      toggle!.click()
      await Promise.resolve()
    })
    expect(mockHost).toHaveBeenCalledWith('sessions.contextEstimates', { sessionId: 's1' })
    expect(toggle!.textContent).toBe('Hide')
    const defs = root.find((el) => el.hasClass('kettu-ctx__defs'))
    expect(defs).not.toBeNull()
    expect(defs!.textContent).toContain('Available definitions')
    expect(defs!.textContent).toContain('Skill catalog')
    expect(defs!.textContent).toContain('2.6K')
    expect(defs!.textContent).toContain('MCP tool definitions')
    expect(defs!.textContent).toContain('5.1K')
  })

  it('keeps loading and error breakdown states collapsed by default and reveals them when expanded', async () => {
    // Loading state stays collapsed with no skeleton jitter on open.
    const loadingRoot = await mountContextButton({
      reports: true,
      direct: false,
      live: false,
      idle: true,
      context: undefined,
    })
    expect(loadingRoot.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    expect(
      loadingRoot.find((el) => el.getAttribute('aria-label') === 'Reading what fills the context'),
    ).toBeNull()
    const loadingToggle = loadingRoot.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(loadingToggle).not.toBeNull()

    await act(async () => {
      loadingToggle!.click()
    })
    expect(
      loadingRoot.find((el) => el.getAttribute('aria-label') === 'Reading what fills the context'),
    ).not.toBeNull()

    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })

    // Error state stays collapsed by default and reveals the message + Retry button on expand.
    const errorReport: ContextReport = {
      key: '120000/512000',
      breakdown: null,
      loading: false,
      error: 'Timed out',
    }
    const errorRoot = await mountContextButton({
      reports: true,
      direct: true,
      live: true,
      context: errorReport,
    })
    expect(errorRoot.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    expect(errorRoot.textContent).not.toContain('Timed out')

    const errorToggle = errorRoot.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(errorToggle).not.toBeNull()
    await act(async () => {
      errorToggle!.click()
    })
    expect(errorRoot.textContent).toContain("Couldn't break the context down: Timed out")
    const retryBtn = errorRoot.find((el) => el.tagName === 'BUTTON' && el.textContent === 'Retry')
    expect(retryBtn).not.toBeNull()
    await act(async () => {
      retryBtn!.click()
    })
    expect(mockLoadContext).toHaveBeenCalledWith('s1', '120000/512000', true)

    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })

    // Between-turns and subagent notices stay collapsed by default and reveal on expand.
    const betweenRoot = await mountContextButton({
      reports: true,
      direct: false,
      live: false,
      idle: false,
      context: undefined,
    })
    expect(betweenRoot.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    const betweenToggle = betweenRoot.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(betweenToggle).not.toBeNull()
    await act(async () => {
      betweenToggle!.click()
    })
    expect(betweenRoot.textContent).toContain('What fills the context shows between turns')

    await act(async () => {
      mountedRoot?.unmount()
      mountedRoot = null
    })

    const subagentRoot = await mountContextButton({
      reports: false,
      direct: false,
      live: false,
      estimates: false,
      subagent: true,
    })
    expect(subagentRoot.find((el) => el.hasClass('kettu-ctx__details'))).toBeNull()
    const subagentToggle = subagentRoot.find((el) => el.hasClass('kettu-ctx__details-toggle'))
    expect(subagentToggle).not.toBeNull()
    await act(async () => {
      subagentToggle!.click()
    })
    expect(subagentRoot.textContent).toContain(
      "Breakdown unavailable: only a sub-agent's total is reported",
    )
  })

  it('omits the Details toggle and shows free/remaining status when neither breakdown nor estimates exist', async () => {
    const okRoot = await mountContextButton({
      reports: false,
      direct: false,
      live: false,
      estimates: false,
      usage: { ...BASE_USAGE, used: 120_000, size: 512_000 },
    })
    expect(okRoot.find((el) => el.hasClass('kettu-ctx__details-toggle'))).toBeNull()
    const free = okRoot.find((el) => el.hasClass('kettu-ctx__free'))
    expect(free).not.toBeNull()
    expect(free!.textContent).toBe('392K free')
    expect(free!.getAttribute('data-tone')).toBeNull()

    // High/full levels still set data-level on the main header and communicate urgency.
    const warnHtml = renderContextButton({
      reports: false,
      direct: false,
      live: false,
      estimates: false,
      usage: { ...BASE_USAGE, used: 450_000, size: 512_000 },
    })
    expect(warnHtml).toContain('data-level="high"')
    expect(warnHtml).toContain('data-tone="warn"')
    expect(warnHtml).toContain('62K left')

    const overHtml = renderContextButton({
      reports: false,
      direct: false,
      live: false,
      estimates: false,
      usage: { ...BASE_USAGE, used: 520_000, size: 512_000 },
    })
    expect(overHtml).toContain('data-level="full"')
    expect(overHtml).toContain('data-tone="full"')
    expect(overHtml).toContain('8K over the limit')
  })

  it('shows a pending placeholder and clears cache pill right after compaction', () => {
    const pendingHtml = renderContextButton({
      reports: true,
      direct: true,
      live: true,
      usage: { used: 0, size: 512_000, cost: null, tokens: null, pending: true } as SessionUsage,
    })
    expect(pendingHtml).toContain('data-pending=""')
    expect(pendingHtml).not.toContain('data-tone="warn"')
    expect(pendingHtml).not.toContain('data-tone="full"')
    expect(pendingHtml).not.toContain('0%')
    expect(pendingHtml).toContain('—')

    const emptyCacheHtml = renderToStaticMarkup(
      createElement(CacheButton, {
        cache: null,
        lastRequest: null,
        running: false,
        used: 0,
      }),
    )
    expect(emptyCacheHtml).toBe('')
  })

  it('keeps tray limit warning silent for Gemini 4 Neon High when only Claude and GPT models is exhausted and flags Claude models', () => {
    const geminiWeekly: PlanLimit = {
      window: 'seven_day_gemini_models',
      label: 'Weekly · Gemini Models',
      usedPercent: 12,
      resetsAt: 1_700_500_000_000,
      state: 'ok',
      observedAt: 1_700_000_000_000,
      models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
    }
    const claudeExhausted: PlanLimit = {
      window: 'seven_day_claude_and_gpt_models',
      label: 'Weekly · Claude and GPT models',
      usedPercent: 100,
      resetsAt: 1_700_500_000_000,
      state: 'reached',
      observedAt: 1_700_000_000_000,
      models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
    }
    const allLimits = [geminiWeekly, claudeExhausted]
    const choices = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ]

    const geminiHolding = limitsForModel(allLimits, {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon-high',
      choices,
    })
    const geminiHtml = renderContextButton({
      limits: allLimits,
      holding: geminiHolding,
      model: 'Gemini 4 Neon High',
    })
    expect(geminiHtml).not.toContain('kettu-tray-limit')
    expect(geminiHtml).toContain('data-current=""')

    const claudeHolding = limitsForModel(allLimits, {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-opus-5-5',
      choices,
    })
    const claudeHtml = renderContextButton({
      limits: allLimits,
      holding: claudeHolding,
      model: 'Claude Opus 5.5',
    })
    expect(claudeHtml).toContain('kettu-tray-limit')
    expect(claudeHtml).toContain('data-level="full"')
    expect(claudeHtml).toContain('100%')

    // An expired reached window does not stick on the tray warning badge.
    const expiredHtml = renderContextButton({
      limits: [{ ...claudeExhausted, resetsAt: 1_699_999_000_000 }],
      holding: [{ ...claudeExhausted, resetsAt: 1_699_999_000_000 }],
      model: 'Claude Opus 5.5',
    })
    expect(expiredHtml).not.toContain('kettu-tray-limit')
  })

  it('renders a dotless Left/Used segmented toggle in PlanLimits and PlanPart and handles clicks and arrow keys', async () => {
    mockLimitView = 'left'
    const root = await mountContextButton({
      account: ACCOUNT_WITH_PLAN,
      limits: [SAMPLE_LIMIT],
    })

    const head = root.find((el) => el.hasClass('kettu-ctx__plan-head'))
    expect(head).not.toBeNull()
    expect(head!.textContent).not.toContain('\u00b7')

    const group = head!.find((el) => el.hasClass('kettu-ctx__plan-view'))
    expect(group).not.toBeNull()
    expect(group!.getAttribute('role')).toBe('radiogroup')
    expect(group!.getAttribute('data-view')).toBe('left')
    expect(group!.find((el) => el.hasClass('kettu-ctx__plan-thumb'))).not.toBeNull()

    const options = group!.findAll((el) => el.hasClass('kettu-ctx__plan-opt'))
    expect(options).toHaveLength(2)
    expect(options[0]!.textContent).toBe('Left')
    expect(options[1]!.textContent).toBe('Used')
    expect(options[0]!.getAttribute('aria-checked')).toBe('true')
    expect(options[1]!.getAttribute('aria-checked')).toBe('false')

    // Clicking the already active segment does not trigger redundant updates.
    await act(async () => {
      options[0]!.click()
    })
    expect(mockUpdateSettings).not.toHaveBeenCalled()

    // Clicking the inactive segment switches the limit view setting.
    await act(async () => {
      options[1]!.click()
    })
    expect(mockUpdateSettings).toHaveBeenCalledWith({ usage: { limits: 'used' } })
    mockUpdateSettings.mockClear()

    // Keyboard navigation switches view and moves focus to the chosen radio button.
    await act(async () => {
      options[0]!.dispatchEvent({ type: 'keydown', key: 'ArrowRight' })
    })
    expect(mockUpdateSettings).toHaveBeenCalledWith({ usage: { limits: 'used' } })
    expect(options[0]!.ownerDocument.activeElement).toBe(options[1])

    // PlanPart with showHeader=true shares the same dotless segmented toggle.
    const partHtml = renderToStaticMarkup(
      createElement(PlanPart, {
        limits: [SAMPLE_LIMIT],
        account: ACCOUNT_WITH_PLAN,
        showHeader: true,
      }),
    )
    expect(partHtml).toContain('kettu-ctx__plan-view')
    expect(partHtml).not.toContain('\u00b7 Left')
    expect(partHtml).not.toContain('\u00b7 Used')
  })

  it('smoothly transitions wave fill levels (including 0% and 100% edges) and percentage text on Left/Used toggle', async () => {
    vi.useFakeTimers()
    try {
      const limits: PlanLimit[] = [
        { ...SAMPLE_LIMIT, window: 'five_hour', label: '5-hour', usedPercent: 0 },
        {
          ...SAMPLE_LIMIT,
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 100,
          state: 'reached',
        },
        {
          ...SAMPLE_LIMIT,
          window: 'seven_day_sonnet',
          label: 'Weekly \u00b7 Sonnet',
          usedPercent: 24,
        },
        {
          ...SAMPLE_LIMIT,
          window: 'seven_day_opus',
          label: 'Weekly \u00b7 Opus',
          usedPercent: null,
        },
      ]

      mockLimitView = 'used'
      const { container } = installFakeDom()

      // Capture rAF frames so we can verify both mid-transition easing and final convergence.
      let nextFrameId = 1
      const pendingFrames = new Map<number, FrameRequestCallback>()
      const stubRaf = (cb: FrameRequestCallback) => {
        const id = nextFrameId++
        pendingFrames.set(id, cb)
        return id
      }
      const stubCancel = (id: number) => {
        pendingFrames.delete(id)
      }
      Object.assign(globalThis, {
        requestAnimationFrame: stubRaf,
        cancelAnimationFrame: stubCancel,
      })
      Object.assign(window, { requestAnimationFrame: stubRaf, cancelAnimationFrame: stubCancel })

      const flushFrame = (timestamp: number) => {
        const batch = [...pendingFrames.entries()]
        pendingFrames.clear()
        for (const [, cb] of batch) cb(timestamp)
      }

      mountedRoot = createRoot(container as unknown as Element)
      await act(async () => {
        mountedRoot!.render(createElement(ContextButton, baseProps({ limits })))
        await Promise.resolve()
      })

      const cards = container.findAll((el) => el.hasClass('kettu-limit'))
      expect(cards).toHaveLength(4)

      const cardByLabel = (name: string) =>
        cards.find(
          (card) => card.find((el) => el.hasClass('kettu-limit__label'))?.textContent === name,
        )!

      const zeroCard = cardByLabel('5-hour')
      const fullCard = cardByLabel('Weekly')
      const midCard = cardByLabel('Sonnet')
      const nullCard = cardByLabel('Opus')

      const waveOf = (card: FakeDomNode) => card.find((el) => el.hasClass('kettu-limit__wave'))!
      const levelOf = (card: FakeDomNode) =>
        card.find((el) => el.hasClass('kettu-limit__wave-level'))!
      const valueOf = (card: FakeDomNode) => card.find((el) => el.hasClass('kettu-limit__value'))!

      // Initial state in Used view: 0% is empty+settled, 100% is full+settled, 24% is partial.
      expect(waveOf(zeroCard).tagName).toBe('SPAN')
      expect(waveOf(zeroCard).getAttribute('data-state')).toBe('empty')
      expect(waveOf(zeroCard).getAttribute('data-settled')).toBe('')
      expect(String(levelOf(zeroCard).style.transform)).toContain('translate3d(-')
      expect(valueOf(zeroCard).textContent).toBe('0%')

      expect(waveOf(fullCard).tagName).toBe('SPAN')
      expect(waveOf(fullCard).getAttribute('data-state')).toBe('full')
      expect(waveOf(fullCard).getAttribute('data-settled')).toBe('')
      expect(String(levelOf(fullCard).style.transform)).toMatch(/translate3d\(\d+\.\d+%/)
      expect(valueOf(fullCard).textContent).toBe('100%')

      expect(waveOf(midCard).getAttribute('data-state')).toBe('partial')
      expect(waveOf(midCard).getAttribute('data-settled')).toBeNull()
      expect(valueOf(midCard).textContent).toBe('24%')

      expect(valueOf(nullCard).textContent).toBe('\u2014')

      // Toggle from Used -> Left on the same mounted tree.
      mockLimitView = 'left'
      await act(async () => {
        mountedRoot!.render(createElement(ContextButton, baseProps({ limits })))
        await Promise.resolve()
      })

      // Edge cards keep their DOM nodes mounted, un-settle during transition, and shift transforms.
      expect(waveOf(zeroCard).getAttribute('data-state')).toBe('full')
      expect(waveOf(zeroCard).getAttribute('data-settled')).toBeNull()
      expect(String(levelOf(zeroCard).style.transform)).toMatch(/translate3d\(\d+\.\d+%/)

      expect(waveOf(fullCard).getAttribute('data-state')).toBe('empty')
      expect(waveOf(fullCard).getAttribute('data-settled')).toBeNull()
      expect(String(levelOf(fullCard).style.transform)).toContain('translate3d(-')

      // Before paint / frame 1, percentage readouts hold their prior values without snapping.
      expect(valueOf(zeroCard).textContent).toBe('0%')
      expect(valueOf(fullCard).textContent).toBe('100%')
      expect(valueOf(midCard).textContent).toBe('24%')
      expect(valueOf(nullCard).textContent).toBe('\u2014')
      // ARIA meter values reflect the target immediately for assistive technologies.
      expect(zeroCard.getAttribute('aria-valuenow')).toBe('100')
      expect(fullCard.getAttribute('aria-valuenow')).toBe('0')
      expect(midCard.getAttribute('aria-valuenow')).toBe('76')

      // Step through rAF frames: t=0 starts, t=80 shows intermediate eased values, t=320 finishes.
      flushFrame(0)
      flushFrame(80)
      const midZero = Number.parseInt(valueOf(zeroCard).textContent, 10)
      const midFull = Number.parseInt(valueOf(fullCard).textContent, 10)
      const midPartial = Number.parseInt(valueOf(midCard).textContent, 10)
      expect(midZero).toBeGreaterThan(0)
      expect(midZero).toBeLessThan(100)
      expect(midFull).toBeGreaterThan(0)
      expect(midFull).toBeLessThan(100)
      expect(midPartial).toBeGreaterThan(24)
      expect(midPartial).toBeLessThan(76)

      flushFrame(320)
      expect(valueOf(zeroCard).textContent).toBe('100%')
      expect(valueOf(fullCard).textContent).toBe('0%')
      expect(valueOf(midCard).textContent).toBe('76%')
      expect(pendingFrames.size).toBe(0)

      // After the settle timer elapses, hidden edge waves pause while partial waves keep flowing.
      await act(async () => {
        vi.advanceTimersByTime(400)
      })
      expect(waveOf(zeroCard).getAttribute('data-settled')).toBe('')
      expect(waveOf(fullCard).getAttribute('data-settled')).toBe('')
      expect(waveOf(midCard).getAttribute('data-settled')).toBeNull()

      // With reduced motion enabled via setting, toggling snaps immediately with zero rAF frames.
      mockReduceMotion = 'always'
      mockLimitView = 'used'
      await act(async () => {
        mountedRoot!.render(createElement(ContextButton, baseProps({ limits })))
        await Promise.resolve()
      })
      expect(pendingFrames.size).toBe(0)
      expect(valueOf(zeroCard).textContent).toBe('0%')
      expect(valueOf(fullCard).textContent).toBe('100%')
      expect(valueOf(midCard).textContent).toBe('24%')

      // With reduced motion enabled via :root[data-reduce-motion='always'], toggling also snaps.
      mockReduceMotion = 'system'
      document.documentElement.setAttribute('data-reduce-motion', 'always')
      mockLimitView = 'left'
      await act(async () => {
        mountedRoot!.render(createElement(ContextButton, baseProps({ limits })))
        await Promise.resolve()
      })
      expect(pendingFrames.size).toBe(0)
      expect(valueOf(zeroCard).textContent).toBe('100%')
      expect(valueOf(fullCard).textContent).toBe('0%')
      expect(valueOf(midCard).textContent).toBe('76%')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps looping wave animations on wrapper spans, uses compositor-only level transitions, and honors reduced motion', async () => {
    const root = await mountContextButton({
      account: ACCOUNT_WITH_PLAN,
      limits: [
        SAMPLE_LIMIT,
        { ...SAMPLE_LIMIT, window: 'seven_day', label: 'Weekly', usedPercent: 100 },
      ],
    })

    // Every wave root and looping layer is a <span> wrapping a static <svg>, never animating <svg>.
    for (const wave of root.findAll((el) => el.hasClass('kettu-limit__wave'))) {
      expect(wave.tagName).toBe('SPAN')
      for (const layer of wave.findAll(
        (el) => el.hasClass('kettu-limit__wave-front') || el.hasClass('kettu-limit__wave-back'),
      )) {
        expect(layer.tagName).toBe('SPAN')
        const svg = layer.find((el) => el.tagName === 'SVG')
        expect(svg).not.toBeNull()
        expect(svg!.className).toBe('')
      }
    }

    const css = readFileSync(
      path.resolve(import.meta.dirname, '../../../styles/affect.css'),
      'utf8',
    )

    const levelBlock = /\.kettu-limit__wave-level\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(levelBlock).toContain('transform 320ms')
    expect(levelBlock).toContain('opacity 220ms')
    expect(levelBlock).not.toMatch(/\b(width|height|left|top)\s+\d/)

    const thumbBlock = /\.kettu-ctx__plan-thumb\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(thumbBlock).toContain('transition: transform')

    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.kettu-ctx__plan-thumb,[\s\S]*?\.kettu-limit__wave-level,[\s\S]*?\.kettu-limit__wave-glint[\s\S]*?transition: none;/,
    )
    expect(css).toMatch(
      /:root\[data-reduce-motion='always'\][\s\S]*?\.kettu-ctx__plan-thumb,[\s\S]*?\.kettu-limit__wave-level,[\s\S]*?\.kettu-limit__wave-glint[\s\S]*?transition: none;/,
    )
    expect(css).toContain(
      ":root[data-reduce-motion='always'] :is(.kettu-limit__wave-front, .kettu-limit__wave-back)",
    )
  })

  it('re-renders session context and token counts live when usage.tokenUnit switches while keeping exact hover titles (#3482)', async () => {
    const [{ i18n }, { DEFAULT_SETTINGS }, { useSettingsStore }] = await Promise.all([
      import('@renderer/lib/i18n'),
      import('@shared/settings'),
      import('@renderer/stores/settings-store'),
    ])
    const setUnit = (tokenUnit: 'locale' | 'kmb') => {
      useSettingsStore.setState({
        settings: {
          ...structuredClone(DEFAULT_SETTINGS),
          usage: { ...DEFAULT_SETTINGS.usage, tokenUnit },
        },
      })
    }

    await i18n.changeLanguage('zh-CN')
    setUnit('locale')
    try {
      const root = await mountContextButton({
        usage: {
          used: 120_000,
          size: 200_000,
          cost: null,
          tokens: {
            total: 1_234_567,
            input: 800_000,
            output: 200_000,
            thought: 0,
            cacheRead: 200_000,
            cacheWrite: 34_567,
          },
        },
      })

      const counts = root.find((el) => el.hasClass('kettu-ctx__counts'))
      const stat = root.find((el) => el.hasClass('kettu-ctx__stat'))
      expect(counts?.textContent).toBe('12万 / 20万')
      expect(stat?.getAttribute('title')).toContain('120,000 / 200,000')
      expect(root.textContent).toContain('123.5万')

      // Switching the store alone must re-render the open context popover immediately.
      await act(async () => {
        setUnit('kmb')
        await Promise.resolve()
      })

      expect(counts?.textContent).toBe('120K / 200K')
      expect(stat?.getAttribute('title')).toContain('120,000 / 200,000')
      expect(root.textContent).toContain('1.2M')
      expect(root.textContent).not.toContain('123.5万')
    } finally {
      setUnit('locale')
      await i18n.changeLanguage('en')
    }
  })

  it('zeros out expired plan limit windows and resets tier to safe in PlanLimitGroups to match rings (#3629)', async () => {
    const { cardRings } = await import('@renderer/features/usage/plan-cards')
    const { shownPercent } = await import('@renderer/lib/plan-limit')

    const resetAt = 1_700_000_060_000
    const limits: PlanLimit[] = [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 95,
        resetsAt: resetAt,
        state: 'reached',
        observedAt: 1_700_000_000_000,
      },
      {
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 76,
        resetsAt: resetAt + 5 * 24 * 60 * 60 * 1000,
        state: 'warning',
        observedAt: 1_700_000_000_000,
      },
      {
        window: 'seven_day_opus',
        label: 'Weekly · Opus',
        usedPercent: null,
        resetsAt: resetAt,
        state: 'ok',
        observedAt: 1_700_000_000_000,
      },
    ]

    const cardByLabel = (root: FakeDomNode, name: string) =>
      root
        .findAll((el) => el.hasClass('kettu-limit'))
        .find((card) => card.find((el) => el.hasClass('kettu-limit__label'))?.textContent === name)!
    const valueOf = (card: FakeDomNode) => card.find((el) => el.hasClass('kettu-limit__value'))!

    // Before reset (now < resetsAt): shows live percentage, crit/warn tiers, and countdown reset.
    mockReduceMotion = 'always'
    mockNow = resetAt - 30_000
    mockLimitView = 'used'
    const root = await mountContextButton({ account: ACCOUNT_WITH_PLAN, limits })
    const beforeFive = cardByLabel(root, '5-hour')
    const beforeWeek = cardByLabel(root, 'Weekly')
    expect(valueOf(beforeFive).textContent).toBe('95%')
    expect(beforeFive.getAttribute('aria-valuenow')).toBe('95')
    expect(beforeFive.getAttribute('data-tier')).toBe('crit')
    expect(beforeFive.getAttribute('data-zero')).toBeNull()
    expect(beforeFive.findAll((el) => el.hasClass('kettu-limit__reset'))).toHaveLength(2)
    expect(valueOf(beforeWeek).textContent).toBe('76%')
    expect(beforeWeek.getAttribute('data-tier')).toBe('warn')

    // Exactly at reset (now === resetsAt) in Used view: 5-hour drops to 0% and safe tier, matching cardRings.
    mockNow = resetAt
    await act(async () => {
      mountedRoot!.render(
        createElement(ContextButton, baseProps({ account: ACCOUNT_WITH_PLAN, limits })),
      )
      await Promise.resolve()
    })
    const ringsAtReset = cardRings(limits, mockNow)
    const fiveRing = ringsAtReset.find((ring) => ring.limit.window === 'five_hour')!
    const weekRing = ringsAtReset.find((ring) => ring.limit.window === 'seven_day')!
    expect(fiveRing.percent).toBe(0)
    expect(fiveRing.level).toBe('ok')
    expect(weekRing.percent).toBe(76)

    const expiredFiveUsed = cardByLabel(root, '5-hour')
    const activeWeekUsed = cardByLabel(root, 'Weekly')
    const expiredNullUsed = cardByLabel(root, 'Opus')
    expect(valueOf(expiredFiveUsed).textContent).toBe(`${shownPercent(fiveRing.percent, 'used')}%`)
    expect(expiredFiveUsed.getAttribute('aria-valuenow')).toBe('0')
    expect(expiredFiveUsed.getAttribute('data-tier')).toBe('safe')
    expect(expiredFiveUsed.getAttribute('data-zero')).toBe('')
    expect(expiredFiveUsed.getAttribute('data-full')).toBeNull()
    const expiredResets = expiredFiveUsed.findAll((el) => el.hasClass('kettu-limit__reset'))
    expect(expiredResets).toHaveLength(1)
    expect(expiredResets[0]!.textContent).toBe('\u00a0')
    expect(valueOf(activeWeekUsed).textContent).toBe('76%')
    expect(activeWeekUsed.getAttribute('data-tier')).toBe('warn')
    expect(activeWeekUsed.findAll((el) => el.hasClass('kettu-limit__reset'))).toHaveLength(2)
    expect(valueOf(expiredNullUsed).textContent).toBe('\u2014')
    expect(expiredNullUsed.getAttribute('aria-valuenow')).toBe('0')

    // After reset (now > resetsAt) in Left view: 5-hour shows 100% left and safe tier in both ContextButton and PlanPart.
    mockNow = resetAt + 60_000
    mockLimitView = 'left'
    await act(async () => {
      mountedRoot!.render(
        createElement(ContextButton, baseProps({ account: ACCOUNT_WITH_PLAN, limits })),
      )
      await Promise.resolve()
    })
    const expiredFiveLeft = cardByLabel(root, '5-hour')
    const activeWeekLeft = cardByLabel(root, 'Weekly')
    expect(valueOf(expiredFiveLeft).textContent).toBe(`${shownPercent(fiveRing.percent, 'left')}%`)
    expect(expiredFiveLeft.getAttribute('aria-valuenow')).toBe('100')
    expect(expiredFiveLeft.getAttribute('data-tier')).toBe('safe')
    expect(expiredFiveLeft.getAttribute('data-zero')).toBeNull()
    expect(expiredFiveLeft.getAttribute('data-full')).toBe('')
    expect(valueOf(activeWeekLeft).textContent).toBe('24%')
    expect(activeWeekLeft.getAttribute('data-tier')).toBe('warn')

    // Sidebar account hover card (`PlanPart`) shares `PlanLimitGroups` and stays consistent.
    const planPartHtml = renderToStaticMarkup(
      createElement(PlanPart, {
        limits: [limits[0]!],
        account: ACCOUNT_WITH_PLAN,
        showHeader: false,
      }),
    )
    expect(planPartHtml).toContain('aria-valuenow="100"')
    expect(planPartHtml).toContain('data-tier="safe"')
    expect(planPartHtml).toContain('data-compact=""')
    expect(planPartHtml).toContain('data-full=""')
    expect(planPartHtml).toContain('>100%<')
    expect(planPartHtml).not.toContain('data-tier="crit"')
    expect(planPartHtml).not.toContain('kettu-limit__meta')
  })

  it('animates collapsible context details, nested sub-lists, and MCP servers with bottom-anchored positioning and reduced-motion support', async () => {
    mockMcpServers = [makeServer()]
    const breakdownReport: ContextReport = {
      key: '198800/512000',
      loading: false,
      error: null,
      breakdown: {
        model: 'Gemini 4 Neon',
        used: 198_800,
        size: 512_000,
        observedAt: 1_700_000_000_000,
        categories: [
          { name: 'Messages', tokens: 169_300, share: 33.1 },
          { name: 'Memory files', tokens: 29_500, share: 5.8 },
          { name: 'Free space', tokens: 313_200, share: 61.1 },
        ],
        lists: [
          {
            name: 'Memory files',
            items: [{ name: '/Users/dev/project/CLAUDE.md', detail: null, tokens: '29.5k' }],
          },
        ],
      },
    }
    const root = await mountContextButton({
      usage: { ...BASE_USAGE, used: 198_800, size: 512_000 },
      context: breakdownReport,
    })

    // Bottom-anchored top positioner keeps the popover's lower edge fixed during height transitions.
    expect(capturedPopoverContentProps?.positionerClassName).toBe('kettu-ctx__pos')

    // Expanding Details renders an animated collapsible panel with an inner motion wrapper.
    const detailsToggle = root.find((el) => el.hasClass('kettu-ctx__details-toggle'))!
    await act(async () => {
      detailsToggle.click()
    })
    const details = root.find((el) => el.hasClass('kettu-ctx__details'))!
    expect(details.hasClass('kettu-ctx__collapse')).toBe(true)
    expect(details.find((el) => el.hasClass('kettu-ctx__collapse-inner'))).not.toBeNull()

    // Expanding a nested category list wraps its sub-items in the same collapsible transition shell.
    const memoryBtn = root.find(
      (el) => el.tagName === 'BUTTON' && el.hasClass('kettu-ctx__part-row'),
    )!
    await act(async () => {
      memoryBtn.click()
    })
    const partPanels = details.findAll((el) => el.hasClass('kettu-ctx__collapse'))
    expect(partPanels.length).toBeGreaterThanOrEqual(2)
    expect(root.find((el) => el.hasClass('kettu-ctx__part-items'))).not.toBeNull()

    // Expanding MCP servers wraps the server list in an animated collapsible panel outside the negative margin.
    const mcpToggle = root.find((el) => el.hasClass('kettu-ctx__mcp-toggle'))!
    await act(async () => {
      mcpToggle.click()
    })
    const mcpPanel = root.find((el) => el.hasClass('kettu-ctx__mcp-panel'))
    expect(mcpPanel).not.toBeNull()
    expect(mcpPanel!.find((el) => el.hasClass('kettu-ctx__collapse'))).not.toBeNull()
    expect(mcpPanel!.find((el) => el.hasClass('kettu-ctx__collapse-inner'))).not.toBeNull()

    const css = readFileSync(
      path.resolve(import.meta.dirname, '../../../styles/affect.css'),
      'utf8',
    )
    const posBlock = /\.kettu-ctx__pos\[data-side='top'\]\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(posBlock).toContain('justify-content: flex-end;')
    expect(posBlock).toContain('pointer-events: none;')

    const collapseBlock = /\.kettu-ctx__collapse\s*\{[^}]*\}/.exec(css)?.[0] ?? ''
    expect(collapseBlock).toContain('height: var(--collapsible-panel-height);')
    expect(collapseBlock).toContain('overflow: hidden;')
    expect(collapseBlock).toContain('transition:')

    const endingBlocks = Array.from(
      css.matchAll(/\.kettu-ctx__collapse\[data-ending-style\]\s*\{[^}]*\}/g),
      (m) => m[0],
    ).join('\n')
    expect(endingBlocks).toContain('height: 0;')
    expect(endingBlocks).toContain('opacity: 0;')
    expect(endingBlocks).toContain('pointer-events: none;')

    const reducedMedia = Array.from(
      css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g),
      (m) => m[0],
    ).join('\n')
    expect(reducedMedia).toContain('.kettu-ctx__collapse')
    expect(reducedMedia).toContain('.kettu-ctx__collapse-inner')
    expect(reducedMedia).toContain('.kettu-ctx__details-chevron')

    const reducedAttr =
      /:root\[data-reduce-motion='always'\]\s*:is\([\s\S]*?\.kettu-ctx__collapse[\s\S]*?\)\s*\{[^}]*\}/.exec(
        css,
      )?.[0] ?? ''
    expect(reducedAttr).toContain('transition: none;')
  })
})

describe('CacheButton tray hit rate and TTL 3-state display (#3560)', () => {
  const MINUTE = 60_000
  const SAMPLE_REQUEST: LastRequest = {
    at: 1_699_999_952_000,
    input: 2_400,
    cacheRead: 34_400,
    cacheWrite: 3_200,
    output: 420,
    ms: 3_200,
  }

  beforeEach(() => {
    mockNow = 1_700_000_000_000
  })

  function renderCache(props: {
    cache: CacheExpiry | null
    lastRequest?: LastRequest | null
    turnCache?: TurnCacheTotals | null
    running?: boolean
    used?: number
  }): string {
    return renderToStaticMarkup(
      createElement(CacheButton, {
        cache: props.cache,
        lastRequest: props.lastRequest ?? null,
        turnCache: props.turnCache ?? null,
        running: props.running ?? false,
        used: props.used ?? 40_000,
      }),
    )
  }

  it('renders hit rate alongside active, nearing-expiry warning, and expired TTL states', () => {
    const baseCache: CacheExpiry = {
      lastRequestAt: mockNow - 48_000,
      ttl: 5 * MINUTE,
      expiresAt: mockNow + 252_000, // 4m 12s remaining
      estimate: false,
    }

    // Active TTL (warm): muted countdown alongside hit rate + combined popover breakdown.
    const activeHtml = renderCache({ cache: baseCache, lastRequest: SAMPLE_REQUEST })
    expect(activeHtml).toContain('data-combined=""')
    expect(activeHtml).toContain('data-phase="warm"')
    expect(activeHtml).not.toContain('data-tone="warn"')
    expect(activeHtml).not.toContain('data-expired=""')
    expect(activeHtml).toContain('86%')
    expect(activeHtml).toContain('kettu-tray-cache__sep')
    expect(activeHtml).toContain('kettu-tray-cache__icon')
    expect(activeHtml).toContain('data-state="ok"')
    expect(activeHtml).toContain('4m 12s')
    expect(activeHtml).toContain('aria-label="Prompt cache: 86% hit, 4m 12s"')
    expect(activeHtml).toContain('Last hit')
    expect(activeHtml).toContain('Cache read')
    expect(activeHtml).toContain('Cache write')
    expect(activeHtml).toContain('Uncached input')

    // Nearing expiry (ending) while idle: TTL segment switches to warning highlight while hit stays calm.
    const warnCache: CacheExpiry = {
      lastRequestAt: mockNow - (5 * MINUTE - 42_000),
      ttl: 5 * MINUTE,
      expiresAt: mockNow + 42_000, // 0m 42s remaining
      estimate: false,
    }
    const warnHtml = renderCache({ cache: warnCache, lastRequest: SAMPLE_REQUEST, running: false })
    expect(warnHtml).toContain('data-combined=""')
    expect(warnHtml).toContain('data-phase="ending"')
    expect(warnHtml).toContain('data-tone="warn"')
    expect(warnHtml).toContain('kettu-tray-cache__hit')
    expect(warnHtml).toContain('data-state="warn"')
    expect(warnHtml).toContain('0m 42s')
    expect(warnHtml).toContain('86%')

    // While a turn runs, nearing-expiry suppresses the warning highlight.
    const runningHtml = renderCache({
      cache: warnCache,
      lastRequest: SAMPLE_REQUEST,
      running: true,
    })
    expect(runningHtml).toContain('data-phase="ending"')
    expect(runningHtml).not.toContain('data-tone="warn"')
    expect(runningHtml).toContain('data-state="ok"')
    expect(runningHtml).toContain('0m 42s')

    // Expired: retains last hit rate alongside Expired label (no isolated "Expired", no timer icon).
    const expiredCache: CacheExpiry = {
      lastRequestAt: mockNow - 6 * MINUTE,
      ttl: 5 * MINUTE,
      expiresAt: mockNow - MINUTE,
      estimate: false,
    }
    const expiredHtml = renderCache({ cache: expiredCache, lastRequest: SAMPLE_REQUEST })
    expect(expiredHtml).toContain('data-combined=""')
    expect(expiredHtml).toContain('data-phase="expired"')
    expect(expiredHtml).toContain('data-expired=""')
    expect(expiredHtml).toContain('data-state="expired"')
    expect(expiredHtml).toContain('86%')
    expect(expiredHtml).toContain('Expired')
    expect(expiredHtml).not.toContain('kettu-tray-cache__icon')
    expect(expiredHtml).toContain('aria-label="Prompt cache: 86% hit, Expired"')
    expect(expiredHtml).toContain('Last hit')
  })

  it('shows hit-only on tray for estimated TTL models (keeping estimate inside popover) and dynamic cache models', () => {
    const usageWithCache: SessionUsage = {
      used: 40_000,
      size: 200_000,
      cost: null,
      tokens: null,
      cache: { lastRequestAt: mockNow - 48_000, ttl: null },
    }
    const modelConfig = (value: string) => [
      { id: 'model', name: 'Model', category: 'model' as const, type: 'select' as const, value },
    ]

    // Pi Anthropic (5m estimated TTL) -> clean hit-only on tray (no fake stopwatch), estimate note inside popover.
    const piAnthropic = cacheExpiry(
      { agentId: 'pi', config: modelConfig('anthropic/claude-sonnet-4-6'), usage: usageWithCache },
      null,
    )
    const piAnthropicHtml = renderCache({ cache: piAnthropic, lastRequest: SAMPLE_REQUEST })
    expect(piAnthropicHtml).not.toContain('data-combined=""')
    expect(piAnthropicHtml).toContain('86%')
    expect(piAnthropicHtml).not.toContain('~4m 12s')
    expect(piAnthropicHtml).toContain('Lasts about 5 min')
    expect(piAnthropicHtml).toContain('aria-label="Prompt cache: 86% hit"')

    // Pi OpenAI Codex GPT-5.5 (30m estimated TTL) -> clean hit-only on tray, 30 min estimate inside popover.
    const piCodex = cacheExpiry(
      { agentId: 'pi', config: modelConfig('openai-codex/gpt-5.5'), usage: usageWithCache },
      null,
    )
    const piCodexHtml = renderCache({ cache: piCodex, lastRequest: SAMPLE_REQUEST })
    expect(piCodexHtml).not.toContain('data-combined=""')
    expect(piCodexHtml).toContain('86%')
    expect(piCodexHtml).toContain('Lasts about 30 min')

    // Codex with estimated TTL keeps tray hit-only instead of showing "Expired" guesses.
    const expiredEstimated = cacheExpiry(
      {
        agentId: 'codex',
        config: modelConfig('gpt-5.4'),
        usage: { ...usageWithCache, cache: { lastRequestAt: mockNow - 10 * MINUTE, ttl: null } },
      },
      { kind: 'account', label: 'account', email: null },
    )
    const expiredEstimatedHtml = renderCache({
      cache: expiredEstimated,
      lastRequest: SAMPLE_REQUEST,
    })
    expect(expiredEstimatedHtml).not.toContain('data-combined=""')
    expect(expiredEstimatedHtml).toContain('86%')
    expect(expiredEstimatedHtml).toContain('Lasts about 5 min')

    // Antigravity Claude & OpenCode OpenAI also keep estimated retention inside popover only.
    const agyClaude = cacheExpiry(
      { agentId: 'antigravity', config: modelConfig('claude-sonnet-5-5'), usage: usageWithCache },
      null,
    )
    const agyClaudeHtml = renderCache({ cache: agyClaude, lastRequest: SAMPLE_REQUEST })
    expect(agyClaudeHtml).toContain('86%')
    expect(agyClaudeHtml).toContain('Lasts about 5 min')
    expect(agyClaudeHtml).not.toContain('~4m 12s')

    const opencodeOpenAi = cacheExpiry(
      { agentId: 'opencode', config: modelConfig('openai/gpt-5.4'), usage: usageWithCache },
      null,
    )
    const opencodeOpenAiHtml = renderCache({ cache: opencodeOpenAi, lastRequest: SAMPLE_REQUEST })
    expect(opencodeOpenAiHtml).toContain('86%')
    expect(opencodeOpenAiHtml).toContain('Lasts about 5 min')

    // Pi non-TTL provider (Google Gemini) renders hit-only dynamic cache display.
    const piGemini = cacheExpiry(
      { agentId: 'pi', config: modelConfig('google/gemini-2.5-pro'), usage: usageWithCache },
      null,
    )
    const piGeminiHtml = renderCache({ cache: piGemini, lastRequest: SAMPLE_REQUEST })
    expect(piGeminiHtml).not.toContain('data-combined=""')
    expect(piGeminiHtml).toContain('86%')
    expect(piGeminiHtml).toContain('Dynamic lifetime')
    expect(piGeminiHtml).toContain('aria-label="Prompt cache: 86% hit"')
  })

  it('prefers cumulative turnCache on tray while showing single-step comparison inside popover', () => {
    const turnCache: TurnCacheTotals = {
      since: 1_699_999_900_000,
      at: SAMPLE_REQUEST.at,
      input: 40_800,
      cacheRead: 39_200,
      cacheWrite: 0,
      requests: 2,
    }
    const html = renderCache({ cache: null, lastRequest: SAMPLE_REQUEST, turnCache })
    // Turn cumulative hit is 49% (39.2k / 80k), while lastRequest single-step is 86%.
    expect(html).toContain('49%')
    expect(html).toContain('Last request')
    expect(html).toContain('86%')
  })

  it('keeps hit rate visible during in-flight streaming once input counts arrive, and falls back to TTL-only when input is missing', () => {
    const inFlightWithInput: LastRequest = {
      at: mockNow,
      input: 1_000,
      cacheRead: 9_000,
      cacheWrite: null,
      output: null,
      ms: null,
    }
    const inFlightNoInput: LastRequest = {
      at: mockNow,
      input: null,
      cacheRead: null,
      cacheWrite: null,
      output: null,
      ms: null,
    }
    const cache: CacheExpiry = {
      lastRequestAt: mockNow - 48_000,
      ttl: 5 * MINUTE,
      expiresAt: mockNow + 252_000,
      estimate: false,
    }
    const streamingHtml = renderCache({ cache, lastRequest: inFlightWithInput })
    expect(streamingHtml).toContain('data-combined=""')
    expect(streamingHtml).toContain('90%')
    expect(streamingHtml).toContain('4m 12s')

    const missingInputHtml = renderCache({ cache, lastRequest: inFlightNoInput })
    expect(missingInputHtml).not.toContain('data-combined=""')
    expect(missingInputHtml).toContain('kettu-tray-cache__icon')
    expect(missingInputHtml).toContain('4m 12s')
    expect(missingInputHtml).not.toContain('Last hit')
  })

  it('renders compact SpeedButton with turn-weighted average, end-to-end throughput, and droppable /s unit', () => {
    const speed: OutputSpeed = {
      last: { tokens: 200, ms: 1_000, approx: false, firstTokenMs: 1_000 },
      recent: [
        { rate: 100, approx: false },
        { rate: 200, approx: false },
      ],
      turn: { since: 10, tokens: 600, ms: 5_000, requests: 2, approx: 0 },
      session: { tokens: 600, ms: 5_000, requests: 2, approx: 0 },
    }
    const html = renderToStaticMarkup(createElement(SpeedButton, { speed }))
    // Primary headline & button show weighted turn average (120/s), with /s wrapped for narrow hiding.
    expect(html).toContain('120')
    expect(html).toContain('kettu-tray-speed__unit">/s<')
    // Dedicated speed popover shows end-to-end throughput (200 tok / 2s = 100 tok/s) and latest step (200 tok/s).
    expect(html).toContain('End-to-end')
    expect(html).toContain('100 tok/s')
    expect(html).toContain('200 tok/s')
  })

  it('defines light/dark token colors, warning highlight, and lossless progressive tray rules in affect.css', () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, '../../../styles/affect.css'),
      'utf8',
    )
    expect(css).toContain('.ui-as-tray-link.kettu-tray-link--meter')
    expect(css).toContain('white-space: nowrap;')
    expect(css).toContain(".kettu-tray-cache__ttl[data-state='warn']")
    expect(css).toContain('color: var(--warning);')
    expect(css).toContain(".kettu-tray-cache__ttl[data-state='expired']")
    expect(css).toContain(
      '.kettu-tray-link--cache[data-combined][data-expired] > .kettu-tray-cache__sep',
    )
    expect(css).toContain(
      ".kettu-tray-link--cache[data-combined][data-tone='warn'] > .kettu-tray-cache__hit",
    )
    // Lossless narrow tray: drops low-priority unit/text instead of display:none on speed or cache buttons.
    expect(css).toContain('.kettu-tray-speed__unit')
    expect(css).not.toMatch(/\.kettu-tray-link--speed\s*\{\s*display:\s*none/)
    expect(css).not.toMatch(/\.kettu-tray-link--cache\s*\{\s*display:\s*none/)
  })
})
