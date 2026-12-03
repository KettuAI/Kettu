import {
  act,
  createContext,
  createElement,
  useContext,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BranchList, GitStatus } from '@shared/git'

const { hostMock } = vi.hoisted(() => ({
  hostMock: vi.fn(),
}))

const GroupItemsContext = createContext<string[]>([])
const PopoverContext = createContext<{ open: boolean; onOpenChange?: (next: boolean) => void }>({
  open: false,
})
const ComboboxSelectContext = createContext<((value: string | null) => void) | undefined>(undefined)

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) =>
    createElement('span', null, values ? `${i18nKey}:${JSON.stringify(values)}` : i18nKey),
}))

vi.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  motion: {
    div: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { className }, children),
  },
}))

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => 10_000,
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('@renderer/components/affect/assistant-home', () => ({
  FolderMark: () => null,
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: ({
    value,
    onChange,
    options,
  }: {
    value: string
    onChange: (next: string) => void
    options: { value: string; label: string }[]
  }) =>
    createElement(
      'div',
      { 'data-slot': 'segmented', 'data-value': value },
      options.map((opt) =>
        createElement(
          'button',
          {
            key: opt.value,
            type: 'button',
            'data-where': opt.value,
            onClick: () => onChange(opt.value),
          },
          opt.label,
        ),
      ),
    ),
}))

vi.mock('@renderer/components/ui/popover', () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean
    onOpenChange?: (next: boolean, details: { reason: string; cancel: () => void }) => void
    children?: ReactNode
  }) =>
    createElement(
      PopoverContext.Provider,
      {
        value: {
          open,
          onOpenChange: (next: boolean) =>
            onOpenChange?.(next, { reason: 'trigger-press', cancel: () => {} }),
        },
      },
      createElement('div', { 'data-slot': 'popover' }, children),
    ),
  PopoverTrigger: ({ children }: { render?: ReactElement; children?: ReactNode }) => {
    const ctx = useContext(PopoverContext)
    return createElement(
      'button',
      {
        type: 'button',
        'data-slot': 'popover-trigger',
        onClick: () => ctx.onOpenChange?.(!ctx.open),
      },
      children,
    )
  },
  PopoverContent: ({ children }: { children?: ReactNode }) => {
    const ctx = useContext(PopoverContext)
    return ctx.open ? createElement('div', { 'data-slot': 'popover-content' }, children) : null
  },
}))

vi.mock('@renderer/components/ui/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean
    onCheckedChange?: (next: boolean) => void
  }) =>
    createElement('button', {
      type: 'button',
      'data-slot': 'repo-checkbox',
      'data-checked': String(Boolean(checked)),
      onClick: () => onCheckedChange?.(!checked),
    }),
}))

vi.mock('@renderer/components/ui/combobox', () => ({
  Combobox: ({
    items,
    onValueChange,
    children,
  }: {
    items?: { value: string; items: string[] }[]
    onValueChange?: (value: string | null) => void
    children?: ReactNode
  }) =>
    createElement(
      ComboboxGroupsContext.Provider,
      { value: items ?? [] },
      createElement(
        ComboboxSelectContext.Provider,
        { value: onValueChange },
        createElement(
          'div',
          { 'data-slot': 'combobox', 'data-groups': String(items?.length ?? 0) },
          [
            children,
            items &&
              createElement(ComboboxItemsProbe, {
                key: 'probe',
                items,
              }),
          ],
        ),
      ),
    ),
  ComboboxInput: () => null,
  ComboboxEmpty: () => null,
  ComboboxList: ({
    children,
  }: {
    children?: ((group: { value: string; items: string[] }) => ReactNode) | ReactNode
  }) => {
    const groups = useContext(ComboboxGroupsContext)
    if (typeof children === 'function') {
      return createElement('div', { 'data-slot': 'combobox-list' }, groups.map(children))
    }
    return createElement('div', { 'data-slot': 'combobox-list' }, children)
  },
  ComboboxGroup: ({ items, children }: { items?: string[]; children?: ReactNode }) =>
    createElement(
      GroupItemsContext.Provider,
      { value: items ?? [] },
      createElement('div', { 'data-slot': 'combobox-group' }, children),
    ),
  ComboboxLabel: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-slot': 'combobox-label' }, children),
  ComboboxCollection: ({ children }: { children: (item: string, index: number) => ReactNode }) => {
    const items = useContext(GroupItemsContext)
    return createElement('div', { 'data-slot': 'combobox-collection' }, items.map(children))
  },
  ComboboxItem: ({ value, children }: { value: string; children?: ReactNode }) => {
    const onSelect = useContext(ComboboxSelectContext)
    return createElement(
      'button',
      {
        type: 'button',
        'data-slot': 'combobox-item',
        'data-value': value,
        onClick: () => onSelect?.(value),
      },
      children,
    )
  },
  ComboboxSeparator: () => null,
  useComboboxFilter: () => ({
    contains: (text: string, query: string) => text.toLowerCase().includes(query.toLowerCase()),
  }),
}))

const ComboboxGroupsContext = createContext<{ value: string; items: string[] }[]>([])

function ComboboxItemsProbe({ items }: { items: unknown[] }) {
  return createElement('div', {
    'data-slot': 'combobox-groups-json',
    'data-json': JSON.stringify(items),
  })
}

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
}))

vi.mock('@renderer/components/ui/input-group', () => ({
  InputGroup: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  InputGroupAddon: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
  InputGroupInput: () => createElement('input'),
}))

vi.mock('@renderer/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', { 'data-slot': 'skeleton' }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/stores/settings', () => ({
  prefersReducedMotion: () => true,
}))

vi.mock('@renderer/stores/sessions', () => ({
  projectSummaries: () => [],
  useSessionsStore: (selector: (s: { byId: Record<string, never> }) => unknown) =>
    selector({ byId: {} }),
}))

import { useGitStore } from '@renderer/stores/git'
import {
  chooseBase,
  chooseWhere,
  chooseWorktreeRepositories,
  useWorktreeChoice,
  worktreeRequest,
} from '@renderer/stores/worktree-choice'
import { WorktreeMenu } from './worktree-menu'
import type { WorktreeRepoCandidate } from './worktree-repos'

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  attributes: Map<string, string>
  listeners: Map<string, Set<(event: unknown) => void>>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
  dispatchEvent(event: { type: string; target?: FakeNode; currentTarget?: FakeNode }): boolean
  focus(): void
  readonly firstChild: FakeNode | null
  readonly lastChild: FakeNode | null
  textContent: string
  [key: string]: unknown
}

interface FakeDocument {
  nodeType: number
  nodeName: string
  documentElement: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  createElement(tag: string): FakeNode
  createElementNS(_ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(type: string, listener: (event: unknown) => void): void
  removeEventListener(type: string, listener: (event: unknown) => void): void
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
  ResizeObserver: typeof FakeResizeObserver
  addEventListener(): void
  removeEventListener(): void
  requestAnimationFrame(cb: FrameRequestCallback): number
  cancelAnimationFrame(id: number): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}
class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

function createFakeDom(): { container: FakeNode } {
  const docListeners = new Map<string, Set<(event: unknown) => void>>()
  const makeNode = (
    nodeType: number,
    nodeName: string,
    owner: FakeDocument | null,
    tagName?: string,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const listeners = new Map<string, Set<(event: unknown) => void>>()
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(tagName ? { tagName } : {}),
      childNodes,
      parentNode: null,
      ownerDocument: owner,
      style: {},
      attributes,
      listeners,
      offsetHeight: 0,
      setAttribute(name, value) {
        attributes.set(name, String(value))
      },
      removeAttribute(name) {
        attributes.delete(name)
      },
      getAttribute(name) {
        return attributes.get(name) ?? null
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        childNodes.push(child)
        return child
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child)
        child.parentNode = node
        if (!ref) {
          childNodes.push(child)
          return child
        }
        const idx = childNodes.indexOf(ref)
        if (idx >= 0) childNodes.splice(idx, 0, child)
        else childNodes.push(child)
        return child
      },
      removeChild(child) {
        const idx = childNodes.indexOf(child)
        if (idx >= 0) {
          childNodes.splice(idx, 1)
          child.parentNode = null
        }
        return child
      },
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
      dispatchEvent(event) {
        event.target ??= node
        let current: FakeNode | null = node
        while (current) {
          event.currentTarget = current
          for (const listener of current.listeners.get(event.type) ?? []) listener(event)
          current = current.parentNode
        }
        for (const listener of docListeners.get(event.type) ?? []) listener(event)
        return true
      },
      focus() {},
      get firstChild() {
        return childNodes[0] ?? null
      },
      get lastChild() {
        return childNodes[childNodes.length - 1] ?? null
      },
      get textContent(): string {
        if (nodeType === 3) return node.nodeValue ?? ''
        return childNodes.map((child) => child.textContent).join('')
      },
      set textContent(value: string) {
        if (nodeType === 3) {
          node.nodeValue = value
          return
        }
        childNodes.length = 0
        if (value) {
          const text = makeNode(3, '#text', owner)
          text.nodeValue = value
          node.appendChild(text)
        }
      },
    }
    return node
  }

  const doc = {
    nodeType: 9,
    nodeName: '#document',
    addEventListener(type: string, listener: (event: unknown) => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(listener)
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      docListeners.get(type)?.delete(listener)
    },
    createElement(tag: string) {
      const upper = tag.toUpperCase()
      return makeNode(1, upper, doc, upper)
    },
    createElementNS(_ns: string, tag: string) {
      return makeNode(1, tag, doc, tag)
    },
    createTextNode(text: string) {
      const n = makeNode(3, '#text', doc)
      n.nodeValue = text
      return n
    },
    createComment(text: string) {
      const n = makeNode(8, '#comment', doc)
      n.nodeValue = text
      return n
    },
  } as unknown as FakeDocument

  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    ResizeObserver: FakeResizeObserver,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(cb) {
      cb(0)
      return 1
    },
    cancelAnimationFrame() {},
  }

  doc.defaultView = win
  doc.documentElement = makeNode(1, 'HTML', doc, 'HTML')
  doc.body = makeNode(1, 'BODY', doc, 'BODY')
  doc.documentElement.appendChild(doc.body)
  const container = makeNode(1, 'DIV', doc, 'DIV')
  doc.body.appendChild(container)

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: win,
    document: doc,
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    ResizeObserver: FakeResizeObserver,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
  })
  return { container }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const visit = (node: FakeNode) => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function findOne(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode {
  const matches = findAll(root, predicate)
  if (matches.length === 0) throw new Error('Expected matching node, found none')
  return matches[0]!
}

function click(node: FakeNode): void {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
  const onClick = propsKey
    ? (node[propsKey] as { onClick?: (e: unknown) => void } | undefined)?.onClick
    : undefined
  if (onClick) {
    onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: node, target: node })
    return
  }
  node.dispatchEvent({ type: 'click', target: node })
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function makeStatus(projectPath: string, branch: string | null, oid: string): GitStatus {
  return {
    projectPath,
    repo: { root: projectPath, gitDir: `${projectPath}/.git` },
    head: { branch, oid, detached: branch === null },
    upstream: null,
    base: null,
    changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: branch,
    push: null,
    lastFetchedAt: null,
    updatedAt: 1,
    stale: false,
  }
}

const ROOT_PATH = '/work/ws'
const API_PATH = '/work/ws/api'
const WEB_PATH = '/work/ws/web'

const BRANCHES_BY_REPO: Record<string, BranchList> = {
  [ROOT_PATH]: {
    branches: [
      { name: 'main', oid: '1111111111111111', committedAt: 5000, current: true, worktree: null },
      {
        name: 'root-only',
        oid: '1111222233334444',
        committedAt: 4000,
        current: false,
        worktree: null,
      },
    ],
    remoteBranches: [{ name: 'origin/main', oid: '1111111111111111', committedAt: 5000 }],
    remotes: [],
  },
  [API_PATH]: {
    branches: [
      { name: 'dev', oid: 'aaaa111122223333', committedAt: 6000, current: true, worktree: null },
      {
        name: 'api-feature',
        oid: 'aaaa999988887777',
        committedAt: 5500,
        current: false,
        worktree: null,
      },
    ],
    remoteBranches: [{ name: 'origin/dev', oid: 'aaaa111122223333', committedAt: 6000 }],
    remotes: [],
  },
  [WEB_PATH]: {
    branches: [
      {
        name: 'staging',
        oid: 'bbbb111122223333',
        committedAt: 7000,
        current: true,
        worktree: null,
      },
      {
        name: 'web-feature',
        oid: 'bbbb999988887777',
        committedAt: 6500,
        current: false,
        worktree: null,
      },
    ],
    remoteBranches: [{ name: 'origin/staging', oid: 'bbbb111122223333', committedAt: 7000 }],
    remotes: [],
  },
}

const CANDIDATES: WorktreeRepoCandidate[] = [
  { path: ROOT_PATH, name: 'ws', source: 'root', branch: 'main', isCwd: true },
  { path: API_PATH, name: 'api', source: 'discovered', branch: 'dev', isCwd: false },
  { path: WEB_PATH, name: 'web', source: 'discovered', branch: 'staging', isCwd: false },
]

describe('WorktreeMenu multi-repository base branch loading', () => {
  let root: Root
  let container: FakeNode

  beforeEach(() => {
    hostMock.mockReset()
    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'git.branches') {
        const repo = String(params.projectPath)
        const list = BRANCHES_BY_REPO[repo]
        if (!list) throw new Error(`unexpected repo ${repo}`)
        return list
      }
      if (method === 'projects.worktreeSettings') {
        return {
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: true,
        }
      }
      return null
    })
    useGitStore.setState({
      status: { [ROOT_PATH]: makeStatus(ROOT_PATH, 'main', '1111111111111111') },
      running: {},
      repositories: {},
    })
    useWorktreeChoice.setState({
      where: { [ROOT_PATH]: 'worktree' },
      base: {},
      slug: null,
      template: { [ROOT_PATH]: 'kettu/{slug}' },
      templateError: {},
      repositories: {},
      defaultRepositories: {},
    })
    const dom = createFakeDom()
    container = dom.container
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
  })

  it('loads branches and default base from the checked non-primary sub-repository instead of the primary repo', async () => {
    chooseWorktreeRepositories(ROOT_PATH, [API_PATH])
    chooseBase(ROOT_PATH, 'root-only')

    await act(async () => {
      root.render(
        createElement(WorktreeMenu, {
          projectPath: ROOT_PATH,
          status: makeStatus(ROOT_PATH, 'main', '1111111111111111'),
          ownerProjectPath: ROOT_PATH,
          multiRepo: true,
          repoCandidates: CANDIDATES,
        }),
      )
    })

    // Open the popover.
    await act(async () => {
      click(findOne(container, (n) => n.getAttribute('data-slot') === 'popover-trigger'))
    })
    await flush()

    const branchCalls = hostMock.mock.calls.filter(([method]) => method === 'git.branches')
    expect(branchCalls).toEqual([['git.branches', { projectPath: API_PATH }]])

    // Based on row shows the checked sub-repo's default branch + short oid, never root's main or root-only.
    const baseRow = findOne(container, (n) => n.getAttribute('data-slot') === 'worktree-base-row')
    expect(baseRow.textContent).toContain('dev')
    expect(baseRow.textContent).toContain('aaaa111')
    expect(baseRow.textContent).not.toContain('main')
    expect(baseRow.textContent).not.toContain('root-only')

    // Open BasePage and inspect the rendered branch groups.
    await act(async () => {
      click(baseRow)
    })
    const groupsProbe = findOne(
      container,
      (n) => n.getAttribute('data-slot') === 'combobox-groups-json',
    )
    expect(JSON.parse(groupsProbe.getAttribute('data-json') ?? '[]')).toEqual([
      { value: 'local', items: ['dev', 'api-feature'] },
      { value: 'remote', items: ['origin/dev'] },
    ])

    // Selecting a branch on BasePage stores it under the checked sub-repo and updates the Home row.
    await act(async () => {
      click(findOne(container, (n) => n.getAttribute('data-value') === 'api-feature'))
    })
    expect(useWorktreeChoice.getState().base[API_PATH]).toBe('api-feature')
    expect(useWorktreeChoice.getState().base[ROOT_PATH]).toBe('root-only')
    const updatedBaseRow = findOne(
      container,
      (n) => n.getAttribute('data-slot') === 'worktree-base-row',
    )
    expect(updatedBaseRow.textContent).toContain('api-feature')
    expect(updatedBaseRow.textContent).toContain('aaaa999')
    expect(worktreeRequest(ROOT_PATH, 'dev', [API_PATH], API_PATH)).toEqual({
      base: 'api-feature',
      repositories: [API_PATH],
    })
  })

  it('updates branch query and default base when switching checked repositories or selecting multiple non-primary sub-repos', async () => {
    chooseWorktreeRepositories(ROOT_PATH, [API_PATH, WEB_PATH])

    await act(async () => {
      root.render(
        createElement(WorktreeMenu, {
          projectPath: ROOT_PATH,
          status: makeStatus(ROOT_PATH, 'main', '1111111111111111'),
          ownerProjectPath: ROOT_PATH,
          multiRepo: true,
          repoCandidates: CANDIDATES,
        }),
      )
    })

    await act(async () => {
      click(findOne(container, (n) => n.getAttribute('data-slot') === 'popover-trigger'))
    })
    await flush()

    // With [api, web] checked (primary root excluded), queries first checked sub-repo (`api`), never `root`.
    expect(hostMock.mock.calls.filter(([method]) => method === 'git.branches')).toEqual([
      ['git.branches', { projectPath: API_PATH }],
    ])
    const multiBaseRow = findOne(
      container,
      (n) => n.getAttribute('data-slot') === 'worktree-base-row',
    )
    expect(multiBaseRow.textContent).toContain('dev')
    // Multi-repo selection omits single-repo commit oid next to the branch name.
    expect(multiBaseRow.textContent).not.toContain('aaaa111')

    // Uncheck `api` via its checkbox so only `web` remains checked.
    const checkboxes = findAll(container, (n) => n.getAttribute('data-slot') === 'repo-checkbox')
    expect(checkboxes).toHaveLength(3)
    await act(async () => {
      click(checkboxes[1]!)
    })
    await flush()

    expect(hostMock.mock.calls.filter(([method]) => method === 'git.branches')).toEqual([
      ['git.branches', { projectPath: API_PATH }],
      ['git.branches', { projectPath: WEB_PATH }],
    ])
    const webBaseRow = findOne(
      container,
      (n) => n.getAttribute('data-slot') === 'worktree-base-row',
    )
    expect(webBaseRow.textContent).toContain('staging')
    expect(webBaseRow.textContent).toContain('bbbb111')

    // Uncheck `web` as well -> 0 repos checked hides the Based on row and makes no further git.branches call.
    const nextCheckboxes = findAll(
      container,
      (n) => n.getAttribute('data-slot') === 'repo-checkbox',
    )
    await act(async () => {
      click(nextCheckboxes[2]!)
    })
    await flush()

    expect(
      findAll(container, (n) => n.getAttribute('data-slot') === 'worktree-base-row'),
    ).toHaveLength(0)
    expect(hostMock.mock.calls.filter(([method]) => method === 'git.branches')).toHaveLength(2)
  })

  it('supports plain-folder multi-repo projects without a root GitStatus and keeps local mode tied to projectPath', async () => {
    const plainCandidates = CANDIDATES.slice(1)
    chooseWorktreeRepositories(ROOT_PATH, [WEB_PATH])

    await act(async () => {
      root.render(
        createElement(WorktreeMenu, {
          projectPath: ROOT_PATH,
          status: null,
          ownerProjectPath: ROOT_PATH,
          multiRepo: true,
          plainRoot: true,
          repoCandidates: plainCandidates,
        }),
      )
    })

    await act(async () => {
      click(findOne(container, (n) => n.getAttribute('data-slot') === 'popover-trigger'))
    })
    await flush()

    expect(hostMock.mock.calls.filter(([method]) => method === 'git.branches')).toEqual([
      ['git.branches', { projectPath: WEB_PATH }],
    ])
    const baseRow = findOne(container, (n) => n.getAttribute('data-slot') === 'worktree-base-row')
    expect(baseRow.textContent).toContain('staging')

    // Switching back to a Git root and toggling to Local mode queries the primary working repo for local branch switching.
    await act(async () => {
      root.render(
        createElement(WorktreeMenu, {
          projectPath: ROOT_PATH,
          status: makeStatus(ROOT_PATH, 'main', '1111111111111111'),
          ownerProjectPath: ROOT_PATH,
          multiRepo: true,
          repoCandidates: CANDIDATES,
        }),
      )
    })
    await act(async () => {
      click(findOne(container, (n) => n.getAttribute('data-where') === 'local'))
    })
    await flush()

    expect(hostMock.mock.calls.filter(([method]) => method === 'git.branches')).toEqual([
      ['git.branches', { projectPath: WEB_PATH }],
      ['git.branches', { projectPath: ROOT_PATH }],
    ])

    // Confirm worktreeRequest picks the active sub-repo's base when returning to worktree mode.
    await act(async () => {
      chooseWhere(ROOT_PATH, 'worktree')
      chooseBase(WEB_PATH, 'web-feature')
    })
    await flush()
    expect(worktreeRequest(ROOT_PATH, 'staging', [WEB_PATH], WEB_PATH)).toEqual({
      base: 'web-feature',
      repositories: [WEB_PATH],
    })
  })
})
