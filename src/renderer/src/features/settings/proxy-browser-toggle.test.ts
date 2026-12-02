import { act, createElement, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import {
  DEFAULT_SETTINGS,
  type ProxySettings,
  type SettingsFile,
  type SettingsPatch,
} from '@shared/settings'

interface FakeNode {
  nodeType: number
  nodeName: string
  tagName?: string
  namespaceURI?: string
  nodeValue?: string
  childNodes: FakeNode[]
  parentNode: FakeNode | null
  ownerDocument: FakeDocument | null
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
  dataset: Record<string, string>
  attributes: Map<string, string>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  toggleAttribute(name: string, force?: boolean): boolean
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  contains(other: FakeNode | null): boolean
  scrollTo(): void
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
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
  head: FakeNode
  body: FakeNode
  defaultView: FakeWindow
  createElement(tag: string): FakeNode
  createElementNS(ns: string, tag: string): FakeNode
  createTextNode(text: string): FakeNode
  createComment(text: string): FakeNode
  querySelector(): FakeNode | null
  querySelectorAll(): FakeNode[]
  addEventListener(): void
  removeEventListener(): void
}

interface FakeWindow {
  document: FakeDocument
  navigator: { userAgent: string; languages: string[] }
  HTMLElement: typeof FakeElementBase
  HTMLInputElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  matchMedia(): { matches: boolean; addEventListener(): void; removeEventListener(): void }
  requestAnimationFrame(cb: () => void): number
  cancelAnimationFrame(): void
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  addEventListener(): void
  removeEventListener(): void
  focus(): void
  kettu: Record<string, unknown>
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
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  } = {
    setProperty(name: string, value: string) {
      ;(this as Record<string, unknown>)[name] = value
    },
    removeProperty(name: string) {
      delete (this as Record<string, unknown>)[name]
    },
  }
  dataset: Record<string, string> = {}
  scrollWidth = 0
  clientWidth = 0
  scrollLeft = 0
  offsetWidth = 0
  offsetLeft = 0
  attributes = new Map<string, string>();
  [key: string]: unknown

  constructor(name: string, nodeType: number, ownerDocument: FakeDocument | null) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeType === 1 ? name.toUpperCase() : name
    if (nodeType === 1) this.tagName = name.toUpperCase()
    this.ownerDocument = ownerDocument
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attributes.has(name)
    if (next) this.attributes.set(name, '')
    else this.attributes.delete(name)
    return next
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  querySelector(): FakeNode | null {
    return null
  }

  querySelectorAll(): FakeNode[] {
    return []
  }

  contains(other: FakeNode | null): boolean {
    let cursor: FakeNode | null = other
    while (cursor) {
      if (cursor === this) return true
      cursor = cursor.parentNode
    }
    return false
  }

  scrollTo(): void {}

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    const index = ref ? this.childNodes.indexOf(ref) : -1
    if (index >= 0) this.childNodes.splice(index, 0, child)
    else this.childNodes.push(child)
    return child
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {}

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? ''
    if (this.tagName === 'STYLE') return ''
    return this.childNodes.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (value !== '' && this.ownerDocument) {
      const text = this.ownerDocument.createTextNode(String(value))
      text.parentNode = this
      this.childNodes.push(text)
    }
  }
}

function createFakeDom(): { window: FakeWindow; document: FakeDocument } {
  const doc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    head: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
    createElement: (tag: string) => new FakeDomNode(tag, 1, doc),
    createElementNS: (ns: string, tag: string) => {
      const node = new FakeDomNode(tag, 1, doc)
      node.namespaceURI = ns
      return node
    },
    createTextNode: (text: string) => {
      const node = new FakeDomNode('#text', 3, doc)
      node.nodeValue = String(text)
      return node
    },
    createComment: (text: string) => {
      const node = new FakeDomNode('#comment', 8, doc)
      node.nodeValue = String(text)
      return node
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const html = new FakeDomNode('html', 1, doc)
  const head = new FakeDomNode('head', 1, doc)
  const body = new FakeDomNode('body', 1, doc)
  html.appendChild(head)
  html.appendChild(body)
  doc.documentElement = html
  doc.head = head
  doc.body = body

  const win: FakeWindow = {
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', languages: ['en'] },
    HTMLElement: FakeElementBase,
    HTMLInputElement: FakeElementBase,
    SVGElement: FakeElementBase,
    Element: FakeElementBase,
    Node: FakeNodeBase,
    Document: FakeDocumentBase,
    HTMLIFrameElement: FakeElementBase,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    requestAnimationFrame: (cb: () => void) => {
      cb()
      return 1
    },
    cancelAnimationFrame: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      systemLocale: 'en',
      hostPlatform: () => 'darwin',
      settings: {
        get: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
        update: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
        onChanged: () => () => {},
      },
    },
  }
  doc.defaultView = win
  return { window: win, document: doc }
}

function findNodes(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const result: FakeNode[] = []
  const visit = (node: FakeNode): void => {
    if (predicate(node)) result.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return result
}

function reactPropsOf(node: FakeNode): Record<string, unknown> {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'))
  return key ? ((node[key] as Record<string, unknown>) ?? {}) : {}
}

describe('Settings > Advanced > Proxy > Apply to built-in browser (#3546)', () => {
  const dom = createFakeDom()
  let i18nMod: typeof import('@renderer/lib/i18n')
  let hostScopeMod: typeof import('@renderer/stores/host-scope')
  let modelMod: typeof import('./model')
  let sectionsMod: typeof import('./sections')
  let container: FakeNode
  let root: Root | null = null

  beforeAll(async () => {
    vi.resetModules()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.stubGlobal('__KETTU_HOSTED__', false)
    vi.stubGlobal('__KETTU_ACCOUNT_URL__', '')
    vi.stubGlobal('__KETTU_RELAY_URL__', '')
    vi.stubGlobal('__KETTU_REGION_KEYS__', [])
    vi.stubGlobal('window', dom.window)
    vi.stubGlobal('document', dom.document)
    vi.stubGlobal('navigator', dom.window.navigator)
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement)
    vi.stubGlobal('SVGElement', dom.window.SVGElement)
    vi.stubGlobal('Element', dom.window.Element)
    vi.stubGlobal('Node', dom.window.Node)
    vi.stubGlobal('Document', dom.window.Document)
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame)
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
    vi.stubGlobal('getComputedStyle', () => ({ paddingLeft: '0', paddingRight: '0' }))
    ;[i18nMod, hostScopeMod, modelMod, sectionsMod] = await Promise.all([
      import('@renderer/lib/i18n'),
      import('@renderer/stores/host-scope'),
      import('./model'),
      import('./sections'),
    ])
  })

  beforeEach(async () => {
    await i18nMod.i18n.changeLanguage('en')
    container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount()
      })
      root = null
    }
    if (container.parentNode) container.parentNode.removeChild(container)
  })

  afterAll(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  function makeScope(
    proxy: ProxySettings,
    hostId: string | null = null,
  ): {
    scope: import('@renderer/stores/host-scope').HostScope
    patches: SettingsPatch[]
  } {
    const patches: SettingsPatch[] = []
    const settingsFile: SettingsFile = { ...structuredClone(DEFAULT_SETTINGS), proxy }
    const store = create<{
      settings: SettingsFile
      loaded: boolean
      update: (patch: SettingsPatch) => Promise<void>
    }>((set, get) => ({
      settings: settingsFile,
      loaded: true,
      update: async (patch: SettingsPatch) => {
        patches.push(patch)
        if (patch.proxy) {
          set({ settings: { ...get().settings, proxy: patch.proxy } })
        }
      },
    }))
    const scope: import('@renderer/stores/host-scope').HostScope = {
      ...hostScopeMod.LOCAL_SCOPE,
      hostId,
      useSettingsStore: store as unknown as typeof hostScopeMod.LOCAL_SCOPE.useSettingsStore,
    }
    return { scope, patches }
  }

  function renderStaticProxy(proxy: ProxySettings, hostId: string | null = null): string {
    const { scope } = makeScope(proxy, hostId)
    return renderToStaticMarkup(
      createElement(
        hostScopeMod.HostScopeContext.Provider,
        { value: scope },
        createElement(sectionsMod.Proxy, { label: createElement('span', null, 'Proxy') }),
      ),
    )
  }

  async function mountProxy(
    proxy: ProxySettings,
    hostId: string | null = null,
  ): Promise<{ patches: SettingsPatch[] }> {
    const { scope, patches } = makeScope(proxy, hostId)
    root = createRoot(container as unknown as Element)
    await act(async () => {
      root!.render(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: scope },
          createElement(sectionsMod.Proxy, {
            label: createElement('span', null, 'Proxy') as ReactNode,
          }),
        ),
      )
    })
    return { patches }
  }

  it('ships synchronized English and Simplified Chinese copy and matches settings search', async () => {
    expect(enSettings.advanced.proxy.applyToBrowser.name).toBe('Apply to built-in browser')
    expect(zhSettings.advanced.proxy.applyToBrowser.name).toBe('应用到内置浏览器')
    expect(enSettings.advanced.proxy.applyToBrowser.description).toContain('Local dev servers')
    expect(zhSettings.advanced.proxy.applyToBrowser.description).toContain('本地开发服务器')

    const proxyRow = { id: 'proxy', setting: 'advanced.proxy' as const, render: () => null }
    await i18nMod.i18n.changeLanguage('en')
    expect(modelMod.matches(proxyRow, 'built-in browser')).toBe(true)
    expect(modelMod.matches(proxyRow, 'browser')).toBe(true)

    await i18nMod.i18n.changeLanguage('zh-CN')
    expect(modelMod.matches(proxyRow, '内置浏览器')).toBe(true)
    expect(modelMod.matches(proxyRow, '浏览器')).toBe(true)
  })

  it('renders the toggle only for custom proxy on local desktop in both en and zh-CN', async () => {
    // Hidden in environment mode.
    const envHtml = renderStaticProxy({ mode: 'environment' })
    expect(envHtml).not.toContain('role="switch"')
    expect(envHtml).not.toContain('Apply to built-in browser')

    // Visible and unchecked by default in custom mode.
    const customOffHtml = renderStaticProxy({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
    })
    expect(customOffHtml).toContain('Apply to built-in browser')
    expect(customOffHtml).toContain('role="switch"')
    expect(customOffHtml).toContain('aria-checked="false"')

    // Checked when applyToBrowser is true.
    const customOnHtml = renderStaticProxy({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '.internal',
      applyToBrowser: true,
    })
    expect(customOnHtml).toContain('aria-checked="true"')

    // Simplified Chinese copy.
    await i18nMod.i18n.changeLanguage('zh-CN')
    const zhHtml = renderStaticProxy({
      mode: 'custom',
      url: 'http://127.0.0.1:7890',
      noProxy: '',
    })
    expect(zhHtml).toContain('应用到内置浏览器')

    // Hidden when configuring a remote host.
    await i18nMod.i18n.changeLanguage('en')
    const remoteHtml = renderStaticProxy(
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      'remote-mac',
    )
    expect(remoteHtml).not.toContain('role="switch"')
    expect(remoteHtml).not.toContain('Apply to built-in browser')
  })

  it('supports toggling before entering a URL, saving dynamically, and restoring environment mode', async () => {
    const { patches } = await mountProxy({ mode: 'environment' })

    // Switch segmented control to Custom.
    const customBtn = findNodes(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Custom',
    )[0]!
    await act(async () => {
      ;(reactPropsOf(customBtn).onClick as () => void)()
    })

    // Toggle switch ON before typing a URL: should not show an error or send a patch yet.
    const switchBtn = () => findNodes(container, (n) => n.getAttribute('role') === 'switch')[0]!
    expect(switchBtn().getAttribute('aria-checked')).toBe('false')
    await act(async () => {
      ;(reactPropsOf(switchBtn()).onClick as () => void)()
    })
    expect(switchBtn().getAttribute('aria-checked')).toBe('true')
    expect(patches).toEqual([])
    const statusNote = findNodes(container, (n) => n.getAttribute('role') === 'status')[0]!
    expect(statusNote.getAttribute('data-invalid')).toBeNull()

    // Enter a custom proxy URL and blur: saves with applyToBrowser: true.
    const inputs = () => findNodes(container, (n) => n.tagName === 'INPUT')
    await act(async () => {
      ;(reactPropsOf(inputs()[0]!).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: 'http://127.0.0.1:7890' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(inputs()[0]!).onBlur as () => void)()
    })
    expect(patches).toEqual([
      {
        proxy: {
          mode: 'custom',
          url: 'http://127.0.0.1:7890',
          noProxy: '',
          applyToBrowser: true,
        },
      },
    ])

    // Update No proxy for and press Enter: preserves applyToBrowser: true.
    await act(async () => {
      ;(reactPropsOf(inputs()[1]!).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: 'localhost, .internal' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(inputs()[1]!).onKeyDown as (e: KeyboardEvent<HTMLInputElement>) => void)({
        key: 'Enter',
        keyCode: 13,
        nativeEvent: { isComposing: false },
      } as KeyboardEvent<HTMLInputElement>)
    })
    expect(patches.at(-1)).toEqual({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: 'localhost, .internal',
        applyToBrowser: true,
      },
    })

    // Toggle switch OFF while custom proxy is active: saves immediately without applyToBrowser.
    await act(async () => {
      ;(reactPropsOf(switchBtn()).onClick as () => void)()
    })
    expect(switchBtn().getAttribute('aria-checked')).toBe('false')
    expect(patches.at(-1)).toEqual({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: 'localhost, .internal',
      },
    })

    // Toggle switch back ON: saves immediately with applyToBrowser: true.
    await act(async () => {
      ;(reactPropsOf(switchBtn()).onClick as () => void)()
    })
    expect(switchBtn().getAttribute('aria-checked')).toBe('true')
    expect(patches.at(-1)).toEqual({
      proxy: {
        mode: 'custom',
        url: 'http://127.0.0.1:7890',
        noProxy: 'localhost, .internal',
        applyToBrowser: true,
      },
    })

    // Switch back to Use the environment: collapses fields and restores environment mode.
    const envBtn = findNodes(
      container,
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Use the environment',
    )[0]!
    await act(async () => {
      ;(reactPropsOf(envBtn).onClick as () => void)()
    })
    expect(patches.at(-1)).toEqual({ proxy: { mode: 'environment' } })
    expect(findNodes(container, (n) => n.getAttribute('role') === 'switch')).toHaveLength(0)
  })

  it('omits applyToBrowser in remote-host patches when disabled and preserves it when enabled', async () => {
    const first = await mountProxy(
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '' },
      'remote-mac',
    )
    expect(findNodes(container, (n) => n.getAttribute('role') === 'switch')).toHaveLength(0)

    const urlInput = findNodes(container, (n) => n.tagName === 'INPUT')[0]!
    await act(async () => {
      ;(reactPropsOf(urlInput).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: 'http://127.0.0.1:7891' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(urlInput).onBlur as () => void)()
    })
    expect(first.patches).toEqual([
      { proxy: { mode: 'custom', url: 'http://127.0.0.1:7891', noProxy: '' } },
    ])
    expect('applyToBrowser' in (first.patches[0]!.proxy as Record<string, unknown>)).toBe(false)

    // Unmount and verify preserving an already-enabled remote setting.
    await act(async () => {
      root!.unmount()
    })
    root = null

    const second = await mountProxy(
      { mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: '', applyToBrowser: true },
      'remote-mac',
    )
    const remoteInput = findNodes(container, (n) => n.tagName === 'INPUT')[0]!
    await act(async () => {
      ;(reactPropsOf(remoteInput).onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
        target: { value: 'http://127.0.0.1:7892' },
      } as ChangeEvent<HTMLInputElement>)
    })
    await act(async () => {
      ;(reactPropsOf(remoteInput).onBlur as () => void)()
    })
    expect(second.patches).toEqual([
      {
        proxy: {
          mode: 'custom',
          url: 'http://127.0.0.1:7892',
          noProxy: '',
          applyToBrowser: true,
        },
      },
    ])
  })
})
