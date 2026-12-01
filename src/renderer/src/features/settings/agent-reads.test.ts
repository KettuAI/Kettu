import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { HostRequest } from '@renderer/lib/host'

// Minimal DOM harness so React 19 `createRoot` + `useEffect` run under Vitest's node environment.
class FakeNodeBase {
  static readonly ELEMENT_NODE = 1
  static readonly TEXT_NODE = 3
  static readonly COMMENT_NODE = 8
  static readonly DOCUMENT_NODE = 9
}

class FakeDomNode extends FakeNodeBase {
  nodeType: number
  nodeName: string
  tagName: string
  ownerDocument: FakeDocument
  parentNode: FakeDomNode | null = null
  childNodes: FakeDomNode[] = []
  nodeValue: string | null = null
  style: Record<string, string> = {}

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName.toUpperCase()
    this.tagName = this.nodeName
    this.ownerDocument = ownerDocument
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null
    const index = this.parentNode.childNodes.indexOf(this)
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null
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
    const index = this.childNodes.indexOf(before)
    child.parentNode = this
    if (index === -1) this.childNodes.push(child)
    else this.childNodes.splice(index, 0, child)
    return child
  }
  removeChild(child: FakeDomNode): FakeDomNode {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeDocument extends FakeNodeBase {
  nodeType = FakeNodeBase.DOCUMENT_NODE
  nodeName = '#document'
  documentElement: FakeDomNode
  body: FakeDomNode
  activeElement: FakeDomNode | null = null
  defaultView: Record<string, unknown> | null = null

  constructor() {
    super()
    this.documentElement = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'html', this)
    this.body = new FakeDomNode(FakeNodeBase.ELEMENT_NODE, 'body', this)
    this.documentElement.appendChild(this.body)
  }

  createElement(tag: string): FakeDomNode {
    return new FakeDomNode(FakeNodeBase.ELEMENT_NODE, tag, this)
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
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'grok',
    name: 'Grok',
    harnessId: 'grok',
    harnessName: 'Grok',
    isDefault: true,
    registered: true,
    uninstalled: false,
    uninstallCommand: null,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.97',
    package: null,
    release: null,
    signIn: 'unknown',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    reason: null,
    installNotice: null,
    installUrl: null,
    progress: [],
    launchCommand: 'grok agent stdio',
    binaryOverride: null,
    binaryCommand: 'grok',
    program: { command: 'grok', onPath: true },
    unusedProgram: null,
    binaryPath: 'C:\\npm\\grok.cmd',
    update: null,
    updateCheckedAt: 1_000,
    automatic: null,
    versionWarning: null,
    failedVersion: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: {
      command: 'grok',
      installed: { path: 'C:\\npm\\grok.cmd', version: '1.0.97', variable: null, problem: null },
      method: 'npm',
      update: null,
      checkable: true,
    },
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
      reports: true,
      context: false,
      liveContext: false,
      account: true,
      mcpHttp: true,
      prompt: { image: true, audio: false, embeddedContext: true },
    },
    ...overrides,
  }
}

function stubBrowserGlobals() {
  const doc = new FakeDocument()
  const storage = new Map<string, string>()
  const neverSettle = new Promise(() => {})
  class FakeIFrame extends FakeDomNode {}
  const win = {
    document: doc,
    HTMLIFrameElement: FakeIFrame,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    kettu: {
      platform: 'win32',
      client: 'desktop',
      systemLocale: 'en',
      hostPlatform: () => 'win32',
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: vi.fn(() => neverSettle),
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(() => neverSettle),
        update: vi.fn(() => neverSettle),
        onChanged: () => () => {},
      },
    },
  }
  doc.defaultView = win
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('Node', FakeNodeBase)
  vi.stubGlobal('Element', FakeDomNode)
  vi.stubGlobal('HTMLElement', FakeDomNode)
  vi.stubGlobal('HTMLIFrameElement', FakeIFrame)
  vi.stubGlobal('Document', FakeDocument)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', win)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  return { doc }
}

let activeRoot: Root | null = null

afterEach(async () => {
  if (activeRoot) {
    const root = activeRoot
    activeRoot = null
    await act(async () => {
      root.unmount()
    })
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function setupHarness(
  initial: AgentStatus,
  onRefreshAccount: (
    params: { agentId: string; force?: boolean },
    emit: (next: AgentStatus) => void,
  ) => Promise<void>,
) {
  vi.resetModules()
  const { doc } = stubBrowserGlobals()
  const { createAgentsStore } = await import('@renderer/stores/agents')
  const { HostScopeContext, LOCAL_SCOPE } = await import('@renderer/stores/host-scope')
  const { useAgentReads } = await import('./agent-helpers')

  const refreshCalls: Array<{ agentId: string; force?: boolean }> = []
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === 'agents.refreshAccount') {
      const typed = params as { agentId: string; force?: boolean }
      refreshCalls.push(typed)
      if (refreshCalls.length > 10) return undefined
      await onRefreshAccount(typed, (next) => store.getState().setOne(next))
      return undefined
    }
    if (method === 'agents.details') {
      return {
        command: null,
        program: null,
        adapter: null,
        config: [],
      }
    }
    throw new Error(`unexpected request ${method}`)
  }) as unknown as HostRequest

  const store = createAgentsStore(request)
  store.getState().setAll([initial])
  const scope = { ...LOCAL_SCOPE, request, useAgentsStore: store }

  const readings: boolean[] = []
  function Probe({ agentId }: { agentId: AgentStatus['id'] }) {
    const status = store((state) => state.byId[agentId])!
    const reading = useAgentReads(status, { force: status.signIn === 'required' })
    readings.push(reading)
    return createElement('span', null, reading ? 'reading' : 'idle')
  }

  const container = doc.createElement('div')
  doc.body.appendChild(container)
  activeRoot = createRoot(container as unknown as Element)

  const mount = async (agentId: AgentStatus['id']) => {
    await act(async () => {
      activeRoot!.render(
        createElement(
          HostScopeContext.Provider,
          { value: scope },
          createElement(Probe, { agentId }),
        ),
      )
    })
  }

  return { store, container, refreshCalls, readings, mount }
}

describe('useAgentReads', () => {
  it('does not enter a refresh feedback loop or stick in reading when signIn flips during refresh', async () => {
    const initial = makeStatus({ signIn: 'unknown' })
    const { container, refreshCalls, mount } = await setupHarness(
      initial,
      async (_params, emit) => {
        // Simulate a backend refresh that emits signed-in and then flips to required.
        emit(
          makeStatus({
            signIn: 'signed-in',
            account: { kind: 'api_key', label: 'xAI API key', email: null },
          }),
        )
        await Promise.resolve()
        emit(makeStatus({ signIn: 'required', account: null }))
        await Promise.resolve()
      },
    )

    await mount('grok')

    expect(refreshCalls).toEqual([{ agentId: 'grok' }])
    expect(container.textContent).toBe('idle')
  })

  it('sends a single forced refresh when opening a sign-in-required agent and settles once signed in', async () => {
    const initial = makeStatus({ signIn: 'required', account: null })
    const { container, refreshCalls, mount } = await setupHarness(
      initial,
      async (_params, emit) => {
        emit(
          makeStatus({
            signIn: 'signed-in',
            account: { kind: 'api_key', label: 'xAI API key', email: null },
          }),
        )
        await Promise.resolve()
      },
    )

    await mount('grok')

    expect(refreshCalls).toEqual([{ agentId: 'grok', force: true }])
    expect(container.textContent).toBe('idle')
  })

  it('re-reads with the new agent force flag when switching agentId on the same component', async () => {
    const grok = makeStatus({
      id: 'grok',
      signIn: 'signed-in',
      account: { kind: 'api_key', label: 'xAI API key', email: null },
    })
    const codex = makeStatus({
      id: 'codex',
      name: 'Codex',
      harnessId: 'codex',
      harnessName: 'Codex',
      signIn: 'required',
      account: null,
    })
    const { store, container, refreshCalls, mount } = await setupHarness(grok, async () => {
      await Promise.resolve()
    })
    store.getState().setOne(codex)

    await mount('grok')
    expect(refreshCalls).toEqual([{ agentId: 'grok' }])
    expect(container.textContent).toBe('idle')

    await mount('codex')
    expect(refreshCalls).toEqual([{ agentId: 'grok' }, { agentId: 'codex', force: true }])
    expect(container.textContent).toBe('idle')
  })
})
