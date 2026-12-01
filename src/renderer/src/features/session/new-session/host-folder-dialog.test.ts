import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PathCompletion } from '@shared/remote/host-admin'
import type { Platform } from '@shared/platform'
import { onHost } from '@renderer/lib/host-paths'
import { useProjectsStore } from '@renderer/stores/projects'

const { hostAtMock, addProjectMock } = vi.hoisted(() => ({
  hostAtMock: vi.fn(),
  addProjectMock: vi.fn(),
}))

let hostPlatform: Platform = 'linux'
let hostName = 'Build Box'
let hostHasMkdir: boolean | null = true
let hostHasDrives: boolean | null = false

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  hostAt: (...args: unknown[]) => hostAtMock(...args),
}))

vi.mock('@renderer/lib/host-features', () => ({
  useHostHas: (feature: string) => {
    if (feature === 'mkdir') return hostHasMkdir
    if (feature === 'drives') return hostHasDrives
    return null
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  formatShortcut: (shortcut: string) => shortcut,
  isMac: true,
  isMod: (event: { metaKey?: boolean; ctrlKey?: boolean }) => Boolean(event.metaKey),
}))

vi.mock('@renderer/stores/host-scope', async () => {
  const { createContext } = await import('react')
  return {
    HostScopeContext: createContext({}),
    hostScope: () => ({}),
  }
})

vi.mock('@renderer/stores/hosts', () => ({
  useOtherHost: () => ({
    id: HOST_A,
    name: hostName,
    platform: hostPlatform,
    connection: { state: 'online' },
  }),
}))

vi.mock('@renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-slot': 'footer' }, children),
  DialogClose: ({ children }: { children?: ReactNode }) =>
    createElement('button', { type: 'button', 'data-slot': 'close' }, children),
}))

vi.mock('@renderer/components/ui/button', () => ({
  Button: ({
    children,
    disabled,
    type,
    onClick,
    'aria-label': ariaLabel,
    ...rest
  }: Record<string, unknown> & {
    children?: ReactNode
    disabled?: boolean
    type?: string
    onClick?: () => void
    'aria-label'?: string
  }) =>
    createElement(
      'button',
      {
        type: type ?? 'button',
        disabled,
        onClick,
        'aria-label': ariaLabel,
        'data-testid': rest['data-testid'],
      },
      children,
    ),
}))

vi.mock('@renderer/components/ui/empty', () => ({
  Empty: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-empty': 'true' }, children),
  EmptyContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  EmptyDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  EmptyHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  EmptyMedia: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  EmptyTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

vi.mock('@renderer/components/ui/kbd', () => ({
  Kbd: ({ children }: { children?: ReactNode }) => createElement('kbd', null, children),
}))

vi.mock('@renderer/components/ui/separator', () => ({
  Separator: () => createElement('hr'),
}))

vi.mock('@renderer/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', { 'data-skeleton': 'true' }),
}))

vi.mock('@renderer/components/ui/spinner', () => ({
  Spinner: () => createElement('span', { 'data-spinner': 'true' }),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  FolderClosedMark: () => createElement('span', { 'data-icon': 'folder-closed' }),
}))

vi.mock('@renderer/components/affect/assistant-home', () => ({
  FolderMark: () => createElement('span', { 'data-icon': 'folder-empty' }),
}))

vi.mock('@renderer/components/glide-highlight', () => ({
  GlideHighlight: () => null,
}))

vi.mock('@renderer/features/settings/remote-parts', () => ({
  HostIcon: () => createElement('span', { 'data-icon': 'host' }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

const HOST_A = 'a'.repeat(32)

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  nodeValue?: string
  value?: string
  style: Record<string, string>
  attributes: Map<string, string>
  focused: boolean
  scrollLeft: number
  scrollWidth: number
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
  focus(): void
  select(): void
  scrollIntoView(): void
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
  getElementById(id: string): FakeNode | null
  addEventListener(): void
  removeEventListener(): void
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

function createFakeDom(): { container: FakeNode } {
  const makeNode = (
    nodeType: number,
    nodeName: string,
    owner: FakeDocument | null,
    tagName?: string,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(tagName ? { tagName } : {}),
      childNodes,
      parentNode: null,
      ownerDocument: owner,
      style: {},
      attributes,
      focused: false,
      scrollLeft: 0,
      scrollWidth: 0,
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
      addEventListener() {},
      removeEventListener() {},
      focus() {
        node.focused = true
      },
      select() {},
      scrollIntoView() {},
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

  const findById = (root: FakeNode, id: string): FakeNode | null => {
    if (root.getAttribute('id') === id) return root
    for (const child of root.childNodes) {
      const hit = findById(child, id)
      if (hit) return hit
    }
    return null
  }

  const doc = {
    nodeType: 9,
    nodeName: '#document',
    addEventListener() {},
    removeEventListener() {},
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
    getElementById(id: string) {
      return findById(doc.body, id)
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
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
  })
  return { container }
}

function findNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const hits: FakeNode[] = []
  if (predicate(root)) hits.push(root)
  for (const child of root.childNodes) {
    hits.push(...findNodes(child, predicate))
  }
  return hits
}

function reactPropsOf(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'))
  return (key ? (node[key] as Record<string, unknown>) : {}) ?? {}
}

async function click(node: FakeNode): Promise<void> {
  const props = reactPropsOf(node)
  const onClick = props.onClick as ((event?: unknown) => void) | undefined
  expect(onClick, `expected onClick handler on ${node.nodeName}`).toBeTypeOf('function')
  await act(async () => {
    onClick!({ preventDefault() {}, stopPropagation() {} })
  })
}

async function changeInput(node: FakeNode, value: string): Promise<void> {
  const props = reactPropsOf(node)
  const onChange = props.onChange as ((event: { target: { value: string } }) => void) | undefined
  expect(onChange, 'expected onChange handler on input').toBeTypeOf('function')
  await act(async () => {
    node.value = value
    onChange!({ target: { value } })
  })
}

async function pressKey(
  node: FakeNode,
  key: string,
  extra: Record<string, unknown> = {},
): Promise<{ defaultPrevented: boolean; stopped: boolean }> {
  const props = reactPropsOf(node)
  const onKeyDown = props.onKeyDown as ((event: unknown) => void) | undefined
  expect(onKeyDown, `expected onKeyDown handler on ${node.nodeName}`).toBeTypeOf('function')
  let defaultPrevented = false
  let stopped = false
  await act(async () => {
    onKeyDown!({
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {
        defaultPrevented = true
      },
      stopPropagation() {
        stopped = true
      },
      ...extra,
    })
  })
  return { defaultPrevented, stopped }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('HostFolderDialog (#3254 new folder + #3253 remote no project)', () => {
  let root: Root | null = null
  const originalAdd = useProjectsStore.getState().add

  beforeEach(() => {
    hostAtMock.mockReset()
    addProjectMock.mockReset()
    hostPlatform = 'linux'
    hostName = 'Build Box'
    hostHasMkdir = true
    hostHasDrives = false
    useProjectsStore.setState({
      projects: [],
      noProjects: {},
      loaded: true,
      error: null,
      add: addProjectMock,
    })
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    useProjectsStore.setState({ add: originalAdd })
  })

  it('creates a folder inline, refreshes the directory listing, and selects the new folder', async () => {
    const { container } = createFakeDom()
    const { HostFolderDialog } = await import('./host-folder-dialog')
    const initial: PathCompletion = {
      folder: '/home/dev/work',
      entries: [{ name: 'alpha', kind: 'folder', executable: false, repo: true }],
      exact: { kind: 'folder', executable: false },
    }
    const afterCreate: PathCompletion = {
      folder: '/home/dev/work',
      entries: [
        { name: 'alpha', kind: 'folder', executable: false, repo: true },
        { name: 'beta', kind: 'folder', executable: false, repo: false },
      ],
      exact: { kind: 'folder', executable: false },
    }
    let completeCalls = 0
    hostAtMock.mockImplementation(async (_hostId: string, method: string, params: unknown) => {
      if (method === 'paths.complete') {
        completeCalls += 1
        return completeCalls === 1 ? initial : afterCreate
      }
      if (method === 'paths.mkdir') {
        expect(params).toEqual({ parent: '/home/dev/work', name: 'beta' })
        return { path: '/home/dev/work/beta' }
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    addProjectMock.mockResolvedValue({
      path: onHost(HOST_A, '/home/dev/work/beta'),
      name: 'beta',
      missing: false,
      lastOpenedAt: 1,
    })
    const onOpened = vi.fn()

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(HostFolderDialog, {
          hostId: HOST_A,
          open: true,
          onOpenChange: vi.fn(),
          onOpened,
        }),
      )
    })
    await flushMicrotasks()

    const newFolderBtn = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.hostFolders.newFolder'),
    )[0]
    expect(newFolderBtn).toBeDefined()
    await click(newFolderBtn!)

    const input = findNodes(container, (n) => n.nodeName === 'INPUT')[0]
    expect(input).toBeDefined()
    expect(input!.focused).toBe(true)

    await changeInput(input!, '  beta  ')
    const keyResult = await pressKey(input!, 'Enter')
    expect(keyResult.defaultPrevented).toBe(true)
    expect(keyResult.stopped).toBe(true)
    await flushMicrotasks()

    // Input closed, listing refreshed, and newly created folder is selected.
    expect(findNodes(container, (n) => n.nodeName === 'INPUT')).toHaveLength(0)
    expect(completeCalls).toBe(2)
    const options = findNodes(container, (n) => n.getAttribute('role') === 'option')
    const betaOption = options.find((n) => n.textContent.includes('beta'))
    expect(betaOption).toBeDefined()
    expect(betaOption!.getAttribute('aria-selected')).toBe('true')

    // Opening now registers the newly created folder on the remote host.
    const openBtn = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.hostFolders.open'),
    )[0]
    expect(openBtn).toBeDefined()
    await click(openBtn!)
    await flushMicrotasks()

    expect(addProjectMock).toHaveBeenCalledWith(onHost(HOST_A, '/home/dev/work/beta'))
    expect(onOpened).toHaveBeenCalledWith(onHost(HOST_A, '/home/dev/work/beta'))
  })

  it('validates invalid folder names locally, cancels on Escape, and surfaces remote mkdir errors', async () => {
    const { container } = createFakeDom()
    const { HostFolderDialog } = await import('./host-folder-dialog')
    const listing: PathCompletion = {
      folder: '/home/dev/work',
      entries: [],
      exact: { kind: 'folder', executable: false },
    }
    hostAtMock.mockImplementation(async (_hostId: string, method: string) => {
      if (method === 'paths.complete') return listing
      if (method === 'paths.mkdir') {
        throw new Error('A folder or file named "taken" already exists here')
      }
      throw new Error(`Unexpected method: ${method}`)
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(HostFolderDialog, {
          hostId: HOST_A,
          open: true,
          onOpenChange: vi.fn(),
          onOpened: vi.fn(),
        }),
      )
    })
    await flushMicrotasks()

    // Even in an empty folder, clicking New folder reveals the inline input row.
    const newFolderBtn = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.hostFolders.newFolder'),
    )[0]
    await click(newFolderBtn!)

    const input = findNodes(container, (n) => n.nodeName === 'INPUT')[0]!
    await changeInput(input, '../escape')
    await pressKey(input, 'Enter')

    // Rejected locally without calling paths.mkdir.
    expect(hostAtMock).not.toHaveBeenCalledWith(HOST_A, 'paths.mkdir', expect.anything())
    const validationAlert = findNodes(container, (n) => n.getAttribute('role') === 'alert')[0]
    expect(validationAlert?.textContent).toContain('newSession.hostFolders.folderError.separator')

    // Valid name that collides on the remote host surfaces the host error and keeps input open.
    await changeInput(input, 'taken')
    await pressKey(input, 'Enter')
    await flushMicrotasks()

    expect(hostAtMock).toHaveBeenCalledWith(HOST_A, 'paths.mkdir', {
      parent: '/home/dev/work',
      name: 'taken',
    })
    expect(findNodes(container, (n) => n.nodeName === 'INPUT')).toHaveLength(1)
    const serverAlert = findNodes(container, (n) => n.getAttribute('role') === 'alert')[0]
    expect(serverAlert?.textContent).toContain('already exists')

    // Escape cancels inline folder creation without propagating to the dialog.
    const esc = await pressKey(input, 'Escape')
    expect(esc.defaultPrevented).toBe(true)
    expect(esc.stopped).toBe(true)
    expect(findNodes(container, (n) => n.nodeName === 'INPUT')).toHaveLength(0)
  })

  it('hides the New folder button when an older remote host does not report mkdir support', async () => {
    const { container } = createFakeDom()
    hostHasMkdir = false
    const { HostFolderDialog } = await import('./host-folder-dialog')
    hostAtMock.mockResolvedValue({
      folder: '/home/dev',
      entries: [],
      exact: { kind: 'folder', executable: false },
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(HostFolderDialog, {
          hostId: HOST_A,
          open: true,
          onOpenChange: vi.fn(),
          onOpened: vi.fn(),
        }),
      )
    })
    await flushMicrotasks()

    const newFolderBtns = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.hostFolders.newFolder'),
    )
    expect(newFolderBtns).toHaveLength(0)
  })

  it('exposes the No project action when onNoProject is provided and hides it when pickOnly is true', async () => {
    const { container } = createFakeDom()
    const { HostFolderDialog } = await import('./host-folder-dialog')
    hostAtMock.mockImplementation(async (_hostId: string, method: string) => {
      if (method === 'paths.complete') {
        return {
          folder: '/home/dev',
          entries: [],
          exact: { kind: 'folder', executable: false },
        }
      }
      if (method === 'projects.noProject') {
        return { pinnedAt: null }
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const onNoProject = vi.fn()

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(HostFolderDialog, {
          hostId: HOST_A,
          open: true,
          onOpenChange: vi.fn(),
          onOpened: vi.fn(),
          onNoProject,
        }),
      )
    })
    await flushMicrotasks()

    const noProjectBtn = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.noProject'),
    )[0]
    expect(noProjectBtn).toBeDefined()
    await click(noProjectBtn!)
    await flushMicrotasks()

    expect(onNoProject).toHaveBeenCalledTimes(1)
    expect(hostAtMock).toHaveBeenCalledWith(HOST_A, 'projects.noProject', undefined)

    // In pickOnly mode (adding extra source folders to an existing project), No project is hidden.
    await act(async () => {
      root!.render(
        createElement(HostFolderDialog, {
          hostId: HOST_A,
          open: true,
          pickOnly: true,
          onOpenChange: vi.fn(),
          onOpened: vi.fn(),
          onNoProject,
        }),
      )
    })
    const hiddenBtns = findNodes(
      container,
      (n) => n.nodeName === 'BUTTON' && n.textContent.includes('newSession.noProject'),
    )
    expect(hiddenBtns).toHaveLength(0)
  })
})
