import { createElement, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { Layout, Pane, PaneView } from '@renderer/features/split/layout'
import type { ProjectFiles } from '@renderer/stores/files'
import type { WorkspaceRoot } from './multi-root'

interface CapturedMenu {
  onOpenChangeComplete: ((open: boolean) => void) | null
  onContextMenu: ((event: ReactMouseEvent) => void) | null
  items: { label: string; onClick?: () => void }[]
}

const {
  attachMentionMock,
  toastMock,
  viewStateRef,
  projectsStateRef,
  sessionsStateRef,
  threadsStateRef,
  hostsStateRef,
  pendingStateRef,
  filesByProjectRef,
  capturedMenu,
} = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin', client: 'desktop' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  const layout: Layout = {
    root: {
      kind: 'pane',
      id: 'pane-1',
      share: 1,
      view: { kind: 'new', agentId: 'claude-code', projectPath: '/work/app', noProject: false },
    },
    focus: 'pane-1',
  }
  return {
    attachMentionMock: vi.fn<
      (
        draft: string,
        projectPath: string,
        path: string,
        folder: boolean,
        displayName?: string,
      ) => number
    >(() => 0),
    toastMock: vi.fn(),
    viewStateRef: {
      current: {
        main: { kind: 'new', agentId: 'claude-code', noProject: false } as {
          kind: string
          [key: string]: unknown
        },
        layout,
        projectPath: '/work/app' as string | null,
      },
    },
    projectsStateRef: {
      current: {
        projects: [
          {
            path: '/work/app',
            name: 'app',
            archivedAt: null,
            missing: false,
          } as unknown as Project,
        ],
      },
    },
    sessionsStateRef: {
      current: {
        byId: {} as Record<string, SessionSummary>,
      },
    },
    threadsStateRef: {
      current: {
        replicas: {} as Record<string, { state?: { session?: { status: string } } } | undefined>,
      },
    },
    hostsStateRef: {
      current: {
        status: { hosts: [] as { id: string; connection: { state: string } }[] },
      },
    },
    pendingStateRef: {
      current: {
        pending: null as { paneId: string } | null,
      },
    },
    filesByProjectRef: {
      current: {} as Record<string, ProjectFiles>,
    },
    capturedMenu: {
      onOpenChangeComplete: null,
      onContextMenu: null,
      items: [],
    } as CapturedMenu,
  }
})

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    return textOf((node as { props?: { children?: ReactNode } }).props?.children)
  }
  return ''
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: toastMock,
}))

vi.mock('@hugeicons/core-free-icons', () => {
  const icon = {}
  return new Proxy(
    {},
    {
      get: (_target, prop) => (prop === '__esModule' ? true : icon),
      has: (_target, prop) => prop !== 'then',
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: icon }),
    },
  )
})

vi.mock('@renderer/components/affect/app-shell', () => ({
  FolderClosedMark: () => createElement('span'),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneIcon: () => createElement('span'),
  PaneSpinner: () => createElement('span'),
  PanelButton: ({
    label,
    onClick,
    children,
  }: {
    label: string
    onClick?: () => void
    children?: ReactNode
  }) => createElement('button', { type: 'button', 'aria-label': label, onClick }, children),
}))

vi.mock('@renderer/features/session/composer/attachments', () => ({
  attachMention: attachMentionMock,
  chooseFiles: vi.fn(async () => []),
}))

vi.mock('@renderer/app/actions', () => ({
  usePendingSession: Object.assign(
    (selector: (s: typeof pendingStateRef.current) => unknown) => selector(pendingStateRef.current),
    { getState: () => pendingStateRef.current },
  ),
}))

vi.mock('@renderer/stores/view', async () => {
  const actual =
    await vi.importActual<typeof import('@renderer/stores/view')>('@renderer/stores/view')
  return {
    ...actual,
    useViewStore: Object.assign(
      (selector: (s: typeof viewStateRef.current) => unknown) => selector(viewStateRef.current),
      { getState: () => viewStateRef.current },
    ),
  }
})

vi.mock('@renderer/stores/projects', async () => {
  const actual = await vi.importActual<typeof import('@renderer/stores/projects')>(
    '@renderer/stores/projects',
  )
  return {
    ...actual,
    useProjectsStore: Object.assign(
      (selector: (s: typeof projectsStateRef.current) => unknown) =>
        selector(projectsStateRef.current),
      { getState: () => projectsStateRef.current },
    ),
  }
})

vi.mock('@renderer/stores/sessions', async () => {
  const actual = await vi.importActual<typeof import('@renderer/stores/sessions')>(
    '@renderer/stores/sessions',
  )
  return {
    ...actual,
    useSessionsStore: Object.assign(
      (selector: (s: typeof sessionsStateRef.current) => unknown) =>
        selector(sessionsStateRef.current),
      { getState: () => sessionsStateRef.current },
    ),
  }
})

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: Object.assign(
    (selector: (s: typeof threadsStateRef.current) => unknown) => selector(threadsStateRef.current),
    { getState: () => threadsStateRef.current },
  ),
}))

vi.mock('@renderer/stores/hosts', async () => {
  const actual =
    await vi.importActual<typeof import('@renderer/stores/hosts')>('@renderer/stores/hosts')
  return {
    ...actual,
    useTerminalAllowed: () => true,
    useOtherHost: (hostId: string | null) =>
      hostId === null
        ? null
        : (hostsStateRef.current.status.hosts.find((h) => h.id === hostId) ?? null),
    useHostsStore: Object.assign(
      (selector: (s: typeof hostsStateRef.current) => unknown) => selector(hostsStateRef.current),
      { getState: () => hostsStateRef.current },
    ),
  }
})

vi.mock('@renderer/stores/files', () => ({
  openFile: vi.fn(),
  readIgnoredFolder: vi.fn(async () => ({
    status: 'read',
    files: [],
    folders: [],
    truncated: false,
  })),
  unsavedUnder: vi.fn(() => []),
  loadFiles: vi.fn(async () => undefined),
  asksBeforeClose: vi.fn(() => false),
  autoSaveFile: vi.fn(async () => true),
  closeFileTab: vi.fn(),
  closeFileTabs: vi.fn(),
  useFilesStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({
        hideIgnored: false,
        folderReads: {},
        clipboard: null,
        byProject: filesByProjectRef.current,
        open: {},
      }),
    {
      getState: () => ({
        open: {},
        byProject: filesByProjectRef.current,
        folderReads: {},
        clipboard: null,
      }),
    },
  ),
}))

vi.mock('@renderer/stores/file-reviews', () => ({
  useFileReviews: () => [],
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({
    children,
    onOpenChangeComplete,
  }: {
    children?: ReactNode
    onOpenChangeComplete?: (open: boolean) => void
  }) => {
    capturedMenu.onOpenChangeComplete = onOpenChangeComplete ?? null
    capturedMenu.items = []
    return createElement('div', null, children)
  },
  ContextMenuTrigger: ({
    children,
    onContextMenu,
  }: {
    children?: ReactNode
    onContextMenu?: (event: ReactMouseEvent) => void
  }) => {
    capturedMenu.onContextMenu = onContextMenu ?? null
    return createElement('div', null, children)
  },
  ContextMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-context-menu-content': '' }, children),
  ContextMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => {
    capturedMenu.items.push({ label: textOf(children), onClick })
    return createElement('button', { type: 'button', 'data-menu-item': '', onClick }, children)
  },
  ContextMenuSeparator: () => createElement('hr'),
  ContextMenuShortcut: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
}))

vi.mock('@dnd-kit/react', () => ({
  DragDropProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DragOverlay: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  PointerSensor: { defaults: { activationConstraints: [] }, configure: () => ({}) },
  KeyboardSensor: { defaults: { keyboardCodes: {} }, configure: () => ({}) },
  useDraggable: () => ({ ref: () => undefined }),
  useDroppable: () => ({ ref: () => undefined }),
}))

vi.mock('@dnd-kit/react/sortable', () => ({
  isSortable: () => false,
  useSortable: () => ({ ref: () => undefined, handleRef: () => undefined, isDragging: false }),
}))

vi.mock('./html-preview', () => ({
  isHtmlFile: () => false,
  previewHtml: vi.fn(),
  useHtmlPreview: () => false,
}))

vi.mock('./file-hover-anchor', () => ({
  useAnchoredFileHover: () => ({
    enter: vi.fn(),
    leave: vi.fn(),
    clear: vi.fn(),
    active: null,
  }),
}))

vi.mock('./file-hover-popover', () => ({
  AnchoredFileHoverPopover: () => null,
}))

vi.mock('./file-type-icon', () => ({
  FileTypeIcon: () => createElement('span'),
}))

vi.mock('./delete-prompt', () => ({
  DeletePrompt: () => null,
}))

vi.mock('./upload', () => ({
  uploadInto: vi.fn(async () => []),
  useUploadDrop: () => ({ over: null, handlers: {} }),
}))

vi.mock('./virtual-rows', () => ({
  VirtualRows: ({
    count,
    children,
  }: {
    count: number
    children: (index: number, tabIndex: number | undefined) => ReactNode
  }) =>
    createElement(
      'div',
      null,
      Array.from({ length: count }, (_, i) => children(i, i === 0 ? 0 : -1)),
    ),
}))

import { NEW_SESSION_DRAFT, newSessionDraftId } from '@renderer/features/session/composer/drafts'
import {
  isNewSessionPanel,
  isTaskPanel,
  newSessionPanel,
  panelSession,
  taskPanel,
} from '@renderer/stores/view'
import * as mentionModule from './mention-lines'

function makeProject(path: string, overrides: Partial<Project> = {}): Project {
  return {
    path,
    name: path.split('/').pop() ?? 'proj',
    archivedAt: null,
    missing: false,
    ...overrides,
  } as unknown as Project
}

function makeSession(
  id: string,
  projectPath: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath,
    title: id,
    status: 'ready',
    archivedAt: null,
    origin: 'user',
    parentId: null,
    scratch: false,
    worktree: null,
    ...overrides,
  } as unknown as SessionSummary
}

function makePane(id: string, view: PaneView): Pane {
  return { kind: 'pane', id, view, share: 1 }
}

function makeSplitLayout(panes: Pane[], focus: string): Layout {
  if (panes.length === 1) return { root: panes[0]!, focus }
  return {
    root: {
      kind: 'split',
      id: 'split-1',
      direction: 'row',
      share: 1,
      children: panes,
    },
    focus,
  }
}

function makeProjectFiles(paths: string[], folders: string[] = []): ProjectFiles {
  return {
    paths,
    folders,
    ignored: [],
    ignoredFolders: [],
    known: new Set(paths),
    error: null,
  } as unknown as ProjectFiles
}

interface FakeEditor {
  element: { __paneId: string }
  view: EditorView
  focused: boolean
  text: () => string
}

function createFakeEditor(
  paneId: string,
  initialDoc = '',
  { readOnly = false, caret = initialDoc.length }: { readOnly?: boolean; caret?: number } = {},
): FakeEditor {
  let state = EditorState.create({
    doc: initialDoc,
    selection: { anchor: caret },
    extensions: readOnly ? [EditorState.readOnly.of(true)] : [],
  })
  const entry: FakeEditor = {
    element: { __paneId: paneId },
    focused: false,
    text: () => state.doc.toString(),
    view: null as unknown as EditorView,
  }
  const fakeView = {
    get state() {
      return state
    },
    dispatch(...specs: TransactionSpec[]) {
      const tr = state.update(...specs)
      if (state.readOnly && tr.docChanged) return
      state = tr.state
    },
    focus() {
      entry.focused = true
    },
  }
  entry.view = fakeView as unknown as EditorView
  return entry
}

// Minimal DOM harness for mounting FileTree / MultiRootFileTree under React 19 in Vitest's node env.
class MiniNode {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: MiniNode[] = []
  parentNode: MiniNode | null = null
  ownerDocument: MiniDocument | null
  style: Record<string, string> = {}
  attributes = new Map<string, string>()

  constructor(type: number, name: string, doc: MiniDocument | null, value?: string) {
    this.nodeType = type
    this.nodeName = name
    this.ownerDocument = doc
    if (type === MiniNode.ELEMENT_NODE) {
      this.tagName = name.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    if (value !== undefined) this.nodeValue = value
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): MiniNode | null {
    return this.childNodes.at(-1) ?? null
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const i = this.parentNode.childNodes.indexOf(this)
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null
  }
  get textContent(): string {
    return this.nodeType === MiniNode.TEXT_NODE
      ? (this.nodeValue ?? '')
      : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(value: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []
    if (value)
      this.appendChild(new MiniNode(MiniNode.TEXT_NODE, '#text', this.ownerDocument, value))
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const i = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (i < 0) this.childNodes.push(child)
    else this.childNodes.splice(i, 0, child)
    return child
  }
  removeChild(child: MiniNode): MiniNode {
    const i = this.childNodes.indexOf(child)
    if (i >= 0) {
      this.childNodes.splice(i, 1)
      child.parentNode = null
    }
    return child
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {}
  contains(node: MiniNode | null): boolean {
    let cur = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
}

class MiniDocument extends MiniNode {
  documentElement: MiniNode
  body: MiniNode
  activeElement: MiniNode | null = null
  private readonly editorsByPane: Record<string, FakeEditor>

  constructor(editorsByPane: Record<string, FakeEditor>) {
    super(MiniNode.DOCUMENT_NODE, '#document', null)
    this.editorsByPane = editorsByPane
    this.documentElement = new MiniNode(MiniNode.ELEMENT_NODE, 'html', this)
    this.body = new MiniNode(MiniNode.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.body)
    this.appendChild(this.documentElement)
  }
  createElement(tag: string): MiniNode {
    return new MiniNode(MiniNode.ELEMENT_NODE, tag, this)
  }
  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(MiniNode.ELEMENT_NODE, tag, this)
  }
  createTextNode(text: string): MiniNode {
    return new MiniNode(MiniNode.TEXT_NODE, '#text', this, text)
  }
  createComment(text: string): MiniNode {
    return new MiniNode(MiniNode.COMMENT_NODE, '#comment', this, text)
  }
  querySelector(selector: string): unknown {
    for (const [paneId, editor] of Object.entries(this.editorsByPane)) {
      if (selector.includes(`[data-split-pane="${paneId}"]`) && selector.includes('.cm-editor')) {
        return editor.element
      }
    }
    return null
  }
}

function installFakeDom(editorsByPane: Record<string, FakeEditor>): {
  doc: MiniDocument
  container: MiniNode
  cleanup: () => void
} {
  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevCss = (globalThis as Record<string, unknown>).CSS
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevNode = (globalThis as Record<string, unknown>).Node
  const prevElement = (globalThis as Record<string, unknown>).Element
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement
  const prevHTMLIFrameElement = (globalThis as Record<string, unknown>).HTMLIFrameElement

  const doc = new MiniDocument(editorsByPane)
  const container = doc.createElement('div')
  doc.body.appendChild(container)

  const findSpy = vi.spyOn(EditorView, 'findFromDOM').mockImplementation((dom) => {
    for (const editor of Object.values(editorsByPane)) {
      if (editor.element === (dom as unknown)) return editor.view
    }
    return null
  })
  Object.assign(globalThis, {
    CSS: { escape: (value: string) => value },
    document: doc,
    Node: MiniNode,
    Element: MiniNode,
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniNode,
    window: {
      ...(prevWindow as Record<string, unknown>),
      document: doc,
      HTMLIFrameElement: MiniNode,
    },
  })
  return {
    doc,
    container,
    cleanup: () => {
      findSpy.mockRestore()
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDoc
      if (prevCss === undefined) delete (globalThis as Record<string, unknown>).CSS
      else (globalThis as Record<string, unknown>).CSS = prevCss
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = prevWindow
      if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node
      else (globalThis as Record<string, unknown>).Node = prevNode
      if (prevElement === undefined) delete (globalThis as Record<string, unknown>).Element
      else (globalThis as Record<string, unknown>).Element = prevElement
      if (prevHTMLElement === undefined) delete (globalThis as Record<string, unknown>).HTMLElement
      else (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement
      if (prevHTMLIFrameElement === undefined) {
        delete (globalThis as Record<string, unknown>).HTMLIFrameElement
      } else {
        ;(globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement
      }
    },
  }
}

describe('draft session file mention targeting and delivery (#3321)', () => {
  beforeEach(() => {
    attachMentionMock.mockReset()
    attachMentionMock.mockReturnValue(0)
    toastMock.mockReset()
    projectsStateRef.current = { projects: [makeProject('/work/app')] }
    sessionsStateRef.current = { byId: {} }
    threadsStateRef.current = { replicas: {} }
    hostsStateRef.current = { status: { hosts: [] } }
    pendingStateRef.current = { pending: null }
    filesByProjectRef.current = {}
    capturedMenu.onContextMenu = null
    capturedMenu.onOpenChangeComplete = null
    capturedMenu.items = []
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('classifies new-session, task, and session panel keys cleanly', () => {
    const draftPanel = newSessionPanel('/work/app')
    const tPanel = taskPanel('task-1')

    expect(isNewSessionPanel(draftPanel)).toBe(true)
    expect(isTaskPanel(draftPanel)).toBe(false)
    expect(panelSession(draftPanel)).toBeNull()

    expect(isTaskPanel(tPanel)).toBe(true)
    expect(isNewSessionPanel(tPanel)).toBe(false)
    expect(panelSession(tPanel)).toBeNull()

    expect(isNewSessionPanel('sess-1')).toBe(false)
    expect(isTaskPanel('sess-1')).toBe(false)
    expect(panelSession('sess-1')).toBe('sess-1')
  })

  it('resolves a brand-new draft session panel to its scoped draft key and pane', () => {
    const pane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    const target = mentionModule.resolveComposerTarget(newSessionPanel('/work/app'), {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: makeSplitLayout([pane], pane.id),
      selectedProjectPath: '/work/app',
      projects: [makeProject('/work/app')],
      pendingPaneId: null,
      sessionsById: {},
      threadSession: null,
      hostAway: false,
    })

    expect(target).toEqual({
      draft: newSessionDraftId({ projectPath: '/work/app' }),
      paneId: 'pane-draft',
    })
  })

  it('resolves a draft session whose view.projectPath is still null via selected project fallback', () => {
    const pane = makePane('pane-draft', {
      kind: 'new',
      agentId: null,
      projectPath: null,
      noProject: false,
    })
    const target = mentionModule.resolveComposerTarget(newSessionPanel('/work/app'), {
      main: { kind: 'new', agentId: null, noProject: false },
      layout: makeSplitLayout([pane], pane.id),
      selectedProjectPath: '/work/app',
      projects: [makeProject('/work/app')],
      pendingPaneId: null,
      sessionsById: {},
      threadSession: null,
      hostAway: false,
    })

    expect(target).toEqual({
      draft: newSessionDraftId({ projectPath: '/work/app' }),
      paneId: 'pane-draft',
    })
  })

  it('routes mentions to the specific focused draft pane in split layouts', () => {
    const paneA = makePane('pane-a', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/proj-a',
      noProject: false,
    })
    const paneB = makePane('pane-b', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/proj-b',
      noProject: false,
    })
    const layout = makeSplitLayout([paneA, paneB], paneB.id)
    const projects = [makeProject('/work/proj-a'), makeProject('/work/proj-b')]
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout,
      projectPath: '/work/proj-b',
    }

    const target = mentionModule.resolveComposerTarget(newSessionPanel('/work/proj-b'), {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout,
      selectedProjectPath: '/work/proj-b',
      projects,
      pendingPaneId: null,
      sessionsById: {},
      threadSession: null,
      hostAway: false,
    })
    expect(target).toEqual({
      draft: newSessionDraftId({ projectPath: '/work/proj-b' }),
      paneId: 'pane-b',
    })

    const editorA = createFakeEditor('pane-a', 'draft A')
    const editorB = createFakeEditor('pane-b', 'Inspect')
    const { cleanup } = installFakeDom({ 'pane-a': editorA, 'pane-b': editorB })
    try {
      const missed = mentionModule.mentionPaths(target!, '/work/proj-b', [
        { path: 'src/index.ts', folder: false },
        { path: 'src/components', folder: true },
      ])
      expect(missed).toBeNull()
      expect(editorA.text()).toBe('draft A')
      expect(editorA.focused).toBe(false)
      expect(editorB.text()).toBe('Inspect @index.ts @components/ ')
      expect(editorB.focused).toBe(true)
      expect(attachMentionMock).toHaveBeenNthCalledWith(
        1,
        newSessionDraftId({ projectPath: '/work/proj-b' }),
        '/work/proj-b',
        'src/index.ts',
        false,
        undefined,
      )
      expect(attachMentionMock).toHaveBeenNthCalledWith(
        2,
        newSessionDraftId({ projectPath: '/work/proj-b' }),
        '/work/proj-b',
        'src/components',
        true,
        undefined,
      )
    } finally {
      cleanup()
    }
  })

  it('handles special characters, spaces, and external multi-root display paths identically to existing sessions', () => {
    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    const layout = makeSplitLayout([draftPane], draftPane.id)
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout,
      projectPath: '/work/app',
    }
    const editor = createFakeEditor('pane-draft', 'Review ')
    const { cleanup } = installFakeDom({ 'pane-draft': editor })
    try {
      const missed = mentionModule.mentionPaths(
        { draft: NEW_SESSION_DRAFT, paneId: 'pane-draft' },
        '/work/cloud',
        [
          { path: 'routes/[id]/page.tsx', folder: false },
          { path: 'workers/relay.ts', folder: false, displayPath: 'cloud/workers/relay.ts' },
          { path: 'docs/v2 (final)', folder: true, displayPath: 'cloud/docs/v2 (final)' },
        ],
      )
      expect(missed).toBeNull()
      expect(editor.text()).toBe(
        'Review @page.tsx @cloud/workers/relay.ts @cloud/docs/v2 (final)/ ',
      )
      expect(attachMentionMock).toHaveBeenCalledTimes(3)
      expect(attachMentionMock).toHaveBeenNthCalledWith(
        1,
        NEW_SESSION_DRAFT,
        '/work/cloud',
        'routes/[id]/page.tsx',
        false,
        undefined,
      )
      expect(attachMentionMock).toHaveBeenNthCalledWith(
        2,
        NEW_SESSION_DRAFT,
        '/work/cloud',
        'workers/relay.ts',
        false,
        'cloud/workers/relay.ts',
      )
      expect(attachMentionMock).toHaveBeenNthCalledWith(
        3,
        NEW_SESSION_DRAFT,
        '/work/cloud',
        'docs/v2 (final)',
        true,
        'cloud/docs/v2 (final)',
      )
    } finally {
      cleanup()
    }
  })

  it('allows diff line mentions in a draft session composer', () => {
    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    const layout = makeSplitLayout([draftPane], draftPane.id)
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout,
      projectPath: '/work/app',
    }
    const editor = createFakeEditor('pane-draft', '')
    const { cleanup } = installFakeDom({ 'pane-draft': editor })
    try {
      const missed = mentionModule.mentionLines(
        '/work/app',
        'src/main.ts',
        [10, 14],
        newSessionPanel('/work/app'),
      )
      expect(missed).toBeNull()
      expect(editor.text()).toBe('@main.ts#L10-14 ')
      expect(attachMentionMock).toHaveBeenCalledWith(
        newSessionDraftId({ projectPath: '/work/app' }),
        '/work/app',
        'src/main.ts',
        false,
      )
    } finally {
      cleanup()
    }
  })

  it('guards non-composer, pending, archived, subagent, worktree-gone, and away states', () => {
    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    const sessionPane = makePane('pane-sess', {
      kind: 'session',
      sessionId: 'sess-1',
      projectPath: '/work/app',
    })
    const activeProject = makeProject('/work/app')
    const archivedProject = makeProject('/work/app', { archivedAt: Date.now() })

    // Task page panel
    expect(
      mentionModule.resolveComposerTarget(taskPanel('task-1'), {
        main: { kind: 'task', taskId: 'task-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: { 'sess-1': makeSession('sess-1', '/work/app') },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    // Non-session main page (overview)
    expect(
      mentionModule.resolveComposerTarget(newSessionPanel('/work/app'), {
        main: { kind: 'overview' },
        layout: makeSplitLayout([draftPane], draftPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: {},
        threadSession: null,
        hostAway: false,
      }),
    ).toBeNull()

    // Pending draft session (first message already submitted, PendingSessionView shown)
    expect(
      mentionModule.resolveComposerTarget(newSessionPanel('/work/app'), {
        main: { kind: 'new', agentId: 'claude-code', noProject: false },
        layout: makeSplitLayout([draftPane], draftPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: draftPane.id,
        sessionsById: {},
        threadSession: null,
        hostAway: false,
      }),
    ).toBeNull()

    // Remote draft session while host is away
    expect(
      mentionModule.resolveComposerTarget(newSessionPanel('/work/app'), {
        main: { kind: 'new', agentId: 'claude-code', noProject: false },
        layout: makeSplitLayout([draftPane], draftPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: {},
        threadSession: null,
        hostAway: true,
      }),
    ).toBeNull()

    // Archived session
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: {
          'sess-1': makeSession('sess-1', '/work/app', { archivedAt: Date.now() }),
        },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    // Archived project
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [archivedProject],
        pendingPaneId: null,
        sessionsById: { 'sess-1': makeSession('sess-1', '/work/app') },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    // Host away on session
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: { 'sess-1': makeSession('sess-1', '/work/app') },
        threadSession: { status: 'ready' },
        hostAway: true,
      }),
    ).toBeNull()

    // Subagent session
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: {
          'sess-1': makeSession('sess-1', '/work/app', { origin: 'subagent' }),
        },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    // Worktree gone
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: {
          'sess-1': makeSession('sess-1', '/work/app', {
            worktree: { path: '/work/wt', branch: 'feat', state: 'gone' },
          } as Partial<SessionSummary>),
        },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    // Session still loading / starting (placeholder or readOnly composer)
    expect(
      mentionModule.resolveComposerTarget('sess-1', {
        main: { kind: 'session', sessionId: 'sess-1' },
        layout: makeSplitLayout([sessionPane], sessionPane.id),
        selectedProjectPath: '/work/app',
        projects: [activeProject],
        pendingPaneId: null,
        sessionsById: { 'sess-1': makeSession('sess-1', '/work/app') },
        threadSession: { status: 'starting' },
        hostAway: false,
      }),
    ).toBeNull()
  })

  it('refuses to attach or type into a read-only editor', () => {
    const sessionPane = makePane('pane-sess', {
      kind: 'session',
      sessionId: 'sess-1',
      projectPath: '/work/app',
    })
    viewStateRef.current = {
      main: { kind: 'session', sessionId: 'sess-1' },
      layout: makeSplitLayout([sessionPane], sessionPane.id),
      projectPath: '/work/app',
    }
    const readOnlyEditor = createFakeEditor('pane-sess', '', { readOnly: true })
    const { cleanup } = installFakeDom({ 'pane-sess': readOnlyEditor })
    try {
      const missed = mentionModule.mentionPaths(
        { draft: 'sess-1', paneId: 'pane-sess' },
        '/work/app',
        [{ path: 'src/a.ts', folder: false }],
      )
      expect(missed).toBe('no-composer')
      expect(attachMentionMock).not.toHaveBeenCalled()
      expect(readOnlyEditor.text()).toBe('')
    } finally {
      cleanup()
    }
  })

  it('transitions cleanly from draft to pending to created session without duplicate mentions', () => {
    const project = makeProject('/work/app')
    const draftPanel = newSessionPanel('/work/app')

    // Phase 1: Draft session
    const draftPane = makePane('pane-1', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    const draftLayout = makeSplitLayout([draftPane], 'pane-1')
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: draftLayout,
      projectPath: '/work/app',
    }
    const draftTarget = mentionModule.resolveComposerTarget(draftPanel, {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: draftLayout,
      selectedProjectPath: '/work/app',
      projects: [project],
      pendingPaneId: null,
      sessionsById: {},
      threadSession: null,
      hostAway: false,
    })
    expect(draftTarget).toEqual({
      draft: newSessionDraftId({ projectPath: '/work/app' }),
      paneId: 'pane-1',
    })

    const draftEditor = createFakeEditor('pane-1', '')
    let dom = installFakeDom({ 'pane-1': draftEditor })
    try {
      expect(
        mentionModule.mentionPaths(draftTarget!, '/work/app', [
          { path: 'src/first.ts', folder: false },
        ]),
      ).toBeNull()
      expect(draftEditor.text()).toBe('@first.ts ')
    } finally {
      dom.cleanup()
    }

    // Phase 2: Pending session creation -> draft target is blocked
    expect(
      mentionModule.resolveComposerTarget(draftPanel, {
        main: { kind: 'new', agentId: 'claude-code', noProject: false },
        layout: draftLayout,
        selectedProjectPath: '/work/app',
        projects: [project],
        pendingPaneId: 'pane-1',
        sessionsById: {},
        threadSession: null,
        hostAway: false,
      }),
    ).toBeNull()

    // Phase 3: Real session created in pane-1 -> old draft panel is invalid, new session panel works
    const sessionPane = makePane('pane-1', {
      kind: 'session',
      sessionId: 'sess-created',
      projectPath: '/work/app',
    })
    const sessionLayout = makeSplitLayout([sessionPane], 'pane-1')
    const summary = makeSession('sess-created', '/work/app')
    viewStateRef.current = {
      main: { kind: 'session', sessionId: 'sess-created' },
      layout: sessionLayout,
      projectPath: '/work/app',
    }

    expect(
      mentionModule.resolveComposerTarget(draftPanel, {
        main: { kind: 'session', sessionId: 'sess-created' },
        layout: sessionLayout,
        selectedProjectPath: '/work/app',
        projects: [project],
        pendingPaneId: null,
        sessionsById: { 'sess-created': summary },
        threadSession: { status: 'ready' },
        hostAway: false,
      }),
    ).toBeNull()

    const sessionEditor = createFakeEditor('pane-1', '')
    dom = installFakeDom({ 'pane-1': sessionEditor })
    try {
      expect(
        mentionModule.mentionPaths(draftTarget!, '/work/app', [
          { path: 'src/stale.ts', folder: false },
        ]),
      ).toBe('no-composer')
      expect(sessionEditor.text()).toBe('')

      const sessionTarget = mentionModule.resolveComposerTarget('sess-created', {
        main: { kind: 'session', sessionId: 'sess-created' },
        layout: sessionLayout,
        selectedProjectPath: '/work/app',
        projects: [project],
        pendingPaneId: null,
        sessionsById: { 'sess-created': summary },
        threadSession: { status: 'ready' },
        hostAway: false,
      })
      expect(sessionTarget).toEqual({ draft: 'sess-created', paneId: 'pane-1' })

      expect(
        mentionModule.mentionPaths(sessionTarget!, '/work/app', [
          { path: 'src/second.ts', folder: false },
        ]),
      ).toBeNull()
      expect(sessionEditor.text()).toBe('@second.ts ')
      expect(attachMentionMock).toHaveBeenLastCalledWith(
        'sess-created',
        '/work/app',
        'src/second.ts',
        false,
        undefined,
      )
    } finally {
      dom.cleanup()
    }
  })

  it('offers Mention in chat on FileTree right-click for files and folders in a draft session and delivers to the draft composer', async () => {
    const { FileTree } = await import('./file-tree')

    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: makeSplitLayout([draftPane], draftPane.id),
      projectPath: '/work/app',
    }
    const draftEditor = createFakeEditor('pane-draft', '')
    const { container, cleanup } = installFakeDom({ 'pane-draft': draftEditor })
    const root = createRoot(container as unknown as Element)
    const files = makeProjectFiles(['src/index.ts'], ['src', 'src/components'])

    const rightClickPath = (path: string) => {
      const target = { closest: () => ({ dataset: { path } }) }
      flushSync(() => {
        capturedMenu.onContextMenu?.({ target } as unknown as ReactMouseEvent)
      })
    }

    try {
      flushSync(() => {
        root.render(
          createElement(FileTree, {
            projectPath: '/work/app',
            panel: newSessionPanel('/work/app'),
            columnKey: 'draft-test-tree',
            files,
            openPath: undefined,
            changes: new Map(),
            local: true,
            edit: null,
            onEdit: () => undefined,
            collapsed: 0,
          }),
        )
      })

      // Right-click a file row -> menu shows Mention in chat and inserts @index.ts
      rightClickPath('src/index.ts')
      const fileItem = capturedMenu.items.find((item) => item.label === 'tree.mention')
      expect(fileItem).toBeDefined()
      flushSync(() => {
        fileItem?.onClick?.()
        capturedMenu.onOpenChangeComplete?.(false)
      })
      expect(draftEditor.text()).toBe('@index.ts ')
      expect(attachMentionMock).toHaveBeenLastCalledWith(
        newSessionDraftId({ projectPath: '/work/app' }),
        '/work/app',
        'src/index.ts',
        false,
        undefined,
      )

      // Right-click a folder row -> menu shows Mention in chat and inserts @components/
      rightClickPath('src/components')
      const folderItem = capturedMenu.items.find((item) => item.label === 'tree.mention')
      expect(folderItem).toBeDefined()
      flushSync(() => {
        folderItem?.onClick?.()
        capturedMenu.onOpenChangeComplete?.(false)
      })
      expect(draftEditor.text()).toBe('@index.ts @components/ ')
      expect(attachMentionMock).toHaveBeenLastCalledWith(
        newSessionDraftId({ projectPath: '/work/app' }),
        '/work/app',
        'src/components',
        true,
        undefined,
      )

      // Switch to an archived session -> FileTree right-click hides Mention in chat
      const archivedPane = makePane('pane-arch', {
        kind: 'session',
        sessionId: 'sess-arch',
        projectPath: '/work/app',
      })
      viewStateRef.current = {
        main: { kind: 'session', sessionId: 'sess-arch' },
        layout: makeSplitLayout([archivedPane], archivedPane.id),
        projectPath: '/work/app',
      }
      sessionsStateRef.current = {
        byId: { 'sess-arch': makeSession('sess-arch', '/work/app', { archivedAt: Date.now() }) },
      }
      threadsStateRef.current = {
        replicas: { 'sess-arch': { state: { session: { status: 'ready' } } } },
      }
      flushSync(() => {
        root.render(
          createElement(FileTree, {
            projectPath: '/work/app',
            panel: 'sess-arch',
            columnKey: 'arch-test-tree',
            files,
            openPath: undefined,
            changes: new Map(),
            local: true,
            edit: null,
            onEdit: () => undefined,
            collapsed: 0,
          }),
        )
      })
      rightClickPath('src/index.ts')
      expect(capturedMenu.items.some((item) => item.label === 'tree.mention')).toBe(false)

      // Task page side panel -> FileTree right-click also hides Mention in chat
      viewStateRef.current = {
        main: { kind: 'task', taskId: 'task-1' },
        layout: makeSplitLayout([draftPane], draftPane.id),
        projectPath: '/work/app',
      }
      flushSync(() => {
        root.render(
          createElement(FileTree, {
            projectPath: '/work/app',
            panel: taskPanel('task-1'),
            columnKey: 'task-test-tree',
            files,
            openPath: undefined,
            changes: new Map(),
            local: true,
            edit: null,
            onEdit: () => undefined,
            collapsed: 0,
          }),
        )
      })
      rightClickPath('src/index.ts')
      expect(capturedMenu.items.some((item) => item.label === 'tree.mention')).toBe(false)
    } finally {
      flushSync(() => root.unmount())
      cleanup()
    }
  })

  it('offers Mention in chat on MultiRootFileTree right-click in a draft session with external root labels', async () => {
    const { saveColumn } = await import('./column')
    const { MultiRootFileTree } = await import('./multi-root-tree')

    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: makeSplitLayout([draftPane], draftPane.id),
      projectPath: '/work/app',
    }
    filesByProjectRef.current = {
      '/work/app': makeProjectFiles(['src/app.ts'], ['src']),
      '/work/cloud': makeProjectFiles(['workers/relay.ts'], ['workers']),
    }
    const roots: WorkspaceRoot[] = [
      { path: '/work/app', name: 'app', label: 'app', hint: null, isPrimary: true },
      { path: '/work/cloud', name: 'cloud', label: 'cloud', hint: null, isPrimary: false },
    ]
    saveColumn('draft-multi-root-tree', {
      expanded: new Set(['/work/cloud\0', '/work/cloud\0workers']),
    })
    const draftEditor = createFakeEditor('pane-draft', '')
    const { container, cleanup } = installFakeDom({ 'pane-draft': draftEditor })
    const root = createRoot(container as unknown as Element)

    try {
      flushSync(() => {
        root.render(
          createElement(MultiRootFileTree, {
            projectPath: '/work/app',
            roots,
            panel: newSessionPanel('/work/app'),
            columnKey: 'draft-multi-root-tree',
            openPath: undefined,
            changes: new Map(),
            local: true,
            collapsed: 0,
          }),
        )
      })

      const target = { closest: () => ({ dataset: { multiKey: '/work/cloud\0workers/relay.ts' } }) }
      flushSync(() => {
        capturedMenu.onContextMenu?.({ target } as unknown as ReactMouseEvent)
      })
      const mentionItem = capturedMenu.items.find((item) => item.label === 'tree.mention')
      expect(mentionItem).toBeDefined()
      flushSync(() => {
        mentionItem?.onClick?.()
        capturedMenu.onOpenChangeComplete?.(false)
      })
      expect(draftEditor.text()).toBe('@cloud/workers/relay.ts ')
      expect(attachMentionMock).toHaveBeenLastCalledWith(
        newSessionDraftId({ projectPath: '/work/app' }),
        '/work/cloud',
        'workers/relay.ts',
        false,
        'cloud/workers/relay.ts',
      )

      const folderTarget = { closest: () => ({ dataset: { multiKey: '/work/cloud\0workers' } }) }
      flushSync(() => {
        capturedMenu.onContextMenu?.({ target: folderTarget } as unknown as ReactMouseEvent)
      })
      const folderMention = capturedMenu.items.find((item) => item.label === 'tree.mention')
      expect(folderMention).toBeDefined()
      flushSync(() => {
        folderMention?.onClick?.()
        capturedMenu.onOpenChangeComplete?.(false)
      })
      expect(draftEditor.text()).toBe('@cloud/workers/relay.ts @cloud/workers/ ')
      expect(attachMentionMock).toHaveBeenLastCalledWith(
        newSessionDraftId({ projectPath: '/work/app' }),
        '/work/cloud',
        'workers',
        true,
        'cloud/workers',
      )
    } finally {
      flushSync(() => root.unmount())
      cleanup()
    }
  })

  it('shows the mention item in FileTabBar context menu on a draft session and hides it when archived', async () => {
    const { FileTabBar } = await import('./file-tabbar')

    // Draft session: mention item must appear.
    const draftPane = makePane('pane-draft', {
      kind: 'new',
      agentId: 'claude-code',
      projectPath: '/work/app',
      noProject: false,
    })
    viewStateRef.current = {
      main: { kind: 'new', agentId: 'claude-code', noProject: false },
      layout: makeSplitLayout([draftPane], draftPane.id),
      projectPath: '/work/app',
    }
    const draftHtml = renderToStaticMarkup(
      createElement(FileTabBar, {
        panel: newSessionPanel('/work/app'),
        projectPath: '/work/app',
        tabs: [{ kind: 'file', id: 'src/index.ts', preview: false }],
        activePath: 'src/index.ts',
        railOpen: true,
        onToggleRail: () => undefined,
      }),
    )
    expect(draftHtml).toContain('files:tree.mention')

    // Archived session: mention item must stay hidden while copy relative path stays available.
    const archivedPane = makePane('pane-arch', {
      kind: 'session',
      sessionId: 'sess-arch',
      projectPath: '/work/app',
    })
    viewStateRef.current = {
      main: { kind: 'session', sessionId: 'sess-arch' },
      layout: makeSplitLayout([archivedPane], archivedPane.id),
      projectPath: '/work/app',
    }
    sessionsStateRef.current = {
      byId: { 'sess-arch': makeSession('sess-arch', '/work/app', { archivedAt: Date.now() }) },
    }
    threadsStateRef.current = {
      replicas: { 'sess-arch': { state: { session: { status: 'ready' } } } },
    }
    const archivedHtml = renderToStaticMarkup(
      createElement(FileTabBar, {
        panel: 'sess-arch',
        projectPath: '/work/app',
        tabs: [{ kind: 'file', id: 'src/index.ts', preview: false }],
        activePath: 'src/index.ts',
        railOpen: true,
        onToggleRail: () => undefined,
      }),
    )
    expect(archivedHtml).not.toContain('files:tree.mention')
    expect(archivedHtml).toContain('files:tree.copyRelativePath')
  })

  it('quotes multi-line CRLF passages into the composer without throwing selection out of bounds (#3887)', () => {
    const pane = makePane('pane-quote', {
      kind: 'session',
      sessionId: 'sess-quote',
      projectPath: '/work/app',
    })
    viewStateRef.current = {
      main: { kind: 'session', sessionId: 'sess-quote' },
      layout: makeSplitLayout([pane], pane.id),
      projectPath: '/work/app',
    }
    const editor = createFakeEditor('pane-quote', 'Existing note')
    const { cleanup } = installFakeDom({ 'pane-quote': editor })
    try {
      const miss = mentionModule.quoteInComposer(
        { draft: 'sess-quote', paneId: 'pane-quote' },
        '`src/app.ts#L1-2`\r\n```ts\r\nconst a = 1\r\nconst b = 2\r\n```',
      )
      expect(miss).toBeNull()
      expect(editor.text()).toBe(
        'Existing note\n\n`src/app.ts#L1-2`\n```ts\nconst a = 1\nconst b = 2\n```\n\n',
      )
      expect(editor.view.state.selection.main.anchor).toBe(editor.view.state.doc.length)
      expect(editor.focused).toBe(true)
    } finally {
      cleanup()
    }
  })
})
