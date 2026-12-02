import { act, cloneElement, createElement, type ReactElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FILE_READ_LIMIT,
  HTML_PREVIEW_LIMIT,
  HTML_PREVIEW_WARN_BYTES,
  isLargeHtmlPreview,
  type FileContent,
} from '@shared/files'
import enCommon from '@shared/locales/en/common.json'
import enFiles from '@shared/locales/en/files.json'
import zhCommon from '@shared/locales/zh-CN/common.json'
import zhFiles from '@shared/locales/zh-CN/files.json'
import type { OpenFile } from '@renderer/stores/files'

type LocaleId = 'en' | 'zh-CN'

const { localeRef, composerTargetRef, openInEditorMock, previewHtmlMock } = vi.hoisted(() => {
  if (typeof globalThis.document === 'undefined') {
    Object.assign(globalThis, {
      document: {
        oninput: null,
        createElement: () => ({ oninput: () => {}, setAttribute() {}, style: {} }),
        documentElement: { style: {} },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        document: globalThis.document,
        kettu: { platform: 'darwin', client: 'desktop', shell: { showItem: async () => {} } },
        addEventListener() {},
        removeEventListener() {},
        getSelection: () => null,
      },
    })
  }
  return {
    localeRef: { current: 'en' as LocaleId },
    composerTargetRef: { current: null as { draft: string } | null },
    openInEditorMock: vi.fn<(path: string) => Promise<void>>(async () => {}),
    previewHtmlMock: vi.fn<(sessionId: string, path: string) => Promise<void>>(async () => {}),
  }
})

const DICTIONARIES = {
  en: { files: enFiles, common: enCommon },
  'zh-CN': { files: zhFiles, common: zhCommon },
} as const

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
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    vars[k] !== undefined ? String(vars[k]) : `{{${k}}}`,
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

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/host-paths', () => ({
  hostOfPath: () => null,
  hostPath: (path: string) => path,
}))

vi.mock('@renderer/lib/platform', () => ({
  fileManagerName: () => 'Finder',
  formatShortcut: (s: string) => s,
  isMod: () => false,
  isWeb: false,
}))

vi.mock('@renderer/app/events', () => ({
  emitAppEvent: vi.fn(),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/components/affect/segmented-control', () => ({
  SegmentedControl: ({
    'aria-label': ariaLabel,
    options,
  }: {
    'aria-label'?: string
    options?: Array<{ value: string; label?: ReactNode }>
  }) =>
    createElement(
      'div',
      { role: 'radiogroup', 'aria-label': ariaLabel, 'data-mock-segmented-control': '' },
      options?.map((option) =>
        createElement('button', { key: option.value, type: 'button' }, option.label),
      ),
    ),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    createElement('button', { type: 'button', onClick }, children),
  DropdownMenuTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render ? cloneElement(render, undefined, children) : createElement('span', null, children),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
    render ? cloneElement(render, undefined, children) : createElement('span', null, children),
  TooltipContent: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}))

vi.mock('@renderer/features/shell/panel-button', () => ({
  PaneContext: ({ tools, children }: { tools?: ReactNode; children?: ReactNode }) =>
    createElement(
      'div',
      { 'data-pane-context': '', className: 'kp-ctx' },
      createElement('div', { className: 'kp-ctx__main' }, children),
      tools ? createElement('div', { className: 'kp-ctx__tools' }, tools) : null,
    ),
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
      createElement('p', null, text),
      children,
    ),
  PaneIcon: () => createElement('span', { 'data-pane-icon': '' }),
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

vi.mock('@renderer/stores/hosts', () => ({
  useHostsStore: (selector: (s: { status: null }) => unknown) => selector({ status: null }),
}))

vi.mock('@renderer/stores/view', () => ({
  openSettings: vi.fn(),
  openSettingsItem: vi.fn(),
  panelSession: () => 'session-1',
}))

vi.mock('@renderer/stores/web-host', () => ({
  useWebHostStore: (selector: (s: { host: null }) => unknown) => selector({ host: null }),
}))

vi.mock('@renderer/stores/agents', () => ({
  agentName: () => 'Agent',
}))

vi.mock('@renderer/stores/files', () => ({
  autoSaveFile: vi.fn(async () => true),
  discardEdits: vi.fn(),
  getBuffer: () => undefined,
  isSvgFile: (p: string) => /\.svg$/i.test(p),
  keepEdits: vi.fn(),
  mediaVersion: (u: string) => u,
  readAgain: vi.fn(),
  renewOpenFile: vi.fn(),
  saveFile: vi.fn(async () => true),
  showMarkdownRendered: vi.fn(),
  showSvgSource: vi.fn(),
  useFilesStore: Object.assign(
    (selector: (s: { markdownSource: boolean; svgSource: boolean }) => unknown) =>
      selector({ markdownSource: false, svgSource: false }),
    { setState: vi.fn() },
  ),
}))

vi.mock('@renderer/stores/file-reviews', () => ({
  addFileReview: vi.fn(),
  useFileReviews: () => [],
  useFileReviewsStore: (selector: (s: { hovered: null }) => unknown) => selector({ hovered: null }),
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) =>
    createElement('div', { 'data-mock-markdown': '' }, markdown),
}))

vi.mock('./code-editor', () => ({
  default: ({ content }: { content: Extract<FileContent, { kind: 'text' }> }) =>
    createElement('div', { 'data-mock-code-editor': '', 'data-size': String(content.size) }),
}))

vi.mock('./file-comment-pop', () => ({
  FileCommentPop: () => null,
}))

vi.mock('./html-preview', () => ({
  isHtmlFile: (p: string) => /\.html?$/i.test(p),
  previewHtml: previewHtmlMock,
  useHtmlPreview: () => true,
}))

vi.mock('./mention-lines', () => ({
  mentionPaths: vi.fn(() => null),
  quoteInComposer: vi.fn(() => null),
  useComposerTarget: () => composerTargetRef.current,
}))

vi.mock('./operations', () => ({
  copyPaths: vi.fn(),
  isLocalProject: () => true,
}))

vi.mock('./open-in-editor', () => ({
  openInEditor: openInEditorMock,
}))

vi.mock('./file-location', () => ({
  resolveFilePath: (projectPath: string, relPath: string) => ({
    absolutePath: `${projectPath}/${relPath}`,
  }),
}))

// Minimal DOM harness matching Kettu's node-environment UI tests (e.g. file-selection-note.test.ts).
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

interface FakeEvent {
  type: string
  target: FakeDomNode | null
  currentTarget: FakeDomNode | null
  bubbles: boolean
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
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
  private readonly listeners = new Map<string, Set<(event: FakeEvent) => void>>()
  private readonly captureListeners = new Map<string, Set<(event: FakeEvent) => void>>()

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
  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value) {
      this.appendChild(new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this.ownerDocument, value))
    }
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
  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(v: string) {
    this.attributes.set('class', v)
  }
  querySelector(): null {
    return null
  }
  addEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    capture?: boolean | { capture?: boolean },
  ): void {
    const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
    const map = useCapture ? this.captureListeners : this.listeners
    let set = map.get(type)
    if (!set) {
      set = new Set()
      map.set(type, set)
    }
    set.add(fn)
  }
  removeEventListener(
    type: string,
    fn: (event: FakeEvent) => void,
    capture?: boolean | { capture?: boolean },
  ): void {
    const useCapture = typeof capture === 'boolean' ? capture : Boolean(capture?.capture)
    const map = useCapture ? this.captureListeners : this.listeners
    map.get(type)?.delete(fn)
  }
  dispatchEvent(event: FakeEvent): boolean {
    return dispatchOnNode(this, event)
  }
  getListeners(capture: boolean, type: string): Set<(event: FakeEvent) => void> | undefined {
    return (capture ? this.captureListeners : this.listeners).get(type)
  }
  find(predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
    if (predicate(this)) return this
    for (const child of this.childNodes) {
      const hit = child.find(predicate)
      if (hit) return hit
    }
    return null
  }
}

function dispatchOnNode(target: FakeDomNode, event: FakeEvent): boolean {
  event.target = target
  const path: FakeDomNode[] = []
  let cur: FakeDomNode | null = target
  while (cur) {
    path.push(cur)
    cur = cur.parentNode
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i]!
    event.currentTarget = node
    for (const fn of [...(node.getListeners(true, event.type) ?? [])]) fn(event)
    if (event.propagationStopped) return !event.defaultPrevented
  }
  for (let i = 0; i < path.length; i++) {
    const node = path[i]!
    if (i > 0 && !event.bubbles) break
    event.currentTarget = node
    for (const fn of [...(node.getListeners(false, event.type) ?? [])]) fn(event)
    if (event.propagationStopped) break
  }
  return !event.defaultPrevented
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  body: FakeDomNode
  head: FakeDomNode
  defaultView: unknown
  activeElement: FakeDomNode | null = null

  constructor() {
    super()
    this.documentElement = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'html', this)
    this.head = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'head', this)
    this.body = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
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
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeClickEvent(): FakeEvent {
  const event: FakeEvent = {
    type: 'click',
    target: null,
    currentTarget: null,
    bubbles: true,
    defaultPrevented: false,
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

function makeOpenFile(path: string, content: FileContent): OpenFile {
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

describe('FilePreview HTML size thresholds and large-file banner', () => {
  let doc: FakeDocument
  let container: FakeDomNode
  let root: Root | null = null

  beforeEach(() => {
    localeRef.current = 'en'
    composerTargetRef.current = null
    openInEditorMock.mockClear()
    previewHtmlMock.mockClear()
    doc = new FakeDocument()
    class FakeIFrame extends FakeElementBase {}
    const fakeWindow = {
      document: doc,
      HTMLIFrameElement: FakeIFrame,
      kettu: { platform: 'darwin', client: 'desktop', shell: { showItem: async () => {} } },
      addEventListener() {},
      removeEventListener() {},
      getSelection: () => null,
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
      Node: FakeNodeBase,
      Element: FakeElementBase,
      HTMLElement: FakeElementBase,
      HTMLIFrameElement: FakeIFrame,
      Document: FakeDocumentBase,
      requestAnimationFrame: fakeWindow.requestAnimationFrame,
      cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
    })
    container = doc.createElement('div')
    doc.body.appendChild(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount())
      root = null
    }
  })

  it('classifies HTML preview banner boundaries cleanly', () => {
    const textOf = (path: string, size: number): FileContent => ({
      kind: 'text',
      path,
      size,
      text: '<p>ok</p>',
      version: 'v1',
      editable: true,
    })

    expect(isLargeHtmlPreview('index.html', null)).toBe(false)
    expect(isLargeHtmlPreview('index.html', textOf('index.html', 512_000))).toBe(false)
    expect(isLargeHtmlPreview('index.html', textOf('index.html', HTML_PREVIEW_WARN_BYTES))).toBe(
      false,
    )
    expect(
      isLargeHtmlPreview('index.html', textOf('index.html', HTML_PREVIEW_WARN_BYTES + 1)),
    ).toBe(true)
    expect(isLargeHtmlPreview('REPORT.HTM', textOf('REPORT.HTM', HTML_PREVIEW_LIMIT))).toBe(true)
    expect(
      isLargeHtmlPreview('huge.html', {
        kind: 'too-large',
        path: 'huge.html',
        size: HTML_PREVIEW_LIMIT + 1,
        limit: HTML_PREVIEW_LIMIT,
      }),
    ).toBe(false)
    // Non-HTML files never show the large-HTML banner.
    expect(isLargeHtmlPreview('data.json', textOf('data.json', 3_000_000))).toBe(false)
  })

  it('renders HTML files <= 2 MB without showing the large-file banner', async () => {
    const { FilePreview } = await import('./file-preview')
    const file = makeOpenFile('report.html', {
      kind: 'text',
      path: 'report.html',
      size: HTML_PREVIEW_WARN_BYTES,
      text: '<html><body>ok</body></html>',
      version: 'v1',
      editable: true,
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file,
          change: undefined,
        }),
      )
    })

    expect(container.find((n) => n.hasAttribute('data-large-html-banner'))).toBeNull()
    expect(container.find((n) => n.hasAttribute('data-mock-code-editor'))).not.toBeNull()
  })

  it('renders HTML files between 2 MB and 10 MB with a dismissible top warning banner', async () => {
    const { FilePreview } = await import('./file-preview')
    const fileA = makeOpenFile('charts.html', {
      kind: 'text',
      path: 'charts.html',
      size: 3_500_000,
      text: '<html><body>charts</body></html>',
      version: 'v1',
      editable: true,
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: fileA,
          change: undefined,
        }),
      )
    })

    const banner = container.find((n) => n.hasAttribute('data-large-html-banner'))
    expect(banner).not.toBeNull()
    expect(banner!.getAttribute('data-tone')).toBe('warning')
    expect(banner!.getAttribute('role')).toBe('status')
    expect(banner!.textContent).toContain('3.5 MB')
    expect(banner!.textContent).toBe(enFiles.preview.largeHtmlNotice.replace('{{size}}', '3.5 MB'))
    expect(container.find((n) => n.hasAttribute('data-mock-code-editor'))).not.toBeNull()

    // Clicking the dismiss button hides the banner for this preview while keeping the content.
    const dismissButton = container.find((n) => n.hasAttribute('data-large-html-dismiss'))
    expect(dismissButton).not.toBeNull()
    expect(dismissButton!.getAttribute('aria-label')).toBe(enFiles.preview.dismissNotice)
    await act(async () => {
      dismissButton!.dispatchEvent(makeClickEvent())
    })
    expect(container.find((n) => n.hasAttribute('data-large-html-banner'))).toBeNull()
    expect(container.find((n) => n.hasAttribute('data-mock-code-editor'))).not.toBeNull()

    // Switching to another large HTML file shows the banner again for the new preview.
    const fileB = makeOpenFile('dashboard.htm', {
      kind: 'text',
      path: 'dashboard.htm',
      size: HTML_PREVIEW_LIMIT,
      text: '<html><body>dashboard</body></html>',
      version: 'v2',
      editable: true,
    })
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: fileB,
          change: undefined,
        }),
      )
    })
    const secondBanner = container.find((n) => n.hasAttribute('data-large-html-banner'))
    expect(secondBanner).not.toBeNull()
    expect(secondBanner!.textContent).toContain('10 MB')
  })

  it('blocks HTML files > 10 MB with the updated 10 MB limit message and Open in editor fallback', async () => {
    const { FilePreview } = await import('./file-preview')
    const file = makeOpenFile('huge.html', {
      kind: 'too-large',
      path: 'huge.html',
      size: 12_000_000,
      limit: HTML_PREVIEW_LIMIT,
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file,
          change: undefined,
        }),
      )
    })

    expect(container.find((n) => n.hasAttribute('data-large-html-banner'))).toBeNull()
    expect(container.find((n) => n.hasAttribute('data-mock-code-editor'))).toBeNull()
    expect(container.textContent).toContain(enFiles.preview.tooLargeTitle)
    expect(container.textContent).toContain('12 MB; the preview shows files up to 10 MB.')

    const openBtn = container.find(
      (n) => n.tagName === 'BUTTON' && n.textContent === enFiles.panel.openInEditor,
    )
    expect(openBtn).not.toBeNull()
    await act(async () => {
      openBtn!.dispatchEvent(makeClickEvent())
    })
    expect(openInEditorMock).toHaveBeenCalledWith('/workspace/huge.html')
  })

  it('keeps non-HTML files > 1 MB blocked at 1 MB and renders zh-CN strings cleanly', async () => {
    const { FilePreview } = await import('./file-preview')
    localeRef.current = 'zh-CN'

    const largeText = makeOpenFile('bundle.js', {
      kind: 'too-large',
      path: 'bundle.js',
      size: 2_000_000,
      limit: FILE_READ_LIMIT,
    })
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: largeText,
          change: undefined,
        }),
      )
    })

    expect(container.textContent).toContain(zhFiles.preview.tooLargeTitle)
    expect(container.textContent).toContain(
      zhFiles.preview.tooLargeDescription.replace('{{size}}', '2 MB').replace('{{limit}}', '1 MB'),
    )

    const largeHtml = makeOpenFile('report.html', {
      kind: 'text',
      path: 'report.html',
      size: 3_500_000,
      text: '<html><body>zh</body></html>',
      version: 'v1',
      editable: true,
    })
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: largeHtml,
          change: undefined,
        }),
      )
    })

    const banner = container.find((n) => n.hasAttribute('data-large-html-banner'))
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toBe(zhFiles.preview.largeHtmlNotice.replace('{{size}}', '3.5 MB'))

    const oversizedHtml = makeOpenFile('oversized.html', {
      kind: 'too-large',
      path: 'oversized.html',
      size: 12_000_000,
      limit: HTML_PREVIEW_LIMIT,
    })
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: oversizedHtml,
          change: undefined,
        }),
      )
    })

    expect(container.find((n) => n.hasAttribute('data-large-html-banner'))).toBeNull()
    expect(container.textContent).toContain(zhFiles.preview.tooLargeTitle)
    expect(container.textContent).toContain(
      zhFiles.preview.tooLargeDescription
        .replace('{{size}}', '12 MB')
        .replace('{{limit}}', '10 MB'),
    )
  })

  it('applies min-w-0 to the preview root and separates long path truncation from header tools', async () => {
    const { FilePreview } = await import('./file-preview')
    composerTargetRef.current = { draft: 'session-1' }

    const longPath = 'docs/nested/very-long-example-document-filename-preview.md'
    const markdownFile = makeOpenFile(longPath, {
      kind: 'text',
      path: longPath,
      size: 256,
      text: '# Long Filename\n\nRendered Markdown body content.',
      version: 'v1',
      editable: true,
    })

    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(FilePreview, {
          projectPath: '/workspace',
          panel: 'session:session-1',
          file: markdownFile,
          change: 'modified',
          onShowDiff: vi.fn(),
        }),
      )
    })

    const previewRoot = container.find((n) => n.hasAttribute('data-file-preview'))
    expect(previewRoot).not.toBeNull()
    const rootClasses = previewRoot!.className.split(/\s+/).filter(Boolean)
    expect(rootClasses).toEqual(
      expect.arrayContaining(['flex', 'min-h-0', 'min-w-0', 'flex-1', 'flex-col']),
    )

    // Left context section hosts the truncating path button and change badge.
    const ctxMain = previewRoot!.find((n) => n.className.split(/\s+/).includes('kp-ctx__main'))
    expect(ctxMain).not.toBeNull()
    const pathBtn = ctxMain!.find((n) => n.className.split(/\s+/).includes('kp-doc__path'))
    expect(pathBtn).not.toBeNull()
    expect(pathBtn!.textContent).toContain(longPath)
    expect(pathBtn!.find((n) => n.tagName === 'BDI')).not.toBeNull()
    expect(ctxMain!.find((n) => n.className.split(/\s+/).includes('kp-badge'))).not.toBeNull()

    // Right tools section keeps Preview/Edit toggle and every action button intact.
    const ctxTools = previewRoot!.find((n) => n.className.split(/\s+/).includes('kp-ctx__tools'))
    expect(ctxTools).not.toBeNull()
    expect(ctxTools!.find((n) => n.hasAttribute('data-mock-segmented-control'))).not.toBeNull()
    for (const label of [
      enFiles.preview.showChanges,
      enFiles.preview.reference,
      enFiles.panel.openInEditor,
      enFiles.panel.more,
    ]) {
      const btn = ctxTools!.find(
        (n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === label,
      )
      expect(btn, `Expected header button "${label}" inside .kp-ctx__tools`).not.toBeNull()
    }
  })
})
