import { createElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseDiffFromFile } from '@pierre/diffs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { ThreadState } from '@shared/thread'
import enFiles from '@shared/locales/en/files.json'
import zhFiles from '@shared/locales/zh-CN/files.json'
import {
  addPreviewChatContext,
  clearPreviewChatContexts,
  MAX_PREVIEW_CHAT_CONTEXTS,
  removePreviewChatContext,
  resetPreviewChatStore,
  resolvePreviewChatSession,
  setPreviewChatDraft,
  setPreviewChatHeight,
  setPreviewChatMode,
  togglePreviewChatHidden,
  usePreviewChatStore,
} from '@renderer/stores/preview-chat'
import { extractDiffSelectionContext } from './diff-selection'
import {
  buildPreviewChatMessage,
  clampFloatingChatHeight,
  extractRecentChatItems,
  formatContextChipBlock,
  formatContextChipLabel,
  latestAgentSummary,
  previewChatKeyAction,
  resolveFloatingChatEscape,
} from './preview-chat-model'

const {
  hostMock,
  showSendingMock,
  unshowMock,
  toastMock,
  focusSessionMock,
  sessionsState,
  threadsState,
  viewState,
  settingsState,
} = vi.hoisted(() => {
  if (typeof globalThis.document === 'undefined') {
    Object.assign(globalThis, {
      document: {
        oninput: null,
        createElement: () => ({ oninput: () => {}, setAttribute() {}, style: {} }),
        documentElement: { style: {} },
        querySelectorAll: () => [],
      },
    })
  }
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        document: globalThis.document,
        kettu: { platform: 'darwin', client: 'desktop' },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  const unshow = vi.fn()
  return {
    hostMock: vi.fn<() => Promise<{ itemId: string | null }>>(async () => ({ itemId: null })),
    unshowMock: unshow,
    showSendingMock: vi.fn(() => unshow),
    toastMock: vi.fn(),
    focusSessionMock: vi.fn(async () => {}),
    sessionsState: {
      byId: {} as Record<string, SessionSummary>,
    },
    threadsState: {
      replicas: {} as Record<string, { state?: ThreadState }>,
    },
    viewState: {
      sidePaneMaximized: true,
    },
    settingsState: {
      settings: { general: { sendKey: 'enter' as 'enter' | 'mod-enter' } },
    },
  }
})

function lookup(dict: Record<string, unknown>, path: string): string | undefined {
  let cur: unknown = dict
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' ? cur : undefined
}

function translate(key: string, vars?: Record<string, unknown>): string {
  const [, rest] = key.includes(':') ? key.split(':', 2) : ['files', key]
  const raw =
    lookup(enFiles as Record<string, unknown>, rest!) ??
    (vars && typeof vars.count === 'number'
      ? lookup(enFiles as Record<string, unknown>, `${rest}_${vars.count === 1 ? 'one' : 'other'}`)
      : undefined) ??
    key
  if (!vars) return raw
  return raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`,
  )
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: translate }),
}))

vi.mock('@renderer/lib/host', () => ({
  host: hostMock,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: toastMock,
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ render, children }: { render: ReactNode; children?: ReactNode }) => {
    if (render && typeof render === 'object' && 'type' in render) {
      const el = render as { type: string; props: Record<string, unknown> }
      return createElement(el.type, el.props, children)
    }
    return createElement('span', null, children)
  },
  TooltipContent: () => null,
}))

vi.mock('@renderer/components/agents/agent-mark', () => ({
  AgentMark: () => createElement('span', { 'data-agent-mark': '' }),
}))

vi.mock('@renderer/features/git/gh-reference-data', () => ({
  GitHostContext: ({ children }: { children?: ReactNode }) => children,
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) =>
    createElement('div', { 'data-markdown': '' }, markdown),
}))

vi.mock('@renderer/features/session/turn-dots', () => ({
  TurnDots: ({ phase }: { phase: string }) => createElement('span', { 'data-turn-dots': phase }),
  BackgroundDots: () => createElement('span', { 'data-background-dots': '' }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Claude Code',
  useAgentsStore: Object.assign(() => ({}), { getState: () => ({}), subscribe: () => () => {} }),
}))

vi.mock('./mention-lines', () => ({
  quoteInComposer: vi.fn(() => null),
}))

vi.mock('@renderer/stores/sessions', () => ({
  hostOfSession: () => null,
  useSessionsStore: (selector: (s: typeof sessionsState) => unknown) => selector(sessionsState),
}))

vi.mock('@renderer/stores/threads', () => ({
  focusSession: focusSessionMock,
  showSending: showSendingMock,
  useThreadsStore: (selector: (s: typeof threadsState) => unknown) => selector(threadsState),
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: (selector: (s: typeof settingsState) => unknown) => selector(settingsState),
}))

vi.mock('@renderer/stores/view', () => ({
  panelSession: (panel: string) =>
    panel.startsWith('new:') || panel.startsWith('task:') || panel.startsWith('bot:')
      ? null
      : panel,
  useViewStore: Object.assign((selector: (s: typeof viewState) => unknown) => selector(viewState), {
    getState: () => viewState,
    setState: (partial: Partial<typeof viewState>) => {
      Object.assign(viewState, partial)
    },
  }),
}))

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'claude-code',
    projectPath: '/work/repo',
    status: 'ready',
    title: 'Fix relay reconnect race',
    createdAt: 1,
    updatedAt: 2,
    parentId: null,
    origin: 'user',
    archivedAt: null,
    scratch: false,
    ...overrides,
  } as SessionSummary
}

function makeThreadState(overrides: Partial<ThreadState> = {}): ThreadState {
  return {
    session: {
      id: 'sess-1',
      agentId: 'claude-code',
      projectPath: '/work/repo',
      acpSessionId: null,
      status: 'ready',
      title: 'Fix relay reconnect race',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 2,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    order: [],
    byId: {},
    ...overrides,
  } as ThreadState
}

describe('preview-chat store', () => {
  beforeEach(() => {
    resetPreviewChatStore()
  })

  it('activates only for maximized diff/files panes belonging to a real session', () => {
    expect(resolvePreviewChatSession('sess-1', 'diff', true)).toBe('sess-1')
    expect(resolvePreviewChatSession('sess-1', 'files', true)).toBe('sess-1')
    expect(resolvePreviewChatSession('sess-1', 'file', true)).toBe('sess-1')
    expect(resolvePreviewChatSession('sess-1', 'diff', false)).toBeNull()
    expect(resolvePreviewChatSession('sess-1', 'terminal', true)).toBeNull()
    expect(resolvePreviewChatSession('sess-1', 'browser', true)).toBeNull()
    expect(resolvePreviewChatSession('new:/work/repo', 'diff', true)).toBeNull()
    expect(resolvePreviewChatSession('task:t1', 'files', true)).toBeNull()
    expect(resolvePreviewChatSession(null, 'diff', true)).toBeNull()
  })

  it('manages mode transitions, hidden toggle memory, and clamped panel height', () => {
    setPreviewChatMode('sess-1', 'expanded')
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('expanded')

    // Toggling hidden remembers the last visible mode (`expanded`) on restore.
    expect(togglePreviewChatHidden('sess-1')).toBe('hidden')
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('hidden')
    expect(togglePreviewChatHidden('sess-1')).toBe('expanded')
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('expanded')

    setPreviewChatHeight('sess-1', 100)
    expect(usePreviewChatStore.getState().heightByPanel['sess-1']).toBe(240)
    setPreviewChatHeight('sess-1', 999)
    expect(usePreviewChatStore.getState().heightByPanel['sess-1']).toBe(640)
  })

  it('appends multiple context chips, deduplicates identical selections, enforces limit, and supports removal', () => {
    const first = addPreviewChatContext(
      'sess-1',
      {
        path: 'src/relay/reconnect.ts',
        name: 'reconnect.ts',
        kind: 'diff',
        lines: [42, 46],
        diffSide: 'additions',
        hunkHeader: '@@ -38,6 +38,11 @@',
        text: '+clearTimeout(ctx.pendingTimer)',
      },
      { panel: 'sess-1', expand: true },
    )
    expect(first).toEqual({ added: true, limitReached: false })
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('expanded')
    expect(usePreviewChatStore.getState().focusTickBySession['sess-1']).toBe(1)

    // Identical selection does not duplicate, but still focuses.
    const dup = addPreviewChatContext(
      'sess-1',
      {
        path: 'src/relay/reconnect.ts',
        name: 'reconnect.ts',
        kind: 'diff',
        lines: [42, 46],
        diffSide: 'additions',
        hunkHeader: '@@ -38,6 +38,11 @@',
        text: '+clearTimeout(ctx.pendingTimer)',
      },
      { panel: 'sess-1' },
    )
    expect(dup).toEqual({ added: false, limitReached: false })
    expect(usePreviewChatStore.getState().contextsBySession['sess-1']).toHaveLength(1)
    expect(usePreviewChatStore.getState().focusTickBySession['sess-1']).toBe(2)

    // Adding up to MAX_PREVIEW_CHAT_CONTEXTS succeeds; next hits limit.
    for (let i = 1; i < MAX_PREVIEW_CHAT_CONTEXTS; i++) {
      const res = addPreviewChatContext('sess-1', {
        path: `src/file-${i}.ts`,
        name: `file-${i}.ts`,
        kind: 'file',
        lines: [i, i + 1],
        text: `const v${i} = ${i}`,
      })
      expect(res).toEqual({ added: true, limitReached: false })
    }
    const overflow = addPreviewChatContext('sess-1', {
      path: 'src/overflow.ts',
      name: 'overflow.ts',
      kind: 'file',
      lines: [1, 2],
      text: 'overflow',
    })
    expect(overflow).toEqual({ added: false, limitReached: true })

    const firstId = usePreviewChatStore.getState().contextsBySession['sess-1']![0]!.id
    removePreviewChatContext('sess-1', firstId)
    expect(usePreviewChatStore.getState().contextsBySession['sess-1']).toHaveLength(
      MAX_PREVIEW_CHAT_CONTEXTS - 1,
    )

    clearPreviewChatContexts('sess-1')
    expect(usePreviewChatStore.getState().contextsBySession['sess-1']).toEqual([])
  })
})

describe('preview-chat-model helpers', () => {
  it('formats chip labels and structured prompts for file and diff selections', () => {
    const fileChip = {
      id: 'c1',
      path: 'src/relay/reconnect.ts',
      name: 'reconnect.ts',
      kind: 'file' as const,
      lines: [42, 46] as [number, number],
      text: 'if (ctx.pendingTimer) clearTimeout(ctx.pendingTimer)',
    }
    expect(formatContextChipLabel(fileChip)).toBe('reconnect.ts:42-46')
    expect(formatContextChipLabel({ ...fileChip, lines: [42, 42] })).toBe('reconnect.ts:42')
    expect(formatContextChipLabel({ ...fileChip, lines: null })).toBe('reconnect.ts')

    const delChip = {
      id: 'c2',
      path: 'src/relay/reconnect.ts',
      name: 'reconnect.ts',
      kind: 'diff' as const,
      lines: [10, 12] as [number, number],
      diffSide: 'deletions' as const,
      hunkHeader: '@@ -8,6 +8,7 @@',
      text: '-retryLater()',
    }
    expect(formatContextChipLabel(delChip)).toBe('reconnect.ts:10-12 (-)')

    const mixedChip = {
      ...delChip,
      id: 'c3',
      diffSide: 'mixed' as const,
      text: '-retryLater()\n+scheduleRetry()',
    }
    expect(formatContextChipLabel(mixedChip)).toBe('reconnect.ts:10-12 (±)')

    const block = formatContextChipBlock(mixedChip)
    expect(block).toContain('`src/relay/reconnect.ts#L10-12`')
    expect(block).toContain('@@ -8,6 +8,7 @@')
    expect(block).toContain('```diff\n-retryLater()\n+scheduleRetry()\n```')

    const combined = buildPreviewChatMessage([fileChip, mixedChip], 'Add a unit test too')
    expect(combined).toContain('`src/relay/reconnect.ts#L42-46`')
    expect(combined).toContain('`src/relay/reconnect.ts#L10-12`')
    expect(combined).toContain('Add a unit test too')
  })

  it('extracts recent feed items and single-line live streaming summary', () => {
    const state = makeThreadState({
      order: ['u1', 't1', 'a1', 'n1'],
      byId: {
        u1: {
          kind: 'user',
          id: 'u1',
          content: [{ type: 'text', text: 'Check reconnect race' }],
        },
        t1: {
          kind: 'tool',
          id: 't1',
          title: 'Edit src/relay/reconnect.ts',
          toolKind: 'edit',
          status: 'in_progress',
          content: [],
          locations: [],
          permission: null,
          permissionResult: null,
        },
        a1: {
          kind: 'agent',
          id: 'a1',
          markdown:
            'Checking the timer reset.\n\n**Found** missing `clearTimeout(ctx.pendingTimer)`',
          attachments: [],
          streaming: true,
        },
        n1: {
          kind: 'notice',
          id: 'n1',
          severity: 'warning',
          title: 'Retry scheduled',
        },
      },
    })

    const items = extractRecentChatItems(state)
    expect(items.map((i) => i.kind)).toEqual(['user', 'tool', 'agent', 'notice'])
    expect(latestAgentSummary(state)).toBe('Found missing clearTimeout(ctx.pendingTimer)')
  })

  it('enforces two-layer Escape state machine and IME-safe keyboard handling', () => {
    expect(
      resolveFloatingChatEscape({
        mode: 'expanded',
        isExplicitlyMaximized: true,
        isComposing: false,
        defaultPrevented: false,
        hasInnerOverlay: false,
      }),
    ).toBe('collapse')

    expect(
      resolveFloatingChatEscape({
        mode: 'collapsed',
        isExplicitlyMaximized: true,
        isComposing: false,
        defaultPrevented: false,
        hasInnerOverlay: false,
      }),
    ).toBe('exit-fullscreen')

    expect(
      resolveFloatingChatEscape({
        mode: 'collapsed',
        isExplicitlyMaximized: false,
        isComposing: false,
        defaultPrevented: false,
        hasInnerOverlay: false,
      }),
    ).toBe('ignore')

    expect(
      resolveFloatingChatEscape({
        mode: 'expanded',
        isExplicitlyMaximized: true,
        isComposing: true,
        defaultPrevented: false,
        hasInnerOverlay: false,
      }),
    ).toBe('ignore')

    expect(
      resolveFloatingChatEscape({
        mode: 'collapsed',
        isExplicitlyMaximized: true,
        isComposing: false,
        defaultPrevented: false,
        hasInnerOverlay: true,
      }),
    ).toBe('ignore')

    const baseKey = {
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      keyCode: 13,
    }
    expect(previewChatKeyAction(baseKey, 'enter', 'collapsed')).toBe('send')
    expect(previewChatKeyAction({ ...baseKey, shiftKey: true }, 'enter', 'collapsed')).toBe(
      'ignore',
    )
    expect(previewChatKeyAction({ ...baseKey, isComposing: true }, 'enter', 'collapsed')).toBe(
      'ignore',
    )
    expect(previewChatKeyAction({ ...baseKey, keyCode: 229 }, 'enter', 'collapsed')).toBe('ignore')
    expect(previewChatKeyAction(baseKey, 'mod-enter', 'collapsed')).toBe('ignore')
    expect(previewChatKeyAction({ ...baseKey, metaKey: true }, 'mod-enter', 'collapsed')).toBe(
      'send',
    )
    expect(
      previewChatKeyAction({ ...baseKey, key: 'Escape', keyCode: 27 }, 'enter', 'expanded'),
    ).toBe('collapse')
    expect(
      previewChatKeyAction({ ...baseKey, key: 'Escape', keyCode: 27 }, 'enter', 'collapsed'),
    ).toBe('ignore')
    expect(clampFloatingChatHeight(900, 600)).toBe(432)
  })
})

describe('diff-selection context extraction', () => {
  const oldText = ['line1', 'const oldRetry = 1', 'const keep = true', 'end'].join('\n')
  const newText = [
    'line1',
    'clearTimeout(ctx.pendingTimer)',
    'const nextRetry = 2',
    'const keep = true',
    'end',
  ].join('\n')
  const fileDiff = parseDiffFromFile(
    { name: 'src/relay/reconnect.ts', contents: oldText },
    { name: 'src/relay/reconnect.ts', contents: newText },
  )

  it('extracts addition line selections with hunk header and + markers', () => {
    const ctx = extractDiffSelectionContext(
      fileDiff,
      { start: 2, end: 3, side: 'additions', endSide: 'additions' },
      'src/relay/reconnect.ts',
    )
    expect(ctx).not.toBeNull()
    expect(ctx?.kind).toBe('diff')
    expect(ctx?.lines).toEqual([2, 3])
    expect(ctx?.diffSide).toBe('additions')
    expect(ctx?.hunkHeader).toMatch(/^@@ /)
    expect(ctx?.text).toContain('+clearTimeout(ctx.pendingTimer)')
    expect(ctx?.text).toContain('+const nextRetry = 2')
  })

  it('extracts deletion-only selections with old line numbers and - markers', () => {
    const ctx = extractDiffSelectionContext(
      fileDiff,
      { start: 2, end: 2, side: 'deletions', endSide: 'deletions' },
      'src/relay/reconnect.ts',
    )
    expect(ctx).not.toBeNull()
    expect(ctx?.lines).toEqual([2, 2])
    expect(ctx?.diffSide).toBe('deletions')
    expect(ctx?.text).toContain('-const oldRetry = 1')
  })

  it('extracts mixed selections spanning deletions and additions', () => {
    const ctx = extractDiffSelectionContext(
      fileDiff,
      { start: 2, side: 'deletions', end: 3, endSide: 'additions' },
      'src/relay/reconnect.ts',
    )
    expect(ctx).not.toBeNull()
    expect(ctx?.diffSide).toBe('mixed')
    expect(ctx?.text).toContain('-const oldRetry = 1')
    expect(ctx?.text).toContain('+clearTimeout(ctx.pendingTimer)')
    expect(ctx?.text).toContain('+const nextRetry = 2')
  })
})

class FakeNodeBase {
  parentNode: FakeNodeBase | null = null
  childNodes: FakeNodeBase[] = []
  nodeType = 1
  ownerDocument: FakeDocument

  constructor(ownerDocument: FakeDocument) {
    this.ownerDocument = ownerDocument
  }

  get parentElement(): FakeDomNode | null {
    return this.parentNode instanceof FakeDomNode ? this.parentNode : null
  }

  appendChild<T extends FakeNodeBase>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends FakeNodeBase>(child: T, ref: FakeNodeBase | null): T {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild<T extends FakeNodeBase>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx !== -1) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }

  get firstChild(): FakeNodeBase | null {
    return this.childNodes[0] ?? null
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(value: string) {
    this.childNodes = []
    if (value) this.appendChild(new FakeTextNode(this.ownerDocument, value))
  }
}

class FakeTextNode extends FakeNodeBase {
  override nodeType = 3
  private _value: string

  constructor(ownerDocument: FakeDocument, value: string) {
    super(ownerDocument)
    this._value = value
  }

  get nodeValue(): string {
    return this._value
  }
  set nodeValue(v: string) {
    this._value = v
  }
  override get textContent(): string {
    return this._value
  }
  override set textContent(v: string) {
    this._value = v
  }
}

class FakeDomNode extends FakeNodeBase {
  tagName: string
  nodeName: string
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<(event: unknown) => void>>()
  style: Record<string, string> = {}
  value = ''
  disabled = false
  scrollTop = 0
  scrollHeight = 120
  clientHeight = 120
  offsetWidth = 220
  offsetHeight = 36

  constructor(ownerDocument: FakeDocument, tag: string) {
    super(ownerDocument)
    this.tagName = tag.toUpperCase()
    this.nodeName = this.tagName
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(v: string) {
    this.attributes.set('class', v)
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) this.listeners.set(type, (set = new Set()))
    set.add(fn)
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn)
  }
  focus(): void {
    this.ownerDocument.activeElement = this
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800 }
  }
  closest(selector: string): FakeDomNode | null {
    if (matchesSimpleSelector(this, selector)) return this
    let cur: FakeDomNode | null = this.parentElement
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
  querySelectorAll(selector: string): FakeDomNode[] {
    const out: FakeDomNode[] = []
    const walk = (node: FakeNodeBase) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeDomNode) {
          if (matchesSimpleSelector(child, selector)) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matchesSimpleSelector(el: FakeDomNode, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const part = raw.trim()
    if (!part) return false
    const attr = /^\[([^\]=]+)(?:="([^"]*)")?\]$/.exec(part)
    if (attr) {
      const val = el.getAttribute(attr[1]!)
      return attr[2] !== undefined ? val === attr[2] : val !== null
    }
    if (part.startsWith('.')) {
      return el.className.split(/\s+/).includes(part.slice(1))
    }
    return el.tagName.toLowerCase() === part.toLowerCase()
  })
}

class FakeDocument {
  nodeType = 9
  body: FakeDomNode
  documentElement: FakeDomNode
  activeElement: FakeDomNode | null = null
  defaultView: unknown = null

  constructor() {
    this.documentElement = new FakeDomNode(this, 'html')
    this.body = new FakeDomNode(this, 'body')
    this.documentElement.appendChild(this.body)
  }
  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(this, tag)
  }
  createElementNS(_ns: string, tag: string): FakeDomNode {
    return new FakeDomNode(this, tag)
  }
  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(this, text)
  }
  querySelectorAll(selector: string): FakeDomNode[] {
    return this.body.querySelectorAll(selector)
  }
  addEventListener() {}
  removeEventListener() {}
}

describe('PreviewFloatingChat and PreviewSelectionToolbar UI behavior', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root
  let winListeners: Map<string, Set<(event: unknown) => void>>
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  }

  beforeEach(() => {
    resetPreviewChatStore()
    hostMock.mockReset()
    hostMock.mockResolvedValue({ itemId: null })
    showSendingMock.mockClear()
    unshowMock.mockClear()
    toastMock.mockClear()
    focusSessionMock.mockClear()

    sessionsState.byId = { 'sess-1': makeSessionSummary() }
    threadsState.replicas = {
      'sess-1': {
        state: makeThreadState({
          order: ['u1', 'a1'],
          byId: {
            u1: { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Explain L42-L46' }] },
            a1: {
              kind: 'agent',
              id: 'a1',
              markdown: 'It clears the pending timer before retry.',
              attachments: [],
              streaming: false,
            },
          },
        }),
      },
    }
    viewState.sidePaneMaximized = true
    settingsState.settings.general.sendKey = 'enter'

    doc = new FakeDocument()
    winListeners = new Map()
    const FakeIFrameElement = class {}
    const win = {
      document: doc,
      HTMLIFrameElement: FakeIFrameElement,
      kettu: { platform: 'darwin', client: 'desktop' },
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener(type: string, fn: (event: unknown) => void) {
        let set = winListeners.get(type)
        if (!set) winListeners.set(type, (set = new Set()))
        set.add(fn)
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        winListeners.get(type)?.delete(fn)
      },
    }
    doc.defaultView = win
    Object.assign(globalThis, {
      document: doc,
      window: win,
      HTMLElement: FakeDomNode,
      HTMLIFrameElement: FakeIFrameElement,
      Element: FakeDomNode,
      Node: FakeNodeBase,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
    })
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    flushSync(() => root.unmount())
    Object.assign(globalThis, saved)
  })

  const dispatchWindowKey = (init: Partial<KeyboardEvent> & { key: string }) => {
    let defaultPrevented = false
    const event = {
      key: init.key,
      metaKey: init.metaKey ?? false,
      ctrlKey: init.ctrlKey ?? false,
      altKey: init.altKey ?? false,
      shiftKey: init.shiftKey ?? false,
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      target: init.target ?? doc.body,
      get defaultPrevented() {
        return defaultPrevented
      },
      preventDefault() {
        defaultPrevented = true
      },
      stopPropagation() {},
    }
    for (const fn of [...(winListeners.get('keydown') ?? [])]) {
      fn(event)
    }
    return event
  }

  it('shows native TurnDots and live summary when running in collapsed capsule, and supports Stop', async () => {
    threadsState.replicas['sess-1'] = {
      state: makeThreadState({
        session: {
          ...makeThreadState().session,
          status: 'running',
        },
        order: ['a1'],
        byId: {
          a1: {
            kind: 'agent',
            id: 'a1',
            markdown: 'Analyzing reconnect.ts:42-46…',
            attachments: [],
            streaming: true,
          },
        },
      }),
    }

    const { PreviewFloatingChat } = await import('./preview-floating-chat')
    flushSync(() => {
      root.render(
        createElement(PreviewFloatingChat, {
          panel: 'sess-1',
          sessionId: 'sess-1',
          paneRef: { current: container as unknown as HTMLElement },
        }),
      )
    })

    expect(container.querySelector('[data-preview-floating-chat="collapsed"]')).not.toBeNull()
    expect(container.querySelector('[data-turn-dots]')).not.toBeNull()
    expect(container.querySelector('[data-preview-chat-status]')?.textContent).toContain(
      'Analyzing reconnect.ts:42-46',
    )
    expect(container.querySelector('[data-preview-chat-stop]')).not.toBeNull()
  })

  it('expands, displays context chips, sends formatted context + prompt, and supports two-layer Escape and Mod+.', async () => {
    addPreviewChatContext(
      'sess-1',
      {
        path: 'src/relay/reconnect.ts',
        name: 'reconnect.ts',
        kind: 'diff',
        lines: [42, 46],
        diffSide: 'additions',
        hunkHeader: '@@ -38,6 +38,11 @@',
        text: '+clearTimeout(ctx.pendingTimer)',
      },
      { panel: 'sess-1', expand: true },
    )
    setPreviewChatDraft('sess-1', 'Also add a unit test')

    const { PreviewFloatingChat } = await import('./preview-floating-chat')
    const renderChat = () => {
      flushSync(() => {
        root.render(
          createElement(PreviewFloatingChat, {
            panel: 'sess-1',
            sessionId: 'sess-1',
            paneRef: { current: container as unknown as HTMLElement },
          }),
        )
      })
    }
    renderChat()

    expect(container.querySelector('[data-preview-floating-chat="expanded"]')).not.toBeNull()
    expect(container.querySelector('[data-preview-chat-chip]')?.textContent).toContain(
      'reconnect.ts:42-46',
    )
    expect(container.querySelector('[data-preview-chat-messages]')?.textContent).toContain(
      'Explain L42-L46',
    )

    // First Escape collapses expanded panel back to capsule without exiting fullscreen.
    flushSync(() => {
      dispatchWindowKey({ key: 'Escape', keyCode: 27 })
    })
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('collapsed')
    expect(viewState.sidePaneMaximized).toBe(true)

    // Mod+. toggles hidden corner restore button and toggles back.
    flushSync(() => {
      dispatchWindowKey({ key: '.', metaKey: true })
    })
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('hidden')
    expect(container.querySelector('[data-preview-floating-chat="hidden"]')).not.toBeNull()

    flushSync(() => {
      dispatchWindowKey({ key: '.', metaKey: true })
    })
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('collapsed')

    // Second Escape from collapsed capsule exits fullscreen preview.
    flushSync(() => {
      dispatchWindowKey({ key: 'Escape', keyCode: 27 })
    })
    expect(viewState.sidePaneMaximized).toBe(false)
  })

  it('sends attached context chips with draft via sessions.queue and clears state on success', async () => {
    addPreviewChatContext(
      'sess-1',
      {
        path: 'src/relay/reconnect.ts',
        name: 'reconnect.ts',
        kind: 'diff',
        lines: [42, 46],
        diffSide: 'additions',
        hunkHeader: '@@ -38,6 +38,11 @@',
        text: '+clearTimeout(ctx.pendingTimer)',
      },
      { panel: 'sess-1', expand: false },
    )
    setPreviewChatDraft('sess-1', 'Reset ctx.attempt too')

    const { PreviewFloatingChat } = await import('./preview-floating-chat')
    flushSync(() => {
      root.render(
        createElement(PreviewFloatingChat, {
          panel: 'sess-1',
          sessionId: 'sess-1',
          paneRef: { current: container as unknown as HTMLElement },
        }),
      )
    })

    const sendBtn = container.querySelector('[data-preview-chat-send]')
    expect(sendBtn).not.toBeNull()
    const reactPropsKey = Object.keys(sendBtn!).find((k) => k.startsWith('__reactProps$'))
    const onClick = reactPropsKey
      ? (sendBtn as unknown as Record<string, { onClick?: () => void }>)[reactPropsKey]?.onClick
      : undefined
    expect(typeof onClick).toBe('function')

    flushSync(() => {
      onClick?.()
    })
    await Promise.resolve()

    expect(hostMock).toHaveBeenCalledWith('sessions.queue', {
      sessionId: 'sess-1',
      content: [
        {
          type: 'text',
          text: expect.stringContaining('`src/relay/reconnect.ts#L42-46`'),
        },
      ],
    })
    const sentText = (
      hostMock.mock.calls[0] as unknown as [string, { content: [{ text: string }] }]
    )[1].content[0].text
    expect(sentText).toContain('+clearTimeout(ctx.pendingTimer)')
    expect(sentText).toContain('Reset ctx.attempt too')
    expect(usePreviewChatStore.getState().draftBySession['sess-1']).toBe('')
    expect(usePreviewChatStore.getState().contextsBySession['sess-1']).toEqual([])
    expect(usePreviewChatStore.getState().modeByPanel['sess-1']).toBe('expanded')
  })

  it('renders PreviewSelectionToolbar with Ask Agent and Quote to chat actions', async () => {
    const { PreviewSelectionToolbar } = await import('./preview-selection-toolbar')
    const onAskAgent = vi.fn()
    const onQuoteToChat = vi.fn()

    flushSync(() => {
      root.render(
        createElement(PreviewSelectionToolbar, {
          rect: { left: 200, top: 180, right: 420, bottom: 210 },
          containerRef: { current: container as unknown as HTMLElement },
          onAskAgent,
          onQuoteToChat,
        }),
      )
    })

    const askBtn = container.querySelector('[data-preview-ask-agent]')
    const quoteBtn = container.querySelector('[data-preview-quote-chat]')
    expect(askBtn?.textContent).toContain('Ask Agent')
    expect(quoteBtn?.textContent).toContain('Quote to chat')
  })
})

describe('floating chat locale parity and UI standards', () => {
  it('keeps en and zh-CN floatingChat locale base keys synchronized', () => {
    const baseKeys = (obj: Record<string, unknown>) =>
      Object.keys(obj)
        .map((key) => key.replace(/_(zero|one|two|few|many|other)$/, ''))
        .sort()
    const enKeys = [...new Set(baseKeys(enFiles.floatingChat as Record<string, unknown>))].sort()
    const zhKeys = [...new Set(baseKeys(zhFiles.floatingChat as Record<string, unknown>))].sort()
    expect(zhKeys).toEqual(enKeys)
  })

  it('uses native 3x3 TurnDots/BackgroundDots and never circular spinners in PreviewFloatingChat', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./preview-floating-chat.tsx', import.meta.url)),
      'utf8',
    )
    expect(source).toContain('<TurnDots')
    expect(source).toContain('<BackgroundDots')
    expect(source).not.toContain('RingSpinner')
    expect(source).not.toContain('animate-spin')
  })
})
