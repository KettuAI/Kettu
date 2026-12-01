import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type {
  AgentOptions,
  AgentStatus,
  AutoCompactSettings,
  CodebuddySettings,
} from '@shared/agent-host'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { HostRequest } from '@renderer/lib/host'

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
  attributes: Map<string, string>
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  hasAttribute(name: string): boolean
  appendChild(child: FakeNode): FakeNode
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode
  removeChild(child: FakeNode): FakeNode
  addEventListener(): void
  removeEventListener(): void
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
  navigator: { userAgent: string }
  HTMLElement: typeof FakeElementBase
  SVGElement: typeof FakeElementBase
  Element: typeof FakeElementBase
  Node: typeof FakeNodeBase
  Document: typeof FakeDocumentBase
  HTMLIFrameElement: typeof FakeElementBase
  matchMedia: () => {
    matches: boolean
    addEventListener: () => void
    removeEventListener: () => void
  }
  getComputedStyle: () => {
    animationName: string
    animationDuration: string
    transitionDuration: string
    transitionProperty: string
    getPropertyValue: () => string
  }
  addEventListener(): void
  removeEventListener(): void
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

function createFakeDom(kettu: Record<string, unknown>): {
  window: FakeWindow
  document: FakeDocument
  container: FakeNode
} {
  const makeNode = (
    nodeType: number,
    nodeName: string,
    owner: FakeDocument | null,
    tagName?: string,
    namespaceURI?: string,
  ): FakeNode => {
    const childNodes: FakeNode[] = []
    const attributes = new Map<string, string>()
    const node: FakeNode = {
      nodeType,
      nodeName,
      ...(tagName ? { tagName } : {}),
      ...(namespaceURI ? { namespaceURI } : {}),
      childNodes,
      parentNode: null,
      ownerDocument: owner,
      style: {
        setProperty(name: string, value: string) {
          ;(this as Record<string, unknown>)[name] = value
        },
        removeProperty(name: string) {
          delete (this as Record<string, unknown>)[name]
        },
      },
      attributes,
      setAttribute(name, value) {
        attributes.set(name, String(value))
      },
      removeAttribute(name) {
        attributes.delete(name)
      },
      getAttribute(name) {
        return attributes.get(name) ?? null
      },
      hasAttribute(name) {
        return attributes.has(name)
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
      getBoundingClientRect() {
        return { width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24, x: 0, y: 0 }
      },
      getAnimations() {
        return []
      },
      getRootNode() {
        return owner ?? node
      },
      contains() {
        return false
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

  const fakeDoc: FakeDocument = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null as unknown as FakeNode,
    head: null as unknown as FakeNode,
    body: null as unknown as FakeNode,
    defaultView: null as unknown as FakeWindow,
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
      const t = makeNode(3, '#text', fakeDoc)
      t.nodeValue = text
      return t
    },
    createComment(text) {
      const c = makeNode(8, '#comment', fakeDoc)
      c.nodeValue = text
      return c
    },
    querySelector() {
      return null
    },
    querySelectorAll() {
      return []
    },
    addEventListener() {},
    removeEventListener() {},
  }

  const fakeWin: FakeWindow = {
    document: fakeDoc,
    navigator: { userAgent: 'vitest-node' },
    HTMLElement: FakeElementBase,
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
    getComputedStyle: () => ({
      animationName: 'none',
      animationDuration: '0s',
      transitionDuration: '0s',
      transitionProperty: 'none',
      getPropertyValue: () => '',
    }),
    addEventListener() {},
    removeEventListener() {},
    kettu,
  }

  fakeDoc.defaultView = fakeWin
  fakeDoc.documentElement = fakeDoc.createElement('html')
  fakeDoc.head = fakeDoc.createElement('head')
  fakeDoc.body = fakeDoc.createElement('body')
  fakeDoc.documentElement.appendChild(fakeDoc.head)
  fakeDoc.documentElement.appendChild(fakeDoc.body)
  const container = fakeDoc.createElement('div')
  fakeDoc.body.appendChild(container)
  return { window: fakeWin, document: fakeDoc, container }
}

function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const found: FakeNode[] = []
  const visit = (node: FakeNode) => {
    if (predicate(node)) found.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return found
}

const hostRequestMock = vi.fn()
const remoteRequestMock = vi.fn()

function stubDom() {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  const neverSettle = new Promise(() => {})
  const kettu = {
    platform: 'darwin',
    client: 'desktop',
    systemLocale: 'en',
    hostPlatform: () => 'darwin',
    agents: {
      request: (...args: unknown[]) => hostRequestMock(...args),
      onEvent: () => () => {},
      onConnection: () => () => {},
    },
    hosts: {
      request: (...args: unknown[]) => remoteRequestMock(...args),
      onChanged: () => () => {},
      onSession: () => () => {},
      status: vi.fn(() => neverSettle),
    },
    settings: {
      get: vi.fn(() => neverSettle),
      update: vi.fn(() => neverSettle),
      onChanged: () => () => {},
    },
    marketplace: {
      setKeys: vi.fn(() => neverSettle),
      setAgentEnv: vi.fn(() => neverSettle),
    },
    features: { pinnedModels: true },
  }
  const dom = createFakeDom(kettu)
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement)
  vi.stubGlobal('SVGElement', dom.window.SVGElement)
  vi.stubGlobal('Element', dom.window.Element)
  vi.stubGlobal('Node', dom.window.Node)
  vi.stubGlobal('Document', dom.window.Document)
  vi.stubGlobal('HTMLIFrameElement', dom.window.HTMLIFrameElement)
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0)
    return 0
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  return dom
}

function makeStatus(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
  const isCodebuddy = id === 'codebuddy'
  const isClaude = id === 'claude-code'
  return {
    id,
    name: isCodebuddy ? 'Codebuddy Code' : isClaude ? 'Claude Code' : 'Codex',
    harnessId: isCodebuddy ? 'codebuddy' : isClaude ? 'claude-code' : 'codex',
    harnessName: isCodebuddy ? 'Codebuddy Code' : isClaude ? 'Claude Code' : 'Codex',
    isDefault: true,
    registered: true,
    uninstalled: false,
    uninstallCommand: null,
    hidden: false,
    disabled: false,
    apiKey: isCodebuddy ? { set: false, providers: false } : null,
    state: 'available',
    version: isCodebuddy ? '2.188.0' : '1.0.0',
    package: null,
    release: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    limitsReason: 'harness-does-not-offer',
    detail: null,
    reason: null,
    installNotice: null,
    installUrl: null,
    progress: [],
    launchCommand: isCodebuddy ? 'codebuddy --acp' : 'codex',
    binaryOverride: null,
    binaryCommand: null,
    program: { command: isCodebuddy ? 'codebuddy' : 'codex', onPath: true },
    unusedProgram: null,
    binaryPath: null,
    update: null,
    updateCheckedAt: 1_000,
    automatic: null,
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: null },
    skills: false,
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  }
}

function modelOptions(
  agentId: AgentId,
  models: Array<{ value: string; name: string }>,
): AgentOptions {
  const config: ConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: models[0]!.value,
      choices: models,
    },
  ]
  return {
    agentId,
    config,
    levels: {},
    remembered: {},
    observedAt: Date.now(),
  }
}

const CODEBUDDY_COMPACT: AutoCompactSettings = {
  unit: 'window',
  min: 100_000,
  max: 1_000_000,
  all: null,
  allOther: null,
  models: null,
  file: '/tmp/settings.json',
}

const CODEBUDDY_SITE: CodebuddySettings = {
  site: 'automatic',
  otherSite: null,
  shellOverrides: [],
}

let dom: ReturnType<typeof stubDom>
let modules: {
  createAgentsStore: typeof import('@renderer/stores/agents').createAgentsStore
  useAgentOptionsStore: typeof import('@renderer/stores/agent-options').useAgentOptionsStore
  receiveAgentOptions: typeof import('@renderer/stores/agent-options').receiveAgentOptions
  clearFirstRead: typeof import('@renderer/features/session/new-session/prepared').clearFirstRead
  shouldReadAgentOptions: typeof import('./agent-helpers').shouldReadAgentOptions
  LOCAL_SCOPE: typeof import('@renderer/stores/host-scope').LOCAL_SCOPE
  HostScopeContext: typeof import('@renderer/stores/host-scope').HostScopeContext
  section: typeof import('./agents-section')
  TooltipProvider: typeof import('@renderer/components/ui/tooltip').TooltipProvider
}

const roots: Root[] = []

beforeAll(async () => {
  dom = stubDom()
  const { i18n } = await import('@renderer/lib/i18n')
  await i18n.changeLanguage('en')
  const { createAgentsStore } = await import('@renderer/stores/agents')
  const { useAgentOptionsStore, receiveAgentOptions } =
    await import('@renderer/stores/agent-options')
  const { clearFirstRead } = await import('@renderer/features/session/new-session/prepared')
  const { shouldReadAgentOptions } = await import('./agent-helpers')
  const { LOCAL_SCOPE, HostScopeContext } = await import('@renderer/stores/host-scope')
  const section = await import('./agents-section')
  const { TooltipProvider } = await import('@renderer/components/ui/tooltip')
  modules = {
    createAgentsStore,
    useAgentOptionsStore,
    receiveAgentOptions,
    clearFirstRead,
    shouldReadAgentOptions,
    LOCAL_SCOPE,
    HostScopeContext,
    section,
    TooltipProvider,
  }
}, 20_000)

afterEach(async () => {
  for (const root of roots.splice(0)) {
    flushSync(() => {
      root.unmount()
    })
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  dom.container.textContent = ''
  hostRequestMock.mockReset()
  remoteRequestMock.mockReset()
  modules.useAgentOptionsStore.setState({
    byId: {},
    loaded: true,
    hosts: {},
    error: null,
    picks: {},
    prepared: null,
    firstReads: {},
  })
})

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mountAgentPage(
  initialStatus: AgentStatus,
  requestImpl: (method: string, params: unknown) => Promise<unknown>,
  hostId: string | null = null,
) {
  const { createAgentsStore, LOCAL_SCOPE, HostScopeContext, section, TooltipProvider } = modules

  const request = vi.fn((method: string, params?: unknown) =>
    requestImpl(method, params),
  ) as unknown as HostRequest
  hostRequestMock.mockImplementation((method: string, params?: unknown) =>
    requestImpl(method, params),
  )
  remoteRequestMock.mockImplementation((_hostId: string, method: string, params?: unknown) =>
    requestImpl(method, params),
  )

  const rawAgentsStore = createAgentsStore(request)
  rawAgentsStore.getState().setAll([initialStatus])
  const useAgentsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawAgentsStore.getState>) => T) =>
      selector(rawAgentsStore.getState()),
    rawAgentsStore,
  ) as unknown as typeof rawAgentsStore

  const rawSettingsStore = create(() => ({
    settings: DEFAULT_SETTINGS,
    loaded: true,
    update: vi.fn(async () => {}),
  }))
  const useSettingsStore = Object.assign(
    <T>(selector: (state: ReturnType<typeof rawSettingsStore.getState>) => T) =>
      selector(rawSettingsStore.getState()),
    rawSettingsStore,
  ) as unknown as typeof LOCAL_SCOPE.useSettingsStore

  const scope = {
    ...LOCAL_SCOPE,
    hostId,
    request,
    useAgentsStore,
    useSettingsStore,
  }

  const root = createRoot(dom.container as unknown as Element)
  roots.push(root)

  const render = () => {
    flushSync(() => {
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(
            HostScopeContext.Provider,
            { value: scope },
            createElement(section.AgentPage, { agentId: initialStatus.id }),
          ),
        ),
      )
    })
  }

  render()
  return {
    request,
    rawAgentsStore,
    rerender: render,
    updateStatus(patch: Partial<AgentStatus>) {
      const current = rawAgentsStore.getState().byId[initialStatus.id]!
      rawAgentsStore.getState().setAll([{ ...current, ...patch }])
      render()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('Issue #3404: CodeBuddy settings duplicate auto-compact rows and model auto-refresh', () => {
  it('renders a single auto-compact row for CodeBuddy across repeated re-renders without leaking DOM or re-fetching', async () => {
    const status = makeStatus('codebuddy')
    let compactCalls = 0
    let siteCalls = 0
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const page = mountAgentPage(status, async (method) => {
        if (method === 'agents.autoCompact') {
          compactCalls += 1
          return CODEBUDDY_COMPACT
        }
        if (method === 'agents.codebuddySettings') {
          siteCalls += 1
          return CODEBUDDY_SITE
        }
        if (method === 'agents.details') {
          return { config: [], program: [] }
        }
        if (method === 'agents.refreshAccount') return undefined
        if (method === 'agents.readFirstOptions') return undefined
        if (method === 'market.mcpTerminal') return []
        return undefined
      })

      await flushMicrotasks()

      // Simulate repeated status/details updates while staying on the CodeBuddy settings page.
      page.updateStatus({ updateCheckedAt: 2_000 })
      await flushMicrotasks()
      page.updateStatus({ updateCheckedAt: 3_000 })
      await flushMicrotasks()
      page.updateStatus({ updateCheckedAt: 4_000 })
      await flushMicrotasks()

      const autoCompactRows = findAll(
        dom.container,
        (node) => node.getAttribute('data-setting-row') === 'auto-compact',
      )
      expect(autoCompactRows).toHaveLength(1)
      expect(compactCalls).toBe(1)
      expect(siteCalls).toBe(1)

      const duplicateKeyErrors = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key')),
      )
      expect(duplicateKeyErrors).toHaveLength(0)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('uses CodeBuddy window auto-compact copy while loading instead of flashing trigger copy', () => {
    const status = makeStatus('codebuddy')
    mountAgentPage(status, (method) => {
      if (method === 'agents.autoCompact' || method === 'agents.codebuddySettings') {
        return new Promise(() => {})
      }
      if (method === 'agents.details') return Promise.resolve({ config: [], program: [] })
      return Promise.resolve(undefined)
    })

    const autoCompactRow = findAll(
      dom.container,
      (node) => node.getAttribute('data-setting-row') === 'auto-compact',
    )[0]
    expect(autoCompactRow).toBeDefined()
    expect(autoCompactRow!.textContent).toContain('context size in tokens')
    expect(autoCompactRow!.textContent).not.toContain('How many tokens of a conversation')
  })

  it('assigns unique sibling keys on Claude Code configuration rows across re-renders', async () => {
    const status = makeStatus('claude-code')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let compactCalls = 0
    try {
      const page = mountAgentPage(status, async (method) => {
        if (method === 'agents.autoCompact') {
          compactCalls += 1
          return {
            unit: 'window',
            min: 100_000,
            max: 1_000_000,
            all: null,
            allOther: null,
            models: [],
            file: '/tmp/claude.json',
          }
        }
        if (method === 'agents.claudeSettings') {
          return {
            defaultWindow: null,
            compact: [],
            promptCacheTtl: null,
            file: '/tmp/claude.json',
          }
        }
        if (method === 'agents.details') return { config: [], program: [] }
        if (method === 'market.mcpTerminal') return []
        return undefined
      })

      await flushMicrotasks()
      page.updateStatus({ updateCheckedAt: 2_000 })
      await flushMicrotasks()

      expect(
        findAll(dom.container, (node) => node.getAttribute('data-setting-row') === 'auto-compact'),
      ).toHaveLength(1)
      expect(
        findAll(dom.container, (node) => node.getAttribute('data-setting-row') === 'start-mode'),
      ).toHaveLength(1)
      expect(compactCalls).toBe(1)

      const duplicateKeyErrors = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key')),
      )
      expect(duplicateKeyErrors).toHaveLength(0)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('automatically triggers first options discovery for a newly added agent on its settings page', async () => {
    const status = makeStatus('codex')
    const readFirstCalls: AgentId[] = []

    const page = mountAgentPage(status, async (method, params) => {
      if (method === 'agents.readFirstOptions') {
        const agentId = (params as { agentId: AgentId }).agentId
        readFirstCalls.push(agentId)
        modules.receiveAgentOptions(
          modelOptions(agentId, [
            { value: 'gpt-5', name: 'GPT-5' },
            { value: 'gpt-5-mini', name: 'GPT-5 Mini' },
          ]),
          null,
        )
        return undefined
      }
      if (method === 'agents.autoCompact') {
        return {
          unit: 'trigger',
          min: 10_000,
          max: 1_000_000,
          all: null,
          allOther: null,
          models: null,
          file: null,
        }
      }
      if (method === 'agents.details') return { config: [], program: [] }
      if (method === 'market.mcpTerminal') return []
      return undefined
    })

    await flushMicrotasks()
    page.rerender()

    expect(readFirstCalls).toEqual(['codex'])
    const favorites = findAll(
      dom.container,
      (node) => node.getAttribute('data-setting-row') === 'favorite-models',
    )
    expect(favorites).toHaveLength(1)
    expect(dom.container.textContent).toContain('GPT-5')
    expect(dom.container.textContent).toContain('GPT-5 Mini')
  })

  it('waits until a newly added agent finishes signing in before discovering its models', async () => {
    const status = makeStatus('codex', { signIn: 'required' })
    const readFirstCalls: AgentId[] = []

    const page = mountAgentPage(status, async (method, params) => {
      if (method === 'agents.readFirstOptions') {
        readFirstCalls.push((params as { agentId: AgentId }).agentId)
        return undefined
      }
      if (method === 'agents.autoCompact') {
        return {
          unit: 'trigger',
          min: 10_000,
          max: 1_000_000,
          all: null,
          allOther: null,
          models: null,
          file: null,
        }
      }
      if (method === 'agents.details') return { config: [], program: [] }
      if (method === 'market.mcpTerminal') return []
      return undefined
    })

    await flushMicrotasks()
    expect(readFirstCalls).toEqual([])

    page.updateStatus({ signIn: 'signed-in' })
    await flushMicrotasks()
    expect(readFirstCalls).toEqual(['codex'])
  })

  it('guards automatic options discovery against disabled, uninstalled, or already-known agents', () => {
    const ready = makeStatus('codex')
    expect(modules.shouldReadAgentOptions({ status: ready, entry: undefined, loaded: true })).toBe(
      true,
    )
    expect(modules.shouldReadAgentOptions({ status: ready, entry: undefined, loaded: false })).toBe(
      false,
    )
    expect(
      modules.shouldReadAgentOptions({
        status: ready,
        entry: undefined,
        loaded: true,
        paused: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: makeStatus('codex', { disabled: true }),
        entry: undefined,
        loaded: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: makeStatus('codex', { registered: false }),
        entry: undefined,
        loaded: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: makeStatus('codex', { state: 'not-installed' }),
        entry: undefined,
        loaded: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: makeStatus('codex', {
          package: { name: 'codex-acp', version: '1.0.0', installed: false },
        }),
        entry: undefined,
        loaded: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: ready,
        entry: modelOptions('codex', [{ value: 'gpt-5', name: 'GPT-5' }]),
        loaded: true,
      }),
    ).toBe(false)
    expect(
      modules.shouldReadAgentOptions({
        status: ready,
        entry: { ...modelOptions('codex', [{ value: 'gpt-5', name: 'GPT-5' }]), provisional: true },
        loaded: true,
      }),
    ).toBe(true)
  })

  it('allows re-discovery after clearFirstRead resets a prior failed probe', async () => {
    const status = makeStatus('codex')
    let calls = 0
    modules.useAgentOptionsStore.setState({
      firstReads: { '\0codex': { reading: false, error: 'temporary error' } },
    })

    const page = mountAgentPage(status, async (method) => {
      if (method === 'agents.readFirstOptions') {
        calls += 1
        return undefined
      }
      if (method === 'agents.autoCompact') {
        return {
          unit: 'trigger',
          min: 10_000,
          max: 1_000_000,
          all: null,
          allOther: null,
          models: null,
          file: null,
        }
      }
      if (method === 'agents.details') return { config: [], program: [] }
      if (method === 'market.mcpTerminal') return []
      return undefined
    })

    await flushMicrotasks()
    expect(calls).toBe(0)

    modules.clearFirstRead(null, 'codex')
    page.updateStatus({ updateCheckedAt: 2_000 })
    await flushMicrotasks()
    expect(calls).toBe(0)

    // Re-mounting after re-adding an agent runs first-options discovery once cleared.
    page.updateStatus({ disabled: true })
    await flushMicrotasks()
    page.updateStatus({ disabled: false })
    await flushMicrotasks()
    expect(calls).toBe(1)
  })

  it('loads remote host cached options first and triggers first options discovery when missing', async () => {
    const status = makeStatus('codex')
    const sequence: string[] = []

    const page = mountAgentPage(
      status,
      async (method) => {
        if (method === 'agents.options') {
          sequence.push('agents.options')
          return []
        }
        if (method === 'agents.readFirstOptions') {
          sequence.push('agents.readFirstOptions')
          modules.receiveAgentOptions(
            modelOptions('codex', [{ value: 'gpt-5', name: 'GPT-5' }]),
            'remote-1',
          )
          return undefined
        }
        if (method === 'agents.autoCompact') {
          return {
            unit: 'trigger',
            min: 10_000,
            max: 1_000_000,
            all: null,
            allOther: null,
            models: null,
            file: null,
          }
        }
        if (method === 'agents.details') return { config: [], program: [] }
        return undefined
      },
      'remote-1',
    )

    await flushMicrotasks()
    page.rerender()
    await flushMicrotasks()

    expect(sequence).toEqual(['agents.options', 'agents.readFirstOptions'])
    expect(modules.useAgentOptionsStore.getState().hosts['remote-1']?.codex).toBeDefined()
  })
})
