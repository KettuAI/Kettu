import { createElement, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectDeepScanResult } from '@shared/agent-host'
import enGit from '@shared/locales/en/git.json'
import zhGit from '@shared/locales/zh-CN/git.json'
import enHost from '@shared/locales/en/host.json'
import zhHost from '@shared/locales/zh-CN/host.json'
import enMain from '@shared/locales/en/main.json'
import zhMain from '@shared/locales/zh-CN/main.json'
import type { MergedRepositoryItem } from '@renderer/stores/project-repos'

const { chooseRepositoryMock, toastMock, hostMock } = vi.hoisted(() => {
  const chooseRepositoryMock = vi.fn()
  const toastMock = vi.fn()
  const hostMock = vi.fn()
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: {
          platform: 'darwin',
          client: 'desktop',
          dialogs: { chooseRepository: (...args: unknown[]) => chooseRepositoryMock(...args) },
        },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  return { chooseRepositoryMock, toastMock, hostMock }
})

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)
vi.mock('@hugeicons/react', () => ({ HugeiconsIcon: () => null }))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    }),
  }
})

vi.mock('@renderer/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; [key: string]: unknown }) => {
    const rest = { ...props }
    const { children } = rest
    delete rest.children
    delete rest.variant
    delete rest.size
    return createElement('button', { type: 'button', ...rest }, children)
  },
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/lib/host')>()
  return {
    ...actual,
    host: (...args: unknown[]) => hostMock(...args),
    hostAt: (...args: unknown[]) => hostMock(...args),
  }
})

vi.mock('@renderer/features/session/new-session/host-folder-dialog', () => ({
  HostFolderDialog: ({ open }: { open: boolean }) =>
    open ? createElement('div', { 'data-mock-host-folder-dialog': 'true' }) : null,
}))

vi.mock('@renderer/components/ui/popover', () => {
  let openState = false
  let setOpenFn: ((next: boolean) => void) | undefined
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean
      onOpenChange: (next: boolean) => void
      children?: ReactNode
    }) => {
      openState = open
      setOpenFn = onOpenChange
      return createElement('div', { 'data-popover-root': '' }, children)
    },
    PopoverTrigger: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode
      onClick?: () => void
      [key: string]: unknown
    }) =>
      createElement(
        'button',
        {
          type: 'button',
          ...rest,
          onClick: () => {
            onClick?.()
            setOpenFn?.(!openState)
          },
        },
        children,
      ),
    PopoverContent: ({
      children,
      onKeyDown,
      className,
    }: {
      children?: ReactNode
      onKeyDown?: (event: unknown) => void
      className?: string
    }) =>
      openState
        ? createElement('div', { 'data-popover-content': '', className, onKeyDown }, children)
        : null,
  }
})

import { receiveProjectDeepScanProgress, useGitStore } from '@renderer/stores/git'
import { RepoSwitcher } from './repo-switcher'

interface FakeEvent {
  type: string
  target: FakeNode
  currentTarget: FakeNode | null
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  stopPropagation(): void
  preventDefault(): void
}

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  value?: string
  disabled?: boolean
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, string>
  attributes: Map<string, string>
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
  dispatchEvent(event: FakeEvent): boolean
  scrollIntoView?: () => void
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
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  getElementById(id: string): FakeNode | null
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string }
  kettu: {
    platform: string
    client: string
    dialogs: { chooseRepository: (...args: unknown[]) => unknown }
  }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

function createFakeDom(): { window: FakeWindow; document: FakeDocument; container: FakeNode } {
  const makeNode = (
    nodeType: number,
    nodeName: string,
    owner: FakeDocument | null,
    tagName?: string,
    namespaceURI?: string,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const listeners = new Map<string, Set<(event: FakeEvent) => void>>()
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(tagName ? { tagName } : {}),
      ...(namespaceURI ? { namespaceURI } : {}),
      childNodes,
      parentNode: null,
      ownerDocument: owner,
      style: {},
      attributes,
      listeners,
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
      addEventListener(type, fn) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent(event) {
        let current: FakeNode | null = node
        while (current) {
          event.currentTarget = current
          const fns = current.listeners.get(event.type)
          if (fns) {
            for (const fn of [...fns]) fn(event)
          }
          if (event.propagationStopped || !event.bubbles) break
          current = current.parentNode
        }
        if (!event.propagationStopped && event.bubbles && owner) {
          const docFns = owner.listeners.get(event.type)
          if (docFns) {
            for (const fn of [...docFns]) fn(event)
          }
        }
        return !event.defaultPrevented
      },
      scrollIntoView() {},
      get firstChild() {
        return childNodes[0] ?? null
      },
      get lastChild() {
        return childNodes[childNodes.length - 1] ?? null
      },
      get textContent(): string {
        if (nodeType === 3) return node.nodeValue ?? ''
        return childNodes.map((c) => c.textContent).join('')
      },
      set textContent(value: string) {
        if (nodeType === 3) {
          node.nodeValue = value
          return
        }
        for (const c of childNodes) c.parentNode = null
        childNodes.length = 0
        if (value) {
          const text = owner!.createTextNode(value)
          text.parentNode = node
          childNodes.push(text)
        }
      },
    }
    return node
  }

  const docListeners = new Map<string, Set<(event: FakeEvent) => void>>()
  const findById = (root: FakeNode | null, id: string): FakeNode | null => {
    if (!root) return null
    if (root.getAttribute('id') === id) return root
    for (const child of root.childNodes) {
      const hit = findById(child, id)
      if (hit) return hit
    }
    return null
  }
  const fakeDoc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
    listeners: docListeners,
    createElement(tag) {
      return makeNode(
        1,
        tag.toUpperCase(),
        fakeDoc,
        tag.toUpperCase(),
        'http://www.w3.org/1999/xhtml',
      )
    },
    createElementNS(ns, tag) {
      return makeNode(1, tag, fakeDoc, tag, ns)
    },
    createTextNode(text) {
      const node = makeNode(3, '#text', fakeDoc)
      node.nodeValue = text
      return node
    },
    createComment(text) {
      const node = makeNode(8, '#comment', fakeDoc)
      node.nodeValue = text
      return node
    },
    getElementById(id) {
      return findById(fakeDoc.body, id)
    },
    addEventListener(type, fn) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }

  const fakeWin: FakeWindow = {
    document: fakeDoc,
    navigator: { userAgent: 'node' },
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      dialogs: { chooseRepository: (...args: unknown[]) => chooseRepositoryMock(...args) },
    },
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    addEventListener() {},
    removeEventListener() {},
  }

  fakeDoc.defaultView = fakeWin
  fakeDoc.documentElement = fakeDoc.createElement('html')
  fakeDoc.body = fakeDoc.createElement('body')
  fakeDoc.documentElement.appendChild(fakeDoc.body)
  const container = fakeDoc.createElement('div')
  fakeDoc.body.appendChild(container)
  return { window: fakeWin, document: fakeDoc, container }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const visit = (node: FakeNode): void => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function findOne(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode | null {
  return findAll(root, predicate)[0] ?? null
}

function reactProps(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
  return key ? (node[key] as Record<string, unknown>) : {}
}

function clickNode(node: FakeNode): void {
  const onClick = reactProps(node).onClick as ((event: unknown) => void) | undefined
  if (!onClick) throw new Error(`Node ${node.nodeName} has no React onClick handler`)
  flushSync(() => {
    onClick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node })
  })
}

function typeInInput(input: FakeNode, value: string): void {
  const onChange = reactProps(input).onChange as ((event: unknown) => void) | undefined
  if (!onChange) throw new Error('Input has no React onChange handler')
  input.value = value
  flushSync(() => {
    onChange({ target: { value }, currentTarget: { value } })
  })
}

function makeItem(root: string, name: string, rel: string): MergedRepositoryItem {
  return {
    root,
    name,
    source: 'discovered',
    location: { kind: 'relative', text: rel },
    branch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 0,
    github: null,
    missing: false,
    failed: false,
    isSessionRepo: false,
  }
}

function flattenBaseKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys = new Set<string>()
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const nested of flattenBaseKeys(value as Record<string, unknown>, full)) {
        keys.add(nested)
      }
    } else {
      keys.add(full.replace(/_(zero|one|two|few|many|other)$/, ''))
    }
  }
  return [...keys].sort()
}

describe('RepoSwitcher deep search & choose folder interactions (#3434)', () => {
  let root: Root | null = null
  let container: FakeNode

  const mount = (element: ReactElement): void => {
    flushSync(() => {
      root!.render(element)
    })
  }

  beforeEach(() => {
    chooseRepositoryMock.mockReset()
    toastMock.mockReset()
    hostMock.mockReset()
    hostMock.mockImplementation((...args: unknown[]) => {
      const method = typeof args[0] === 'string' ? args[0] : args[1]
      if (method === 'git.tools') {
        return Promise.resolve({
          git: { state: 'ready', version: '2.45.0' },
          gh: { state: 'missing', version: null, login: null },
        })
      }
      if (method === 'git.repositories') return Promise.resolve([])
      return Promise.reject(new Error(`unmocked ${String(method)}`))
    })
    useGitStore.setState({
      repositories: {},
      repositoriesLoading: {},
      repositoriesError: {},
      deepScan: {},
      selectedRepo: {},
    })
    const dom = createFakeDom()
    container = dom.container
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.document)
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
    vi.stubGlobal('SVGElement', dom.window.SVGElement)
    vi.stubGlobal('Element', dom.window.Element)
    vi.stubGlobal('Node', dom.window.Node)
    vi.stubGlobal('Document', dom.window.Document)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root!.unmount()
      })
      root = null
    }
    vi.unstubAllGlobals()
  })

  it('shows deep search and choose folder actions in both the footer and the search no-match empty state', async () => {
    const projectPath = '/ws/nested-demo'
    const items = [
      makeItem('/ws/nested-demo/api', 'api', 'api'),
      makeItem('/ws/nested-demo/packages/web', 'web', 'packages/web'),
    ]
    const onDeepScan = vi.fn<() => Promise<ProjectDeepScanResult | null>>().mockResolvedValue({
      project: { path: projectPath, name: 'nested-demo', missing: false, lastOpenedAt: 1 },
      scannedDirs: 18,
      maxDirs: 500,
      maxDepth: 6,
      added: ['/ws/nested-demo/packages/nested/too-deep'],
      foundCount: 3,
      truncated: false,
      cancelled: false,
    })
    const onChooseFolder = vi.fn<(folderPath: string) => Promise<void>>().mockResolvedValue()
    chooseRepositoryMock.mockResolvedValue('/ws/nested-demo/packages/nested/too-deep')

    mount(
      createElement(RepoSwitcher, {
        projectPath,
        activeRepoRoot: '/ws/nested-demo/api',
        items,
        interactive: true,
        canDiscover: true,
        onDeepScan,
        onChooseFolder,
      }),
    )

    // Open the repository switcher popover.
    const trigger = findOne(container, (n) => n.getAttribute('data-repo-switcher') !== null)
    expect(trigger).not.toBeNull()
    clickNode(trigger!)

    // Both footer actions are visible immediately.
    expect(findOne(container, (n) => n.getAttribute('data-repo-deep-scan') !== null)).not.toBeNull()
    expect(
      findOne(container, (n) => n.getAttribute('data-repo-choose-folder') !== null),
    ).not.toBeNull()

    // Filter for a deeper repository not in the shallow list -> empty state offers both actions.
    const input = findOne(container, (n) => n.tagName === 'INPUT')
    expect(input).not.toBeNull()
    typeInInput(input!, 'too-deep')

    const emptyDeepScan = findOne(
      container,
      (n) => n.getAttribute('data-repo-empty-deep-scan') !== null,
    )
    const emptyChooseFolder = findOne(
      container,
      (n) => n.getAttribute('data-repo-empty-choose-folder') !== null,
    )
    expect(emptyDeepScan).not.toBeNull()
    expect(emptyChooseFolder).not.toBeNull()

    // Trigger deep search from the empty state.
    clickNode(emptyDeepScan!)
    await Promise.resolve()
    await Promise.resolve()
    expect(onDeepScan).toHaveBeenCalledTimes(1)

    // Re-query the freshly mounted choose-folder button after deep search settles.
    const nextChooseFolder = findOne(
      container,
      (n) => n.getAttribute('data-repo-empty-choose-folder') !== null,
    )
    expect(nextChooseFolder).not.toBeNull()
    clickNode(nextChooseFolder!)
    await Promise.resolve()
    await Promise.resolve()
    expect(chooseRepositoryMock).toHaveBeenCalledWith(projectPath)
    expect(onChooseFolder).toHaveBeenCalledWith('/ws/nested-demo/packages/nested/too-deep')
  })

  it('keeps the search query after deep search and immediately surfaces the newly discovered deep repo', async () => {
    const projectPath = '/ws/nested-demo'
    const shallowItems = [makeItem('/ws/nested-demo/api', 'api', 'api')]
    const deepItem = makeItem(
      '/ws/nested-demo/packages/nested/too-deep',
      'too-deep',
      'packages/nested/too-deep',
    )
    const onDeepScan = vi.fn<() => Promise<ProjectDeepScanResult | null>>().mockResolvedValue({
      project: { path: projectPath, name: 'nested-demo', missing: false, lastOpenedAt: 1 },
      scannedDirs: 10,
      maxDirs: 500,
      maxDepth: 6,
      added: [deepItem.root],
      foundCount: 2,
      truncated: false,
      cancelled: false,
    })

    mount(
      createElement(RepoSwitcher, {
        projectPath,
        activeRepoRoot: '/ws/nested-demo/api',
        items: shallowItems,
        interactive: true,
        canDiscover: true,
        onDeepScan,
      }),
    )

    clickNode(findOne(container, (n) => n.getAttribute('data-repo-switcher') !== null)!)
    const input = findOne(container, (n) => n.tagName === 'INPUT')!
    typeInInput(input, 'too-deep')
    expect(findOne(container, (n) => n.getAttribute('data-repo-row') === deepItem.root)).toBeNull()

    clickNode(findOne(container, (n) => n.getAttribute('data-repo-empty-deep-scan') !== null)!)
    await Promise.resolve()
    await Promise.resolve()

    // Re-render with the newly discovered deep repository now included in project items.
    mount(
      createElement(RepoSwitcher, {
        projectPath,
        activeRepoRoot: '/ws/nested-demo/api',
        items: [...shallowItems, deepItem],
        interactive: true,
        canDiscover: true,
        onDeepScan,
      }),
    )

    const matchedRow = findOne(container, (n) => n.getAttribute('data-repo-row') === deepItem.root)
    expect(matchedRow).not.toBeNull()
    clickNode(matchedRow!)
    expect(useGitStore.getState().selectedRepo[projectPath]).toBe(deepItem.root)
  })

  it('renders 3x3 TurnDots progress and supports cancelling an active deep scan', async () => {
    const projectPath = '/ws/nested-demo'
    const items = [makeItem('/ws/nested-demo/api', 'api', 'api')]
    let resolveScan!: (value: ProjectDeepScanResult | null) => void
    const onDeepScan = vi.fn(
      () =>
        new Promise<ProjectDeepScanResult | null>((resolve) => {
          resolveScan = resolve
        }),
    )
    const onCancelDeepScan = vi.fn(async () => {
      resolveScan({
        project: { path: projectPath, name: 'nested-demo', missing: false, lastOpenedAt: 1 },
        scannedDirs: 120,
        maxDirs: 500,
        maxDepth: 6,
        added: [],
        foundCount: 0,
        truncated: false,
        cancelled: true,
      })
    })

    mount(
      createElement(RepoSwitcher, {
        projectPath,
        activeRepoRoot: '/ws/nested-demo/api',
        items,
        interactive: true,
        canDiscover: true,
        onDeepScan,
        onCancelDeepScan,
      }),
    )

    clickNode(findOne(container, (n) => n.getAttribute('data-repo-switcher') !== null)!)
    clickNode(findOne(container, (n) => n.getAttribute('data-repo-deep-scan') !== null)!)

    // Emit live scan progress through the store.
    flushSync(() => {
      receiveProjectDeepScanProgress({
        path: projectPath,
        scanId: 'deep-1',
        scannedDirs: 120,
        maxDirs: 500,
        foundCount: 2,
        currentDepth: 4,
        maxDepth: 6,
      })
    })

    const progressBar = findOne(
      container,
      (n) => n.getAttribute('data-repo-deep-scan-progress') !== null,
    )
    expect(progressBar).not.toBeNull()
    expect(progressBar!.textContent).toContain('120')
    expect(progressBar!.textContent).toContain('500')
    // Must use native 3x3 TurnDots rather than any circular spinner.
    expect(findOne(progressBar!, (n) => n.getAttribute('data-turn-dots') !== null)).not.toBeNull()

    const cancelBtn = findOne(
      container,
      (n) => n.getAttribute('data-repo-cancel-deep-scan') !== null,
    )
    expect(cancelBtn).not.toBeNull()
    clickNode(cancelBtn!)
    await Promise.resolve()
    await Promise.resolve()

    expect(onCancelDeepScan).toHaveBeenCalledTimes(1)
    flushSync(() => {
      receiveProjectDeepScanProgress({
        path: projectPath,
        scanId: 'deep-1',
        scannedDirs: 120,
        maxDirs: 500,
        foundCount: 2,
        currentDepth: 4,
        maxDepth: 6,
        done: true,
      })
    })
    expect(
      findOne(container, (n) => n.getAttribute('data-repo-deep-scan-progress') !== null),
    ).toBeNull()
  })

  it('keeps en and zh-CN locale keys synchronized for git, host, and main catalogs', () => {
    expect(flattenBaseKeys(zhGit as unknown as Record<string, unknown>)).toEqual(
      flattenBaseKeys(enGit as unknown as Record<string, unknown>),
    )
    expect(flattenBaseKeys(zhHost as unknown as Record<string, unknown>)).toEqual(
      flattenBaseKeys(enHost as unknown as Record<string, unknown>),
    )
    expect(flattenBaseKeys(zhMain as unknown as Record<string, unknown>)).toEqual(
      flattenBaseKeys(enMain as unknown as Record<string, unknown>),
    )
  })
})
