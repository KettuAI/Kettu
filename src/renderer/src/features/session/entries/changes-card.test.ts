import { createContext, createElement, useContext, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import { i18n } from '@renderer/lib/i18n'

const { openDiffMock, openGitPaneMock } = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  return {
    openDiffMock: vi.fn(),
    openGitPaneMock: vi.fn(),
  }
})

vi.mock('@renderer/lib/host', () => ({
  host: vi.fn(),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/stores/files', () => ({
  openDiff: openDiffMock,
  openFile: vi.fn(),
}))

vi.mock('@renderer/features/git/pane/open-pane', () => ({
  openGitPane: openGitPaneMock,
}))

vi.mock('@renderer/features/git/use-git-data', () => ({
  useDeletedGitPaths: () => new Set<string>(),
}))

vi.mock('@renderer/features/files/html-preview', () => ({
  isHtmlFile: () => false,
  previewHtml: vi.fn(),
  useHtmlPreview: () => false,
}))

vi.mock('@renderer/features/files/file-type-icon', () => ({
  FileTypeIcon: () => null,
}))

vi.mock('@renderer/features/files/open-in-editor-menu', () => ({
  OpenInEditorMenu: () => null,
}))

vi.mock('./diff-block', () => ({
  DiffBlock: () => null,
}))

vi.mock('./turn-undo-dialog', () => ({
  TurnUndoDialog: () => null,
}))

vi.mock('./use-diff-stats', () => ({
  cachedStats: (diffs: readonly unknown[]) => ({
    insertions: diffs.length * 10,
    deletions: diffs.length * 2,
  }),
  diffsSettled: () => true,
  useDiffStats: (diffs: readonly unknown[]) => ({
    insertions: diffs.length * 10,
    deletions: diffs.length * 2,
  }),
}))

const CollapsibleStateContext = createContext<{ open: boolean; toggle: () => void }>({
  open: true,
  toggle: () => {},
})

vi.mock('@renderer/components/ui/collapsible', () => ({
  Collapsible: ({
    open = false,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (next: boolean) => void
    children: ReactNode
  }) =>
    createElement(
      CollapsibleStateContext.Provider,
      { value: { open, toggle: () => onOpenChange?.(!open) } },
      createElement('div', { 'data-collapsible': open ? 'open' : 'closed' }, children),
    ),
  CollapsibleTrigger: ({ children, ...rest }: { children: ReactNode; [key: string]: unknown }) => {
    const ctx = useContext(CollapsibleStateContext)
    return createElement('button', { type: 'button', onClick: ctx.toggle, ...rest }, children)
  },
  CollapsibleContent: ({
    children,
    keepMounted = true,
    ...rest
  }: {
    children: ReactNode
    keepMounted?: boolean
    [key: string]: unknown
  }) => {
    const ctx = useContext(CollapsibleStateContext)
    if (!ctx.open && !keepMounted) return null
    return createElement('div', { 'data-collapsible-content': '', ...rest }, children)
  },
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => createElement('div', null, children),
  ContextMenuTrigger: ({ render }: { render: ReactNode }) => render,
  ContextMenuContent: () => null,
  ContextMenuItem: () => null,
  ContextMenuSeparator: () => null,
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
    [key: string]: unknown
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        disabled,
        onClick: disabled ? undefined : onClick,
        ...rest,
      },
      children,
    ),
}))

import { useGitStore } from '@renderer/stores/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { ChangesCard } from './changes-card'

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
  listeners: Map<string, Set<(event: unknown) => void>>
  disabled?: boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, fn: (event: unknown) => void): void
  removeEventListener(type: string, fn: (event: unknown) => void): void
  dispatchEvent(event: {
    type: string
    target?: FakeNode
    currentTarget?: FakeNode
    bubbles?: boolean
    stopPropagation?: () => void
    preventDefault?: () => void
  }): void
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
  listeners: Map<string, Set<(event: unknown) => void>>
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(type: string, fn: (event: unknown) => void): void
  removeEventListener(type: string, fn: (event: unknown) => void): void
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
  attributes = new Map<string, string>()
  listeners = new Map<string, Set<(event: unknown) => void>>()
  disabled?: boolean;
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
    if (attr === 'disabled') this.disabled = true
  }

  removeAttribute(attr: string): void {
    this.attributes.delete(attr)
    if (attr === 'disabled') this.disabled = false
  }

  getAttribute(attr: string): string | null {
    return this.attributes.get(attr) ?? null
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

  addEventListener(type: string, fn: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(fn)
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(fn)
  }

  dispatchEvent(event: {
    type: string
    target?: FakeNode
    currentTarget?: FakeNode
    bubbles?: boolean
    stopPropagation?: () => void
    preventDefault?: () => void
  }): void {
    let stopped = false
    const ev = {
      ...event,
      target: event.target ?? this,
      bubbles: event.bubbles ?? true,
      stopPropagation: () => {
        stopped = true
      },
      preventDefault: () => {},
    }
    for (
      let cur: FakeNode | null = ev.target;
      cur && !stopped;
      cur = ev.bubbles ? cur.parentNode : null
    ) {
      ev.currentTarget = cur
      for (const fn of [...(cur.listeners.get(ev.type) ?? [])]) fn(ev)
    }
    if (!stopped && ev.bubbles && this.ownerDocument) {
      for (const fn of [...(this.ownerDocument.listeners.get(ev.type) ?? [])]) fn(ev)
    }
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    return this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(value: string) {
    if (this.nodeType === 3) {
      this.nodeValue = String(value)
      return
    }
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    if (value && this.ownerDocument) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)))
    }
  }
}

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const doc = Object.assign(new FakeDocumentBase(), {
    nodeType: 9,
    nodeName: '#document',
    listeners,
    createElement(tag: string): FakeNode {
      return new FakeDomNode(tag, 1, doc)
    },
    createElementNS(ns: string, tag: string): FakeNode {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode(text: string): FakeNode {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = text
      return node
    },
    createComment(text: string): FakeNode {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = text
      return node
    },
    addEventListener(type: string, fn: (event: unknown) => void): void {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: unknown) => void): void {
      listeners.get(type)?.delete(fn)
    },
  }) as unknown as FakeDocument

  const html = doc.createElement('html')
  const head = doc.createElement('head')
  const body = doc.createElement('body')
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
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

function findAll(node: FakeNode, predicate: (n: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  if (predicate(node)) out.push(node)
  for (const child of node.childNodes) out.push(...findAll(child, predicate))
  return out
}

function click(node: FakeNode): void {
  flushSync(() => {
    node.dispatchEvent({ type: 'click', bubbles: true })
  })
}

function makeToolEntry(id: string, paths: string[]): ThreadEntry {
  return {
    id,
    kind: 'tool',
    title: 'Edit',
    toolKind: 'edit',
    status: 'completed',
    locations: [],
    permission: null,
    permissionResult: null,
    content: paths.map((path) => ({
      type: 'diff' as const,
      path,
      oldText: 'old',
      newText: 'new',
    })),
  }
}

function seedThread(sessionId: string, entries: ThreadEntry[]): void {
  const byId: Record<string, ThreadEntry> = {}
  const order: string[] = []
  for (const entry of entries) {
    byId[entry.id] = entry
    order.push(entry.id)
  }
  const state: ThreadState = {
    session: {
      id: sessionId,
      agentId: 'claude-code',
      status: 'ready',
      busy: false,
      projectPath: '/workspace',
      createdAt: 1,
      updatedAt: 1,
      queue: [],
      queuePaused: false,
    },
    entries: order,
    byId,
    pendingPermissions: {},
    pendingQuestions: {},
    pendingElicitations: {},
    pendingPublishes: {},
    pendingWorkflowSuggestions: {},
    pendingSessionControls: {},
    pendingPlanApprovals: {},
    pendingModeSwitches: {},
  } as unknown as ThreadState

  useThreadsStore.setState({
    replicas: {
      [sessionId]: {
        state,
        loading: false,
        loadingOlder: false,
        error: null,
        hasMoreBefore: false,
        beforePos: null,
      },
    } as never,
  })
}

describe('ChangesCard collapsible card and directory groups', () => {
  let root: Root | null = null
  let container: FakeNode
  let prevGlobals: Record<string, unknown>

  beforeEach(async () => {
    await i18n.changeLanguage('en')
    openDiffMock.mockReset()
    openGitPaneMock.mockReset()
    useThreadsStore.setState({ replicas: {} })
    useSessionsStore.setState({ byId: {} })
    useProjectsStore.setState({ projects: [] })
    useGitStore.setState({ status: {}, repositories: {} })

    const { window: win, document: doc } = createFakeDom()
    prevGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      SVGElement: globalThis.SVGElement,
      Element: globalThis.Element,
      Node: globalThis.Node,
      Document: globalThis.Document,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
    }
    Object.assign(globalThis, {
      window: win,
      document: doc,
      HTMLElement: win.HTMLElement,
      SVGElement: win.SVGElement,
      Element: win.Element,
      Node: win.Node,
      Document: win.Document,
      HTMLIFrameElement: win.HTMLIFrameElement,
    })
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as HTMLElement)
  })

  afterEach(async () => {
    if (root) {
      flushSync(() => root!.unmount())
      root = null
    }
    for (const [key, value] of Object.entries(prevGlobals)) {
      if (value === undefined) delete (globalThis as Record<string, unknown>)[key]
      else (globalThis as Record<string, unknown>)[key] = value
    }
    await i18n.changeLanguage('en')
  })

  it('collapses and expands the entire ChangesCard in flat single-repo mode', () => {
    seedThread('s-flat', [makeToolEntry('t1', ['/repo/src/a.ts', '/repo/src/b.ts'])])
    flushSync(() => {
      root!.render(
        createElement(ChangesCard, {
          sessionId: 's-flat',
          projectPath: '/repo',
          toolIds: ['t1'],
        }),
      )
    })

    const section = findAll(container, (n) => n.tagName === 'SECTION')[0]!
    const toggle = findAll(container, (n) => n.getAttribute('data-changes-toggle') !== null)[0]!
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(section.getAttribute('data-changes-collapsed')).toBeNull()
    expect(container.textContent).toContain('a.ts')
    expect(container.textContent).toContain('b.ts')

    click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(section.getAttribute('data-changes-collapsed')).toBe('')
    expect(container.textContent).not.toContain('a.ts')
    expect(container.textContent).toContain('2 files changed')

    click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(section.getAttribute('data-changes-collapsed')).toBeNull()
    expect(container.textContent).toContain('a.ts')
    expect(container.textContent).toContain('b.ts')
  })

  it('collapses and expands individual directory/repo groups independently and preserves state across card toggles', () => {
    useProjectsStore.setState({
      projects: [
        {
          path: '/workspace',
          name: 'workspace',
          repositories: [
            { path: '/workspace/kettu', name: 'kettu', git: true, source: 'discovered' },
          ],
        },
      ] as never,
    })
    useGitStore.setState({
      status: {
        '/workspace/kettu': {
          repo: { root: '/workspace/kettu' },
          head: { branch: 'main' },
        },
      } as never,
      repositories: {},
    })
    seedThread('s-grouped', [
      makeToolEntry('t1', [
        '/workspace/kettu/src/a.ts',
        '/workspace/kettu/src/b.ts',
        '/workspace/kettu/src/c.ts',
        '/workspace/kettu/src/d.ts',
        '/tmp/verify.mjs',
      ]),
    ])

    flushSync(() => {
      root!.render(
        createElement(ChangesCard, {
          sessionId: 's-grouped',
          projectPath: '/workspace',
          toolIds: ['t1'],
        }),
      )
    })

    const kettuToggle = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-toggle') === 'kettu',
    )[0]!
    const otherToggle = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-toggle') === 'other',
    )[0]!

    expect(kettuToggle.getAttribute('aria-expanded')).toBe('true')
    expect(otherToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('a.ts')
    expect(container.textContent).toContain('Show 1 more file')
    expect(container.textContent).toContain('verify.mjs')

    // Expand "Show 1 more file" inside kettu first.
    const moreBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Show 1 more file'),
    )[0]!
    click(moreBtn)
    expect(container.textContent).toContain('d.ts')

    // Collapse only the kettu directory group: Other remains expanded, summary appears on kettu.
    click(kettuToggle)
    expect(kettuToggle.getAttribute('aria-expanded')).toBe('false')
    expect(otherToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).not.toContain('a.ts')
    expect(container.textContent).toContain('verify.mjs')
    const kettuSummary = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-summary') !== null,
    )[0]!
    expect(kettuSummary.textContent).toContain('4 files')

    // Clicking repo actions does not toggle the collapsed group.
    const reviewBtn = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === 'Review changes in kettu',
    )[0]!
    click(reviewBtn)
    expect(openDiffMock).toHaveBeenCalledTimes(1)
    expect(kettuToggle.getAttribute('aria-expanded')).toBe('false')

    // Collapse the whole card, then re-expand: kettu stays collapsed and Other stays expanded.
    const cardToggle = findAll(container, (n) => n.getAttribute('data-changes-toggle') !== null)[0]!
    click(cardToggle)
    expect(cardToggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('verify.mjs')
    expect(container.textContent).not.toContain('Other')

    click(cardToggle)
    expect(cardToggle.getAttribute('aria-expanded')).toBe('true')
    const restoredKettuToggle = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-toggle') === 'kettu',
    )[0]!
    const restoredOtherToggle = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-toggle') === 'other',
    )[0]!
    expect(restoredKettuToggle.getAttribute('aria-expanded')).toBe('false')
    expect(restoredOtherToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('verify.mjs')
    expect(container.textContent).not.toContain('a.ts')

    // Re-expand kettu: its "show all" state (including d.ts) is preserved.
    click(restoredKettuToggle)
    expect(restoredKettuToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('a.ts')
    expect(container.textContent).toContain('d.ts')
  })

  it('renders Chinese collapse/expand labels cleanly', async () => {
    await i18n.changeLanguage('zh-CN')
    useProjectsStore.setState({
      projects: [
        {
          path: '/workspace',
          name: 'workspace',
          repositories: [
            { path: '/workspace/kettu', name: 'kettu', git: true, source: 'discovered' },
          ],
        },
      ] as never,
    })
    seedThread('s-zh', [makeToolEntry('t1', ['/workspace/kettu/src/a.ts', '/tmp/verify.mjs'])])
    flushSync(() => {
      root!.render(
        createElement(ChangesCard, {
          sessionId: 's-zh',
          projectPath: '/workspace',
          toolIds: ['t1'],
        }),
      )
    })

    const cardToggle = findAll(container, (n) => n.getAttribute('data-changes-toggle') !== null)[0]!
    expect(cardToggle.getAttribute('aria-label')).toBe('收起改动列表')
    const otherToggle = findAll(
      container,
      (n) => n.getAttribute('data-changes-repo-toggle') === 'other',
    )[0]!
    expect(otherToggle.getAttribute('aria-label')).toBe('收起 其他')

    click(otherToggle)
    expect(otherToggle.getAttribute('aria-label')).toBe('展开 其他')
    expect(container.textContent).toContain('1 个文件')
  })
})
