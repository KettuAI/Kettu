// Interaction and popover tests for Bot extra authorized folders in BotProjectsChip
// and BotEditorPage (local native folder picker, remote path verification, inline
// read/write toggle, one-click revoke, dangerous-path error feedback, and TurnDots loading).

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BOT_LIMITS,
  type BotCheckFolderResult,
  type BotHostTarget,
  type BotView,
} from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'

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
  checkFolder:
    vi.fn<(hostId: string | null, folderPath: string) => Promise<BotCheckFolderResult>>(),
  create: vi.fn(),
  update: vi.fn<(botId: string, changes: Record<string, unknown>) => Promise<void>>(
    async () => undefined,
  ),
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
    selector({ byId: {} }),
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

// Inline Popover mock so BotProjectsChip popover content renders and handles clicks in Node DOM tests.
vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-popover': 'true' }, children),
  PopoverTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('div', { 'data-mock-popover-trigger': 'true' }, render, children),
  PopoverContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-mock-popover-content': 'true' }, children),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

import BotEditorPage from './bot-editor'
import { BotProjectsChip } from './bot-projects-chip'

// Minimal DOM harness so React 19 createRoot interaction tests run directly in Vitest's node environment.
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

const LOCAL_HOST: BotHostTarget = {
  hostId: null,
  name: 'MacBook Pro',
  platform: 'darwin',
  online: true,
  self: true,
  projects: [{ path: '/Users/dev/app', name: 'app' }],
  agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
  load: { cpuPct: null, memPct: null, workingSessions: 0 },
}

const REMOTE_HOST: BotHostTarget = {
  hostId: 'host-linux',
  name: 'Linux Build Box',
  platform: 'linux',
  online: true,
  self: false,
  projects: [{ path: '/srv/api', name: 'api' }],
  agents: [{ id: 'codex', name: 'Codex', ready: true, mcp: true }],
  load: { cpuPct: null, memPct: null, workingSessions: 0 },
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-aabbcc112233',
    name: 'Archive Analyst',
    handle: 'analyst',
    description: 'Inspects notes and logs',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [
      {
        hostId: null,
        hostName: 'MacBook Pro',
        projectMode: 'selected_projects',
        projects: [{ path: '/Users/dev/app', name: 'app' }],
        extraFolders: [{ path: '/Users/dev/Documents/notes', name: 'notes', access: 'read' }],
      },
      {
        hostId: 'host-linux',
        hostName: 'Linux Build Box',
        projectMode: 'selected_projects',
        projects: [{ path: '/srv/api', name: 'api' }],
        extraFolders: [{ path: '/data/logs', name: 'logs', access: 'write' }],
      },
    ],
    unassignedTargetPolicy: 'ask',
    targetMode: 'selected',
    targets: [],
    scope: { level: 'edit', web: true },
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('Bot extra folders UI interactions (#3472)', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null
  let openProjectMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    mockBotsState.byId = {}
    mockBotsState.targets = [LOCAL_HOST, REMOTE_HOST]
    openProjectMock = vi.fn(async () => null)

    doc = new FakeDocument()
    container = doc.createElement('div')
    doc.body.appendChild(container)
    const fakeWindow = {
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
      kettu: {
        dialogs: {
          openProject: openProjectMock,
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    doc.defaultView = fakeWindow
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('Node', FakeNodeBase)
    vi.stubGlobal('Element', FakeElementBase)
    vi.stubGlobal('HTMLElement', FakeElementBase)
    vi.stubGlobal('HTMLInputElement', FakeElementBase)
    vi.stubGlobal('SVGElement', FakeElementBase)
    vi.stubGlobal('Document', FakeDocumentBase)
    vi.stubGlobal('HTMLIFrameElement', FakeElementBase)
    vi.stubGlobal('ShadowRoot', FakeNodeBase)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount()
      })
      root = null
    }
    vi.unstubAllGlobals()
  })

  it('shows authorized projects and extra folders in BotProjectsChip popover and supports inline read/write toggle and one-click revoke', async () => {
    const bot = makeBotView()
    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotProjectsChip, { bot }))
    })

    // Popover shows both authorized projects and extra folders for each computer.
    const popoverText = container.textContent
    expect(popoverText).toContain('MacBook Pro')
    expect(popoverText).toContain('/Users/dev/app')
    expect(popoverText).toContain('/Users/dev/Documents/notes')
    expect(popoverText).toContain('Linux Build Box')
    expect(popoverText).toContain('/srv/api')
    expect(popoverText).toContain('/data/logs')
    expect(popoverText).toContain(enBots.projectsChip.extraFoldersTitle)

    // Toggle local extra folder from read -> write.
    const readOnlyBtn = findNodes(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === enBots.projectsChip.folderReadOnly,
    )[0]
    expect(readOnlyBtn).toBeDefined()
    flushSync(() => {
      readOnlyBtn!.dispatchEvent({ type: 'click', bubbles: true })
    })
    await flushMicrotasks()
    expect(mockBotsState.update).toHaveBeenCalledWith(bot.id, {
      authorizedHosts: [
        expect.objectContaining({
          hostId: null,
          extraFolders: [{ path: '/Users/dev/Documents/notes', name: 'notes', access: 'write' }],
        }),
        expect.objectContaining({
          hostId: 'host-linux',
          extraFolders: [{ path: '/data/logs', name: 'logs', access: 'write' }],
        }),
      ],
    })

    // Revoke remote extra folder removes extraFolders property when empty.
    mockBotsState.update.mockClear()
    await vi.waitFor(() => {
      const btn = findNodes(
        container,
        (n) =>
          n.tagName === 'BUTTON' &&
          n.getAttribute('aria-label') === `${enBots.projectsChip.revokeFolder} logs`,
      )[0]
      expect(btn).toBeDefined()
      expect(btn?.disabled).toBe(false)
    })
    const revokeRemoteBtn = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        n.getAttribute('aria-label') === `${enBots.projectsChip.revokeFolder} logs`,
    )[0]
    expect(revokeRemoteBtn).toBeDefined()
    flushSync(() => {
      revokeRemoteBtn!.dispatchEvent({ type: 'click', bubbles: true })
    })
    await vi.waitFor(() => {
      expect(mockBotsState.update).toHaveBeenCalledTimes(1)
    })
    const updatedHosts = mockBotsState.update.mock.calls[0]?.[1]?.authorizedHosts as Array<
      Record<string, unknown>
    >
    const linuxEntry = updatedHosts.find((h) => h.hostId === 'host-linux')
    expect(linuxEntry).toBeDefined()
    expect('extraFolders' in linuxEntry!).toBe(false)
  })

  it('verifies local picked folder (defaulting to read-only), toggles read/write, revokes, and surfaces secret_directory error in BotEditorPage', async () => {
    const bot = makeBotView({
      authorizedHosts: [
        {
          hostId: null,
          hostName: 'MacBook Pro',
          projectMode: 'selected_projects',
          projects: [{ path: '/Users/dev/app', name: 'app' }],
        },
        {
          hostId: 'host-linux',
          hostName: 'Linux Build Box',
          projectMode: 'selected_projects',
          projects: [{ path: '/srv/api', name: 'api' }],
        },
      ],
    })
    mockBotsState.byId = { [bot.id]: bot }
    openProjectMock.mockResolvedValueOnce('/Users/dev/Archive')
    mockBotsState.checkFolder.mockResolvedValueOnce({
      ok: true,
      path: '/Users/dev/Archive',
      name: 'Archive',
    })

    root = createRoot(container as unknown as Element)
    flushSync(() => {
      root!.render(createElement(BotEditorPage, { botId: bot.id }))
    })

    // Click local "Choose folder…" button -> calls native openProject dialog + checkFolder, adds folder as read-only.
    const chooseBtn = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' && n.textContent.includes(enBots.editor.extraFoldersChooseLocal),
    )[0]
    expect(chooseBtn).toBeDefined()
    flushSync(() => {
      chooseBtn!.dispatchEvent({ type: 'click', bubbles: true })
    })
    await vi.waitFor(() => {
      expect(openProjectMock).toHaveBeenCalledTimes(1)
      expect(mockBotsState.checkFolder).toHaveBeenCalledWith(null, '/Users/dev/Archive', null)
      expect(container.textContent).toContain('/Users/dev/Archive')
    })

    // Newly added folder defaults to Read only (aria-checked="true").
    const readRadio = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        n.getAttribute('role') === 'radio' &&
        n.textContent.trim() === enBots.editor.extraFoldersAccessRead,
    )[0]
    const writeRadio = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        n.getAttribute('role') === 'radio' &&
        n.textContent.trim() === enBots.editor.extraFoldersAccessWrite,
    )[0]
    expect(readRadio?.getAttribute('aria-checked')).toBe('true')
    expect(writeRadio?.getAttribute('aria-checked')).toBe('false')

    // Switch inline to Read & write.
    flushSync(() => {
      writeRadio!.dispatchEvent({ type: 'click', bubbles: true })
    })
    expect(writeRadio?.getAttribute('aria-checked')).toBe('true')
    expect(readRadio?.getAttribute('aria-checked')).toBe('false')

    // Click revoke button to remove the folder from draft.
    const revokeBtn = findNodes(
      container,
      (n) =>
        n.tagName === 'BUTTON' &&
        n.getAttribute('aria-label') === `${enBots.editor.extraFoldersRevoke} Archive`,
    )[0]
    expect(revokeBtn).toBeDefined()
    flushSync(() => {
      revokeBtn!.dispatchEvent({ type: 'click', bubbles: true })
    })
    expect(container.textContent).not.toContain('/Users/dev/Archive')

    // Picking a secret credential directory shows inline alert error and does not add the folder.
    openProjectMock.mockResolvedValueOnce('/Users/dev/.ssh')
    mockBotsState.checkFolder.mockResolvedValueOnce({
      ok: false,
      code: 'secret_directory',
      reason: 'Secret and credential directories cannot be authorized.',
    })
    flushSync(() => {
      chooseBtn!.dispatchEvent({ type: 'click', bubbles: true })
    })
    await vi.waitFor(() => {
      const alertNode = findNodes(container, (n) => n.getAttribute('role') === 'alert')[0]
      expect(alertNode?.textContent).toContain(enBots.editor.extraFoldersErrors.secret_directory)
    })
    expect(container.textContent).not.toContain('/Users/dev/.ssh')
  })

  it('uses native TurnDots (never circular spinners) for folder verification loading states', async () => {
    const source = await readFile(path.join(__dirname, 'bot-editor.tsx'), 'utf8')
    expect(source).toContain('<TurnDots phase="working"')
    expect(source).not.toMatch(/animate-spin|Loading03Icon|border-t-transparent/)
  })
})
