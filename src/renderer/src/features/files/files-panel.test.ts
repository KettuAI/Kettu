import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@shared/agent-host'
import enCommon from '@shared/locales/en/common.json'
import enFiles from '@shared/locales/en/files.json'
import zhCommon from '@shared/locales/zh-CN/common.json'
import zhFiles from '@shared/locales/zh-CN/files.json'
import type { OpenFile } from '@renderer/stores/files'

type LocaleId = 'en' | 'zh-CN'
type PlatformId = 'darwin' | 'linux' | 'win32'

const DICTIONARIES = {
  en: { files: enFiles, common: enCommon },
  'zh-CN': { files: zhFiles, common: zhCommon },
} as const

const { localeRef, workspaceWidthRef, filesStateRef, railCallbacks } = vi.hoisted(() => ({
  localeRef: { current: 'en' as LocaleId },
  workspaceWidthRef: { current: 800 },
  railCallbacks: {
    onToggleRail: null as (() => void) | null,
    onSelectTab: null as (() => void) | null,
    onOpenFile: null as (() => void) | null,
  },
  filesStateRef: {
    byProject: {
      '/workspace': {
        paths: ['README.md', 'preview.png', 'src/index.ts'],
        folders: ['src'],
        ignored: [],
        ignoredFolders: [],
        error: null,
      },
    } as Record<
      string,
      {
        paths: string[]
        folders: string[]
        ignored: string[]
        ignoredFolders: string[]
        error: string | null
      }
    >,
    open: {} as Record<string, OpenFile[]>,
    hideIgnored: true,
  },
}))

function lookup(dict: Record<string, unknown>, path: string): string | undefined {
  let cur: unknown = dict
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !(part in cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' ? cur : undefined
}

function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : `{{${key}}}`,
  )
}

function translate(key: string, vars?: Record<string, unknown>): string {
  const [ns, rest] = key.includes(':') ? key.split(':', 2) : ['files', key]
  const bundle = DICTIONARIES[localeRef.current][ns === 'common' ? 'common' : 'files'] as Record<
    string,
    unknown
  >
  const raw = lookup(bundle, rest!) ?? key
  return interpolate(raw, vars)
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: translate }),
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => localeRef.current,
  i18n: { t: translate },
}))

vi.mock('@dnd-kit/react', () => ({
  DragDropProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DragOverlay: () => null,
  PointerSensor: { defaults: { activationConstraints: [] }, configure: () => ({}) },
  useDraggable: () => ({ ref: () => {} }),
}))

vi.mock('react-resizable-panels', () => ({
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: () => {} }),
}))

vi.mock('@renderer/components/ui/resizable', () => ({
  ResizablePanelGroup: ({ className, children }: { className?: string; children?: ReactNode }) =>
    createElement('div', { 'data-resizable-group': '', className }, children),
  ResizablePanel: ({
    id,
    className,
    children,
  }: {
    id?: string
    className?: string
    children?: ReactNode
  }) => createElement('div', { 'data-resizable-panel': id ?? '', className }, children),
  ResizableHandle: () => createElement('div', { 'data-resizable-handle': '' }),
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: () => null,
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuCheckboxItem: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
  DropdownMenuSeparator: () => null,
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
}))

vi.mock('@renderer/components/ui/skeleton', () => ({
  Skeleton: () => createElement('div', null),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneBody: ({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('div', props, children),
  PaneContext: ({ tools, children }: { tools?: ReactNode; children?: ReactNode }) =>
    createElement('div', { 'data-pane-context': '' }, children, tools),
  PaneEmpty: ({
    title,
    text,
    children,
  }: {
    title?: ReactNode
    text?: ReactNode
    children?: ReactNode
  }) =>
    createElement(
      'div',
      { 'data-pane-empty': '' },
      createElement('b', null, title),
      createElement('p', { 'data-empty-description': '' }, text),
      children,
    ),
  PaneIcon: () => createElement('span', { 'data-pane-icon': '' }),
  PaneSpinner: () => createElement('span', null),
  PanelButton: ({
    label,
    onClick,
    children,
  }: {
    label: string
    onClick: () => void
    children?: ReactNode
  }) => createElement('button', { type: 'button', 'aria-label': label, onClick }, children),
}))

vi.mock('@renderer/stores/files', () => ({
  openDiff: vi.fn(),
  openFile: vi.fn(),
  setHideIgnored: vi.fn(),
  showOpenFile: vi.fn(),
  watchFiles: vi.fn(() => () => {}),
  useFilesStore: (selector: (s: typeof filesStateRef) => unknown) => selector(filesStateRef),
}))

vi.mock('@renderer/stores/git', () => ({
  useGitStore: (selector: (s: { status: Record<string, { repo: boolean }> }) => unknown) =>
    selector({ status: {} }),
}))

vi.mock('@renderer/stores/threads', () => ({
  useThreadsStore: (selector: (s: { replicas: Record<string, undefined> }) => unknown) =>
    selector({ replicas: {} }),
}))

vi.mock('@renderer/stores/file-reviews', () => ({
  useFileReviews: () => [],
}))

vi.mock('./changes', () => ({
  useFileChanges: () => ({ byPath: new Map(), list: [] }),
}))

vi.mock('./file-hover-popover', () => ({
  AnchoredFileHoverPopover: () => null,
}))

vi.mock('./file-preview', () => ({
  FilePreview: ({ file }: { file: OpenFile }) =>
    file.content?.kind === 'media'
      ? createElement('div', { 'data-mock-image-preview': file.path }, 'Image preview')
      : createElement('div', { 'data-mock-markdown-preview': file.path }, 'Rendered Markdown'),
  Lines: () => createElement('div', { 'data-mock-loading-lines': '' }),
}))

vi.mock('./file-review-dock', () => ({
  FileReviewDock: () => null,
}))

vi.mock('./file-tabbar', () => ({
  FileTabBar: ({
    railOpen,
    onToggleRail,
    onSelectTab,
  }: {
    railOpen: boolean
    onToggleRail: () => void
    onSelectTab?: () => void
  }) => {
    railCallbacks.onToggleRail = onToggleRail
    railCallbacks.onSelectTab = onSelectTab ?? null
    return createElement(
      'div',
      { 'data-mock-tabbar': '', 'data-rail-open': String(railOpen) },
      createElement('button', { type: 'button', onClick: onToggleRail }, 'Toggle rail'),
    )
  },
}))

vi.mock('./file-tree', () => ({
  FileTree: ({ onOpenFile }: { onOpenFile?: () => void }) => {
    railCallbacks.onOpenFile = onOpenFile ?? null
    return createElement('div', { 'data-mock-file-tree': '' })
  },
}))

vi.mock('./multi-root-tree', () => ({
  MultiRootFileTree: () => createElement('div', { 'data-mock-multi-root-tree': '' }),
}))

vi.mock('./upload-prompt', () => ({
  ReplacePrompt: () => null,
}))

vi.mock('./upload', () => ({
  uploadInto: vi.fn(async () => {}),
  useUploadDrop: () => ({ over: null, handlers: {} }),
}))

// Minimal DOM harness matching Kettu's node-environment UI tests.
class FakeStyle {
  private readonly props = new Map<string, string>()
  setProperty(name: string, value: string): void {
    this.props.set(name, value)
  }
  removeProperty(name: string): void {
    this.props.delete(name)
  }
}

class FakeNodeBase {
  static ELEMENT_NODE = 1
  static TEXT_NODE = 3
  static COMMENT_NODE = 8
  static DOCUMENT_NODE = 9
}

class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

interface FakeKeyboardEvent {
  type: 'keydown'
  key: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing: boolean
  repeat: boolean
  target: EventTarget | null
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

function matchesSingleSelector(node: FakeDomNode, selector: string): boolean {
  const trimmed = selector.trim()
  if (trimmed === '.ui-prc__card') {
    return node.className.split(/\s+/).includes('ui-prc__card')
  }
  const attrEq = /^\[([^=\]]+)=(?:"([^"]*)"|([^\]]+))\]$/.exec(trimmed)
  if (attrEq) {
    const attr = attrEq[1]!
    const value = attrEq[2] ?? attrEq[3] ?? ''
    return node.getAttribute(attr) === value
  }
  const attrOnly = /^\[([^=\]]+)\]$/.exec(trimmed)
  if (attrOnly) {
    return node.hasAttribute(attrOnly[1]!)
  }
  return false
}

function matchesSelector(node: FakeDomNode, selector: string): boolean {
  return selector.split(',').some((part) => matchesSingleSelector(node, part))
}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeDomNode[] = []
  parentNode: FakeDomNode | null = null
  ownerDocument: FakeDocument | null
  style = new FakeStyle()
  attributes = new Map<string, string>()
  visible = true
  value = ''
  focusCalls = 0
  selectCalls = 0

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: FakeDocument | null,
    nodeValue?: string,
  ) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
    if (nodeType === FakeNodeBase.ELEMENT_NODE) {
      this.tagName = nodeName.toUpperCase()
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'
    }
    if (nodeValue !== undefined) this.nodeValue = nodeValue
  }

  get clientWidth(): number {
    return workspaceWidthRef.current
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes.at(-1) ?? null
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
  set textContent(text: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (text) {
      this.appendChild(new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this.ownerDocument, text))
    }
  }
  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(value: string) {
    this.attributes.set('class', value)
  }
  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode {
    if (!ref) return this.appendChild(child)
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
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
  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }
  focus(): void {
    this.focusCalls += 1
    if (this.ownerDocument) this.ownerDocument.activeElement = this
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body
    }
  }
  select(): void {
    this.selectCalls += 1
  }
  matches(selector: string): boolean {
    return matchesSelector(this, selector)
  }
  closest(selector: string): FakeDomNode | null {
    if (this.nodeType === FakeNodeBase.ELEMENT_NODE && matchesSelector(this, selector)) return this
    return this.parentNode?.closest(selector) ?? null
  }
  checkVisibility(): boolean {
    return this.visible
  }
  collect(selector: string, out: FakeDomNode[]): void {
    if (this.nodeType === FakeNodeBase.ELEMENT_NODE && matchesSelector(this, selector)) {
      out.push(this)
    }
    for (const child of this.childNodes) child.collect(selector, out)
  }
  find(predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
    if (predicate(this)) return this
    for (const child of this.childNodes) {
      const hit = child.find(predicate)
      if (hit) return hit
    }
    return null
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: unknown
  activeElement: FakeDomNode | null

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
  createTextNode(text: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this, text)
  }
  createComment(text: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.COMMENT_NODE, '#comment', this, text)
  }
  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): FakeDomNode[] {
    const out: FakeDomNode[] = []
    this.documentElement.collect(selector, out)
    return out
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key)
    },
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

function makeKeyEvent(overrides: Partial<FakeKeyboardEvent> & { key: string }): FakeKeyboardEvent {
  const event: FakeKeyboardEvent = {
    type: 'keydown',
    key: overrides.key,
    code: overrides.code ?? `Key${overrides.key.toUpperCase()}`,
    metaKey: overrides.metaKey ?? false,
    ctrlKey: overrides.ctrlKey ?? false,
    shiftKey: overrides.shiftKey ?? false,
    altKey: overrides.altKey ?? false,
    isComposing: overrides.isComposing ?? false,
    repeat: overrides.repeat ?? false,
    target: overrides.target ?? null,
    defaultPrevented: overrides.defaultPrevented ?? false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
  }
  return event
}

function makeOpenFile(path: string, content: OpenFile['content']): OpenFile {
  return {
    path,
    line: null,
    jump: 0,
    content,
    error: null,
    missing: false,
    dirty: false,
    changedOnDisk: false,
    diskVersion: null,
    kept: null,
    saving: false,
    saveError: null,
    resets: 0,
  }
}

interface MountedWorkspace {
  doc: FakeDocument
  container: FakeDomNode
  dispatchKey(event: FakeKeyboardEvent): Promise<FakeKeyboardEvent>
  resizeTo(width: number): Promise<void>
  toggleRail(): Promise<void>
  selectTab(): Promise<void>
  openFileFromTree(file: OpenFile): Promise<void>
  remount(width?: number): Promise<void>
  useViewStore: typeof import('@renderer/stores/view').useViewStore
  emitAppEvent: typeof import('@renderer/app/events').emitAppEvent
  cleanup(): Promise<void>
}

async function mountFilesWorkspace(options: {
  platform: PlatformId
  locale?: LocaleId
  width?: number
  railOpen?: boolean
  openFile?: OpenFile
  sidePaneKind?: 'files' | 'file'
}): Promise<MountedWorkspace> {
  vi.resetModules()
  localeRef.current = options.locale ?? 'en'
  workspaceWidthRef.current = options.width ?? 800
  railCallbacks.onToggleRail = null
  railCallbacks.onSelectTab = null
  railCallbacks.onOpenFile = null
  filesStateRef.open = options.openFile ? { '/workspace': [options.openFile] } : {}

  const doc = new FakeDocument()
  const captureListeners = new Map<string, Set<(event: FakeKeyboardEvent) => void>>()
  const bubbleListeners = new Map<string, Set<(event: FakeKeyboardEvent) => void>>()
  const resizeCallbacks = new Set<() => void>()
  const storage = makeStorage()

  class FakeIFrame extends FakeElementBase {}
  class FakeResizeObserver {
    private readonly cb: () => void
    constructor(cb: () => void) {
      this.cb = cb
    }
    observe(): void {
      resizeCallbacks.add(this.cb)
    }
    disconnect(): void {
      resizeCallbacks.delete(this.cb)
    }
  }

  const fakeWindow = {
    document: doc,
    HTMLIFrameElement: FakeIFrame,
    localStorage: storage,
    innerWidth: 1440,
    innerHeight: 900,
    kettu: {
      platform: options.platform,
      client: 'desktop' as const,
      hostPlatform: () => options.platform,
      app: {
        onShortcut: () => () => {},
      },
      shell: {
        showItem: async () => {},
      },
    },
    addEventListener(
      type: string,
      fn: (event: FakeKeyboardEvent) => void,
      capture?: boolean | { capture?: boolean },
    ) {
      const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = useCapture ? captureListeners : bubbleListeners
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(
      type: string,
      fn: (event: FakeKeyboardEvent) => void,
      capture?: boolean | { capture?: boolean },
    ) {
      const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
      const map = useCapture ? captureListeners : bubbleListeners
      map.get(type)?.delete(fn)
    },
    getSelection: () => null,
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    getComputedStyle: () => ({
      getPropertyValue: () => '28px',
    }),
    requestAnimationFrame: (cb: () => void) => {
      cb()
      return 1
    },
    cancelAnimationFrame() {},
  }
  doc.defaultView = fakeWindow

  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    window: fakeWindow,
    localStorage: storage,
    ResizeObserver: FakeResizeObserver,
    getComputedStyle: fakeWindow.getComputedStyle,
    Node: FakeNodeBase,
    Element: FakeElementBase,
    HTMLElement: FakeElementBase,
    HTMLIFrameElement: FakeIFrame,
    Document: FakeDocumentBase,
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
  })

  const { createLayout } = await import('@renderer/features/split/layout')
  const { useViewStore } = await import('@renderer/stores/view')
  const { useProjectsStore } = await import('@renderer/stores/projects')
  const { useTasksStore } = await import('@renderer/stores/tasks')
  const { emitAppEvent } = await import('@renderer/app/events')
  const { useKeyboardShortcuts } = await import('@renderer/app/shortcuts')
  const { saveColumn } = await import('./column')
  const { default: FilesPanel } = await import('./files-panel')

  const panel = 'sess-1'
  const projectPath = '/workspace'
  if (options.railOpen !== undefined) {
    saveColumn(`${panel}\0${projectPath}`, { railOpen: options.railOpen })
  }

  const project: Project = {
    path: projectPath,
    name: 'workspace',
    missing: false,
    lastOpenedAt: 0,
  }
  useProjectsStore.setState({ projects: [project] })
  useTasksStore.setState({ summaries: {} })
  useViewStore.setState({
    projectPath,
    main: { kind: 'session', sessionId: panel },
    layout: createLayout({ kind: 'session', sessionId: panel, projectPath }),
    settings: { open: false, section: null, item: null, row: null },
    searchOpen: false,
    shortcutsOpen: false,
    sidePane: { [panel]: options.sidePaneKind ?? 'files' },
    sideDocs: options.openFile
      ? { [panel]: [{ kind: 'file', id: options.openFile.path, preview: false }] }
      : {},
    sideFile: options.openFile ? { [panel]: `file:${options.openFile.path}` } : {},
  })

  function Harness() {
    useKeyboardShortcuts()
    return createElement(FilesPanel, { projectPath, panel })
  }

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  let currentRoot: Root = createRoot(container as unknown as Element)
  await act(async () => {
    currentRoot.render(createElement(Harness))
  })

  const dispatchKey = async (event: FakeKeyboardEvent): Promise<FakeKeyboardEvent> => {
    if (event.target === null) event.target = doc.activeElement as unknown as EventTarget
    await act(async () => {
      for (const fn of [...(captureListeners.get('keydown') ?? [])]) {
        fn(event)
        if (event.propagationStopped) return
      }
      for (const fn of [...(bubbleListeners.get('keydown') ?? [])]) {
        fn(event)
        if (event.propagationStopped) return
      }
    })
    return event
  }

  const resizeTo = async (width: number): Promise<void> => {
    workspaceWidthRef.current = width
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb()
    })
  }

  const toggleRail = async (): Promise<void> => {
    await act(async () => {
      railCallbacks.onToggleRail?.()
    })
  }

  const selectTab = async (): Promise<void> => {
    await act(async () => {
      railCallbacks.onSelectTab?.()
    })
  }

  const openFileFromTree = async (file: OpenFile): Promise<void> => {
    filesStateRef.open = { '/workspace': [file] }
    await act(async () => {
      useViewStore.setState({
        sideDocs: { [panel]: [{ kind: 'file', id: file.path, preview: false }] },
        sideFile: { [panel]: `file:${file.path}` },
      })
      railCallbacks.onOpenFile?.()
    })
  }

  const remount = async (width?: number): Promise<void> => {
    if (width !== undefined) workspaceWidthRef.current = width
    await act(async () => {
      currentRoot.unmount()
    })
    currentRoot = createRoot(container as unknown as Element)
    await act(async () => {
      currentRoot.render(createElement(Harness))
    })
  }

  return {
    doc,
    container,
    dispatchKey,
    resizeTo,
    toggleRail,
    selectTab,
    openFileFromTree,
    remount,
    useViewStore,
    emitAppEvent,
    cleanup: async () => {
      await act(async () => {
        currentRoot.unmount()
      })
    },
  }
}

describe('FilesPanel empty-state shortcut copy and Mod+P search activation', () => {
  let mounted: MountedWorkspace | null = null

  afterEach(async () => {
    if (mounted) {
      await mounted.cleanup()
      mounted = null
    }
  })

  it.each([
    ['linux', 'zh-CN', 'Ctrl+P', '⌘P'],
    ['linux', 'en', 'Ctrl+P', '⌘P'],
    ['win32', 'zh-CN', 'Ctrl+P', '⌘P'],
    ['win32', 'en', 'Ctrl+P', '⌘P'],
    ['darwin', 'zh-CN', '⌘P', 'Ctrl+P'],
    ['darwin', 'en', '⌘P', 'Ctrl+P'],
  ] as const)(
    'formats workspace.emptyDescription for %s (%s) as %s without %s',
    async (platform, locale, expectedShortcut, forbiddenShortcut) => {
      mounted = await mountFilesWorkspace({ platform, locale, railOpen: false })

      const description = mounted.container.find((node) =>
        node.hasAttribute('data-empty-description'),
      )
      expect(description).not.toBeNull()
      const template =
        locale === 'zh-CN' ? zhFiles.workspace.emptyDescription : enFiles.workspace.emptyDescription
      expect(description!.textContent).toBe(template.replace('{{shortcut}}', expectedShortcut))
      expect(description!.textContent).toContain(expectedShortcut)
      expect(description!.textContent).not.toContain(forbiddenShortcut)
    },
  )

  it('expands a collapsed wide rail and focuses search on Ctrl+P in empty state with no focus or SurfaceTabs focus on Linux', async () => {
    mounted = await mountFilesWorkspace({ platform: 'linux', width: 800, railOpen: false })

    // Initially the rail is collapsed and focus sits on a SurfaceTabs button outside FilesPanel.
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()
    const filesSurfaceTab = mounted.doc.createElement('button')
    filesSurfaceTab.setAttribute('data-surface-tab', 'files')
    mounted.doc.body.appendChild(filesSurfaceTab)
    mounted.doc.activeElement = filesSurfaceTab

    // Super+P (Meta+P) must be ignored on Linux.
    const metaEvent = await mounted.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true }))
    expect(metaEvent.defaultPrevented).toBe(false)
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()

    // Ctrl+P opens the right rail and moves focus directly to the search input.
    const ctrlEvent = await mounted.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(ctrlEvent.defaultPrevented).toBe(true)

    const searchInput = mounted.container.find((node) => node.tagName === 'INPUT')
    expect(searchInput).not.toBeNull()
    expect(searchInput!.focusCalls).toBe(1)
    expect(mounted.doc.activeElement).toBe(searchInput)

    // Clicking blank space drops focus back to document.body; pressing Ctrl+P again re-focuses search.
    mounted.doc.activeElement = mounted.doc.body
    const secondCtrlP = await mounted.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(secondCtrlP.defaultPrevented).toBe(true)
    expect(searchInput!.focusCalls).toBe(2)
    expect(mounted.doc.activeElement).toBe(searchInput)
  })

  it('opens the narrow drawer and focuses search on Mod+P from rendered Markdown and image previews', async () => {
    // 1. Rendered Markdown preview (non-editable) in a narrow workspace where the drawer starts closed.
    const markdownFile = makeOpenFile('README.md', {
      kind: 'text',
      path: 'README.md',
      size: 64,
      text: '# Hello\n\nPreview body',
      version: 'v1',
      editable: true,
    })
    mounted = await mountFilesWorkspace({
      platform: 'linux',
      width: 420,
      openFile: markdownFile,
      sidePaneKind: 'file',
    })

    const markdownPreview = mounted.container.find((node) =>
      node.hasAttribute('data-mock-markdown-preview'),
    )
    expect(markdownPreview).not.toBeNull()
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()

    // Clicking non-focusable Markdown preview leaves focus on document.body.
    mounted.doc.activeElement = mounted.doc.body
    const mdEvent = await mounted.dispatchKey(
      makeKeyEvent({ key: 'p', ctrlKey: true, target: markdownPreview as unknown as EventTarget }),
    )
    expect(mdEvent.defaultPrevented).toBe(true)
    const mdSearchInput = mounted.container.find((node) => node.tagName === 'INPUT')
    expect(mdSearchInput).not.toBeNull()
    expect(mounted.doc.activeElement).toBe(mdSearchInput)

    await mounted.cleanup()

    // 2. Image preview on macOS with Cmd+P when the drawer starts closed.
    const imageFile = makeOpenFile('preview.png', {
      kind: 'media',
      path: 'preview.png',
      grant: {
        url: 'kettu-media://aaaaaaaaaaaaaaaaaaaaaaaaaa/preview.png',
        kind: 'image',
        mimeType: 'image/png',
        size: 1024,
      },
    })
    mounted = await mountFilesWorkspace({
      platform: 'darwin',
      width: 420,
      openFile: imageFile,
      sidePaneKind: 'files',
    })

    const imagePreview = mounted.container.find((node) =>
      node.hasAttribute('data-mock-image-preview'),
    )
    expect(imagePreview).not.toBeNull()
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()

    mounted.doc.activeElement = mounted.doc.body
    const imgEvent = await mounted.dispatchKey(
      makeKeyEvent({ key: 'p', metaKey: true, target: imagePreview as unknown as EventTarget }),
    )
    expect(imgEvent.defaultPrevented).toBe(true)
    const imgSearchInput = mounted.container.find((node) => node.tagName === 'INPUT')
    expect(imgSearchInput).not.toBeNull()
    expect(mounted.doc.activeElement).toBe(imgSearchInput)
  })

  it('ignores focus-files-search events for other panels and respects conflicting shortcut contexts', async () => {
    mounted = await mountFilesWorkspace({ platform: 'linux', width: 800, railOpen: false })
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()

    // Event targeted at another panel must not expand this panel's rail.
    await act(async () => {
      mounted!.emitAppEvent({ kind: 'focus-files-search', panel: 'sess-other' })
    })
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()

    // Conflicting modal dialog must block Mod+P.
    const dialog = mounted.doc.createElement('div')
    dialog.setAttribute('role', 'dialog')
    mounted.doc.body.appendChild(dialog)
    const blocked = await mounted.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(blocked.defaultPrevented).toBe(false)
    expect(mounted.container.find((node) => node.tagName === 'INPUT')).toBeNull()
  })
})

function classTokens(node: FakeDomNode | null | undefined): string[] {
  return (node?.className ?? '').split(/\s+/).filter(Boolean)
}

function cssRuleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  expect(match, `Expected CSS rule for "${selector}"`).not.toBeNull()
  return match![1]!
}

describe('FilesPanel narrow layout min-w-0 and overflow constraints', () => {
  let mounted: MountedWorkspace | null = null

  afterEach(async () => {
    if (mounted) {
      await mounted.cleanup()
      mounted = null
    }
  })

  it.each([360, 420, 599])(
    'applies min-w-0 to the narrow workspace wrapper at width %ipx',
    async (width) => {
      const longMarkdown = makeOpenFile('docs/very-long-example-document-filename-preview.md', {
        kind: 'text',
        path: 'docs/very-long-example-document-filename-preview.md',
        size: 128,
        text: '# Narrow layout test\n\nBody copy should wrap inside the visible pane.',
        version: 'v1',
        editable: true,
      })
      mounted = await mountFilesWorkspace({
        platform: 'linux',
        width,
        openFile: longMarkdown,
      })

      expect(mounted.container.find((node) => node.hasAttribute('data-resizable-group'))).toBeNull()

      const workspace = mounted.container.find((node) => classTokens(node).includes('kp-files-ws'))
      expect(workspace).not.toBeNull()

      const tabBar = workspace!.find((node) => node.hasAttribute('data-mock-tabbar'))
      expect(tabBar).not.toBeNull()
      expect(tabBar!.parentNode).toBe(workspace)

      const stage = workspace!.find((node) => classTokens(node).includes('kp-files-ws__stage'))
      expect(stage).not.toBeNull()
      expect(stage!.find((node) => node.hasAttribute('data-mock-tabbar'))).toBeNull()

      // FileTabBar sits full-width at the top of .kp-files-ws; stage and drawer share .kp-files-ws__body below it.
      const body = stage!.parentNode
      expect(body).not.toBeNull()
      expect(body!.parentNode).toBe(workspace)
      expect(classTokens(body)).toContain('kp-files-ws__body')
      expect(workspace!.childNodes.indexOf(tabBar!)).toBeLessThan(
        workspace!.childNodes.indexOf(body!),
      )

      // Opening the narrow drawer mounts it inside .kp-files-ws__body so it never covers FileTabBar.
      const ctrlP = await mounted.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
      expect(ctrlP.defaultPrevented).toBe(true)

      const drawer = workspace!.find((node) => classTokens(node).includes('kp-rail--drawer'))
      expect(drawer).not.toBeNull()
      expect(drawer!.parentNode).toBe(body)

      const treeNode = drawer!.find((node) => node.hasAttribute('data-mock-file-tree'))
      expect(treeNode).not.toBeNull()
      expect(classTokens(treeNode!.parentNode)).toEqual(
        expect.arrayContaining(['flex', 'min-h-0', 'min-w-0', 'flex-1', 'flex-col']),
      )

      // Selecting a file tab in the full-width top bar dismisses the narrow drawer.
      await mounted.selectTab()
      expect(workspace!.find((node) => classTokens(node).includes('kp-rail--drawer'))).toBeNull()
    },
  )

  it('applies min-w-0 to wide ResizablePanelGroup and its stage/rail panels', async () => {
    mounted = await mountFilesWorkspace({
      platform: 'darwin',
      width: 800,
      railOpen: true,
    })

    const workspace = mounted.container.find((node) => classTokens(node).includes('kp-files-ws'))
    const tabBar = workspace!.find((node) => node.hasAttribute('data-mock-tabbar'))
    const body = workspace!.find((node) => classTokens(node).includes('kp-files-ws__body'))
    expect(tabBar!.parentNode).toBe(workspace)
    expect(body!.parentNode).toBe(workspace)

    const group = mounted.container.find((node) => node.hasAttribute('data-resizable-group'))
    expect(group).not.toBeNull()
    expect(group!.parentNode).toBe(body)
    expect(classTokens(group)).toEqual(
      expect.arrayContaining(['h-full', 'min-h-0', 'min-w-0', 'flex-1']),
    )

    const stagePanel = mounted.container.find(
      (node) => node.getAttribute('data-resizable-panel') === 'files-stage',
    )
    const railPanel = mounted.container.find(
      (node) => node.getAttribute('data-resizable-panel') === 'files-rail',
    )
    expect(stagePanel!.find((node) => node.hasAttribute('data-mock-tabbar'))).toBeNull()
    expect(classTokens(stagePanel)).toContain('min-w-0')
    expect(classTokens(railPanel)).toContain('min-w-0')

    // Selecting a tab in wide mode must not collapse the docked rail, and FileTabBar stays full-width
    // at the top of .kp-files-ws whether the rail is expanded or collapsed.
    await mounted.selectTab()
    expect(
      mounted.container.find((node) => node.getAttribute('data-resizable-panel') === 'files-rail'),
    ).not.toBeNull()
    await mounted.toggleRail()
    expect(
      mounted.container.find((node) => node.getAttribute('data-resizable-panel') === 'files-rail'),
    ).toBeNull()
    expect(workspace!.find((node) => node.hasAttribute('data-mock-tabbar'))!.parentNode).toBe(
      workspace,
    )
  })

  it('keeps workspace overflow clipped and header/tab containers shrinkable in affect.css', () => {
    const cssPath = resolve(process.cwd(), 'src/renderer/src/styles/affect.css')
    const css = readFileSync(cssPath, 'utf8')

    // .kp-files-ws stacks FileTabBar above .kp-files-ws__body and uses overflow: clip so
    // scrollIntoView on file tabs cannot scroll the pane.
    const wsRule = cssRuleBody(css, '.kp-files-ws')
    expect(wsRule).toMatch(/\bflex-direction:\s*column\b/)
    expect(wsRule).toMatch(/\bmin-width:\s*0\b/)
    expect(wsRule).toMatch(/\boverflow:\s*clip\b/)
    expect(wsRule).not.toMatch(/\boverflow:\s*hidden\b/)

    const wsBodyRule = cssRuleBody(css, '.kp-files-ws__body')
    expect(wsBodyRule).toMatch(/\bposition:\s*relative\b/)
    expect(wsBodyRule).toMatch(/\bmin-width:\s*0\b/)
    expect(wsBodyRule).toMatch(/\boverflow:\s*clip\b/)

    // Every flex ancestor along the body, stage, tab bar, file header, and document body must shrink.
    for (const selector of [
      '.kp-files-ws__body',
      '.kp-files-ws__stage',
      '.kp-files-ws__doc',
      '.kp-ftabs',
      '.kp-ftabs__strip',
      '.kp-ctx',
      '.kp-ctx__main',
      '.kp-doc',
      '.kp-doc__path',
      '.kp-doc__path > span',
      '.kp-doc__body',
      '.kp-body',
    ]) {
      expect(cssRuleBody(css, selector)).toMatch(/\bmin-width:\s*0\b/)
    }

    // Tabs scroll horizontally inside the strip while right-aligned tool buttons never shrink away.
    expect(cssRuleBody(css, '.kp-ftabs__strip')).toMatch(/\boverflow-x:\s*auto\b/)
    expect(cssRuleBody(css, '.kp-ftabs__tools')).toMatch(/\bflex:\s*none\b/)
    expect(cssRuleBody(css, '.kp-ctx__tools')).toMatch(/\bflex:\s*none\b/)

    // Narrow drawer docks flush below FileTabBar inside .kp-files-ws__body, left/right .kp-ctx bars
    // align at 32px with matching hairline borders, and the pressed rail toggle uses theme tokens.
    const drawerRule = cssRuleBody(css, '.kp-rail--drawer')
    expect(drawerRule).toMatch(/\bposition:\s*absolute\b/)
    expect(drawerRule).toMatch(/\btop:\s*0\b/)

    const ctxRule = cssRuleBody(css, '.kp-ctx')
    expect(ctxRule).toMatch(/\bheight:\s*32px\b/)
    expect(ctxRule).toMatch(/\bborder-bottom:\s*var\(--hairline\)\s+solid\s+var\(--border-subtle\)/)

    const pressedToolRule = cssRuleBody(css, ".kp-ftabs__tools .kp-tool[aria-pressed='true']")
    expect(pressedToolRule).toMatch(/\bbackground:\s*var\(--bg-selected\)/)
    expect(pressedToolRule).toMatch(/\bcolor:\s*var\(--text-primary\)/)
  })
})

describe('FilesPanel right rail visibility across width transitions', () => {
  let mounted: MountedWorkspace | null = null

  const markdownFile = makeOpenFile('README.md', {
    kind: 'text',
    path: 'README.md',
    size: 64,
    text: '# Reading width test',
    version: 'v1',
    editable: true,
  })

  const railState = (workspace: MountedWorkspace) => ({
    tabBarRailOpen:
      workspace.container
        .find((node) => node.hasAttribute('data-mock-tabbar'))
        ?.getAttribute('data-rail-open') === 'true',
    dockedRail: workspace.container.find(
      (node) => node.getAttribute('data-resizable-panel') === 'files-rail',
    ),
    drawerRail: workspace.container.find((node) => classTokens(node).includes('kp-rail--drawer')),
  })

  afterEach(async () => {
    if (mounted) {
      await mounted.cleanup()
      mounted = null
    }
  })

  it('keeps the rail collapsed when widening or maximizing with an open file, and remembers explicit toggles', async () => {
    mounted = await mountFilesWorkspace({
      platform: 'darwin',
      width: 480,
      openFile: markdownFile,
    })
    expect(railState(mounted)).toMatchObject({
      tabBarRailOpen: false,
      dockedRail: null,
      drawerRail: null,
    })

    // Widening past 600px (drag resize or maximize) must not auto-open the rail.
    await mounted.resizeTo(720)
    expect(railState(mounted)).toMatchObject({
      tabBarRailOpen: false,
      dockedRail: null,
      drawerRail: null,
    })

    // Explicit toggle expands the docked rail and persists across remounts in wide mode.
    await mounted.toggleRail()
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()

    await mounted.remount(720)
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()

    // Ignoring 0px layout width (hidden pane) preserves the explicit wide preference.
    await mounted.resizeTo(0)
    await mounted.resizeTo(720)
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()
  })

  it('promotes an open narrow drawer into a docked wide rail and collapses it when narrowing back', async () => {
    mounted = await mountFilesWorkspace({
      platform: 'darwin',
      width: 480,
      openFile: markdownFile,
    })

    // Open narrow drawer explicitly, then widen past 600px -> transitions smoothly to docked rail.
    await mounted.toggleRail()
    expect(railState(mounted).drawerRail).not.toBeNull()

    await mounted.resizeTo(720)
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()
    expect(railState(mounted).drawerRail).toBeNull()

    // Narrowing back below 600px collapses the drawer so it does not cover the open file.
    await mounted.resizeTo(480)
    expect(railState(mounted)).toMatchObject({
      tabBarRailOpen: false,
      dockedRail: null,
      drawerRail: null,
    })

    // Widening again from the closed narrow drawer keeps reading width instead of re-opening.
    await mounted.resizeTo(720)
    expect(railState(mounted)).toMatchObject({
      tabBarRailOpen: false,
      dockedRail: null,
      drawerRail: null,
    })
  })

  it('keeps empty-state wide rail default while respecting manual narrow drawer close and wide tree opens', async () => {
    // 1. Empty workspace in narrow mode opens the rail when widened unless explicitly closed.
    mounted = await mountFilesWorkspace({ platform: 'darwin', width: 480 })
    expect(railState(mounted).tabBarRailOpen).toBe(false)

    await mounted.resizeTo(720)
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()

    // Opening a file directly from the docked wide rail keeps it open for continued browsing.
    await mounted.openFileFromTree(markdownFile)
    expect(railState(mounted).tabBarRailOpen).toBe(true)
    expect(railState(mounted).dockedRail).not.toBeNull()

    await mounted.cleanup()

    // 2. Manually closing the narrow drawer syncs preference so widening does not re-open it.
    mounted = await mountFilesWorkspace({ platform: 'darwin', width: 480 })
    await mounted.toggleRail()
    expect(railState(mounted).drawerRail).not.toBeNull()
    await mounted.toggleRail()
    expect(railState(mounted).drawerRail).toBeNull()

    await mounted.resizeTo(720)
    expect(railState(mounted)).toMatchObject({
      tabBarRailOpen: false,
      dockedRail: null,
      drawerRail: null,
    })
  })
})
