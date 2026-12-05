import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { IDLE_CONTROL } from '@shared/control'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  WebContentsView: class {},
  app: { isPackaged: false, getPath: () => '/tmp' },
  session: {},
  shell: {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const { ExternalBrowserManager } = await import('./external')
const { BrowserTools } = await import('./tools')
import type { BrowserViews } from './views'

interface MockTarget {
  targetId: string
  type: 'page'
  title: string
  url: string
}

class MockChromeCdpServer {
  private readonly wss: WebSocketServer
  private readonly sockets = new Set<WebSocket>()
  readonly targets = new Map<string, MockTarget>()
  readonly sessions = new Map<string, string>() // sessionId -> targetId
  readonly commands: { sessionId?: string; method: string; params: Record<string, unknown> }[] = []
  private nextTarget = 1
  private nextSession = 1
  port = 0

  constructor() {
    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    this.wss.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          id: number
          method: string
          params?: Record<string, unknown>
          sessionId?: string
        }
        const params = msg.params ?? {}
        this.commands.push({ sessionId: msg.sessionId, method: msg.method, params })
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: msg.id, result }))

        if (!msg.sessionId) {
          switch (msg.method) {
            case 'Browser.getVersion':
              return reply({
                product: 'Chrome/146.0.0.0',
                protocolVersion: '1.3',
                userAgent: 'Chrome',
              })
            case 'Target.setDiscoverTargets':
              return reply({})
            case 'Target.getTargets':
              return reply({ targetInfos: [...this.targets.values()] })
            case 'Target.createTarget': {
              const targetId = `t-${this.nextTarget++}`
              const info: MockTarget = {
                targetId,
                type: 'page',
                title: 'New Tab',
                url: String(params.url ?? 'about:blank'),
              }
              this.targets.set(targetId, info)
              this.broadcast({ method: 'Target.targetCreated', params: { targetInfo: info } })
              return reply({ targetId })
            }
            case 'Target.attachToTarget': {
              const targetId = String(params.targetId)
              const sessionId = `cdp-s-${this.nextSession++}`
              this.sessions.set(sessionId, targetId)
              return reply({ sessionId })
            }
            case 'Target.detachFromTarget': {
              const sessionId = String(params.sessionId)
              const targetId = this.sessions.get(sessionId)
              this.sessions.delete(sessionId)
              this.broadcast({
                method: 'Target.detachedFromTarget',
                params: { sessionId, targetId },
              })
              return reply({})
            }
            case 'Target.activateTarget':
              return reply({})
            case 'Target.closeTarget': {
              const targetId = String(params.targetId)
              this.targets.delete(targetId)
              this.broadcast({ method: 'Target.targetDestroyed', params: { targetId } })
              return reply({ success: true })
            }
            default:
              return reply({})
          }
        }

        const targetId = this.sessions.get(msg.sessionId)
        const target = targetId ? this.targets.get(targetId) : undefined
        switch (msg.method) {
          case 'Page.navigate': {
            const url = String(params.url ?? 'about:blank')
            if (target) {
              target.url = url
              target.title = `Title of ${new URL(url).hostname}`
            }
            reply({ frameId: 'f1', loaderId: 'l1' })
            this.broadcast({
              sessionId: msg.sessionId,
              method: 'Page.frameNavigated',
              params: { frame: { id: 'f1', url, loaderId: 'l1' } },
            })
            this.broadcast({
              sessionId: msg.sessionId,
              method: 'Page.loadEventFired',
              params: {},
            })
            return
          }
          case 'Page.getFrameTree':
            return reply({
              frameTree: { frame: { id: 'f1', loaderId: 'l1', url: target?.url ?? 'about:blank' } },
            })
          case 'Page.createIsolatedWorld':
            return reply({ executionContextId: 7 })
          case 'Accessibility.getFullAXTree':
            return reply({
              nodes: [
                {
                  nodeId: '1',
                  role: { value: 'RootWebArea' },
                  name: { value: target?.title ?? 'Page' },
                  childIds: ['2'],
                },
                {
                  nodeId: '2',
                  parentId: '1',
                  role: { value: 'button' },
                  name: { value: 'Export CSV' },
                  backendDOMNodeId: 42,
                },
              ],
            })
          case 'Runtime.evaluate':
            return reply({ result: { type: 'string', value: 'ok' } })
          default:
            return reply({})
        }
      })
    })
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.wss.once('listening', resolve))
    const addr = this.wss.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return `ws://127.0.0.1:${this.port}/devtools/browser/test-id`
  }

  broadcast(payload: Record<string, unknown>): void {
    const raw = JSON.stringify(payload)
    for (const socket of this.sockets) socket.send(raw)
  }

  emitBinding(sessionId: string, name: string, payload: string): void {
    this.broadcast({
      sessionId,
      method: 'Runtime.bindingCalled',
      params: { name, payload },
    })
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }
}

function makeFakeViews(opts: { readOnly?: boolean; allowOrigins?: boolean } = {}): BrowserViews {
  const views = {
    hasWindow: () => false,
    isReadOnly: () => opts.readOnly ?? false,
    agentTab: () => null,
    tabContents: () => null,
    setDriving: vi.fn(),
    setProject: vi.fn(),
    setOriginWait: vi.fn(),
    userTabFor: () => null,
    allowTab: vi.fn(),
    readyAgentTab: vi.fn(async () => {}),
    checkOrigin: vi.fn(async () =>
      opts.allowOrigins === false ? ('deny' as const) : ('allow' as const),
    ),
    controlChanged: vi.fn(),
    acted: vi.fn(),
  }
  return views as unknown as BrowserViews
}

describe('ExternalBrowserManager + BrowserTools (Chrome AutoConnect)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup(options?: {
    readOnly?: boolean
    allowOrigins?: boolean
    browserSettings?: Partial<SettingsFile['browser']>
  }) {
    const server = new MockChromeCdpServer()
    server.targets.set('priv-1', {
      targetId: 'priv-1',
      type: 'page',
      title: 'Gmail Inbox',
      url: 'https://mail.google.com',
    })
    server.targets.set('priv-2', {
      targetId: 'priv-2',
      type: 'page',
      title: 'Corporate Banking',
      url: 'https://bank.example.com',
    })
    const wsUrl = await server.start()
    cleanups.push(() => server.close())

    const settings: SettingsFile = {
      ...DEFAULT_SETTINGS,
      browser: {
        ...DEFAULT_SETTINGS.browser,
        defaultEngine: 'autoconnect',
        isolateTabs: true,
        autoTakeOverOnInteract: true,
        idleDetach: 'manual',
        ...options?.browserSettings,
      },
    }
    const views = makeFakeViews({
      readOnly: options?.readOnly,
      allowOrigins: options?.allowOrigins,
    })

    const toolsRef: { current: InstanceType<typeof BrowserTools> | null } = { current: null }
    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: '/tmp',
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      settings: () => settings,
      control: (sessionId) => toolsRef.current?.control(sessionId) ?? IDLE_CONTROL,
      isInjecting: (tabId) => toolsRef.current?.isInjecting(tabId) ?? false,
      checkOrigin: (sessionId, url) => views.checkOrigin(sessionId, url),
      watchTarget: (tabId, target) => toolsRef.current!.watch(tabId, target),
      reattachedTarget: (tabId, target) => toolsRef.current!.reattached(tabId, target),
      forgetTarget: (tabId) => toolsRef.current!.forgetTab(tabId),
      dialogOpened: (tabId, type, accepted) =>
        toolsRef.current!.dialogOpened(tabId, type, accepted),
      userTakeOver: (sessionId) => toolsRef.current!.takeOver(sessionId),
      userHandBack: (sessionId) => toolsRef.current!.handBack(sessionId),
      userAnswerAsk: (sessionId, outcome) => toolsRef.current!.answerAsk(sessionId, outcome),
      agentTabClosed: (sessionId) => toolsRef.current!.agentTabClosed(sessionId),
      onSessionState: vi.fn(),
      log: vi.fn(),
      discoverPort: async () => ({
        browserId: 'chrome',
        browserName: 'Google Chrome',
        port: server.port,
        wsPath: '/devtools/browser/test-id',
        portPath: '/tmp/DevToolsActivePort',
        wsUrl,
      }),
    })
    cleanups.push(() => external.disconnect())

    const opened = vi.fn()
    const tools = new BrowserTools({
      views,
      external,
      controlChanged: vi.fn(),
      opened,
      log: vi.fn(),
    })
    toolsRef.current = tools

    return { server, settings, views, external, tools, opened }
  }

  it('runs browser_navigate, browser_tabs and browser_resize over CDP while hiding private Chrome tabs', async () => {
    const { server, external, tools, opened } = await setup()

    // Even before navigating, browser_tabs(list) must hide the 2 private Chrome tabs.
    const emptyList = await tools.call(1, 's1', 'browser_tabs', { action: 'list' })
    expect('result' in emptyList).toBe(true)
    if ('result' in emptyList) {
      expect(emptyList.result.value.tabs).toEqual([])
    }
    expect(external.sessionState('s1').privateTabCount).toBe(2)

    // Navigate creates a Kettu-owned Chrome tab and returns an AXTree snapshot without auto-opening the side panel.
    const nav = await tools.call(2, 's1', 'browser_navigate', {
      url: 'https://dashboard.stripe.com/invoices',
    })
    expect('result' in nav).toBe(true)
    expect(opened).not.toHaveBeenCalled()
    if ('result' in nav) {
      expect(String(nav.result.value.snapshot)).toContain('Export CSV')
    }

    // Only the 1 Kettu-owned tab is visible to the agent; the 2 private tabs stay hidden.
    const listed = await tools.call(3, 's1', 'browser_tabs', { action: 'list' })
    expect('result' in listed).toBe(true)
    if ('result' in listed) {
      const tabs = listed.result.value.tabs as { url: string }[]
      expect(tabs).toHaveLength(1)
      expect(tabs[0]?.url).toContain('dashboard.stripe.com')
    }

    // Explicitly sharing a private tab exposes only that shared tab, and revoking hides it again.
    await external.shareTab('s1', 'priv-1')
    const afterShare = await tools.call(4, 's1', 'browser_tabs', { action: 'list' })
    expect('result' in afterShare && (afterShare.result.value.tabs as unknown[]).length).toBe(2)

    await external.revokeTab('s1', 'priv-1')
    const afterRevoke = await tools.call(5, 's1', 'browser_tabs', { action: 'list' })
    expect('result' in afterRevoke && (afterRevoke.result.value.tabs as unknown[]).length).toBe(1)

    // Real Chrome resize: phone sets mobile metrics, desktop clears device metrics override.
    await tools.call(6, 's1', 'browser_resize', { size: 'phone' })
    expect(server.commands.some((c) => c.method === 'Emulation.setDeviceMetricsOverride')).toBe(
      true,
    )
    await tools.call(7, 's1', 'browser_resize', { size: 'desktop' })
    expect(server.commands.some((c) => c.method === 'Emulation.clearDeviceMetricsOverride')).toBe(
      true,
    )
  })

  it('enforces origin policy, blocks never-opened schemes and blocks read-only Bot sessions', async () => {
    const { tools } = await setup({ allowOrigins: false })

    const chromeInternal = await tools.call(1, 's1', 'browser_navigate', {
      url: 'chrome://settings',
    })
    expect('error' in chromeInternal && chromeInternal.error.code).toBe('not_allowed')

    const deniedOrigin = await tools.call(2, 's1', 'browser_navigate', {
      url: 'https://example.com',
    })
    expect('error' in deniedOrigin && deniedOrigin.error.code).toBe('not_allowed')

    const bot = await setup({ readOnly: true })
    const botAttempt = await bot.tools.call(1, 'bot-1', 'browser_navigate', {
      url: 'http://localhost:3000',
    })
    expect('error' in botAttempt && botAttempt.error.code).toBe('not_allowed')
  })

  it('triggers automatic takeover on trusted user input and detaches on idle when configured', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { idleDetach: 'immediate' },
    })

    const nav = await tools.call(1, 's1', 'browser_navigate', {
      url: 'http://localhost:5173',
    })
    expect('result' in nav).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    const cdpSessionId = [...server.sessions.keys()][0]!
    server.emitBinding(
      cdpSessionId,
      '__kettuExternalControl',
      JSON.stringify({ type: 'user-input' }),
    )
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    tools.handBack('s1')
    expect(tools.control('s1').kind).toBe('agent')

    // Ending the turn with idleDetach: 'immediate' detaches the Chrome CDP session.
    tools.turnEnded('s1')
    expect(tools.control('s1').kind).toBe('idle')
    await vi.waitFor(() => {
      expect(external.tabTarget(external.agentTab('s1')!)).toBeNull()
    })

    // Next tool call seamlessly re-attaches without error.
    const snap = await tools.call(2, 's1', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
  })
})
