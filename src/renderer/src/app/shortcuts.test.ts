import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '@shared/agent-host'
import type { TaskSummary } from '@shared/workflow'
import type { SidePane } from '@renderer/stores/view'
import type { AppEvent } from './events'

// Minimal DOM harness for exercising useKeyboardShortcuts() in Vitest's node environment.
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
  attributes = new Map<string, string>()
  visible = true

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

interface MountedHarness {
  doc: FakeDocument
  events: AppEvent[]
  dispatchKey(event: FakeKeyboardEvent): FakeKeyboardEvent
  forwardShortcut(key: {
    key: string
    code: string
    shiftKey: boolean
    ctrlKey: boolean
    metaKey: boolean
    altKey: boolean
    browserSession?: string
  }): void
  useViewStore: typeof import('@renderer/stores/view').useViewStore
  useProjectsStore: typeof import('@renderer/stores/projects').useProjectsStore
  useTasksStore: typeof import('@renderer/stores/tasks').useTasksStore
  createLayout: typeof import('@renderer/features/split/layout').createLayout
  activeFilesPanel: typeof import('./shortcuts').activeFilesPanel
  isDevToolsShortcut: typeof import('./shortcuts').isDevToolsShortcut
  cleanup(): Promise<void>
}

async function mountShortcuts(platform: 'darwin' | 'linux' | 'win32'): Promise<MountedHarness> {
  vi.resetModules()

  const doc = new FakeDocument()
  const captureListeners = new Map<string, Set<(event: FakeKeyboardEvent) => void>>()
  const bubbleListeners = new Map<string, Set<(event: FakeKeyboardEvent) => void>>()
  const shortcutListeners = new Set<(key: Record<string, unknown>) => void>()
  const storage = makeStorage()

  class FakeIFrame extends FakeElementBase {}
  class FakeKeyboardEventClass {
    type: string
    key: string
    code: string
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    isComposing = false
    repeat = false
    defaultPrevented = false
    target: EventTarget | null = null
    constructor(type: string, init: Record<string, unknown> = {}) {
      this.type = type
      this.key = String(init.key ?? '')
      this.code = String(init.code ?? '')
      this.metaKey = Boolean(init.metaKey)
      this.ctrlKey = Boolean(init.ctrlKey)
      this.shiftKey = Boolean(init.shiftKey)
      this.altKey = Boolean(init.altKey)
    }
    preventDefault(): void {
      this.defaultPrevented = true
    }
    stopPropagation(): void {}
  }

  const fakeWindow = {
    document: doc,
    HTMLIFrameElement: FakeIFrame,
    localStorage: storage,
    innerWidth: 1440,
    innerHeight: 900,
    kettu: {
      platform,
      client: 'desktop' as const,
      hostPlatform: () => platform,
      app: {
        onShortcut: (listener: (key: Record<string, unknown>) => void) => {
          shortcutListeners.add(listener)
          return () => shortcutListeners.delete(listener)
        },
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
    Node: FakeNodeBase,
    Element: FakeElementBase,
    HTMLElement: FakeElementBase,
    HTMLIFrameElement: FakeIFrame,
    KeyboardEvent: FakeKeyboardEventClass,
    Document: FakeDocumentBase,
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
  })

  const { createLayout } = await import('@renderer/features/split/layout')
  const { useViewStore } = await import('@renderer/stores/view')
  const { useProjectsStore } = await import('@renderer/stores/projects')
  const { useTasksStore } = await import('@renderer/stores/tasks')
  const { onAppEvent } = await import('./events')
  const { activeFilesPanel, isDevToolsShortcut, useKeyboardShortcuts } = await import('./shortcuts')

  const project: Project = {
    path: '/workspace',
    name: 'workspace',
    missing: false,
    lastOpenedAt: 0,
  }
  useProjectsStore.setState({ projects: [project] })
  useTasksStore.setState({ summaries: {} })
  useViewStore.setState({
    projectPath: '/workspace',
    main: { kind: 'session', sessionId: 'sess-1' },
    layout: createLayout({ kind: 'session', sessionId: 'sess-1', projectPath: '/workspace' }),
    settings: { open: false, section: null, item: null, row: null },
    searchOpen: false,
    shortcutsOpen: false,
    sidePane: { 'sess-1': 'files' },
  })

  const events: AppEvent[] = []
  const offEvents = onAppEvent((event) => events.push(event))

  function Host() {
    useKeyboardShortcuts()
    return null
  }

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const root: Root = createRoot(container as unknown as Element)
  await act(async () => {
    root.render(createElement(Host))
  })

  const dispatchKey = (event: FakeKeyboardEvent): FakeKeyboardEvent => {
    if (event.target === null) event.target = doc.activeElement as unknown as EventTarget
    for (const fn of [...(captureListeners.get('keydown') ?? [])]) {
      fn(event)
      if (event.propagationStopped) return event
    }
    for (const fn of [...(bubbleListeners.get('keydown') ?? [])]) {
      fn(event)
      if (event.propagationStopped) return event
    }
    return event
  }

  return {
    doc,
    events,
    dispatchKey,
    forwardShortcut: (key) => {
      for (const listener of [...shortcutListeners]) listener(key)
    },
    useViewStore,
    useProjectsStore,
    useTasksStore,
    createLayout,
    activeFilesPanel,
    isDevToolsShortcut,
    cleanup: async () => {
      offEvents()
      await act(async () => {
        root.unmount()
      })
    },
  }
}

describe('useKeyboardShortcuts Mod+P routing for the Files workspace', () => {
  let harness: MountedHarness | null = null

  afterEach(async () => {
    if (harness) {
      await harness.cleanup()
      harness = null
    }
  })

  it('routes Ctrl+P (and ignores Meta+P) on Linux even with no focus inside the Files pane', async () => {
    harness = await mountShortcuts('linux')

    // Focus stays on document.body (e.g. right after clicking the Files tab or blank empty state).
    harness.doc.activeElement = harness.doc.body

    const superP = harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true }))
    expect(superP.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    const ctrlShiftP = harness.dispatchKey(
      makeKeyEvent({ key: 'P', ctrlKey: true, shiftKey: true }),
    )
    expect(ctrlShiftP.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    const ctrlAltP = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true, altKey: true }))
    expect(ctrlAltP.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    const ctrlP = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(ctrlP.defaultPrevented).toBe(true)
    expect(ctrlP.propagationStopped).toBe(true)
    expect(harness.events).toEqual([{ kind: 'focus-files-search', panel: 'sess-1' }])
  })

  it('routes Ctrl+P on Windows and Cmd+P on macOS while rejecting the opposite modifier', async () => {
    harness = await mountShortcuts('win32')
    const winMetaP = harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true }))
    expect(winMetaP.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    const winCtrlP = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(winCtrlP.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'focus-files-search', panel: 'sess-1' }])

    await harness.cleanup()
    harness = await mountShortcuts('darwin')

    const macCtrlP = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(macCtrlP.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    const macCmdP = harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true }))
    expect(macCmdP.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'focus-files-search', panel: 'sess-1' }])
  })

  it('handles Mod+P for file/files panes, New session panels, Task panels, previews, and code editors', async () => {
    harness = await mountShortcuts('linux')

    // Non-editable preview node (e.g. rendered Markdown or image stage) and code editor both work.
    const previewDiv = harness.doc.createElement('div')
    harness.doc.body.appendChild(previewDiv)
    harness.doc.activeElement = harness.doc.body
    harness.useViewStore.setState({ sidePane: { 'sess-1': 'file' } })

    const fromPreview = harness.dispatchKey(
      makeKeyEvent({ key: 'p', ctrlKey: true, target: previewDiv as unknown as EventTarget }),
    )
    expect(fromPreview.defaultPrevented).toBe(true)
    expect(harness.events.at(-1)).toEqual({ kind: 'focus-files-search', panel: 'sess-1' })

    const editorHost = harness.doc.createElement('div')
    editorHost.setAttribute('data-code-editor', '')
    const editorInput = harness.doc.createElement('div')
    editorHost.appendChild(editorInput)
    harness.doc.body.appendChild(editorHost)
    harness.doc.activeElement = editorInput

    const fromEditor = harness.dispatchKey(
      makeKeyEvent({ key: 'p', ctrlKey: true, target: editorInput as unknown as EventTarget }),
    )
    expect(fromEditor.defaultPrevented).toBe(true)
    expect(harness.events.at(-1)).toEqual({ kind: 'focus-files-search', panel: 'sess-1' })

    // New session with a project uses the new-session:<projectPath> panel key.
    harness.doc.activeElement = harness.doc.body
    harness.useViewStore.setState({
      main: { kind: 'new', agentId: null, noProject: false },
      layout: harness.createLayout({
        kind: 'new',
        projectPath: '/workspace',
        agentId: null,
        noProject: false,
      }),
      sidePane: { 'new-session:/workspace': 'files' },
    })
    const fromNewSession = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(fromNewSession.defaultPrevented).toBe(true)
    expect(harness.events.at(-1)).toEqual({
      kind: 'focus-files-search',
      panel: 'new-session:/workspace',
    })

    // Task view with a project folder opens Files under task:<taskId>.
    const taskSummary = {
      id: 'task-1',
      projectPath: '/workspace',
      worktreePath: null,
    } as unknown as TaskSummary
    harness.useTasksStore.setState({ summaries: { 'task-1': taskSummary } })
    harness.useViewStore.setState({
      main: { kind: 'task', taskId: 'task-1' },
      sidePane: { 'task:task-1': 'files' },
    })
    const fromTask = harness.dispatchKey(makeKeyEvent({ key: 'p', ctrlKey: true }))
    expect(fromTask.defaultPrevented).toBe(true)
    expect(harness.events.at(-1)).toEqual({ kind: 'focus-files-search', panel: 'task:task-1' })
  })

  it('skips Mod+P in conflicting contexts: terminals, settings, popups, non-Files panes, and non-workspace pages', async () => {
    harness = await mountShortcuts('darwin')

    // 1. Terminal focus (including bottom terminal) must not be hijacked on macOS or Linux.
    const terminal = harness.doc.createElement('div')
    terminal.setAttribute('data-terminal', '')
    const termChild = harness.doc.createElement('textarea')
    terminal.appendChild(termChild)
    harness.doc.body.appendChild(terminal)
    harness.doc.activeElement = termChild
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )

    const bottomDock = harness.doc.createElement('div')
    bottomDock.setAttribute('data-bottom-terminal', 'sess-1')
    const bottomTab = harness.doc.createElement('button')
    bottomDock.appendChild(bottomTab)
    harness.doc.body.appendChild(bottomDock)
    harness.doc.activeElement = bottomTab
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )

    // Restore neutral focus.
    harness.doc.activeElement = harness.doc.body

    // 2. Settings modal open.
    harness.useViewStore.setState({
      settings: { open: true, section: 'general', item: null, row: null },
    })
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )
    harness.useViewStore.setState({
      settings: { open: false, section: null, item: null, row: null },
    })

    // 3. Global search or shortcuts dialog open.
    harness.useViewStore.setState({ searchOpen: true })
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )
    harness.useViewStore.setState({ searchOpen: false, shortcutsOpen: true })
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )
    harness.useViewStore.setState({ shortcutsOpen: false })

    // 4. Visible dialog or menu layer open.
    const dialog = harness.doc.createElement('div')
    dialog.setAttribute('role', 'dialog')
    harness.doc.body.appendChild(dialog)
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )
    harness.doc.body.removeChild(dialog)

    const menu = harness.doc.createElement('div')
    menu.setAttribute('role', 'menu')
    harness.doc.body.appendChild(menu)
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )
    harness.doc.body.removeChild(menu)

    // 5. Side panel closed or showing a non-Files pane.
    const nonFilesPanes: Record<string, SidePane>[] = [
      {},
      { 'sess-1': 'git' },
      { 'sess-1': 'browser' },
    ]
    for (const sidePane of nonFilesPanes) {
      harness.useViewStore.setState({ sidePane })
      expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
        false,
      )
    }

    // 6. Main view is a standalone page (e.g. Overview) even if sidePane remembers files.
    harness.useViewStore.setState({
      main: { kind: 'overview' },
      sidePane: { 'sess-1': 'files' },
    })
    expect(harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true })).defaultPrevented).toBe(
      false,
    )

    // 7. IME composition and already-prevented events are ignored.
    harness.useViewStore.setState({ main: { kind: 'session', sessionId: 'sess-1' } })
    expect(
      harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true, isComposing: true }))
        .defaultPrevented,
    ).toBe(false)
    expect(
      harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true, defaultPrevented: true }))
        .propagationStopped,
    ).toBe(false)

    expect(harness.events).toEqual([])
  })

  it('triggers terminal find with Cmd+F on macOS and Ctrl+Shift+F on Windows/Linux without intercepting Ctrl+F', async () => {
    harness = await mountShortcuts('darwin')
    const macTerm = harness.doc.createElement('div')
    macTerm.setAttribute('data-terminal', 'term-mac')
    const macInput = harness.doc.createElement('input')
    macTerm.appendChild(macInput)
    harness.doc.body.appendChild(macTerm)
    harness.doc.activeElement = macInput

    const macFind = harness.dispatchKey(makeKeyEvent({ key: 'f', code: 'KeyF', metaKey: true }))
    expect(macFind.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'find-in-terminal', terminalId: 'term-mac' }])

    harness.cleanup()
    harness = await mountShortcuts('linux')
    const linuxTerm = harness.doc.createElement('div')
    linuxTerm.setAttribute('data-terminal', 'term-linux')
    const linuxInput = harness.doc.createElement('input')
    linuxTerm.appendChild(linuxInput)
    harness.doc.body.appendChild(linuxTerm)
    harness.doc.activeElement = linuxInput

    // Plain Ctrl+F must remain untouched for the shell.
    const rawCtrlF = harness.dispatchKey(makeKeyEvent({ key: 'f', code: 'KeyF', ctrlKey: true }))
    expect(rawCtrlF.defaultPrevented).toBe(false)
    expect(harness.events).toEqual([])

    // Ctrl+Shift+F focuses/opens find for the active terminal (even from inside the find bar).
    const linuxFind = harness.dispatchKey(
      makeKeyEvent({ key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }),
    )
    expect(linuxFind.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'find-in-terminal', terminalId: 'term-linux' }])
  })

  it('routes Mod+F and DevTools shortcuts to the built-in browser when focused or forwarded from the page', async () => {
    harness = await mountShortcuts('darwin')
    expect(
      harness.isDevToolsShortcut(
        makeKeyEvent({ key: 'i', code: 'KeyI', metaKey: true, altKey: true }),
        'darwin',
      ),
    ).toBe(true)
    expect(
      harness.isDevToolsShortcut(
        makeKeyEvent({ key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }),
        'darwin',
      ),
    ).toBe(false)
    expect(
      harness.isDevToolsShortcut(
        makeKeyEvent({ key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }),
        'linux',
      ),
    ).toBe(true)

    const browserPanel = harness.doc.createElement('div')
    browserPanel.setAttribute('data-browser-panel', '')
    const addressInput = harness.doc.createElement('input')
    browserPanel.appendChild(addressInput)
    harness.doc.body.appendChild(browserPanel)
    harness.doc.activeElement = addressInput

    const findEv = harness.dispatchKey(makeKeyEvent({ key: 'f', code: 'KeyF', metaKey: true }))
    expect(findEv.defaultPrevented).toBe(true)
    const dtEv = harness.dispatchKey(
      makeKeyEvent({ key: 'i', code: 'KeyI', metaKey: true, altKey: true }),
    )
    expect(dtEv.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([
      { kind: 'find-in-browser' },
      { kind: 'toggle-browser-devtools' },
    ])

    // Forwarded Mod+F from a native browser page targets that exact session.
    harness.events.length = 0
    harness.forwardShortcut({
      key: 'f',
      code: 'KeyF',
      shiftKey: false,
      ctrlKey: false,
      metaKey: true,
      altKey: false,
      browserSession: 'sess-1',
    })
    expect(harness.events).toEqual([{ kind: 'find-in-browser', sessionId: 'sess-1' }])

    // On Linux, Ctrl+Shift+I toggles browser DevTools while focused inside the browser panel.
    await harness.cleanup()
    harness = await mountShortcuts('linux')
    const linuxBrowser = harness.doc.createElement('div')
    linuxBrowser.setAttribute('data-browser-panel', '')
    const linuxInput = harness.doc.createElement('input')
    linuxBrowser.appendChild(linuxInput)
    harness.doc.body.appendChild(linuxBrowser)
    harness.doc.activeElement = linuxInput

    const linuxDt = harness.dispatchKey(
      makeKeyEvent({ key: 'I', code: 'KeyI', ctrlKey: true, shiftKey: true }),
    )
    expect(linuxDt.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'toggle-browser-devtools' }])
  })

  it('routes Ctrl+` to the focused pane or active retained side panel and Mod+P to a retained Files panel', async () => {
    harness = await mountShortcuts('darwin')
    const { allPanes, openBeside } = await import('@renderer/features/split/layout')
    const { focusPane, restoreLayout, toggleSidePane } = await import('@renderer/stores/view')

    const split = openBeside(
      harness.createLayout({ kind: 'session', sessionId: 'sess-1', projectPath: '/workspace' }),
      { kind: 'session', sessionId: 'sess-2', projectPath: '/workspace-2' },
      'right',
      { width: 1400, height: 900 },
    )!
    const [pane1, pane2] = allPanes(split).map((pane) => pane.id) as [string, string]
    restoreLayout({ ...split, focus: pane1 })
    toggleSidePane('sess-1', 'files', true)
    focusPane(pane2)

    // Mod+P targets the retained Files workspace of sess-1 even while sess-2 is focused.
    harness.doc.activeElement = harness.doc.body
    const cmdP = harness.dispatchKey(makeKeyEvent({ key: 'p', metaKey: true }))
    expect(cmdP.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'focus-files-search', panel: 'sess-1' }])

    // Ctrl+Shift+` outside the side panel creates a terminal for focused sess-2.
    harness.events.length = 0
    const newTermFocused = harness.dispatchKey(
      makeKeyEvent({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }),
    )
    expect(newTermFocused.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'new-terminal', panel: 'sess-2' }])

    // Ctrl+Shift+` while focus is inside the retained side panel targets sess-1.
    harness.events.length = 0
    const sidePanelEl = harness.doc.createElement('div')
    sidePanelEl.setAttribute('data-side-panel', 'sess-1')
    const termInput = harness.doc.createElement('textarea')
    sidePanelEl.appendChild(termInput)
    harness.doc.body.appendChild(sidePanelEl)
    harness.doc.activeElement = termInput

    const newTermRetained = harness.dispatchKey(
      makeKeyEvent({ key: '~', code: 'Backquote', ctrlKey: true, shiftKey: true }),
    )
    expect(newTermRetained.defaultPrevented).toBe(true)
    expect(harness.events).toEqual([{ kind: 'new-terminal', panel: 'sess-1' }])
  })
})
