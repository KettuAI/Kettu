import { createElement, type ReactElement, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitStatus, PushTag } from '@shared/git'

const { hostMock, toastMock } = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin', client: 'desktop' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  return {
    hostMock: vi.fn(),
    toastMock: vi.fn(),
  }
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
    Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) =>
      createElement('span', null, values ? `${i18nKey}:${JSON.stringify(values)}` : i18nKey),
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key}:${JSON.stringify(params)}` : key,
    }),
  }
})

vi.mock('@renderer/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/lib/host')>()
  return {
    ...actual,
    host: (...args: unknown[]) => hostMock(...args),
    hostAt: (_hostId: string | null, ...args: unknown[]) => hostMock(...args),
  }
})

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}))

vi.mock('@renderer/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-alert-dialog': 'open' }, children) : null,
  AlertDialogContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-alert-content': 'true', className }, children),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-alert-header': 'true' }, children),
  AlertDialogTitle: ({ children }: { children?: ReactNode }) =>
    createElement('h2', { 'data-alert-title': 'true' }, children),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('p', { 'data-alert-description': 'true' }, children),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-alert-footer': 'true' }, children),
  AlertDialogCancel: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', 'data-action': 'cancel', onClick }, children),
  AlertDialogAction: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
  }) =>
    createElement(
      'button',
      { type: 'button', 'data-action': 'confirm', disabled, onClick },
      children,
    ),
}))

vi.mock('@renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-dialog': 'open' }, children) : null,
  DialogContent: ({ children, className }: { children?: ReactNode; className?: string }) =>
    createElement('div', { 'data-dialog-content': 'true', className }, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render
      ? createElement(
          render.type as string,
          { ...(render.props as Record<string, unknown>), 'data-action': 'cancel' },
          children,
        )
      : createElement('button', { type: 'button', 'data-action': 'cancel' }, children),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({
    children,
    disabled,
    onClick,
    type = 'button',
    ...rest
  }: {
    children?: ReactNode
    disabled?: boolean
    onClick?: () => void
    type?: string
    [key: string]: unknown
  }) => createElement('button', { type, disabled, onClick, ...rest }, children),
}))

vi.mock('@renderer/components/ui/select', () => ({
  Select: ({
    value,
    items,
    onValueChange,
    children,
  }: {
    value: string | null
    items?: { value: string; label: string }[]
    onValueChange?: (next: string) => void
    children?: ReactNode
  }) =>
    createElement(
      'div',
      { 'data-select': 'true', 'data-value': value ?? '' },
      (items ?? []).map((item) =>
        createElement(
          'button',
          {
            key: item.value,
            type: 'button',
            'data-select-option': item.value,
            onClick: () => onValueChange?.(item.value),
          },
          item.label,
        ),
      ),
      children,
    ),
  SelectTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SelectValue: () => null,
  SelectContent: () => null,
  SelectGroup: () => null,
  SelectItem: () => null,
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => createElement('span', { 'data-spinner': 'true' }),
}))

import { useGitStore } from '@renderer/stores/git'
import { ConfirmPushDialog, PublishBranchForm } from './git-dialogs'
import { failureNote, successNote } from './results'
import { pushFromPopover, pushNow } from './steps'
import { failureOf } from './sync'

interface FakeEvent {
  type: string
  bubbles: boolean
  cancelable: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  target: FakeNode | null
  currentTarget: FakeNode | null
  preventDefault(): void
  stopPropagation(): void
}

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
  activeElement: FakeNode | null
  defaultView: FakeWindow
  listeners: Map<string, Set<(event: FakeEvent) => void>>
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  addEventListener(type: string, fn: (event: FakeEvent) => void): void
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void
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
  kettu: { platform: string; client: string }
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
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const listeners = new Map<string, Set<(event: FakeEvent) => void>>()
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
  const doc = {
    nodeType: 9,
    nodeName: '#document',
    listeners: docListeners,
    activeElement: null as FakeNode | null,
    createElement(tag: string) {
      return makeNode(1, tag.toUpperCase(), doc, tag.toUpperCase())
    },
    createElementNS(_ns: string, tag: string) {
      return makeNode(1, tag.toUpperCase(), doc, tag.toUpperCase())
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
    addEventListener(type: string, fn: (event: FakeEvent) => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: FakeEvent) => void) {
      docListeners.get(type)?.delete(fn)
    },
  } as unknown as FakeDocument

  const html = makeNode(1, 'HTML', doc, 'HTML')
  const body = makeNode(1, 'BODY', doc, 'BODY')
  const container = makeNode(1, 'DIV', doc, 'DIV')
  html.appendChild(body)
  body.appendChild(container)
  doc.documentElement = html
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
    kettu: { platform: 'darwin', client: 'desktop' },
    addEventListener() {},
    removeEventListener() {},
  }
  doc.defaultView = win
  return { window: win, document: doc, container }
}

function findNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = []
  const visit = (node: FakeNode): void => {
    if (predicate(node)) out.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return out
}

function click(node: FakeNode): void {
  const event: FakeEvent = {
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    target: node,
    currentTarget: null,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
  }
  flushSync(() => {
    node.dispatchEvent(event)
    if (
      !event.defaultPrevented &&
      node.tagName === 'BUTTON' &&
      node.getAttribute('type') === 'submit'
    ) {
      let form: FakeNode | null = node.parentNode
      while (form && form.tagName !== 'FORM') form = form.parentNode
      if (form) {
        const submitEvent: FakeEvent = {
          type: 'submit',
          bubbles: true,
          cancelable: true,
          defaultPrevented: false,
          propagationStopped: false,
          target: form,
          currentTarget: null,
          preventDefault() {
            submitEvent.defaultPrevented = true
          },
          stopPropagation() {
            submitEvent.propagationStopped = true
          },
        }
        form.dispatchEvent(submitEvent)
      }
    }
  })
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const github = { owner: 'acme', repo: 'app' }

function makeStatus(over: Partial<GitStatus> = {}): GitStatus {
  return {
    projectPath: '/repo',
    repo: { root: '/repo', gitDir: '/repo/.git' },
    head: { branch: 'feat/tags', oid: 'aaa1111', detached: false },
    upstream: { name: 'origin/feat/tags', ahead: 2, behind: 0 },
    base: { name: 'origin/main', ahead: 2, behind: 0 },
    changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
    operation: null,
    commits: [],
    remote: { name: 'origin', url: 'git@github.com:acme/app.git', github },
    defaultBranch: 'main',
    push: { kind: 'remote', remote: 'origin', github, branch: 'feat/tags', setUpstream: false },
    lastFetchedAt: null,
    updatedAt: 0,
    stale: false,
    ...over,
  }
}

const sampleTags: PushTag[] = [
  { name: 'v1.0.0', oid: '1111111111111111111111111111111111111111', annotated: false },
  { name: 'v1.1.0-rc.1', oid: '2222222222222222222222222222222222222222', annotated: true },
]

describe('atomic push error classification and result notes', () => {
  it('classifies --atomic unsupported server errors without misclassifying atomic rejections', () => {
    expect(
      failureOf(
        'fatal: the receiving end does not support --atomic push\nfatal: the remote end hung up unexpectedly',
      ),
    ).toBe('atomicUnsupported')
    expect(failureOf('fatal: server does not support atomic push')).toBe('atomicUnsupported')
    expect(
      failureOf(
        'error: atomic push failed for ref refs/tags/v1.0.0. status: 3\n! refs/heads/main:refs/heads/main [rejected] (atomic push failed)',
      ),
    ).toBe('rejected')
  })

  it('produces tag-aware success notes and branch-only fallback action on atomicUnsupported', () => {
    const before = makeStatus()
    const after = makeStatus({ upstream: { name: 'origin/feat/tags', ahead: 0, behind: 0 } })

    expect(
      successNote(
        { kind: 'push', remote: 'origin', branch: 'feat/tags', tags: ['v1.0.0'] },
        before,
        after,
        false,
      ),
    ).toMatchObject({
      key: 'result.pushedWithTags',
      values: { branch: 'feat/tags', count: 1, remote: 'origin' },
      tone: 'success',
    })

    expect(
      successNote(
        { kind: 'publishBranch', remote: 'origin', tags: ['v1.0.0', 'v1.1.0'] },
        before,
        after,
        false,
      ),
    ).toMatchObject({
      key: 'result.publishedWithTags',
      values: { branch: 'feat/tags', count: 2, remote: 'origin' },
      tone: 'success',
    })

    expect(
      failureNote(
        { kind: 'push', remote: 'origin', branch: 'feat/tags', tags: ['v1.0.0'] },
        'fatal: the receiving end does not support --atomic push',
        false,
      ),
    ).toMatchObject({
      key: 'failure.atomicUnsupported',
      operation: 'push',
      next: 'pushBranchOnly',
    })
  })
})

describe('pushNow and unified confirmation dialog flows', () => {
  let root: Root | null = null
  let dom: ReturnType<typeof createFakeDom>
  const originalGlobals: Record<string, unknown> = {}

  beforeEach(() => {
    hostMock.mockReset()
    toastMock.mockReset()
    useGitStore.setState({
      status: {},
      currentPr: {},
      byHost: {},
      running: {},
      checkingPush: {},
      failed: {},
      dialogs: {},
    })
    dom = createFakeDom()
    for (const key of ['window', 'document', 'HTMLElement', 'SVGElement', 'Element', 'Node']) {
      originalGlobals[key] = (globalThis as Record<string, unknown>)[key]
    }
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.document,
      HTMLElement: dom.window.HTMLElement,
      SVGElement: dom.window.SVGElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
    })
  })

  afterEach(() => {
    if (root) {
      flushSync(() => root!.unmount())
      root = null
    }
    Object.assign(globalThis, originalGlobals)
  })

  it('pushes immediately with no dialog when a non-default branch has no unpushed tags', async () => {
    const status = makeStatus()
    useGitStore.setState({ status: { '/repo': status } })
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'git.pushTags') return []
      if (method === 'git.push') return { status, log: 'ok' }
      return null
    })

    const onClose = vi.fn()
    pushFromPopover(status, 'push', onClose)
    await flushPromises()

    expect(onClose).not.toHaveBeenCalled()
    expect(useGitStore.getState().dialogs['/repo']).toBeUndefined()
    expect(hostMock).toHaveBeenCalledWith('git.pushTags', {
      projectPath: '/repo',
      remote: 'origin',
      branch: 'feat/tags',
    })
    expect(hostMock).toHaveBeenCalledWith('git.push', {
      projectPath: '/repo',
      remote: 'origin',
      branch: 'feat/tags',
    })
  })

  it('opens a single confirmation dialog when a non-default branch has unpushed tags', async () => {
    const status = makeStatus()
    useGitStore.setState({ status: { '/repo': status } })
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'git.pushTags') return sampleTags
      return null
    })

    const onClose = vi.fn()
    pushFromPopover(status, 'push', onClose)
    await flushPromises()

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(useGitStore.getState().dialogs['/repo']).toEqual({
      kind: 'confirmPush',
      operation: { kind: 'push', remote: 'origin', branch: 'feat/tags' },
      count: 2,
      toDefaultBranch: false,
      tags: sampleTags,
    })
  })

  it('merges default-branch warning and detected unpushed tags into a single dialog', async () => {
    const mainStatus = makeStatus({
      head: { branch: 'main', oid: 'bbb2222', detached: false },
      upstream: { name: 'origin/main', ahead: 3, behind: 0 },
      base: null,
      push: { kind: 'remote', remote: 'origin', github, branch: 'main', setUpstream: false },
    })
    useGitStore.setState({ status: { '/repo': mainStatus } })
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'git.pushTags') return sampleTags
      return null
    })

    await pushNow('/repo')

    const dialog = useGitStore.getState().dialogs['/repo']
    expect(dialog).toEqual({
      kind: 'confirmPush',
      operation: { kind: 'push', remote: 'origin', branch: 'main' },
      count: 3,
      toDefaultBranch: true,
      tags: sampleTags,
    })

    const onClose = vi.fn()
    root = createRoot(dom.container as unknown as HTMLElement)
    flushSync(() => {
      root!.render(
        createElement(ConfirmPushDialog, {
          status: mainStatus,
          dialog: dialog!,
          returnFocus: () => true as const,
          onClose,
        }),
      )
    })

    const text = dom.container.textContent
    expect(text).toContain('dialog.confirmPush.title:{"branch":"main"}')
    expect(text).toContain('dialog.confirmPush.description:{"branch":"main","count":3}')
    expect(text).toContain('v1.0.0')
    expect(text).toContain('v1.1.0-rc.1')

    const buttons = findNodes(dom.container, (n) => n.tagName === 'BUTTON')
    const branchOnlyBtn = buttons.find((b) =>
      b.textContent.includes('dialog.pushTags.pushBranchOnly'),
    )
    const withTagsBtn = buttons.find((b) => b.textContent.includes('dialog.pushTags.pushWithTags'))
    expect(branchOnlyBtn).toBeDefined()
    expect(withTagsBtn).toBeDefined()

    // Clicking atomic push with tags sends explicit tag names.
    hostMock.mockResolvedValueOnce({ status: mainStatus, log: 'ok' })
    click(withTagsBtn!)
    await flushPromises()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(hostMock).toHaveBeenCalledWith('git.push', {
      projectPath: '/repo',
      remote: 'origin',
      branch: 'main',
      tags: ['v1.0.0', 'v1.1.0-rc.1'],
    })

    // Clicking branch-only push omits tags.
    hostMock.mockResolvedValueOnce({ status: mainStatus, log: 'ok' })
    click(branchOnlyBtn!)
    await flushPromises()
    expect(hostMock).toHaveBeenCalledWith('git.push', {
      projectPath: '/repo',
      remote: 'origin',
      branch: 'main',
    })
  })

  it('integrates unpushed tag detection and atomic publish inside PublishBranchForm', async () => {
    const unpublished = makeStatus({
      upstream: null,
      push: { kind: 'remote', remote: 'origin', github, branch: 'feat/tags', setUpstream: true },
    })
    useGitStore.setState({ status: { '/repo': unpublished } })

    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'git.branches') {
        return {
          branches: [],
          remoteBranches: [],
          remotes: [
            { name: 'origin', url: 'git@github.com:acme/app.git', github },
            { name: 'upstream', url: 'git@github.com:other/app.git', github: null },
          ],
        }
      }
      if (method === 'git.pushTags') {
        return params.remote === 'origin' ? [sampleTags[0]!] : []
      }
      if (method === 'git.publishBranch') {
        if (params.tags) {
          throw new Error('fatal: the receiving end does not support --atomic push')
        }
        return { status: unpublished, log: 'ok' }
      }
      return null
    })

    const onClose = vi.fn()
    root = createRoot(dom.container as unknown as HTMLElement)
    flushSync(() => {
      root!.render(createElement(PublishBranchForm, { status: unpublished, onClose }))
    })
    await flushPromises()

    expect(dom.container.textContent).toContain('v1.0.0')
    expect(dom.container.textContent).toContain('dialog.pushTags.publishBranchOnly')
    expect(dom.container.textContent).toContain('dialog.pushTags.publishWithTags')

    // Atomic publish rejected because remote does not support --atomic -> clear localized error.
    const withTagsBtn = findNodes(
      dom.container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('dialog.pushTags.publishWithTags'),
    )[0]!
    click(withTagsBtn)
    await flushPromises()
    expect(onClose).not.toHaveBeenCalled()
    expect(dom.container.textContent).toContain('failure.atomicUnsupported')

    // User can immediately fall back to Publish branch only inside the same dialog.
    const branchOnlyBtn = findNodes(
      dom.container,
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('dialog.pushTags.publishBranchOnly'),
    )[0]!
    click(branchOnlyBtn)
    await flushPromises()
    expect(hostMock).toHaveBeenCalledWith('git.publishBranch', {
      projectPath: '/repo',
      remote: 'origin',
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('re-checks unpushed tags when switching the remote in PublishBranchForm', async () => {
    const unpublished = makeStatus({
      upstream: null,
      push: { kind: 'remote', remote: 'origin', github, branch: 'feat/tags', setUpstream: true },
    })
    useGitStore.setState({ status: { '/repo': unpublished } })

    hostMock.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === 'git.branches') {
        return {
          branches: [],
          remoteBranches: [],
          remotes: [
            { name: 'origin', url: 'git@github.com:acme/app.git', github },
            { name: 'upstream', url: 'git@github.com:other/app.git', github: null },
          ],
        }
      }
      if (method === 'git.pushTags') {
        return params.remote === 'origin' ? [sampleTags[0]!] : [sampleTags[1]!]
      }
      return null
    })

    root = createRoot(dom.container as unknown as HTMLElement)
    flushSync(() => {
      root!.render(createElement(PublishBranchForm, { status: unpublished, onClose: vi.fn() }))
    })
    await flushPromises()
    expect(dom.container.textContent).toContain('v1.0.0')
    expect(dom.container.textContent).not.toContain('v1.1.0-rc.1')

    const upstreamOption = findNodes(
      dom.container,
      (n) => n.tagName === 'BUTTON' && n.getAttribute('data-select-option') === 'upstream',
    )[0]!
    click(upstreamOption)
    await flushPromises()
    expect(dom.container.textContent).toContain('v1.1.0-rc.1')
    expect(dom.container.textContent).not.toContain('v1.0.0')
  })
})
