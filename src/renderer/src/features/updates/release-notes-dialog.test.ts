import {
  act,
  cloneElement,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import enUpdates from '@shared/locales/en/updates.json'
import zhUpdates from '@shared/locales/zh-CN/updates.json'
import type { ReleaseNotes, UpdateStatus } from '@shared/updates'

// Minimal fake DOM matching React 19's `createRoot` requirements under Vitest's node environment.
class FakeNodeBase {
  static readonly ELEMENT_NODE = 1
  static readonly TEXT_NODE = 3
  static readonly COMMENT_NODE = 8
  static readonly DOCUMENT_NODE = 9
}
class FakeElementBase extends FakeNodeBase {}
class FakeDocumentBase extends FakeNodeBase {}

class FakeDomNode extends FakeElementBase {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  listeners = new Map<string, Set<(event: unknown) => void>>()
  nodeValue: string | null = null
  disabled = false
  type = ''
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 400

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName.toUpperCase()
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }
  set className(next: string) {
    this.attributes.set('class', String(next))
  }
  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get lastChild(): FakeDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }
  get textContent(): string {
    if (this.nodeType === FakeNodeBase.TEXT_NODE) return this.nodeValue ?? ''
    return this.childNodes.map((child) => child.textContent).join('')
  }
  set textContent(next: string) {
    this.childNodes = []
    if (next) this.appendChild(this.ownerDocument.createTextNode(next))
  }

  appendChild(child: FakeDomNode): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  insertBefore(child: FakeDomNode, before: FakeDomNode | null): FakeDomNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    if (!before) return this.appendChild(child)
    const idx = this.childNodes.indexOf(before)
    child.parentNode = this
    if (idx === -1) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) this.childNodes.splice(idx, 1)
    child.parentNode = null
    return child
  }
  setAttribute(name: string, value: string): void {
    const str = String(value)
    this.attributes.set(name, str)
    if (name === 'disabled') this.disabled = true
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
      this.dataset[key] = str
    }
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
    if (name === 'disabled') this.disabled = false
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
  dispatchEvent(event: Record<string, unknown>): boolean {
    const type = String(event.type)
    const evt = {
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      target: this as FakeDomNode,
      currentTarget: this as FakeDomNode | FakeDocument,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {},
      ...event,
    }
    const propagate = (start: FakeDomNode): void => {
      let current: FakeDomNode | FakeDocument | null = start
      while (current) {
        evt.currentTarget = current
        const set = current.listeners.get(type)
        if (set) {
          for (const fn of [...set]) fn(evt)
        }
        if (!evt.bubbles) break
        current = current instanceof FakeDomNode ? current.parentNode : null
      }
    }
    propagate(this)
    return !evt.defaultPrevented
  }
  click(): void {
    if (this.disabled) return
    this.dispatchEvent({ type: 'click', bubbles: true })
  }
  contains(other: FakeDomNode | null): boolean {
    let cur = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  findAll(predicate: (el: FakeDomNode) => boolean): FakeDomNode[] {
    const out: FakeDomNode[] = []
    const walk = (node: FakeDomNode) => {
      if (node.nodeType === FakeNodeBase.ELEMENT_NODE && predicate(node)) out.push(node)
      for (const child of node.childNodes) walk(child)
    }
    walk(this)
    return out
  }
  find(predicate: (el: FakeDomNode) => boolean): FakeDomNode | null {
    return this.findAll(predicate)[0] ?? null
  }
}

class FakeDocument extends FakeDocumentBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  head: FakeDomNode
  body: FakeDomNode
  defaultView: Record<string, unknown> | null = null
  listeners = new Map<string, Set<(event: unknown) => void>>()
  activeElement: FakeDomNode | null = null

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
  createElementNS(_ns: string, tag: string): FakeDomNode {
    return this.createElement(tag)
  }
  createTextNode(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.TEXT_NODE, '#text', this)
    node.nodeValue = text
    return node
  }
  createComment(text: string): FakeDomNode {
    const node = new FakeDomNode(FakeNodeBase.COMMENT_NODE, '#comment', this)
    node.nodeValue = text
    return node
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
}

const mocks = vi.hoisted(() => ({
  releaseNotes: vi.fn<(version: string) => Promise<ReleaseNotes>>(),
  restart: vi.fn<() => Promise<void>>(async () => undefined),
  download: vi.fn<() => Promise<void>>(async () => undefined),
  check: vi.fn(),
  windowOpen: vi.fn(),
  clipboardWrite: vi.fn<(text: string) => Promise<void>>(async () => undefined),
  lastForceRender: null as boolean | null,
}))

vi.mock('@base-ui/react/dialog', () => {
  type Props = Record<string, unknown> & { children?: ReactNode }
  let currentOnOpenChange: ((open: boolean) => void) | undefined
  const passthrough = (tag: string) =>
    function Stub({ children, ...rest }: Props) {
      const props = { ...rest }
      delete props.forceRender
      return createElement(tag, props, children)
    }
  return {
    Dialog: {
      Root: ({
        open,
        onOpenChange,
        children,
      }: {
        open?: boolean
        onOpenChange?: (open: boolean) => void
        children?: ReactNode
      }) => {
        currentOnOpenChange = onOpenChange
        return open === false ? null : createElement('div', { 'data-slot': 'dialog' }, children)
      },
      Trigger: passthrough('button'),
      Portal: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      Backdrop: ({ forceRender, ...rest }: Props) => {
        mocks.lastForceRender = Boolean(forceRender)
        return createElement('div', { ...rest, 'data-force-render': String(Boolean(forceRender)) })
      },
      Popup: passthrough('div'),
      Title: passthrough('h2'),
      Description: passthrough('p'),
      Close: ({
        render,
        children,
        onClick,
        ...rest
      }: Props & { render?: ReactElement<Record<string, unknown>>; onClick?: () => void }) => {
        const handleClick = () => {
          onClick?.()
          currentOnOpenChange?.(false)
        }
        if (render && isValidElement(render)) {
          return cloneElement(render, { ...rest, onClick: handleClick }, children)
        }
        return createElement('button', { type: 'button', ...rest, onClick: handleClick }, children)
      },
    },
  }
})

vi.mock('@base-ui/react/alert-dialog', () => {
  type Props = Record<string, unknown> & { children?: ReactNode }
  const passthrough = (tag: string) =>
    function Stub({ children, ...rest }: Props) {
      const props = { ...rest }
      delete props.initialFocus
      delete props.finalFocus
      return createElement(tag, props, children)
    }
  return {
    AlertDialog: {
      Root: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
        open === false ? null : createElement('div', { 'data-slot': 'alert-dialog' }, children),
      Trigger: passthrough('button'),
      Portal: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      Backdrop: passthrough('div'),
      Popup: passthrough('div'),
      Title: passthrough('h2'),
      Description: passthrough('p'),
      Close: ({
        render,
        children,
        ...rest
      }: Props & { render?: ReactElement<Record<string, unknown>> }) => {
        if (render && isValidElement(render)) {
          return cloneElement(render, { ...rest }, children)
        }
        return createElement('button', { type: 'button', ...rest }, children)
      },
    },
  }
})

vi.mock('@base-ui/react/button', () => ({
  Button: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('button', { type: 'button', ...rest }, children),
}))

vi.mock('@renderer/stores/overlays', () => ({
  useOverlayRoot: (_open: unknown, _defaultOpen: unknown, onOpenChange?: (open: boolean) => void) =>
    onOpenChange,
}))

vi.mock('@renderer/components/brand', () => ({
  BrandIcon: ({ size }: { size: number }) =>
    createElement('img', { 'data-brand-icon': String(size), alt: '' }),
  BrandFox: () => createElement('img', { 'data-brand-fox': 'true', alt: '' }),
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: ({ markdown, className }: { markdown: string; className?: string }) =>
    createElement('div', { 'data-shared-markdown': 'true', className }, markdown),
}))

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: () => createElement('span', { 'data-icon': 'true' }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => createElement('span', { 'data-glyph': 'true' }),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-affect-icon': 'true' }),
  Dropdown: () => null,
}))

vi.mock('@renderer/components/affect/button', () => ({
  css: '',
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
  }) => createElement('button', { type: 'button', onClick, disabled }, children),
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  fileManagerName: () => 'Finder',
  formatShortcut: (s: string) => s,
}))

vi.mock('@renderer/features/github-star/star-prompts', () => ({
  AboutStarButton: () => null,
}))

const testI18n = i18next.createInstance()

vi.mock('@renderer/lib/i18n', () => ({
  i18n: {
    t: (key: string, opts?: Record<string, unknown>) => {
      const [ns, rest] = key.includes(':') ? key.split(':', 2) : ['updates', key]
      const translate = testI18n.t as (k: string, o?: Record<string, unknown>) => string
      return translate(rest!, { ns, ...opts })
    },
  },
}))

const { ReleaseNotesDialog } = await import('./release-notes-dialog')
const { clearReleaseNotesCache, closeReleaseNotes, openReleaseNotes, useUpdatesStore } =
  await import('@renderer/stores/updates')
const { AppAction } = await import('./update-parts')
const { UpdateDialogView } = await import('./update-dialog')
const { UpdateRow } = await import('@renderer/features/settings/about-section')

let activeRoot: Root | null = null

function installFakeDom(): FakeDomNode {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  doc.body.appendChild(container)
  const win = {
    document: doc,
    navigator: {
      userAgent: 'vitest',
      clipboard: { writeText: (text: string) => mocks.clipboardWrite(text) },
    },
    open: (...args: unknown[]) => mocks.windowOpen(...args),
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    addEventListener: doc.addEventListener.bind(doc),
    removeEventListener: doc.removeEventListener.bind(doc),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    },
    cancelAnimationFrame: () => {},
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
    kettu: {
      client: 'desktop',
      platform: 'darwin',
      updates: {
        releaseNotes: (version: string) => mocks.releaseNotes(version),
        restart: () => mocks.restart(),
        download: () => mocks.download(),
        check: () => mocks.check(),
      },
    },
  }
  doc.defaultView = win
  Object.defineProperty(globalThis, 'navigator', {
    value: win.navigator,
    configurable: true,
    writable: true,
  })
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    window: win,
    HTMLElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
  })
  return container
}

async function mount(node: ReactNode): Promise<FakeDomNode> {
  const container = installFakeDom()
  activeRoot = createRoot(container as unknown as Element)
  await act(async () => {
    activeRoot!.render(createElement(I18nextProvider, { i18n: testI18n }, node))
  })
  return container
}

async function unmount(): Promise<void> {
  if (activeRoot) {
    await act(async () => {
      activeRoot!.unmount()
    })
    activeRoot = null
  }
}

const STRUCTURED_NOTES: ReleaseNotes = {
  version: '0.1.35',
  publishedAt: '2026-11-28T10:00:00Z',
  htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
  body: [
    '### Highlights',
    '',
    '- **In-app release notes**: Read release notes right inside Kettu with `updates.releaseNotes`. (#3062)',
    '- **Scoped Bot targets**: Restrict Bot scope to this machine, specific projects, or all computers. (#3133)',
    '',
    '### Fixes',
    '',
    '- **Context usage calibration**: Align token totals with real API input counts. (#3131)',
    '- **Blank right panel flash**: Warm the browser buffer before thawing. (#3120)',
  ].join('\n'),
}

beforeAll(async () => {
  await testI18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'updates',
    ns: ['updates', 'settings'],
    resources: {
      en: { updates: enUpdates, settings: enSettings },
      'zh-CN': { updates: zhUpdates, settings: enSettings },
    },
    interpolation: { escapeValue: false },
  })
})

beforeEach(() => {
  clearReleaseNotesCache()
  closeReleaseNotes()
  useUpdatesStore.setState({ status: null, dialogOpen: false, releaseNotesTarget: null })
  mocks.releaseNotes.mockReset()
  mocks.restart.mockReset()
  mocks.restart.mockResolvedValue(undefined)
  mocks.download.mockReset()
  mocks.windowOpen.mockReset()
  mocks.clipboardWrite.mockReset()
  mocks.clipboardWrite.mockResolvedValue(undefined)
  mocks.lastForceRender = null
  void testI18n.changeLanguage('en')
})

afterEach(async () => {
  await unmount()
  vi.useRealTimers()
})

describe('ReleaseNotesDialog states and interactions', () => {
  it('delays skeleton by 120ms, renders structured notes with filter switching, copy version, and explicit links', async () => {
    vi.useFakeTimers()
    let resolveNotes!: (notes: ReleaseNotes) => void
    mocks.releaseNotes.mockImplementation(
      () =>
        new Promise<ReleaseNotes>((resolve) => {
          resolveNotes = resolve
        }),
    )

    openReleaseNotes({ version: '0.1.35', fromVersion: '0.1.34', context: 'updated' })
    const root = await mount(createElement(ReleaseNotesDialog))

    // Never opens an external browser automatically.
    expect(mocks.windowOpen).not.toHaveBeenCalled()
    expect(mocks.releaseNotes).toHaveBeenCalledWith('0.1.35')

    // Skeleton stays hidden before 120ms to avoid cached-hit flicker.
    expect(root.find((el) => el.getAttribute('data-slot') === 'release-notes-skeleton')).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(125)
    })
    expect(
      root.find((el) => el.getAttribute('data-slot') === 'release-notes-skeleton'),
    ).not.toBeNull()

    // Resolve with structured notes.
    await act(async () => {
      resolveNotes(STRUCTURED_NOTES)
      await Promise.resolve()
    })

    // Header uses BrandIcon (42px) and version span pill.
    expect(root.find((el) => el.getAttribute('data-brand-icon') === '42')).not.toBeNull()
    const pill = root.find((el) => el.getAttribute('data-slot') === 'release-notes-version-pill')
    expect(pill?.textContent).toContain('0.1.34')
    expect(pill?.textContent).toContain('0.1.35')

    // Segmented filters switch visible sections accurately.
    expect(root.findAll((el) => el.getAttribute('data-group') === 'feat')).toHaveLength(1)
    expect(root.findAll((el) => el.getAttribute('data-group') === 'fix')).toHaveLength(1)

    const featTab = root.find((el) => el.getAttribute('data-rn-filter') === 'feat')
    const fixTab = root.find((el) => el.getAttribute('data-rn-filter') === 'fix')
    const allTab = root.find((el) => el.getAttribute('data-rn-filter') === 'all')
    expect(featTab).not.toBeNull()
    expect(fixTab).not.toBeNull()
    expect(allTab).not.toBeNull()

    await act(async () => {
      featTab!.click()
    })
    expect(root.findAll((el) => el.getAttribute('data-group') === 'feat')).toHaveLength(1)
    expect(root.findAll((el) => el.getAttribute('data-group') === 'fix')).toHaveLength(0)

    await act(async () => {
      fixTab!.click()
    })
    expect(root.findAll((el) => el.getAttribute('data-group') === 'feat')).toHaveLength(0)
    expect(root.findAll((el) => el.getAttribute('data-group') === 'fix')).toHaveLength(1)

    await act(async () => {
      allTab!.click()
    })
    expect(root.findAll((el) => el.getAttribute('data-group') === 'feat')).toHaveLength(1)
    expect(root.findAll((el) => el.getAttribute('data-group') === 'fix')).toHaveLength(1)

    // PR pills and footer GitHub link are explicit anchors with target=_blank.
    const githubLink = root.find(
      (el) => el.getAttribute('data-slot') === 'release-notes-github-link',
    )
    expect(githubLink?.tagName).toBe('A')
    expect(githubLink?.getAttribute('href')).toBe(
      'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
    )
    expect(githubLink?.getAttribute('target')).toBe('_blank')

    const prLink = root.find((el) => el.tagName === 'A' && el.textContent === '#3062')
    expect(prLink?.getAttribute('href')).toBe('https://github.com/KettuAI/Kettu/issues/3062')

    // Copy version writes v0.1.35 to clipboard and shows transient "Copied" state.
    const copyBtn = root.find((el) => el.getAttribute('data-slot') === 'release-notes-copy-version')
    expect(copyBtn?.textContent).toContain('Copy version')
    await act(async () => {
      copyBtn!.click()
      await Promise.resolve()
    })
    expect(mocks.clipboardWrite).toHaveBeenCalledWith('v0.1.35')
    expect(copyBtn?.textContent).toContain('Copied')

    await act(async () => {
      vi.advanceTimersByTime(1450)
    })
    expect(copyBtn?.textContent).toContain('Copy version')
    expect(mocks.windowOpen).not.toHaveBeenCalled()
  })

  it('shows error state on fetch failure and recovers on in-app Retry', async () => {
    mocks.releaseNotes
      .mockRejectedValueOnce(new Error('Proxy unreachable'))
      .mockResolvedValueOnce(STRUCTURED_NOTES)

    openReleaseNotes({ version: '0.1.35', context: 'about', overDialog: true })
    const root = await mount(createElement(ReleaseNotesDialog))
    await act(async () => {
      await Promise.resolve()
    })

    // Layered backdrop is requested when opened over Settings.
    expect(mocks.lastForceRender).toBe(true)

    const errorPanel = root.find((el) => el.getAttribute('data-slot') === 'release-notes-error')
    expect(errorPanel).not.toBeNull()
    expect(errorPanel!.textContent).toContain('Couldn’t load release notes')
    expect(errorPanel!.textContent).toContain('Proxy unreachable')

    const retryBtn = errorPanel!.find(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'Try again',
    )
    expect(retryBtn).not.toBeNull()

    await act(async () => {
      retryBtn!.click()
      await Promise.resolve()
    })

    expect(mocks.releaseNotes).toHaveBeenCalledTimes(2)
    expect(root.find((el) => el.getAttribute('data-slot') === 'release-notes-error')).toBeNull()
    expect(
      root.find((el) => el.getAttribute('data-slot') === 'release-notes-structured'),
    ).not.toBeNull()
  })

  it('hides filter tabs and falls back to shared Markdown for unstructured release bodies', async () => {
    mocks.releaseNotes.mockResolvedValueOnce({
      version: '0.1.35',
      publishedAt: '2026-11-28T10:00:00Z',
      htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.35',
      body: '### Security Hotfix\n\nHardened local connections.\n\n```sh\nkettu direct web off\n```',
    })

    openReleaseNotes({ version: '0.1.35', context: 'updated' })
    const root = await mount(createElement(ReleaseNotesDialog))
    await act(async () => {
      await Promise.resolve()
    })

    expect(root.find((el) => el.getAttribute('data-slot') === 'release-notes-filters')).toBeNull()
    const fallback = root.find((el) => el.getAttribute('data-slot') === 'release-notes-markdown')
    expect(fallback).not.toBeNull()
    expect(
      fallback!.find((el) => el.getAttribute('data-shared-markdown') === 'true'),
    ).not.toBeNull()
    expect(fallback!.textContent).toContain('Security Hotfix')
  })

  it('chains Restart to update from pending context into window.kettu.updates.restart', async () => {
    mocks.releaseNotes.mockResolvedValueOnce(STRUCTURED_NOTES)
    useUpdatesStore.setState({
      dialogOpen: true,
      status: {
        state: { kind: 'ready', version: '0.1.35' },
        mode: 'install',
        readOnly: false,
        current: '0.1.34',
        updatedFrom: null,
        dismissed: null,
        restartWhenIdle: null,
      },
    })

    openReleaseNotes({
      version: '0.1.35',
      fromVersion: '0.1.34',
      context: 'pending',
      overDialog: true,
    })
    const root = await mount(createElement(ReleaseNotesDialog))
    await act(async () => {
      await Promise.resolve()
    })

    const footer = root.find((el) => el.getAttribute('data-slot') === 'release-notes-footer')
    expect(footer?.textContent).toContain('Later')
    const restartBtn = footer?.find(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'Restart to update',
    )
    expect(restartBtn).not.toBeNull()

    await act(async () => {
      restartBtn!.click()
    })
    expect(mocks.restart).toHaveBeenCalledTimes(1)
    expect(useUpdatesStore.getState().releaseNotesTarget).toBeNull()
    expect(useUpdatesStore.getState().dialogOpen).toBe(false)
  })
})

describe('All 3 release notes entry points open the in-app modal instead of external links', () => {
  it('Entry 1 (Update card): clicking What’s new opens in-app modal without opening browser', async () => {
    const root = await mount(
      createElement(AppAction, {
        notice: { kind: 'updated', version: '0.1.35', from: '0.1.34' },
      }),
    )
    expect(root.find((el) => el.tagName === 'A')).toBeNull()
    const btn = root.find((el) => el.tagName === 'BUTTON')
    expect(btn?.textContent).toContain('What’s new')

    await act(async () => {
      btn!.click()
    })
    expect(mocks.windowOpen).not.toHaveBeenCalled()
    expect(useUpdatesStore.getState().releaseNotesTarget).toEqual({
      version: '0.1.35',
      fromVersion: '0.1.34',
      context: 'updated',
    })
  })

  it('Entry 2 (UpdateDialog footer): Release notes is a button invoking in-app modal handler', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n: testI18n },
        createElement(UpdateDialogView, {
          open: true,
          version: '0.1.35',
          highlights: ['Highlight 1'],
          work: { sessions: [], terminals: [] },
          waiting: false,
          now: 1_700_000_000_000,
          defaultButton: { current: null },
          onOpenChange: vi.fn(),
          onRestartNow: vi.fn(),
          onRestartWhenIdle: vi.fn(),
          onStopWaiting: vi.fn(),
          onOpenReleaseNotes: vi.fn(),
        }),
      ),
    )
    expect(html).toContain('Full release notes')
    expect(html).not.toContain('https://github.com/KettuAI/Kettu/releases/tag/v0.1.35')
    expect(html).toMatch(/<button[^>]*>Full release notes<\/button>/)
  })

  it('Entry 3 (Settings › About): What’s new opens layered in-app modal for idle and ready states', async () => {
    const idleStatus: UpdateStatus = {
      state: { kind: 'idle', checkedAt: Date.now() },
      mode: 'install',
      readOnly: false,
      current: '0.1.35',
      updatedFrom: null,
      dismissed: null,
      restartWhenIdle: null,
    }
    const root = await mount(createElement(UpdateRow, { status: idleStatus }))
    expect(root.find((el) => el.tagName === 'A')).toBeNull()
    const whatsNewBtn = root.find(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'What’s new',
    )
    expect(whatsNewBtn).not.toBeNull()

    await act(async () => {
      whatsNewBtn!.click()
    })
    expect(useUpdatesStore.getState().releaseNotesTarget).toEqual({
      version: '0.1.35',
      fromVersion: null,
      context: 'about',
      overDialog: true,
    })

    await unmount()

    const readyStatus: UpdateStatus = {
      ...idleStatus,
      current: '0.1.34',
      state: { kind: 'ready', version: '0.1.35' },
    }
    const readyRoot = await mount(createElement(UpdateRow, { status: readyStatus }))
    const readyWhatsNew = readyRoot.find(
      (el) => el.tagName === 'BUTTON' && el.textContent === 'What’s new',
    )
    expect(readyWhatsNew).not.toBeNull()
    await act(async () => {
      readyWhatsNew!.click()
    })
    expect(useUpdatesStore.getState().releaseNotesTarget).toEqual({
      version: '0.1.35',
      fromVersion: '0.1.34',
      context: 'pending',
      overDialog: true,
    })
  })
})
