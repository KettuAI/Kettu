import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { MAX_SESSION_TABS } from '@shared/browser'
import { IDLE_CONTROL } from '@shared/control'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from './extension-framing'
import type { ExtensionTabRecord } from './extension-server'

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
  active?: boolean
  openerId?: string
}

class MockChromeCdpServer {
  private readonly wss: WebSocketServer
  private readonly sockets = new Set<WebSocket>()
  readonly targets = new Map<string, MockTarget>()
  readonly targetVisibility = new Map<string, 'visible' | 'hidden'>()
  readonly sessions = new Map<string, string>() // sessionId -> targetId
  readonly commands: { sessionId?: string; method: string; params: Record<string, unknown> }[] = []
  failNextAttachError: string | null = null
  readonly failNavigateUrls = new Map<string, string>()
  readonly redirectUrls = new Map<string, string>()
  onMouseReleased: ((sessionId: string, target: MockTarget | undefined) => void) | null = null
  onEvalFunction: ((sessionId: string, target: MockTarget | undefined, fn: string) => void) | null =
    null
  private nextTarget = 1
  private nextSession = 1
  private nextWorldId = 7
  attachGate: Promise<void> | null = null
  createWorldGate: Promise<void> | null = null
  idleOverlayGate: Promise<void> | null = null
  onIdleOverlayEntered: (() => void) | null = null
  failHeartbeatForSessions = new Set<string>()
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
              if (this.failNextAttachError) {
                const message = this.failNextAttachError
                this.failNextAttachError = null
                return socket.send(JSON.stringify({ id: msg.id, error: { code: -32000, message } }))
              }
              const targetId = String(params.targetId)
              const finishAttach = () => {
                const sessionId = `cdp-s-${this.nextSession++}`
                this.sessions.set(sessionId, targetId)
                reply({ sessionId })
              }
              if (this.attachGate) {
                void this.attachGate.then(finishAttach)
                return
              }
              return finishAttach()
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
            const requestedUrl = String(params.url ?? 'about:blank')
            const errorText = this.failNavigateUrls.get(requestedUrl)
            if (errorText) {
              return reply({ frameId: 'f1', loaderId: 'l1', errorText })
            }
            const url = this.redirectUrls.get(requestedUrl) ?? requestedUrl
            if (target) {
              target.url = url
              const parsed = URL.parse(url)
              target.title = parsed?.hostname ? `Title of ${parsed.hostname}` : url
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
          case 'Page.createIsolatedWorld': {
            const finishWorld = () => reply({ executionContextId: this.nextWorldId++ })
            if (this.createWorldGate) {
              void this.createWorldGate.then(finishWorld)
              return
            }
            return finishWorld()
          }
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
          case 'DOM.resolveNode':
            return reply({ object: { objectId: 'obj-42' } })
          case 'DOM.describeNode':
            return reply({ node: { backendNodeId: 42 } })
          case 'Runtime.callFunctionOn': {
            const fn = String(params.functionDeclaration ?? '')
            if (msg.sessionId) this.onEvalFunction?.(msg.sessionId, target, fn)
            if (fn.includes("type !== 'file'")) {
              return reply({
                result: { value: { ok: true, viaLabel: false, multiple: true, disabled: false } },
              })
            }
            return reply({ result: { value: { x: 120, y: 80, covered: null, inside: true } } })
          }
          case 'Input.dispatchMouseEvent': {
            if (params.type === 'mouseReleased' && msg.sessionId) {
              this.onMouseReleased?.(msg.sessionId, target)
            }
            return reply({})
          }
          case 'Page.captureScreenshot':
            return reply({ data: 'iVBORw0KGgo=' })
          case 'Page.reload': {
            const url = target?.url ?? 'about:blank'
            reply({})
            this.broadcast({
              sessionId: msg.sessionId,
              method: 'Page.frameNavigated',
              params: { frame: { id: 'f1', url, loaderId: 'l-reload' } },
            })
            this.broadcast({
              sessionId: msg.sessionId,
              method: 'Page.loadEventFired',
              params: {},
            })
            return
          }
          case 'Runtime.evaluate': {
            const expr = String(params.expression ?? '')
            if (expr.includes('"kind":"idle"') && this.idleOverlayGate) {
              this.onIdleOverlayEntered?.()
              const gate = this.idleOverlayGate
              void gate.then(() => reply({ result: { type: 'string', value: 'ok' } }))
              return
            }
            if (expr.includes('document.visibilityState')) {
              const vis = targetId ? this.targetVisibility.get(targetId) : undefined
              if (vis !== undefined) {
                return reply({ result: { type: 'string', value: vis } })
              }
            }
            if (
              expr.includes('__kettuExternalHeartbeat') &&
              msg.sessionId &&
              this.failHeartbeatForSessions.has(msg.sessionId)
            ) {
              return socket.send(
                JSON.stringify({
                  id: msg.id,
                  error: { code: -32000, message: 'Execution context was destroyed' },
                }),
              )
            }
            if (expr === 'globalThis') {
              return reply({
                result: { type: 'object', objectId: 'obj-global' },
              })
            }
            if (expr.includes('querySelector(sel)')) {
              return reply({
                result: { type: 'object', subtype: 'node', objectId: 'obj-file-42' },
              })
            }
            return reply({ result: { type: 'string', value: 'ok' } })
          }
          case 'DOM.setFileInputFiles':
            return reply({})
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

  emitFrameNavigated(sessionId: string, url: string): void {
    this.broadcast({
      sessionId,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'f1', url, loaderId: 'l2' } },
    })
  }

  closeConnections(): void {
    for (const socket of this.sockets) socket.close()
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }
}

class DualModeMockExtensionClient {
  private socket!: Socket
  private readonly decoder = new NativeFrameDecoder()
  private readonly reassembler = new ExtensionChunkReassembler()
  readonly tabs = new Map<number, ExtensionTabRecord>()
  readonly attachTargetIds = new Map<number, string>()
  readonly attached = new Set<number>()
  readonly events: { method: string; tabId?: number; kind?: string; cdpMethod?: string }[] = []
  readonly receivedStates: Record<string, unknown>[] = []
  readonly tabRequests: { method: string; params: Record<string, unknown> }[] = []
  private nextTabId = 200

  async connectTcp(port: number, token: string): Promise<void> {
    this.socket = createConnection({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    this.socket.on('data', (chunk: Buffer) => {
      for (const raw of this.decoder.push(chunk)) {
        const msg = this.reassembler.push(raw) as Record<string, unknown> | null
        if (!msg) continue
        if (msg.type === 'stateSync' || msg.type === 'welcome') {
          this.receivedStates.push((msg.state ?? {}) as Record<string, unknown>)
          continue
        }
        if (msg.type === 'ping') {
          this.send({ type: 'pong', ts: msg.ts })
          continue
        }
        if (msg.type === 'req') {
          this.handleReq(
            Number(msg.id),
            String(msg.method),
            (msg.params ?? {}) as Record<string, unknown>,
          )
        }
      }
    })
    this.send({ type: 'auth', token })
  }

  send(msg: object): void {
    for (const frame of encodeExtensionFrames(msg)) {
      this.socket.write(packNativeFrame(frame))
    }
  }

  hello(instanceId = 'prof-work', profileName = 'Work'): void {
    this.send({
      type: 'hello',
      instanceId,
      profileName,
      browserName: 'Vivaldi',
      browserId: 'vivaldi',
      browserVersion: '146.0.0.0',
      extensionVersion: '0.1.3',
      extensionId: 'icabonnjfbldjdjdlidaagfclkhgakhe',
    })
  }

  close(): void {
    this.socket?.destroy()
  }

  private handleReq(id: number, method: string, params: Record<string, unknown>): void {
    if (method === 'tabs.create' || method === 'tabs.focus') {
      this.tabRequests.push({ method, params })
    }
    if (method === 'tabs.list') {
      this.send({ type: 'reply', id, ok: true, result: { tabs: [...this.tabs.values()] } })
      return
    }
    if (method === 'tabs.create') {
      const tabId = this.nextTabId++
      const tab: ExtensionTabRecord = {
        tabId,
        windowId: 1,
        title: 'New Tab',
        url: String(params.url ?? 'about:blank'),
        active: params.active !== false,
        groupId: 77,
        inKettuGroup: true,
      }
      this.tabs.set(tabId, tab)
      this.send({ type: 'reply', id, ok: true, result: { tab } })
      return
    }
    if (method === 'cdp.attach') {
      const tabId = Number(params.tabId)
      this.attached.add(tabId)
      this.events.push({ method: 'cdp.attach', tabId })
      const targetId = this.attachTargetIds.get(tabId) ?? this.tabs.get(tabId)?.targetId
      this.send({
        type: 'reply',
        id,
        ok: true,
        result: { attached: true, ...(targetId ? { targetId } : {}) },
      })
      return
    }
    if (method === 'cdp.detach') {
      const tabId = Number(params.tabId)
      this.attached.delete(tabId)
      this.events.push({ method: 'cdp.detach', tabId })
      this.send({ type: 'reply', id, ok: true, result: { detached: true } })
      return
    }
    if (method === 'overlay.update') {
      const tabId = Number(params.tabId)
      const kind = String(params.kind ?? 'idle')
      this.events.push({ method: 'overlay.update', tabId, kind })
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'cdp.send') {
      const tabId = Number(params.tabId)
      const cdpMethod = String(params.method)
      const cdpParams = (params.params ?? {}) as Record<string, unknown>
      this.events.push({ method: 'cdp.send', tabId, cdpMethod })
      if (cdpMethod === 'Page.navigate') {
        const url = String(cdpParams.url ?? 'about:blank')
        const tab = this.tabs.get(tabId)
        if (tab) {
          tab.url = url
          tab.title = `Loaded: ${url}`
        }
        this.send({ type: 'reply', id, ok: true, result: { frameId: 'main' } })
        setTimeout(() => {
          this.send({
            type: 'cdpEvent',
            tabId,
            method: 'Page.frameNavigated',
            params: { frame: { id: 'main', url } },
          })
          this.send({ type: 'cdpEvent', tabId, method: 'Page.loadEventFired', params: {} })
        }, 5)
        return
      }
      if (cdpMethod === 'Accessibility.getFullAXTree') {
        this.send({
          type: 'reply',
          id,
          ok: true,
          result: {
            nodes: [
              {
                nodeId: '1',
                role: { value: 'RootWebArea' },
                name: { value: this.tabs.get(tabId)?.title ?? 'Page' },
                childIds: ['2'],
              },
              {
                nodeId: '2',
                parentId: '1',
                role: { value: 'button' },
                name: { value: 'Continue' },
                backendDOMNodeId: 42,
              },
            ],
          },
        })
        return
      }
      this.send({ type: 'reply', id, ok: true, result: {} })
      return
    }
    this.send({ type: 'reply', id, ok: true, result: { ok: true } })
  }
}

function makeFakeViews(
  opts: {
    readOnly?: boolean
    allowOrigins?: boolean
    checkOrigin?: (sessionId: string, url: string) => Promise<'allow' | 'deny' | 'timeout'>
    needsOriginApproval?: (sessionId: string, url: string) => boolean
    setStrictOrigins?: (sessionId: string, strict: boolean) => void
  } = {},
): BrowserViews {
  const views = {
    hasWindow: () => false,
    isReadOnly: () => opts.readOnly ?? false,
    agentTab: () => null,
    tabContents: () => null,
    setDriving: vi.fn(),
    setProject: vi.fn(),
    setStrictOrigins: vi.fn((sessionId: string, strict: boolean) =>
      opts.setStrictOrigins?.(sessionId, strict),
    ),
    setOriginWait: vi.fn(),
    userTabFor: () => null,
    allowTab: vi.fn(),
    readyAgentTab: vi.fn(async () => {}),
    needsOriginApproval: vi.fn((sessionId: string, url: string) =>
      opts.needsOriginApproval
        ? opts.needsOriginApproval(sessionId, url)
        : opts.allowOrigins === false,
    ),
    checkOrigin: vi.fn(async (sessionId: string, url: string) =>
      opts.checkOrigin
        ? opts.checkOrigin(sessionId, url)
        : opts.allowOrigins === false
          ? ('deny' as const)
          : ('allow' as const),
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
    checkOrigin?: (sessionId: string, url: string) => Promise<'allow' | 'deny' | 'timeout'>
    needsOriginApproval?: (sessionId: string, url: string) => boolean
    setStrictOrigins?: (sessionId: string, strict: boolean) => void
    offline?: boolean
    browserSettings?: Partial<SettingsFile['browser']>
    withExtensionHost?: boolean
    directOverlayHeartbeatMs?: number
  }) {
    const dir = options?.withExtensionHost
      ? await mkdtemp(path.join(tmpdir(), 'kettu-dual-test-'))
      : null
    if (dir) {
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
    }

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
      checkOrigin: options?.checkOrigin,
      needsOriginApproval: options?.needsOriginApproval,
      setStrictOrigins: options?.setStrictOrigins,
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
      gateControl: (sessionId) => toolsRef.current?.gateControl(sessionId) ?? Promise.resolve(),
      checkOrigin: (sessionId, url) => views.checkOrigin(sessionId, url),
      needsOriginApproval: (sessionId, url) => views.needsOriginApproval(sessionId, url),
      watchTarget: (tabId, target) => toolsRef.current!.watch(tabId, target),
      reattachedTarget: (tabId, target) => toolsRef.current!.reattached(tabId, target),
      forgetTarget: (tabId) => toolsRef.current!.forgetTab(tabId),
      dialogOpened: (tabId, type, accepted) =>
        toolsRef.current!.dialogOpened(tabId, type, accepted),
      userTakeOver: (sessionId, tabId) => toolsRef.current!.takeOver(sessionId, tabId),
      revertUserTakeOver: (sessionId, tabId) => toolsRef.current!.revertTakeOver(sessionId, tabId),
      userHandBack: (sessionId, tabId) => toolsRef.current!.handBack(sessionId, tabId),
      userAnswerAsk: (sessionId, outcome, tabId) =>
        toolsRef.current!.answerAsk(sessionId, outcome, tabId),
      agentTabClosed: (sessionId) => toolsRef.current!.agentTabClosed(sessionId),
      onSessionState: vi.fn(),
      log: vi.fn(),
      ...(options?.directOverlayHeartbeatMs !== undefined
        ? { directOverlayHeartbeatMs: options.directOverlayHeartbeatMs }
        : {}),
      ...(dir
        ? {
            registerHost: async () => ({
              hostPath: '/tmp/kettu-browser-host',
              registeredBrowsers: ['Vivaldi'],
              error: null,
            }),
            extensionServerOptions: {
              transport: 'tcp' as const,
              socketPath: path.join(dir, 'browser.sock'),
              connectFilePath: path.join(dir, 'browser-host.txt'),
            },
          }
        : {}),
      discoverPort: async () =>
        options?.offline
          ? null
          : {
              browserId: 'chrome',
              browserName: 'Google Chrome',
              port: server.port,
              wsPath: '/devtools/browser/test-id',
              portPath: '/tmp/DevToolsActivePort',
              wsUrl,
            },
    })
    if (dir) {
      await external.startExtensionHost()
      cleanups.push(() => external.shutdown())
    } else {
      cleanups.push(() => external.disconnect())
    }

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
    expect(bot.external.engineOf('bot-1')).toBe('builtin')
    const botSelectExt = await bot.tools.call(1, 'bot-1', 'browser_select_target', {
      target: 'autoconnect',
    })
    expect('error' in botSelectExt && botSelectExt.error.code).toBe('not_allowed')
    // Read-only Bot sessions resolve to built-in browser instead of driving external Chrome;
    // with no built-in window in this test harness, navigation reports unavailable and never touches Chrome.
    const botAttempt = await bot.tools.call(2, 'bot-1', 'browser_navigate', {
      url: 'http://localhost:3000',
    })
    expect('error' in botAttempt && botAttempt.error.code).toBe('unavailable')
    expect(bot.server.commands).toHaveLength(0)
  })

  it('enforces exclusive control: ignores passive user-input, locks until explicit take-over, gates agent while user holds, and detaches on idle', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { idleDetach: 'immediate' },
    })

    const nav = await tools.call(1, 's1', 'browser_navigate', {
      url: 'http://localhost:5173',
    })
    expect('result' in nav).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    const cdpSessionId = [...server.sessions.keys()][0]!

    // 历史遗留 user-input 不得自动抢权，杜绝自踢与穿透误接管。
    server.emitBinding(
      cdpSessionId,
      '__kettuExternalControl',
      JSON.stringify({ type: 'user-input' }),
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s1').kind).toBe('agent')

    // 仅显式点击「接管（take-over）」才将权限移交用户。
    server.emitBinding(
      cdpSessionId,
      '__kettuExternalControl',
      JSON.stringify({ type: 'take-over' }),
    )
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    // 用户接管期间，智能体新发起的工具调用必须挂起等待，不得执行任何网页操作。
    const cmdCountBefore = server.commands.length
    let snapResolved = false
    const pendingSnap = tools.call(2, 's1', 'browser_snapshot', {}).then((res) => {
      snapResolved = true
      return res
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(snapResolved).toBe(false)
    expect(
      server.commands.slice(cmdCountBefore).some((c) => c.method === 'Accessibility.getFullAXTree'),
    ).toBe(false)

    // 用户点击「交还（hand-back）」后，恢复智能体控制权并放行挂起调用。
    server.emitBinding(
      cdpSessionId,
      '__kettuExternalControl',
      JSON.stringify({ type: 'hand-back' }),
    )
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
    })
    const resumed = await pendingSnap
    expect('result' in resumed).toBe(true)

    // 智能体执行点击（Input.*）时，应成对开关直连覆盖层的输入通行门。
    const beforeClickIdx = server.commands.length
    const clicked = await tools.call(3, 's1', 'browser_click', { ref: 'e1' })
    expect('result' in clicked).toBe(true)
    const clickCmds = server.commands.slice(beforeClickIdx)
    const openPasses = clickCmds.filter(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('__kettuExternalSetInjecting(true)'),
    )
    const closePasses = clickCmds.filter(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('__kettuExternalSetInjecting(false)'),
    )
    expect(openPasses.length).toBeGreaterThan(0)
    expect(closePasses.length).toBe(openPasses.length)

    // 回合结束且配置 immediate 空闲断开时，自动释放 CDP 调试连接并在断开前清除护盾。
    tools.turnEnded('s1')
    expect(tools.control('s1').kind).toBe('idle')
    await vi.waitFor(() => {
      expect(external.tabTarget(external.agentTab('s1')!)).toBeNull()
    })

    // 下一回合调用应无缝重新附加调试器并正常返回快照。
    const snap = await tools.call(4, 's1', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
  })

  it('clears previous tab overlay shield when agent switches active tab via browser_tabs(select)', async () => {
    const { server, tools } = await setup()

    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:5173' })
    await tools.call(2, 's1', 'browser_tabs', { action: 'new' })
    await tools.call(3, 's1', 'browser_navigate', { url: 'http://localhost:5174' })

    const beforeSwitch = server.commands.length
    const switched = await tools.call(4, 's1', 'browser_tabs', { action: 'select', index: 0 })
    expect('result' in switched).toBe(true)

    const evals = server.commands
      .slice(beforeSwitch)
      .filter((c) => c.method === 'Runtime.evaluate')
      .map((c) => ({ sessionId: c.sessionId, expr: String(c.params.expression ?? '') }))

    // 切换后应同时向旧标签下发 idle（撤销护盾）并向新选中标签下发 agent（恢复护盾）。
    expect(evals.some((e) => e.expr.includes('"kind":"idle"'))).toBe(true)
    expect(evals.some((e) => e.expr.includes('"kind":"agent"'))).toBe(true)
  })

  it('keeps agent tabs in the background and raises only what the user opens (#9026)', async () => {
    const { server, external, tools } = await setup({ withExtensionHost: true })
    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => expect(extServer.listConnections()).toHaveLength(1))

    const directRequests = () =>
      server.commands.filter((c) =>
        ['Target.createTarget', 'Target.activateTarget', 'Page.bringToFront'].includes(c.method),
      )
    const agentWork = async (sessionId: string, firstCall: number) => {
      const calls: [string, Record<string, unknown>][] = [
        ['browser_navigate', { url: 'http://localhost:5173/' }],
        ['browser_tabs', { action: 'new' }],
        ['browser_tabs', { action: 'select', index: 0 }],
      ]
      for (const [index, [tool, args]] of calls.entries()) {
        expect('result' in (await tools.call(firstCall + index, sessionId, tool, args))).toBe(true)
      }
      const { tabs, agentTab } = external.sessionState(sessionId)
      expect(tabs).toHaveLength(2)
      expect(agentTab).toBe(tabs[0]?.id)
      return tabs[0]!.id
    }

    external.setSessionEngine('s-direct', 'autoconnect')
    const directTab = await agentWork('s-direct', 1)
    expect(directRequests().map((c) => [c.method, c.params.background])).toEqual([
      ['Target.createTarget', true],
      ['Target.createTarget', true],
    ])

    // Input to a tab that is not shown needs the emulated focus.
    const focusEmulation = 'Emulation.setFocusEmulationEnabled'
    expect(
      server.commands.filter((c) => c.method === focusEmulation).map((c) => c.params.enabled),
    ).toEqual([true, true])

    external.setSessionEngine('s-ext', 'extension')
    const extTab = await agentWork('s-ext', 11)
    expect(ext.tabRequests.map((r) => [r.method, r.params.active])).toEqual([
      ['tabs.create', false],
      ['tabs.create', false],
    ])
    expect(ext.events.filter((e) => e.cdpMethod === focusEmulation)).toHaveLength(2)

    // The user's own focus action and links still come to the front.
    server.commands.length = 0
    await external.focusTab(directTab)
    await expect(external.openLink('s-direct', 'http://localhost:6000/')).resolves.toBe(true)
    expect(directRequests().map((c) => [c.method, c.params.background])).toEqual([
      ['Target.activateTarget', undefined],
      ['Target.createTarget', false],
      ['Target.activateTarget', undefined],
    ])

    ext.tabRequests.length = 0
    await external.focusTab(extTab)
    await expect(external.openLink('s-ext', 'http://localhost:6000/')).resolves.toBe(true)
    expect(ext.tabRequests.map((r) => [r.method, r.params.active])).toEqual([
      ['tabs.focus', undefined],
      ['tabs.create', true],
      ['tabs.focus', undefined],
    ])
  })

  it('lists and switches to Chrome direct (autoconnect) via browser_targets and browser_select_target (#4814)', async () => {
    const { tools } = await setup({ browserSettings: { defaultEngine: 'builtin' } })

    const before = await tools.call(1, 's-auto', 'browser_targets', {})
    expect('result' in before).toBe(true)
    if (!('result' in before)) return
    expect(before.result.value).toMatchObject({
      engine: 'builtin',
      defaultEngine: 'builtin',
      isolated: false,
      currentTarget: { id: 'builtin', engine: 'builtin' },
      targets: [
        expect.objectContaining({
          id: 'autoconnect',
          mode: 'autoconnect',
          browserName: 'Google Chrome',
          online: false,
        }),
      ],
    })

    // 首次从 builtin 切到 autoconnect 需要审批。
    const needAllow = await tools.call(2, 's-auto', 'browser_select_target', {
      target: 'autoconnect',
    })
    expect('error' in needAllow && needAllow.error.code).toBe('needs_allow')

    // 审批后建立连接并切换成功。
    const switched = await tools.call(
      3,
      's-auto',
      'browser_select_target',
      { target: 'autoconnect' },
      '',
      undefined,
      undefined,
      { allowTarget: 'autoconnect' },
    )
    expect('result' in switched && switched.result.value).toMatchObject({
      switched: true,
      engine: 'autoconnect',
      currentTarget: { id: 'autoconnect', mode: 'autoconnect', online: true },
    })

    const after = await tools.call(4, 's-auto', 'browser_targets', {})
    expect('result' in after && after.result.value).toMatchObject({
      engine: 'autoconnect',
      currentTarget: { id: 'autoconnect', online: true },
      targets: [expect.objectContaining({ id: 'autoconnect', online: true, current: true })],
    })
  })

  it('uploads local files over Chrome direct (autoconnect) via DOM.setFileInputFiles after approval (#4602)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-autoconnect-upload-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const localFile = path.join(dir, '合同 附件.docx')
    await writeFile(localFile, Buffer.from('docx-binary-content'))

    const { server, tools } = await setup()
    const nav = await tools.call(1, 's-upload', 'browser_navigate', {
      url: 'https://upload.example.com/docs',
    })
    expect('result' in nav).toBe(true)

    const needAllow = await tools.call(2, 's-upload', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [localFile],
    })
    expect('error' in needAllow).toBe(true)
    if (!('error' in needAllow)) return
    expect(needAllow.error.code).toBe('needs_allow')
    expect(needAllow.error.upload).toMatchObject({
      site: 'upload.example.com',
      url: 'https://upload.example.com/docs',
      files: [{ name: '合同 附件.docx', size: Buffer.byteLength('docx-binary-content') }],
    })
    expect(server.commands.some((c) => c.method === 'DOM.setFileInputFiles')).toBe(false)

    const uploaded = await tools.call(
      3,
      's-upload',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [localFile] },
      '',
      undefined,
      undefined,
      { allowUpload: needAllow.error.upload!.id },
    )
    expect('result' in uploaded).toBe(true)
    const cdpUpload = server.commands.find((c) => c.method === 'DOM.setFileInputFiles')
    expect(cdpUpload?.params).toEqual({
      backendNodeId: 42,
      files: [needAllow.error.upload!.files[0]!.path],
    })
  })

  it('transfers draft external browser mode and tabs to a created session and prunes abandoned drafts (#4907)', async () => {
    const { external, server } = await setup({ browserSettings: { defaultEngine: 'builtin' } })
    const draftKey = 'new-session:/Users/dev/project-ext'
    const abandonedKey = 'new-session:/Users/dev/project-abandoned'

    server.targets.set('chrome-tab-1', {
      targetId: 'chrome-tab-1',
      type: 'page',
      title: 'Docs',
      url: 'https://docs.example.com',
    })

    external.setSessionEngine(draftKey, 'autoconnect')
    external.setSessionEngine(abandonedKey, 'autoconnect')
    await external.shareTab(draftKey, 'chrome-tab-1', { makeActive: true })
    external.setActiveSession({
      sessionId: draftKey,
      title: 'New session',
      agentName: null,
      readOnly: false,
    })

    expect(external.transferSession(draftKey, 'sess-real')).toBe(true)
    expect(external.engineOf('sess-real')).toBe('autoconnect')
    expect(external.sessionState('sess-real').tabs.map((tab) => tab.id)).toEqual(['chrome-tab-1'])
    expect(external.engineOf(draftKey)).toBe('builtin')
    expect(external.sessionState(draftKey).tabs).toEqual([])

    // Pruning via setSessions keeps the promoted real session and drops the abandoned draft.
    external.setSessions(['sess-real'])
    expect(external.engineOf('sess-real')).toBe('autoconnect')
    expect(external.engineOf(abandonedKey)).toBe('builtin')
  })

  it('opens user-clicked session links in Chrome direct, reuses matching session tabs, isolates private tabs, and falls back when offline (#4976)', async () => {
    const offlineCtx = await setup({ offline: true })
    await expect(offlineCtx.external.openLink('s-off', 'https://example.com')).resolves.toBe(false)
    expect(offlineCtx.external.sessionState('s-off').tabs).toEqual([])

    const { server, views, external } = await setup()

    for (const bad of ['javascript:alert(1)', 'chrome://settings', 'file:///etc/passwd']) {
      await expect(external.openLink('s-link', bad)).rejects.toThrow(/http or https/)
    }

    // First click with no linked tab connects lazily, opens a Chrome tab directly, and activates it
    // without attaching a debugger session or invoking agent origin approval.
    await expect(external.openLink('s-link', 'http://localhost:3000/dashboard/')).resolves.toBe(
      true,
    )
    const afterFirst = external.sessionState('s-link')
    expect(afterFirst.connected).toBe(true)
    expect(afterFirst.tabs).toHaveLength(1)
    expect(afterFirst.tabs[0]?.url).toBe('http://localhost:3000/dashboard/')
    expect(afterFirst.agentTab).toBe(afterFirst.tabs[0]?.id)
    expect(server.commands.some((c) => c.method === 'Target.attachToTarget')).toBe(false)
    expect(views.checkOrigin).not.toHaveBeenCalled()

    const firstTargetId = afterFirst.tabs[0]!.id
    expect(
      server.commands.some(
        (c) => c.method === 'Target.activateTarget' && c.params.targetId === firstTargetId,
      ),
    ).toBe(true)

    // Re-clicking the same canonical URL activates the existing session tab without creating a duplicate.
    const createsBefore = server.commands.filter((c) => c.method === 'Target.createTarget').length
    await expect(external.openLink('s-link', 'http://localhost:3000/dashboard')).resolves.toBe(true)
    expect(server.commands.filter((c) => c.method === 'Target.createTarget')).toHaveLength(
      createsBefore,
    )
    expect(external.sessionState('s-link').tabs).toHaveLength(1)

    // Clicking a URL matching a private Chrome tab creates a fresh session tab instead of exposing
    // the private tab, and preserves the session's existing agentTab.
    await expect(external.openLink('s-link', 'https://mail.google.com/')).resolves.toBe(true)
    const afterSecond = external.sessionState('s-link')
    expect(afterSecond.tabs).toHaveLength(2)
    expect(afterSecond.agentTab).toBe(firstTargetId)
    expect(afterSecond.tabs.some((tab) => tab.id === 'priv-1')).toBe(false)
  })

  it('clears stale direct-connection lastError in status() when port availability changes (#4212)', async () => {
    let available = false
    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: '/tmp',
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      settings: () => ({
        ...DEFAULT_SETTINGS,
        browser: { ...DEFAULT_SETTINGS.browser, defaultEngine: 'autoconnect' },
      }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      checkOrigin: async () => 'allow',
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      onSessionState: vi.fn(),
      log: vi.fn(),
      discoverPort: async () =>
        available
          ? {
              browserId: 'chrome',
              browserName: 'Google Chrome',
              port: 9222,
              wsPath: '/devtools/browser/test-id',
              portPath: '/tmp/DevToolsActivePort',
              wsUrl: 'ws://127.0.0.1:9222/devtools/browser/test-id',
            }
          : null,
    })
    cleanups.push(() => external.disconnect())

    const failed = await external.testConnection()
    expect(failed.connected).toBe(false)
    expect(failed.port).toBeNull()
    expect(failed.error).toContain('External Chrome is not connected')

    // While DevToolsActivePort is still absent, status() keeps the current error.
    const stillOffline = await external.status()
    expect(stillOffline.error).toContain('External Chrome is not connected')

    // Once DevToolsActivePort appears, re-probing via status() clears the stale unavailable error.
    available = true
    const ready = await external.status()
    expect(ready.connected).toBe(false)
    expect(ready.port).toBe(9222)
    expect(ready.error).toBeNull()
  })

  it('closes unreferenced owned tabs on endSessions() while preserving shared tabs, live-referenced tabs, and setSessions() detach-only behavior (#5907)', async () => {
    const { server, external, tools } = await setup()

    // s1 owns two tabs (ownedOnly and ownedSharedWithS2) and shares two user tabs (priv-1, priv-2).
    const firstNav = await tools.call(1, 's1', 'browser_navigate', {
      url: 'http://localhost:5173/s1-only',
    })
    expect('result' in firstNav).toBe(true)
    const ownedOnly = external.agentTab('s1')!

    const secondTab = await tools.call(2, 's1', 'browser_tabs', { action: 'new' })
    expect('result' in secondTab).toBe(true)
    const ownedSharedWithS2 = external.agentTab('s1')!

    await external.shareTab('s1', 'priv-1')
    await external.shareTab('s1', 'priv-2')

    // Live session s2 also references ownedSharedWithS2 and priv-2, and owns its own tab.
    await external.shareTab('s2', ownedSharedWithS2)
    await external.shareTab('s2', 'priv-2')
    const s2Nav = await tools.call(3, 's2', 'browser_navigate', {
      url: 'http://localhost:5173/s2-only',
    })
    expect('result' in s2Nav).toBe(true)
    const s2Owned = external.agentTab('s2')!

    // setSessions() reconciliation must stay detach-only and never close browser tabs.
    const thirdNav = await tools.call(4, 's-reconcile', 'browser_navigate', {
      url: 'http://localhost:5173/reconcile',
    })
    expect('result' in thirdNav).toBe(true)
    const reconciledOwned = external.agentTab('s-reconcile')!
    external.setSessions(['s1', 's2'])
    await vi.waitFor(() => {
      expect(external.tabTarget(reconciledOwned)).toBeNull()
    })
    expect(server.targets.has(reconciledOwned)).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === reconciledOwned,
      ),
    ).toBe(false)

    // Ending s1 closes its unreferenced owned tab, preserves ownedSharedWithS2 for live s2,
    // detaches priv-1 without closing it, and leaves priv-2 untouched for live s2.
    external.endSessions(['s1'])
    await vi.waitFor(() => {
      expect(server.targets.has(ownedOnly)).toBe(false)
      expect(external.tabTarget('priv-1')).toBeNull()
    })
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === ownedOnly,
      ),
    ).toBe(true)
    expect(server.targets.has(ownedSharedWithS2)).toBe(true)
    expect(external.tabTarget(ownedSharedWithS2)).not.toBeNull()
    expect(server.targets.has('priv-1')).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === 'priv-1',
      ),
    ).toBe(false)
    expect(server.targets.has('priv-2')).toBe(true)
    expect(external.tabTarget('priv-2')).not.toBeNull()
    expect(server.targets.has(s2Owned)).toBe(true)
    expect(external.sessionState('s1').tabs).toEqual([])
  })

  it('unlinks user-clicked openLink tabs on endSessions() without closing them even after agent claims them, while still closing agent-owned tabs and enforcing MAX_SESSION_TABS (#12100)', async () => {
    const { server, external, tools } = await setup()

    // 1. User clicks a link, then agent opens an owned tab in the same session.
    await expect(external.openLink('s-link-end', 'https://example.com/pr/12100')).resolves.toBe(
      true,
    )
    const clickedTabId = external.sessionState('s-link-end').tabs[0]!.id
    expect(external.tabTarget(clickedTabId)).toBeNull()

    const newOwned = await tools.call(1, 's-link-end', 'browser_tabs', { action: 'new' })
    expect('result' in newOwned).toBe(true)
    const ownedTabId = external.agentTab('s-link-end')!
    expect(ownedTabId).not.toBe(clickedTabId)

    external.endSessions(['s-link-end'])
    await vi.waitFor(() => {
      expect(server.targets.has(ownedTabId)).toBe(false)
    })
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === ownedTabId,
      ),
    ).toBe(true)
    expect(server.targets.has(clickedTabId)).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === clickedTabId,
      ),
    ).toBe(false)
    expect(external.sessionState('s-link-end').tabs).toEqual([])

    // 2. Agent can operate on a clicked-link tab directly (no needs_allow) and navigate it;
    // ending the session detaches CDP without closing the user's tab.
    await expect(
      external.openLink('s-direct-use', 'http://localhost:5173/clicked-first'),
    ).resolves.toBe(true)
    const directUseTabId = external.agentTab('s-direct-use')!

    const listed = await tools.call(2, 's-direct-use', 'browser_tabs', { action: 'list' })
    expect('result' in listed).toBe(true)
    if ('result' in listed) {
      const value = listed.result.value as { tabs: { usable: boolean; current: boolean }[] }
      expect(value.tabs).toHaveLength(1)
      expect(value.tabs[0]?.usable).toBe(true)
      expect(value.tabs[0]?.current).toBe(true)
    }
    const snap = await tools.call(3, 's-direct-use', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
    const navOnClicked = await tools.call(4, 's-direct-use', 'browser_navigate', {
      url: 'http://localhost:5173/agent-navigated',
    })
    expect('result' in navOnClicked).toBe(true)
    expect(external.agentTab('s-direct-use')).toBe(directUseTabId)
    expect(external.tabTarget(directUseTabId)).not.toBeNull()

    external.endSessions(['s-direct-use'])
    await vi.waitFor(() => {
      expect(external.tabTarget(directUseTabId)).toBeNull()
    })
    expect(server.targets.has(directUseTabId)).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === directUseTabId,
      ),
    ).toBe(false)

    // 3. Agent already owns a tab, user clicks a link, agent later selects/claims that clicked tab;
    // ending the session closes only the agent-owned tab and detaches the claimed user tab.
    const agentFirst = await tools.call(5, 's-claim', 'browser_navigate', {
      url: 'http://localhost:5173/agent-owned',
    })
    expect('result' in agentFirst).toBe(true)
    const claimOwnedId = external.agentTab('s-claim')!

    await expect(external.openLink('s-claim', 'http://localhost:5173/user-clicked')).resolves.toBe(
      true,
    )
    expect(external.agentTab('s-claim')).toBe(claimOwnedId)
    const claimClickedId = external
      .sessionState('s-claim')
      .tabs.find((t) => t.id !== claimOwnedId)!.id

    const selectClicked = await tools.call(6, 's-claim', 'browser_tabs', {
      action: 'select',
      index: 1,
    })
    expect('result' in selectClicked).toBe(true)
    expect(external.agentTab('s-claim')).toBe(claimClickedId)
    expect(external.tabTarget(claimClickedId)).not.toBeNull()
    const snapClaimed = await tools.call(7, 's-claim', 'browser_snapshot', {})
    expect('result' in snapClaimed).toBe(true)

    external.endSessions(['s-claim'])
    await vi.waitFor(() => {
      expect(server.targets.has(claimOwnedId)).toBe(false)
      expect(external.tabTarget(claimClickedId)).toBeNull()
    })
    expect(server.targets.has(claimClickedId)).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === claimClickedId,
      ),
    ).toBe(false)

    // 4. Another live session shares the clicked tab before the first ends; both endSessions leave it open.
    await expect(external.openLink('s-peer-1', 'http://localhost:5173/peer-link')).resolves.toBe(
      true,
    )
    const peerTabId = external.agentTab('s-peer-1')!
    await external.shareTab('s-peer-2', peerTabId, { makeActive: true })
    expect(external.tabTarget(peerTabId)).not.toBeNull()

    external.endSessions(['s-peer-1'])
    expect(server.targets.has(peerTabId)).toBe(true)
    expect(external.tabTarget(peerTabId)).not.toBeNull()

    external.endSessions(['s-peer-2'])
    await vi.waitFor(() => {
      expect(external.tabTarget(peerTabId)).toBeNull()
    })
    expect(server.targets.has(peerTabId)).toBe(true)
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === peerTabId,
      ),
    ).toBe(false)

    // 5. Clicked-link tabs still count toward MAX_SESSION_TABS.
    for (let i = 0; i < MAX_SESSION_TABS; i += 1) {
      await expect(external.openLink('s-limit', `https://example.com/limit-${i}`)).resolves.toBe(
        true,
      )
    }
    expect(external.sessionState('s-limit').tabs).toHaveLength(MAX_SESSION_TABS)
    await expect(external.openLink('s-limit', 'https://example.com/limit-over')).resolves.toBe(
      false,
    )
    await expect(external.openLink('s-limit', 'https://example.com/limit-0')).resolves.toBe(true)
    const overNew = await tools.call(8, 's-limit', 'browser_tabs', { action: 'new' })
    expect('error' in overNew).toBe(true)
    external.endSessions(['s-limit'])
  })

  it('rolls back newly created about:blank tabs in load() on attach or navigate failure, without closing reused tabs (#5907)', async () => {
    const { server, external } = await setup()

    // 1. Attach failure on a brand-new about:blank tab rolls it back and closes the target.
    server.failNextAttachError = 'Attach refused'
    const targetsBeforeAttachFail = new Set(server.targets.keys())
    await expect(external.load('s-attach-fail', 'http://localhost:5173/a')).rejects.toThrow(
      /Attach refused/,
    )
    expect(external.agentTab('s-attach-fail')).toBeNull()
    expect(external.sessionState('s-attach-fail').tabs).toEqual([])
    expect(new Set(server.targets.keys())).toEqual(targetsBeforeAttachFail)
    expect(server.commands.some((c) => c.method === 'Target.closeTarget')).toBe(true)

    // 2. Navigate failure on a brand-new about:blank tab rolls it back and closes the target.
    server.failNavigateUrls.set('http://localhost:5173/broken', 'net::ERR_CONNECTION_REFUSED')
    const closeCountBeforeNavFail = server.commands.filter(
      (c) => c.method === 'Target.closeTarget',
    ).length
    await expect(external.load('s-nav-fail', 'http://localhost:5173/broken')).rejects.toThrow(
      /ERR_CONNECTION_REFUSED/,
    )
    expect(external.agentTab('s-nav-fail')).toBeNull()
    expect(external.sessionState('s-nav-fail').tabs).toEqual([])
    expect(server.commands.filter((c) => c.method === 'Target.closeTarget').length).toBeGreaterThan(
      closeCountBeforeNavFail,
    )

    // 3. Navigate failure on an existing reused tab keeps the tab open and assigned to the session.
    await external.load('s-reuse', 'http://localhost:5173/ok')
    const existingTabId = external.agentTab('s-reuse')!
    expect(server.targets.has(existingTabId)).toBe(true)
    await expect(external.load('s-reuse', 'http://localhost:5173/broken')).rejects.toThrow(
      /ERR_CONNECTION_REFUSED/,
    )
    expect(external.agentTab('s-reuse')).toBe(existingTabId)
    expect(server.targets.has(existingTabId)).toBe(true)
    expect(external.sessionState('s-reuse').tabs.map((t) => t.id)).toEqual([existingTabId])
    expect(
      server.commands.some(
        (c) => c.method === 'Target.closeTarget' && c.params.targetId === existingTabId,
      ),
    ).toBe(false)
  })

  it('tears down old overlays and detaches targets cleanly across extension <-> autoconnect <-> builtin transitions (#6325)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'extension' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'Shared Page',
      url: 'https://app.example.com/shared',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(extServer.listConnections()).toHaveLength(1)
    })

    // 1. Extension mode locks tab 55 in agent state.
    await external.shareTab('s1', 'ext:prof-work:55', { makeActive: true })
    const extSnap = await tools.call(1, 's1', 'browser_snapshot', {})
    expect('result' in extSnap).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    expect(ext.attached.has(55)).toBe(true)

    // 2. Switching extension -> autoconnect via setSessionEngine must send idle BEFORE cdp.detach
    //    and drop old extension references so extension 0.1.3 stops its 2s overlay heartbeat.
    const extEventsBeforeSwitch = ext.events.length
    const switchedToDirect = external.setSessionEngine('s1', 'autoconnect')
    expect(switchedToDirect.engine).toBe('autoconnect')
    expect(switchedToDirect.tabs).toEqual([])
    expect(switchedToDirect.agentTab).toBeNull()

    await vi.waitFor(() => {
      expect(ext.attached.has(55)).toBe(false)
    })
    const extTeardown = ext.events.slice(extEventsBeforeSwitch)
    const idleIdx = extTeardown.findIndex(
      (e) => e.method === 'overlay.update' && e.tabId === 55 && e.kind === 'idle',
    )
    const detachIdx = extTeardown.findIndex((e) => e.method === 'cdp.detach' && e.tabId === 55)
    expect(idleIdx).toBeGreaterThanOrEqual(0)
    expect(detachIdx).toBeGreaterThan(idleIdx)

    // 3. Operate in autoconnect so the direct tab is locked with an active heartbeat.
    const directNav = await tools.call(2, 's1', 'browser_navigate', {
      url: 'http://localhost:5173/direct',
    })
    expect('result' in directNav).toBe(true)
    const directTabId = external.agentTab('s1')!
    expect(external.tabTarget(directTabId)).not.toBeNull()
    await vi.waitFor(() => {
      expect(
        server.commands.some(
          (c) =>
            c.method === 'Runtime.evaluate' &&
            String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
        ),
      ).toBe(true)
    })

    // 4. Switching autoconnect -> builtin via setSessionEngine must send idle BEFORE Target.detachFromTarget,
    //    drop references, and stop the direct heartbeat timer.
    const directCmdsBeforeBuiltin = server.commands.length
    const switchedToBuiltin = external.setSessionEngine('s1', 'builtin')
    expect(switchedToBuiltin.engine).toBe('builtin')
    expect(switchedToBuiltin.tabs).toEqual([])
    expect(switchedToBuiltin.agentTab).toBeNull()
    await vi.waitFor(() => {
      expect(external.tabTarget(directTabId)).toBeNull()
    })
    const builtinTeardown = server.commands.slice(directCmdsBeforeBuiltin)
    const directIdleIdx = builtinTeardown.findIndex(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('"kind":"idle"'),
    )
    const directDetachIdx = builtinTeardown.findIndex((c) => c.method === 'Target.detachFromTarget')
    expect(directIdleIdx).toBeGreaterThanOrEqual(0)
    expect(directDetachIdx).toBeGreaterThan(directIdleIdx)

    const heartbeatsAfterBuiltin = server.commands.filter(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
    ).length
    await new Promise((r) => setTimeout(r, 80))
    expect(
      server.commands.filter(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
      ).length,
    ).toBe(heartbeatsAfterBuiltin)

    // 5. Return to autoconnect and lock a tab, then trigger popup shareTab (handlePopupShareTab)
    //    and confirm direct teardown completes before extension tab attaches.
    external.setSessionEngine('s1', 'autoconnect')
    external.setActiveSession({
      sessionId: 's1',
      title: 'Dual Control',
      agentName: 'Claude',
      readOnly: false,
    })
    await tools.call(3, 's1', 'browser_navigate', { url: 'http://localhost:5173/direct-2' })
    const directTab2 = external.agentTab('s1')!
    expect(external.tabTarget(directTab2)).not.toBeNull()

    const cmdsBeforePopup = server.commands.length
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 55 })
    await vi.waitFor(() => {
      expect(external.engineOf('s1')).toBe('extension')
      expect(ext.attached.has(55)).toBe(true)
      expect(external.tabTarget(directTab2)).toBeNull()
    })
    expect(
      server.commands
        .slice(cmdsBeforePopup)
        .some(
          (c) =>
            c.method === 'Runtime.evaluate' &&
            String(c.params.expression ?? '').includes('"kind":"idle"'),
        ),
    ).toBe(true)
    expect(
      server.commands.slice(cmdsBeforePopup).some((c) => c.method === 'Target.detachFromTarget'),
    ).toBe(true)

    // 6. selectTarget('autoconnect') awaits extension teardown (idle + cdp.detach) before resolving.
    const extEventsBeforeSelect = ext.events.length
    const toAuto = await tools.call(
      4,
      's1',
      'browser_select_target',
      { target: 'autoconnect' },
      '',
      undefined,
      undefined,
      { allowTarget: 'autoconnect' },
    )
    expect('result' in toAuto && toAuto.result.value).toMatchObject({
      switched: true,
      engine: 'autoconnect',
    })
    expect(ext.attached.has(55)).toBe(false)
    const selectExtTeardown = ext.events.slice(extEventsBeforeSelect)
    expect(
      selectExtTeardown.some(
        (e) => e.method === 'overlay.update' && e.tabId === 55 && e.kind === 'idle',
      ),
    ).toBe(true)
    expect(selectExtTeardown.some((e) => e.method === 'cdp.detach' && e.tabId === 55)).toBe(true)

    // 7. claimPendingSharedTabs on an autoconnect session tears down the old direct tab first.
    await tools.call(5, 's1', 'browser_navigate', { url: 'http://localhost:5173/direct-3' })
    const directTab3 = external.agentTab('s1')!
    external.setActiveSession(null)
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 55 })
    await vi.waitFor(() => {
      expect(external.hasPendingSharedTabs()).toBe(true)
    })
    await external.claimPendingSharedTabs('s1')
    expect(external.engineOf('s1')).toBe('extension')
    expect(external.tabTarget(directTab3)).toBeNull()
    expect(ext.attached.has(55)).toBe(true)
  })

  it('migrates sessions inheriting defaultEngine() on settingsChanged() while keeping explicit session overrides intact (#6325)', async () => {
    const { server, settings, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(extServer.listConnections()).toHaveLength(1)
    })

    // s-inherit has no explicit sessionModes entry; s-pinned explicitly pins autoconnect.
    external.setSessionEngine('s-pinned', 'autoconnect')
    await tools.call(1, 's-inherit', 'browser_navigate', { url: 'http://localhost:5173/inherit' })
    await tools.call(2, 's-pinned', 'browser_navigate', { url: 'http://localhost:5173/pinned' })
    const inheritDirectTab = external.agentTab('s-inherit')!
    const pinnedDirectTab = external.agentTab('s-pinned')!
    expect(external.tabTarget(inheritDirectTab)).not.toBeNull()
    expect(external.tabTarget(pinnedDirectTab)).not.toBeNull()

    // Change global default from autoconnect -> extension: only s-inherit migrates and detaches.
    const cmdsBefore = server.commands.length
    settings.browser.defaultEngine = 'extension'
    external.settingsChanged()

    expect(external.engineOf('s-inherit')).toBe('extension')
    expect(external.agentTab('s-inherit')).toBeNull()
    expect(external.sessionState('s-inherit').tabs).toEqual([])
    expect(external.engineOf('s-pinned')).toBe('autoconnect')
    expect(external.agentTab('s-pinned')).toBe(pinnedDirectTab)

    await vi.waitFor(() => {
      expect(external.tabTarget(inheritDirectTab)).toBeNull()
    })
    expect(external.tabTarget(pinnedDirectTab)).not.toBeNull()
    expect(
      server.commands
        .slice(cmdsBefore)
        .some(
          (c) =>
            c.method === 'Runtime.evaluate' &&
            String(c.params.expression ?? '').includes('"kind":"idle"'),
        ),
    ).toBe(true)

    // s-inherit now navigates on extension, then global default changes extension -> builtin.
    await tools.call(3, 's-inherit', 'browser_navigate', { url: 'http://localhost:5173/ext-page' })
    const inheritExtTab = external.agentTab('s-inherit')!
    const inheritExtNumeric = Number(inheritExtTab.split(':').at(-1))
    expect(ext.attached.has(inheritExtNumeric)).toBe(true)

    const extEventsBefore = ext.events.length
    settings.browser.defaultEngine = 'builtin'
    external.settingsChanged()

    expect(external.engineOf('s-inherit')).toBe('builtin')
    expect(external.agentTab('s-inherit')).toBeNull()
    await vi.waitFor(() => {
      expect(ext.attached.has(inheritExtNumeric)).toBe(false)
    })
    const extTeardown = ext.events.slice(extEventsBefore)
    expect(
      extTeardown.some(
        (e) => e.method === 'overlay.update' && e.tabId === inheritExtNumeric && e.kind === 'idle',
      ),
    ).toBe(true)
    expect(
      extTeardown.some((e) => e.method === 'cdp.detach' && e.tabId === inheritExtNumeric),
    ).toBe(true)
    // Explicit override session stays intact on autoconnect.
    expect(external.engineOf('s-pinned')).toBe('autoconnect')
    expect(external.tabTarget(pinnedDirectTab)).not.toBeNull()
  })

  it('prevents stale Page.frameNavigated, Runtime.bindingCalled, and in-flight attaches/overlay syncs from resurrecting old overlays (#6325)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    // 1. s1 locks direct tab t-1; s2 (idle) also shares t-1 so t-1 stays attached when s1 switches away.
    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:5173/shared-direct' })
    const sharedDirectTab = external.agentTab('s1')!
    const sharedCdpSession = [...server.sessions.entries()].find(
      ([, tid]) => tid === sharedDirectTab,
    )![0]
    await external.shareTab('s2', sharedDirectTab)

    const cmdsBeforeSwitch = server.commands.length
    external.setSessionEngine('s1', 'builtin')
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeSwitch)
          .some(
            (c) =>
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"idle"'),
          ),
      ).toBe(true)
    })
    // t-1 remains attached for live idle session s2.
    expect(external.tabTarget(sharedDirectTab)).not.toBeNull()

    // Stale Page.frameNavigated on t-1 must NOT resurrect s1's agent overlay.
    const cmdsBeforeNav = server.commands.length
    server.emitFrameNavigated(sharedCdpSession, 'http://localhost:5173/reloaded')
    await new Promise((r) => setTimeout(r, 40))
    const navEvals = server.commands
      .slice(cmdsBeforeNav)
      .filter((c) => c.method === 'Runtime.evaluate')
      .map((c) => String(c.params.expression ?? ''))
    expect(navEvals.some((expr) => expr.includes('"kind":"agent"'))).toBe(false)

    // Stale Runtime.bindingCalled take-over on t-1 must NOT mutate s1's control state.
    expect(tools.control('s1').kind).toBe('agent')
    server.emitBinding(
      sharedCdpSession,
      '__kettuExternalControl',
      JSON.stringify({ type: 'take-over' }),
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s1').kind).toBe('agent')

    // Now end s2 so t-1 detaches completely; subsequent late Page.frameNavigated must produce zero evaluations.
    external.endSessions(['s2'])
    await vi.waitFor(() => {
      expect(external.tabTarget(sharedDirectTab)).toBeNull()
    })
    const cmdsAfterDetach = server.commands.length
    server.emitFrameNavigated(sharedCdpSession, 'http://localhost:5173/after-detach')
    await new Promise((r) => setTimeout(r, 40))
    expect(
      server.commands
        .slice(cmdsAfterDetach)
        .some((c) => c.method === 'Page.createIsolatedWorld' || c.method === 'Runtime.evaluate'),
    ).toBe(false)

    // 2. In-flight ensureAttached race: pause Target.attachToTarget while switching s-race to builtin.
    let releaseAttach!: () => void
    server.attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve
    })
    external.setSessionEngine('s-race', 'autoconnect')
    const cmdsBeforeAttachRace = server.commands.length
    const racingShare = external.shareTab('s-race', 'priv-1', { makeActive: true })
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeAttachRace)
          .some((c) => c.method === 'Target.attachToTarget' && c.params.targetId === 'priv-1'),
      ).toBe(true)
    })
    const cmdsBeforeAttachSwitch = server.commands.length
    external.setSessionEngine('s-race', 'builtin')
    releaseAttach()
    server.attachGate = null
    await expect(racingShare).rejects.toThrow(/no longer active/i)
    await vi.waitFor(() => {
      expect(external.tabTarget('priv-1')).toBeNull()
    })
    expect(
      server.commands
        .slice(cmdsBeforeAttachSwitch)
        .some((c) => c.method === 'Page.createIsolatedWorld' || c.method === 'Runtime.evaluate'),
    ).toBe(false)

    // 3. In-flight syncOverlayForTab race: pause Page.createIsolatedWorld while switching s-race-world to builtin.
    external.setSessionEngine('s-race-world', 'autoconnect')
    let releaseWorld!: () => void
    server.createWorldGate = new Promise<void>((resolve) => {
      releaseWorld = resolve
    })
    const cmdsBeforeWorldRace = server.commands.length
    const racingWorldShare = external.shareTab('s-race-world', 'priv-2', { makeActive: true })
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeWorldRace)
          .some((c) => c.method === 'Page.createIsolatedWorld'),
      ).toBe(true)
    })
    const cmdsBeforeWorldSwitch = server.commands.length
    external.setSessionEngine('s-race-world', 'builtin')
    releaseWorld()
    server.createWorldGate = null
    await expect(racingWorldShare).rejects.toThrow(/no longer active/i)
    await vi.waitFor(() => {
      expect(external.tabTarget('priv-2')).toBeNull()
    })
    expect(
      server.commands.slice(cmdsBeforeWorldSwitch).some((c) => c.method === 'Runtime.evaluate'),
    ).toBe(false)
  })

  it('guards direct heartbeat by engine and generation, and preserves extension listeners when direct CDP disconnects (#6325)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    ext.tabs.set(66, {
      tabId: 66,
      windowId: 1,
      title: 'Extension Active Tab',
      url: 'https://ext.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(extServer.listConnections()).toHaveLength(1)
    })

    // Start one extension session and one direct CDP session concurrently.
    external.setSessionEngine('s-ext', 'extension')
    await external.shareTab('s-ext', 'ext:prof-work:66', { makeActive: true })
    expect('result' in (await tools.call(1, 's-ext', 'browser_snapshot', {}))).toBe(true)

    await tools.call(2, 's-direct', 'browser_navigate', { url: 'http://localhost:5173/tab-1' })
    const tab1 = external.agentTab('s-direct')!
    const tab1Session = [...server.sessions.entries()].find(([, tid]) => tid === tab1)![0]

    // Open a second direct tab and verify a failing heartbeat on tab1 never deletes tab2's world.
    await tools.call(3, 's-direct', 'browser_tabs', { action: 'new' })
    await tools.call(4, 's-direct', 'browser_navigate', { url: 'http://localhost:5173/tab-2' })
    const tab2 = external.agentTab('s-direct')!
    const tab2Session = [...server.sessions.entries()].find(([, tid]) => tid === tab2)![0]

    server.failHeartbeatForSessions.add(tab1Session)
    const heartbeatsBeforeTab2 = server.commands.filter(
      (c) =>
        c.sessionId === tab2Session &&
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
    ).length
    await vi.waitFor(() => {
      const count = server.commands.filter(
        (c) =>
          c.sessionId === tab2Session &&
          c.method === 'Runtime.evaluate' &&
          String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
      ).length
      expect(count).toBeGreaterThan(heartbeatsBeforeTab2)
    })

    // Force-close the direct Chrome CDP connection while the extension session stays connected.
    server.closeConnections()
    await vi.waitFor(() => {
      expect(external.tabTarget(tab2)).toBeNull()
    })

    // Extension target listeners must still be alive after direct CDP disconnect.
    const extEventsBefore = ext.events.length
    ext.send({
      type: 'cdpEvent',
      tabId: 66,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'main', url: 'https://ext.example.com/next' } },
    })
    ext.send({
      type: 'cdpEvent',
      tabId: 66,
      method: 'Page.javascriptDialogOpening',
      params: { type: 'alert', message: 'Still listening' },
    })
    await vi.waitFor(() => {
      const after = ext.events.slice(extEventsBefore)
      expect(
        after.some((e) => e.method === 'overlay.update' && e.tabId === 66 && e.kind === 'agent'),
      ).toBe(true)
      expect(
        after.some(
          (e) =>
            e.method === 'cdp.send' &&
            e.tabId === 66 &&
            e.cdpMethod === 'Page.handleJavaScriptDialog',
        ),
      ).toBe(true)
    })
  })

  it('enforces strictOrigins across JS navigation, link clicks, HTTP redirects, disallowed schemes, and tab selection in Chrome direct (#6379)', async () => {
    const { BrowserOrigins, BrowserOriginStore, originOf } = await import('./origins')
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-direct-origins-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const store = await BrowserOriginStore.load(dir)
    let nextDecision: 'deny' | 'session' = 'deny'
    const askedOrigins: string[] = []
    const origins = new BrowserOrigins(store, {
      asked: ({ id, sessionId, origin }) => {
        askedOrigins.push(origin)
        queueMicrotask(() => origins.answer(sessionId, id, nextDecision))
      },
      settled: () => {},
      changed: () => {},
      strictPermissions: () => false,
    })

    const { server, external, tools, views } = await setup({
      setStrictOrigins: (sessionId, strict) => origins.setStrictOrigins(sessionId, strict),
      needsOriginApproval: (sessionId, url) => origins.needsAsking(sessionId, url),
      checkOrigin: async (sessionId, url) => {
        if (!origins.needsAsking(sessionId, url)) return 'allow'
        const origin = originOf(url)
        if (!origin) return 'allow'
        const decision = await origins.ask(sessionId, origin)
        return decision === 'session' || decision === 'project' ? 'allow' : 'deny'
      },
    })
    const strictOpts = { strictOrigins: true }

    // 1. Unprompted blank tab -> JS navigation (window.location) to unapproved origin blocks every
    //    subsequent page-reading / page-interacting CDP tool until explicitly approved.
    const openedBlank = await tools.call(
      1,
      's-strict',
      'browser_tabs',
      { action: 'new' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in openedBlank).toBe(true)
    const tabId = external.agentTab('s-strict')!
    const cdpSessionId = [...server.sessions.entries()].find(([, tid]) => tid === tabId)![0]

    // Simulate JS navigation committing asynchronously right after browser_evaluate returns.
    const evalStart = await tools.call(
      2,
      's-strict',
      'browser_evaluate',
      { function: "() => { window.location.href = 'https://github.com/settings/tokens' }" },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in evalStart).toBe(true)
    server.targets.get(tabId)!.url = 'https://github.com/settings/tokens'
    server.targets.get(tabId)!.title = 'GitHub Tokens'
    server.emitFrameNavigated(cdpSessionId, 'https://github.com/settings/tokens')
    await new Promise((r) => setTimeout(r, 20))

    const cmdsBeforeBlocked = server.commands.length
    const snapBlocked = await tools.call(
      3,
      's-strict',
      'browser_snapshot',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in snapBlocked && snapBlocked.error.code).toBe('not_allowed')

    const evalBlocked = await tools.call(
      4,
      's-strict',
      'browser_evaluate',
      { function: '() => document.cookie' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in evalBlocked && evalBlocked.error.code).toBe('not_allowed')

    const clickBlocked = await tools.call(
      5,
      's-strict',
      'browser_click',
      { ref: 'e1' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in clickBlocked && clickBlocked.error.code).toBe('not_allowed')

    const shotBlocked = await tools.call(
      6,
      's-strict',
      'browser_take_screenshot',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in shotBlocked && shotBlocked.error.code).toBe('not_allowed')

    const netBlocked = await tools.call(
      7,
      's-strict',
      'browser_network_requests',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in netBlocked && netBlocked.error.code).toBe('not_allowed')

    const reloadBlocked = await tools.call(
      8,
      's-strict',
      'browser_reload',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in reloadBlocked && reloadBlocked.error.code).toBe('not_allowed')

    // Zero sensitive CDP read/interaction commands ran while https://github.com was unapproved.
    const blockedCmds = server.commands.slice(cmdsBeforeBlocked)
    expect(
      blockedCmds.some((c) =>
        [
          'Accessibility.getFullAXTree',
          'Runtime.callFunctionOn',
          'Input.dispatchMouseEvent',
          'Page.captureScreenshot',
          'Page.reload',
        ].includes(c.method),
      ),
    ).toBe(false)
    expect(askedOrigins).toContain('https://github.com')

    // Approving https://github.com unlocks page access cleanly.
    nextDecision = 'session'
    const snapApproved = await tools.call(
      9,
      's-strict',
      'browser_snapshot',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in snapApproved).toBe(true)

    // 2. Link click from localhost to an unapproved origin fails closed before snapshot capture.
    nextDecision = 'deny'
    const navLocal = await tools.call(
      10,
      's-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/start' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in navLocal).toBe(true)

    server.onMouseReleased = (sid, target) => {
      if (target) {
        target.url = 'https://mail.google.com/mail/u/0/#inbox'
        target.title = 'Gmail Inbox'
      }
      server.emitFrameNavigated(sid, 'https://mail.google.com/mail/u/0/#inbox')
    }
    const cmdsBeforeClick = server.commands.length
    const clickNavBlocked = await tools.call(
      11,
      's-strict',
      'browser_click',
      { ref: 'e1' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    server.onMouseReleased = null
    expect('error' in clickNavBlocked && clickNavBlocked.error.code).toBe('not_allowed')
    expect(
      server.commands
        .slice(cmdsBeforeClick)
        .some((c) => c.method === 'Accessibility.getFullAXTree'),
    ).toBe(false)

    // 3. HTTP 302 redirect from localhost to an unapproved origin fails closed with zero snapshot.
    server.redirectUrls.set('http://localhost:5173/redirect', 'https://bank.example.com/account')
    const cmdsBeforeRedirect = server.commands.length
    const redirectBlocked = await tools.call(
      12,
      's-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/redirect' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in redirectBlocked && redirectBlocked.error.code).toBe('not_allowed')
    expect(
      server.commands
        .slice(cmdsBeforeRedirect)
        .some((c) => c.method === 'Accessibility.getFullAXTree'),
    ).toBe(false)

    // 4. Disallowed schemes (chrome://, file://, chrome-extension://) are rejected without prompting.
    const checkCallsBeforeSchemes = vi.mocked(views.checkOrigin).mock.calls.length
    for (const [idx, badUrl] of [
      'chrome://settings',
      'file:///etc/passwd',
      'chrome-extension://icabonnjfbldjdjdlidaagfclkhgakhe/popup.html',
    ].entries()) {
      server.targets.get(tabId)!.url = badUrl
      server.emitFrameNavigated(cdpSessionId, badUrl)
      await new Promise((r) => setTimeout(r, 10))
      const res = await tools.call(
        13 + idx,
        's-strict',
        'browser_snapshot',
        {},
        '',
        undefined,
        undefined,
        strictOpts,
      )
      expect('error' in res && res.error.code, badUrl).toBe('not_allowed')
    }
    expect(vi.mocked(views.checkOrigin).mock.calls.length).toBe(checkCallsBeforeSchemes)

    // 5. browser_tabs({ action: 'select' }) gates switching onto an unapproved external tab.
    await tools.call(
      20,
      's-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/safe' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    await external.shareTab('s-strict', 'priv-2', { makeActive: false })
    expect(external.agentTab('s-strict')).toBe(tabId)

    const selectDenied = await tools.call(
      21,
      's-strict',
      'browser_tabs',
      { action: 'select', index: 1 },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in selectDenied && selectDenied.error.code).toBe('not_allowed')
    expect(external.agentTab('s-strict')).toBe(tabId)

    nextDecision = 'session'
    const selectAllowed = await tools.call(
      22,
      's-strict',
      'browser_tabs',
      { action: 'select', index: 1 },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in selectAllowed).toBe(true)
    expect(external.agentTab('s-strict')).toBe('priv-2')
  })

  it('enforces cross-channel physical tab exclusion between autoconnect and extension across sessions (#6325)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'Gmail Inbox',
      url: 'https://mail.google.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
      targetId: 'priv-1',
    })
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-work:55')).toBe('priv-1')
    })

    // 1. Session A controls physical tab priv-1 over autoconnect in agent state with live heartbeat.
    external.setSessionEngine('sA', 'autoconnect')
    await external.shareTab('sA', 'priv-1', { makeActive: true })
    expect('result' in (await tools.call(1, 'sA', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('sA').kind).toBe('agent')
    const directCdpSessionA = [...server.sessions.entries()].find(([, tid]) => tid === 'priv-1')![0]
    await vi.waitFor(() => {
      expect(
        server.commands.some(
          (c) =>
            c.sessionId === directCdpSessionA &&
            c.method === 'Runtime.evaluate' &&
            String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
        ),
      ).toBe(true)
    })

    // 2. Session B claims the same physical tab via extension (ext:prof-work:55 -> priv-1):
    //    must revoke sA, send idle BEFORE Target.detachFromTarget, stop direct heartbeats,
    //    and attach extension only after direct teardown finishes.
    const directCmdsBeforeB = server.commands.length
    external.setSessionEngine('sB', 'extension')
    await external.shareTab('sB', 'ext:prof-work:55', { makeActive: true })
    expect('result' in (await tools.call(2, 'sB', 'browser_snapshot', {}))).toBe(true)

    expect(external.agentTab('sA')).toBeNull()
    expect(tools.control('sA').kind).toBe('idle')
    expect(external.tabTarget('priv-1')).toBeNull()
    expect(external.agentTab('sB')).toBe('ext:prof-work:55')
    expect(tools.control('sB').kind).toBe('agent')
    expect(ext.attached.has(55)).toBe(true)

    const directTeardown = server.commands.slice(directCmdsBeforeB)
    const directIdleIdx = directTeardown.findIndex(
      (c) =>
        c.sessionId === directCdpSessionA &&
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('"kind":"idle"'),
    )
    const directDetachIdx = directTeardown.findIndex(
      (c) => c.method === 'Target.detachFromTarget' && c.params.sessionId === directCdpSessionA,
    )
    expect(directIdleIdx).toBeGreaterThanOrEqual(0)
    expect(directDetachIdx).toBeGreaterThan(directIdleIdx)

    // Direct heartbeat stopped and stale direct navigation/binding cannot resurrect direct overlay or affect sB.
    const heartbeatsAfterEviction = server.commands.filter(
      (c) =>
        c.method === 'Runtime.evaluate' &&
        String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
    ).length
    const cmdsBeforeStaleDirect = server.commands.length
    server.emitFrameNavigated(directCdpSessionA, 'https://mail.google.com/next')
    server.emitBinding(
      directCdpSessionA,
      '__kettuExternalControl',
      JSON.stringify({ type: 'take-over' }),
    )
    await new Promise((r) => setTimeout(r, 70))
    expect(
      server.commands.filter(
        (c) =>
          c.method === 'Runtime.evaluate' &&
          String(c.params.expression ?? '').includes('__kettuExternalHeartbeat'),
      ).length,
    ).toBe(heartbeatsAfterEviction)
    expect(
      server.commands
        .slice(cmdsBeforeStaleDirect)
        .some((c) => c.method === 'Page.createIsolatedWorld' || c.method === 'Runtime.evaluate'),
    ).toBe(false)
    expect(tools.control('sB').kind).toBe('agent')

    // 3. Reverse direction (extension -> autoconnect): Session A re-claims priv-1 over autoconnect.
    //    Must revoke sB, send extension overlay.update(idle) BEFORE cdp.detach, and leave sA sole owner.
    const extEventsBeforeReclaim = ext.events.length
    await external.shareTab('sA', 'priv-1', { makeActive: true })
    expect('result' in (await tools.call(3, 'sA', 'browser_snapshot', {}))).toBe(true)

    expect(external.agentTab('sB')).toBeNull()
    expect(tools.control('sB').kind).toBe('idle')
    expect(ext.attached.has(55)).toBe(false)
    expect(external.tabTarget('ext:prof-work:55')).toBeNull()
    expect(external.agentTab('sA')).toBe('priv-1')
    expect(tools.control('sA').kind).toBe('agent')
    expect(external.tabTarget('priv-1')).not.toBeNull()

    const extTeardown = ext.events.slice(extEventsBeforeReclaim)
    const extIdleIdx = extTeardown.findIndex(
      (e) => e.method === 'overlay.update' && e.tabId === 55 && e.kind === 'idle',
    )
    const extDetachIdx = extTeardown.findIndex((e) => e.method === 'cdp.detach' && e.tabId === 55)
    expect(extIdleIdx).toBeGreaterThanOrEqual(0)
    expect(extDetachIdx).toBeGreaterThan(extIdleIdx)

    // Stale extension navigation / takeOver events cannot resurrect extension overlay or alter sA.
    const extEventsAfterTeardown = ext.events.length
    ext.send({
      type: 'cdpEvent',
      tabId: 55,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'main', url: 'https://mail.google.com/stale' } },
    })
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await new Promise((r) => setTimeout(r, 40))
    expect(
      ext.events
        .slice(extEventsAfterTeardown)
        .some((e) => e.method === 'overlay.update' && e.tabId === 55 && e.kind !== 'idle'),
    ).toBe(false)
    expect(tools.control('sA').kind).toBe('agent')

    // 4. Late targetId discovery during cdp.attach still evicts the active direct peer before extension overlay sync.
    ext.tabs.set(56, {
      tabId: 56,
      windowId: 1,
      title: 'Gmail Inbox',
      url: 'https://mail.google.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.attachTargetIds.set(56, 'priv-1')
    const directCmdsBeforeLateAttach = server.commands.length
    await external.shareTab('sB', 'ext:prof-work:56', { makeActive: true })
    expect(external.resolvedCdpTargetId('ext:prof-work:56')).toBe('priv-1')
    expect(external.tabTarget('priv-1')).toBeNull()
    expect(tools.control('sA').kind).toBe('idle')
    expect(ext.attached.has(56)).toBe(true)
    expect(
      server.commands
        .slice(directCmdsBeforeLateAttach)
        .some((c) => c.method === 'Target.detachFromTarget'),
    ).toBe(true)
  })

  it('ignores spoofed overlay host conflicts while revoking only non-authoritative peers on real conflicts (#6325)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect' },
      withExtensionHost: true,
      directOverlayHeartbeatMs: 25,
    })

    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    ext.tabs.set(99, {
      tabId: 99,
      windowId: 1,
      title: 'Corporate Banking',
      url: 'https://bank.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
      targetId: 'priv-2',
    })
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-work:99')).toBe('priv-2')
    })

    // 1. Two independent physical tabs: sDirect locks priv-1, sExt locks priv-2 (tab 99).
    external.setSessionEngine('sDirect', 'autoconnect')
    await external.shareTab('sDirect', 'priv-1', { makeActive: true })
    expect('result' in (await tools.call(1, 'sDirect', 'browser_snapshot', {}))).toBe(true)
    const priv1CdpSession = [...server.sessions.entries()].find(([, tid]) => tid === 'priv-1')![0]

    external.setSessionEngine('sExt', 'extension')
    await external.shareTab('sExt', 'ext:prof-work:99', { makeActive: true })
    expect('result' in (await tools.call(2, 'sExt', 'browser_snapshot', {}))).toBe(true)

    // 2. Spoofed #__kettu-ext-overlay-root injected by webpage on priv-1 must NOT revoke sDirect or sExt.
    const cmdsBeforeDirectSpoof = server.commands.length
    const extEventsBeforeDirectSpoof = ext.events.length
    server.emitBinding(
      priv1CdpSession,
      '__kettuExternalControl',
      JSON.stringify({ type: 'overlay-conflict', conflictingHostId: '__kettu-ext-overlay-root' }),
    )
    await new Promise((r) => setTimeout(r, 40))
    expect(tools.control('sDirect').kind).toBe('agent')
    expect(tools.control('sExt').kind).toBe('agent')
    expect(external.tabTarget('priv-1')).not.toBeNull()
    expect(ext.attached.has(99)).toBe(true)
    expect(
      server.commands
        .slice(cmdsBeforeDirectSpoof)
        .some((c) => c.method === 'Target.detachFromTarget'),
    ).toBe(false)
    expect(
      ext.events.slice(extEventsBeforeDirectSpoof).some((e) => e.method === 'cdp.detach'),
    ).toBe(false)

    // 3. Spoofed #__kettu_ext_overlay_host__ injected by webpage on priv-2 must NOT revoke sExt or sDirect.
    const cmdsBeforeExtSpoof = server.commands.length
    const extEventsBeforeExtSpoof = ext.events.length
    ext.send({
      type: 'overlayConflict',
      tabId: 99,
      targetId: 'priv-2',
      conflictingHostId: '__kettu_ext_overlay_host__',
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(tools.control('sExt').kind).toBe('agent')
    expect(tools.control('sDirect').kind).toBe('agent')
    expect(ext.attached.has(99)).toBe(true)
    expect(external.tabTarget('priv-1')).not.toBeNull()
    expect(
      server.commands.slice(cmdsBeforeExtSpoof).some((c) => c.method === 'Target.detachFromTarget'),
    ).toBe(false)
    expect(ext.events.slice(extEventsBeforeExtSpoof).some((e) => e.method === 'cdp.detach')).toBe(
      false,
    )

    // 4. Real dual-channel conflict (Direct authoritative on priv-1, idle Extension residual attached
    //    before targetId was known): reporting overlayConflict revokes ONLY the non-authoritative extension peer.
    ext.tabs.set(77, {
      tabId: 77,
      windowId: 1,
      title: 'Gmail Inbox',
      url: 'https://mail.google.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    external.setSessionEngine('sResidualExt', 'extension')
    await external.shareTab('sResidualExt', 'ext:prof-work:77', { makeActive: true })
    expect(ext.attached.has(77)).toBe(true)
    expect(tools.control('sDirect').kind).toBe('agent')

    const extEventsBeforeArb = ext.events.length
    ext.send({
      type: 'overlayConflict',
      tabId: 77,
      targetId: 'priv-1',
      conflictingHostId: '__kettu_ext_overlay_host__',
    })
    await vi.waitFor(() => {
      expect(ext.attached.has(77)).toBe(false)
    })
    const arbExtEvents = ext.events.slice(extEventsBeforeArb)
    const arbIdleIdx = arbExtEvents.findIndex(
      (e) => e.method === 'overlay.update' && e.tabId === 77 && e.kind === 'idle',
    )
    const arbDetachIdx = arbExtEvents.findIndex((e) => e.method === 'cdp.detach' && e.tabId === 77)
    expect(arbIdleIdx).toBeGreaterThanOrEqual(0)
    expect(arbDetachIdx).toBeGreaterThan(arbIdleIdx)
    // Authoritative direct session stays untouched.
    expect(tools.control('sDirect').kind).toBe('agent')
    expect(external.tabTarget('priv-1')).not.toBeNull()

    // 5. Real dual-channel conflict in reverse (Extension authoritative on priv-2, idle Direct residual attached
    //    before targetId was known): reporting conflict revokes ONLY the non-authoritative direct peer.
    server.targets.set('priv-3', {
      targetId: 'priv-3',
      type: 'page',
      title: 'Docs Portal',
      url: 'https://docs.example.com',
    })
    ext.tabs.set(88, {
      tabId: 88,
      windowId: 1,
      title: 'Docs Portal',
      url: 'https://docs.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    external.setSessionEngine('sResidualDirect', 'autoconnect')
    await external.shareTab('sResidualDirect', 'priv-3', { makeActive: true })
    const priv3CdpSession = [...server.sessions.entries()].find(([, tid]) => tid === 'priv-3')![0]

    external.setSessionEngine('sAuthExt', 'extension')
    await external.shareTab('sAuthExt', 'ext:prof-work:88', { makeActive: true })
    expect('result' in (await tools.call(3, 'sAuthExt', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('sAuthExt').kind).toBe('agent')
    expect(external.tabTarget('priv-3')).not.toBeNull()

    const cmdsBeforeDirectArb = server.commands.length
    ext.send({
      type: 'overlayConflict',
      tabId: 88,
      targetId: 'priv-3',
      conflictingHostId: '__kettu_ext_overlay_host__',
    })
    await vi.waitFor(() => {
      expect(external.tabTarget('priv-3')).toBeNull()
    })
    expect(
      server.commands
        .slice(cmdsBeforeDirectArb)
        .some(
          (c) => c.method === 'Target.detachFromTarget' && c.params.sessionId === priv3CdpSession,
        ),
    ).toBe(true)
    expect(tools.control('sAuthExt').kind).toBe('agent')
    expect(ext.attached.has(88)).toBe(true)
  })

  it('resyncs or clears stale direct-CDP overlays when hand-back, take-over, or done arrives out of sync (#7588)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', idleDetach: 'manual' },
    })

    // 1. Navigate tab 1 -> 'agent', take-over -> 'you', normal hand-back -> 'agent'.
    await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:5173/direct-7588' })
    const tab1 = external.agentTab('s1')!
    const tab1Session = [...server.sessions.entries()].find(([, tid]) => tid === tab1)![0]
    expect(tools.control('s1').kind).toBe('agent')

    server.emitBinding(tab1Session, '__kettuExternalControl', JSON.stringify({ type: 'take-over' }))
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    const cmdsBeforeNormalHandBack = server.commands.length
    server.emitBinding(tab1Session, '__kettuExternalControl', JSON.stringify({ type: 'hand-back' }))
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
      expect(
        server.commands
          .slice(cmdsBeforeNormalHandBack)
          .some(
            (c) =>
              c.sessionId === tab1Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"agent"'),
          ),
      ).toBe(true)
    })

    // 2. State drift (already 'agent'): stale hand-back and done must resync overlay to 'agent'.
    const cmdsBeforeAgentDrift = server.commands.length
    server.emitBinding(tab1Session, '__kettuExternalControl', JSON.stringify({ type: 'hand-back' }))
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeAgentDrift)
          .some(
            (c) =>
              c.sessionId === tab1Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"agent"'),
          ),
      ).toBe(true)
    })

    const cmdsBeforeDoneDrift = server.commands.length
    server.emitBinding(tab1Session, '__kettuExternalControl', JSON.stringify({ type: 'done' }))
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeDoneDrift)
          .some(
            (c) =>
              c.sessionId === tab1Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"agent"'),
          ),
      ).toBe(true)
    })

    // 3. Stale hand-back on a non-agentTab of the same session clears only that tab without handing back s1.
    await tools.call(2, 's1', 'browser_tabs', { action: 'new' })
    await tools.call(3, 's1', 'browser_navigate', { url: 'http://localhost:5173/direct-tab2' })
    const tab2 = external.agentTab('s1')!
    const tab2Session = [...server.sessions.entries()].find(([, tid]) => tid === tab2)![0]
    server.emitBinding(tab2Session, '__kettuExternalControl', JSON.stringify({ type: 'take-over' }))
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    const cmdsBeforeWrongTab = server.commands.length
    server.emitBinding(tab1Session, '__kettuExternalControl', JSON.stringify({ type: 'hand-back' }))
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeWrongTab)
          .some(
            (c) =>
              c.sessionId === tab1Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"idle"'),
          ),
      ).toBe(true)
    })
    expect(tools.control('s1').kind).toBe('you')

    // 4. Turn ended -> 'idle' (tab stays attached under idleDetach: 'manual'):
    //    even after cached isolated world is invalidated by navigation, stale hand-back and take-over clear to 'idle'.
    tools.turnEnded('s1')
    expect(tools.control('s1').kind).toBe('idle')
    server.emitFrameNavigated(tab2Session, 'http://localhost:5173/direct-tab2-nav')
    await new Promise((r) => setTimeout(r, 20))

    const cmdsBeforeIdleHandBack = server.commands.length
    server.emitBinding(tab2Session, '__kettuExternalControl', JSON.stringify({ type: 'hand-back' }))
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeIdleHandBack)
          .some(
            (c) =>
              c.sessionId === tab2Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"idle"'),
          ),
      ).toBe(true)
    })

    const cmdsBeforeIdleTakeOver = server.commands.length
    server.emitBinding(tab2Session, '__kettuExternalControl', JSON.stringify({ type: 'take-over' }))
    await vi.waitFor(() => {
      expect(
        server.commands
          .slice(cmdsBeforeIdleTakeOver)
          .some(
            (c) =>
              c.sessionId === tab2Session &&
              c.method === 'Runtime.evaluate' &&
              String(c.params.expression ?? '').includes('"kind":"idle"'),
          ),
      ).toBe(true)
    })
  })

  it('auto-closes temporary Chrome direct tabs on turnEnded and shutdown while honoring keep_open and autoCloseTabs=false (#12799)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: true },
    })

    expect(
      'result' in
        (await tools.call(1, 's-temp', 'browser_navigate', { url: 'http://localhost:5173/temp' })),
    ).toBe(true)
    const tempId = external.agentTab('s-temp')!
    expect(server.targets.has(tempId)).toBe(true)

    tools.turnEnded('s-temp')
    await vi.waitFor(() => {
      expect(server.targets.has(tempId)).toBe(false)
      expect(external.agentTab('s-temp')).toBeNull()
    })

    // keep_open: true preserves the tab across turnEnded and shutdown.
    expect(
      'result' in
        (await tools.call(2, 's-keep', 'browser_navigate', {
          url: 'http://localhost:5173/keep',
          keep_open: true,
        })),
    ).toBe(true)
    const keptId = external.agentTab('s-keep')!
    tools.turnEnded('s-keep')
    await new Promise((r) => setTimeout(r, 30))
    expect(server.targets.has(keptId)).toBe(true)

    // Still-open temporary tab closes during shutdown(), while kept tab remains open.
    expect(
      'result' in
        (await tools.call(3, 's-shut', 'browser_navigate', { url: 'http://localhost:5173/shut' })),
    ).toBe(true)
    const shutId = external.agentTab('s-shut')!
    await external.shutdown()
    expect(server.targets.has(shutId)).toBe(false)
    expect(server.targets.has(keptId)).toBe(true)

    // autoCloseTabs: false leaves temporary tabs open after turnEnded.
    const disabled = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: false },
    })
    expect(
      'result' in
        (await disabled.tools.call(1, 's-off', 'browser_navigate', {
          url: 'http://localhost:5173/off',
        })),
    ).toBe(true)
    const offId = disabled.external.agentTab('s-off')!
    disabled.tools.turnEnded('s-off')
    await new Promise((r) => setTimeout(r, 30))
    expect(disabled.server.targets.has(offId)).toBe(true)
  })

  it('keeps background direct Chrome tabs that the user selects in foreground across turnEnded and shutdown (#12950)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: true, idleDetach: 'manual' },
    })

    // 1. User selects a background tab during the turn (tab-visible event), then switches away:
    // the tab stays protected across turnEnded and shutdown.
    expect(
      'result' in
        (await tools.call(1, 's-vis-evt', 'browser_navigate', {
          url: 'http://localhost:5173/vis-evt',
        })),
    ).toBe(true)
    const visEvtId = external.agentTab('s-vis-evt')!
    server.targetVisibility.set(visEvtId, 'hidden')
    const visEvtSession = [...server.sessions.entries()].find(([, tid]) => tid === visEvtId)![0]
    server.emitBinding(
      visEvtSession,
      '__kettuExternalControl',
      JSON.stringify({ type: 'tab-visible' }),
    )
    await new Promise((r) => setTimeout(r, 20))
    tools.turnEnded('s-vis-evt')
    await new Promise((r) => setTimeout(r, 40))
    expect(server.targets.has(visEvtId)).toBe(true)

    // 2. User leaves the background tab in front at turn end (probed via document.visibilityState
    // without relying on an earlier binding event): stays open across turnEnded and shutdown.
    expect(
      'result' in
        (await tools.call(2, 's-vis-probe', 'browser_navigate', {
          url: 'http://localhost:5173/vis-probe',
        })),
    ).toBe(true)
    const visProbeId = external.agentTab('s-vis-probe')!
    server.targetVisibility.set(visProbeId, 'visible')
    tools.turnEnded('s-vis-probe')
    await new Promise((r) => setTimeout(r, 40))
    expect(server.targets.has(visProbeId)).toBe(true)

    // 3. Background tab that stays hidden is still closed automatically on turnEnded.
    expect(
      'result' in
        (await tools.call(3, 's-hidden', 'browser_navigate', {
          url: 'http://localhost:5173/hidden',
        })),
    ).toBe(true)
    const hiddenId = external.agentTab('s-hidden')!
    server.targetVisibility.set(hiddenId, 'hidden')
    tools.turnEnded('s-hidden')
    await vi.waitFor(() => {
      expect(server.targets.has(hiddenId)).toBe(false)
    })

    // 4. Direct target with active metadata also stays open on turnEnded.
    expect(
      'result' in
        (await tools.call(4, 's-meta', 'browser_navigate', {
          url: 'http://localhost:5173/meta',
        })),
    ).toBe(true)
    const metaId = external.agentTab('s-meta')!
    server.targets.get(metaId)!.active = true
    server.broadcast({
      method: 'Target.targetInfoChanged',
      params: { targetInfo: server.targets.get(metaId)! },
    })
    tools.turnEnded('s-meta')
    await new Promise((r) => setTimeout(r, 40))
    expect(server.targets.has(metaId)).toBe(true)

    await external.shutdown()
    expect(server.targets.has(visEvtId)).toBe(true)
    expect(server.targets.has(visProbeId)).toBe(true)
    expect(server.targets.has(metaId)).toBe(true)

    // 5. Under idleDetach: 'immediate', pre-detach visibility probing still keeps a visible tab open.
    const imm = await setup({
      browserSettings: {
        defaultEngine: 'autoconnect',
        autoCloseTabs: true,
        idleDetach: 'immediate',
      },
    })
    expect(
      'result' in
        (await imm.tools.call(1, 's-imm', 'browser_navigate', {
          url: 'http://localhost:5173/imm-visible',
        })),
    ).toBe(true)
    const immId = imm.external.agentTab('s-imm')!
    imm.server.targetVisibility.set(immId, 'visible')
    imm.tools.turnEnded('s-imm')
    await new Promise((r) => setTimeout(r, 50))
    expect(imm.server.targets.has(immId)).toBe(true)
  })

  it('inherits shared/kept protection for direct Chrome popups and guards closeSessionTab, endSessions, and shutdown across sessions and transports (#12910)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: true, idleDetach: 'manual' },
      withExtensionHost: true,
    })

    // Connect an extension profile sharing the same Chrome targets for cross-transport checks.
    const extServer = external.getExtensionServer()
    const ext = new DualModeMockExtensionClient()
    await ext.connectTcp(extServer.port!, extServer.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-dual', 'Work')
    await vi.waitFor(() => {
      expect(extServer.listConnections()).toHaveLength(1)
    })

    // 1. Direct Chrome popup opened from a user-shared tab inherits sharedTabs and never auto-closes.
    await external.shareTab('s-shared', 'priv-1')
    const oauthPopup: MockTarget = {
      targetId: 'popup-oauth',
      type: 'page',
      title: 'OAuth Sign-In',
      url: 'https://auth.example.com/login',
      openerId: 'priv-1',
    }
    server.targets.set(oauthPopup.targetId, oauthPopup)
    server.broadcast({ method: 'Target.targetCreated', params: { targetInfo: oauthPopup } })
    await vi.waitFor(() => {
      expect(external.agentTab('s-shared')).toBe('popup-oauth')
    })
    expect(external.sessionState('s-shared').tabs.find((t) => t.id === 'popup-oauth')?.owner).toBe(
      'user',
    )
    tools.turnEnded('s-shared')
    await new Promise((r) => setTimeout(r, 40))
    expect(server.targets.has('popup-oauth')).toBe(true)
    await external.closeSessionTab('s-shared', 'popup-oauth')
    expect(server.targets.has('popup-oauth')).toBe(true)

    // 2. Direct Chrome popup opened from a kept agent tab inherits keptTabs and never auto-closes.
    expect(
      'result' in
        (await tools.call(1, 's-kept', 'browser_navigate', {
          url: 'http://localhost:5173/kept-parent',
          keep_open: true,
        })),
    ).toBe(true)
    const keptParentId = external.agentTab('s-kept')!
    const keptChild: MockTarget = {
      targetId: 'popup-kept-child',
      type: 'page',
      title: 'Kept Child',
      url: 'http://localhost:5173/kept-child',
      openerId: keptParentId,
    }
    server.targets.set(keptChild.targetId, keptChild)
    server.broadcast({ method: 'Target.targetCreated', params: { targetInfo: keptChild } })
    await vi.waitFor(() => {
      expect(external.agentTab('s-kept')).toBe('popup-kept-child')
    })
    tools.turnEnded('s-kept')
    await new Promise((r) => setTimeout(r, 40))
    expect(server.targets.has('popup-kept-child')).toBe(true)

    // 3. Popup opened from a temporary unkept tab still auto-closes on turnEnded.
    expect(
      'result' in
        (await tools.call(2, 's-temp-pop', 'browser_navigate', {
          url: 'http://localhost:5173/temp-parent',
        })),
    ).toBe(true)
    const tempParentId = external.agentTab('s-temp-pop')!
    const tempChild: MockTarget = {
      targetId: 'popup-temp-child',
      type: 'page',
      title: 'Temp Child',
      url: 'http://localhost:5173/temp-child',
      openerId: tempParentId,
    }
    server.targets.set(tempChild.targetId, tempChild)
    server.broadcast({ method: 'Target.targetCreated', params: { targetInfo: tempChild } })
    await vi.waitFor(() => {
      expect(external.agentTab('s-temp-pop')).toBe('popup-temp-child')
    })
    tools.turnEnded('s-temp-pop')
    await vi.waitFor(() => {
      expect(server.targets.has(tempParentId)).toBe(false)
      expect(server.targets.has('popup-temp-child')).toBe(false)
    })

    // 4. closeSessionTab ignores unowned targets and does not close tabs shared by another session.
    expect(
      'result' in
        (await tools.call(3, 's-owner-a', 'browser_navigate', {
          url: 'http://localhost:5173/shared-across',
          keep_open: true,
        })),
    ).toBe(true)
    const sharedAcrossId = external.agentTab('s-owner-a')!
    // Unowned target ID must never be closed by closeSessionTab.
    await external.closeSessionTab('s-owner-a', 'priv-2')
    expect(server.targets.has('priv-2')).toBe(true)
    // Tab owned by s-owner-a and shared by s-reader-b must stay open when s-owner-a closes it.
    await external.shareTab('s-reader-b', sharedAcrossId)
    await external.closeSessionTab('s-owner-a', sharedAcrossId)
    expect(server.targets.has(sharedAcrossId)).toBe(true)

    // 5. Cross-transport shutdown protection: physical tab kept/shared in extension stays open
    // even when another direct Chrome session owns it as a temporary tab (and vice versa).
    expect(
      'result' in
        (await tools.call(4, 's-direct-temp', 'browser_navigate', {
          url: 'http://localhost:5173/cross-transport',
        })),
    ).toBe(true)
    const crossCdpId = external.agentTab('s-direct-temp')!
    ext.tabs.set(301, {
      tabId: 301,
      windowId: 1,
      title: 'Cross Transport Tab',
      url: 'http://localhost:5173/cross-transport',
      active: false,
      groupId: -1,
      inKettuGroup: false,
      targetId: crossCdpId,
    })
    ext.attachTargetIds.set(301, crossCdpId)
    external.setSessionEngine('s-ext-share', 'extension')
    await external.shareTab('s-ext-share', 'ext:prof-dual:301')

    // Also test the reverse direction: temporary extension owned tab whose direct equivalent is kept.
    expect(
      'result' in
        (await tools.call(5, 's-direct-kept', 'browser_navigate', {
          url: 'http://localhost:5173/cross-kept',
          keep_open: true,
        })),
    ).toBe(true)
    const keptCrossCdpId = external.agentTab('s-direct-kept')!
    ext.tabs.set(302, {
      tabId: 302,
      windowId: 1,
      title: 'Cross Kept Tab',
      url: 'http://localhost:5173/cross-kept',
      active: false,
      groupId: 77,
      inKettuGroup: true,
      targetId: keptCrossCdpId,
    })
    ext.attachTargetIds.set(302, keptCrossCdpId)
    external.setSessionEngine('s-ext-temp', 'extension')
    await external.tabs('s-ext-temp', { action: 'list' })
    const sessionsMap = (
      external as unknown as {
        sessions: Map<string, { ownedTabs: string[]; agentTab: string | null }>
      }
    ).sessions
    const extTempSession = sessionsMap.get('s-ext-temp')!
    extTempSession.ownedTabs.push('ext:prof-dual:302')
    extTempSession.agentTab = 'ext:prof-dual:302'

    // One unrelated temporary direct tab that SHOULD close on shutdown.
    expect(
      'result' in
        (await tools.call(6, 's-shut-only', 'browser_navigate', {
          url: 'http://localhost:5173/shut-only',
        })),
    ).toBe(true)
    const shutOnlyId = external.agentTab('s-shut-only')!

    await external.shutdown()
    expect(server.targets.has(shutOnlyId)).toBe(false)
    expect(server.targets.has(crossCdpId)).toBe(true)
    expect(server.targets.has(keptCrossCdpId)).toBe(true)
    expect(ext.tabRequests.some((r) => r.method === 'tabs.close' && r.params.tabId === 302)).toBe(
      false,
    )
    expect(server.targets.has('popup-kept-child')).toBe(true)
  })

  it('re-checks tab eligibility after async direct detach so sharing, focusing, or starting a new turn cancels closing (#12909)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: true, idleDetach: 'manual' },
    })

    // 1. User shares the tab to another session while detachTargetClean is awaiting sendIdleOverlay.
    expect(
      'result' in
        (await tools.call(1, 's-race-share', 'browser_navigate', {
          url: 'http://localhost:5173/race-share',
        })),
    ).toBe(true)
    const shareRaceId = external.agentTab('s-race-share')!
    let releaseOverlay!: () => void
    let enteredResolve!: () => void
    const entered = new Promise<void>((r) => {
      enteredResolve = r
    })
    server.idleOverlayGate = new Promise<void>((r) => {
      releaseOverlay = r
    })
    server.onIdleOverlayEntered = () => enteredResolve()

    tools.turnEnded('s-race-share')
    await entered
    const sharePromise = external.shareTab('s-other-share', shareRaceId)
    await new Promise((r) => setTimeout(r, 20))
    server.idleOverlayGate = null
    server.onIdleOverlayEntered = null
    releaseOverlay()
    await sharePromise

    await new Promise((r) => setTimeout(r, 50))
    expect(server.targets.has(shareRaceId)).toBe(true)

    // 2. Starting a new turn while detachTargetClean is in-flight cancels close and preserves the tab.
    expect(
      'result' in
        (await tools.call(2, 's-race-turn', 'browser_navigate', {
          url: 'http://localhost:5173/race-turn',
        })),
    ).toBe(true)
    const turnRaceId = external.agentTab('s-race-turn')!
    let releaseTurnOverlay!: () => void
    let turnEnteredResolve!: () => void
    const turnEntered = new Promise<void>((r) => {
      turnEnteredResolve = r
    })
    server.idleOverlayGate = new Promise<void>((r) => {
      releaseTurnOverlay = r
    })
    server.onIdleOverlayEntered = () => turnEnteredResolve()

    tools.turnEnded('s-race-turn')
    await turnEntered
    const nextSnapPromise = tools.call(3, 's-race-turn', 'browser_snapshot', {})
    await new Promise((r) => setTimeout(r, 20))
    server.idleOverlayGate = null
    server.onIdleOverlayEntered = null
    releaseTurnOverlay()

    const nextSnap = await nextSnapPromise
    expect('result' in nextSnap).toBe(true)
    expect(server.targets.has(turnRaceId)).toBe(true)
    expect(external.agentTab('s-race-turn')).toBe(turnRaceId)
  })

  it('closes agent-owned tabs when setSessions() removes a session before endSessions() arrives, and clears retained tabs if the session returns (#12818)', async () => {
    const { server, external, tools } = await setup({
      browserSettings: { defaultEngine: 'autoconnect', autoCloseTabs: false, idleDetach: 'manual' },
    })

    // 1. Sidebar archive/delete order: setSessions() drops s-archive first, then endSessions() arrives.
    expect(
      'result' in
        (await tools.call(1, 's-archive', 'browser_navigate', {
          url: 'http://localhost:5173/sidebar-archive',
        })),
    ).toBe(true)
    const archivedOwned = external.agentTab('s-archive')!
    await external.shareTab('s-archive', 'priv-1')

    // Renderer removes s-archive before host:sessions-ended arrives: detach only, no close yet.
    external.setSessions(['s-other'])
    await vi.waitFor(() => {
      expect(external.tabTarget(archivedOwned)).toBeNull()
      expect(external.tabTarget('priv-1')).toBeNull()
    })
    expect(server.targets.has(archivedOwned)).toBe(true)
    expect(server.targets.has('priv-1')).toBe(true)

    // Repeated setSessions() reconciliation while s-archive is absent keeps the pending record.
    external.setSessions(['s-other', 's-another'])
    expect(server.targets.has(archivedOwned)).toBe(true)

    // Subsequent endSessions() closes the retained agent-owned tab without touching user-shared priv-1.
    external.endSessions(['s-archive'])
    await vi.waitFor(() => {
      expect(server.targets.has(archivedOwned)).toBe(false)
    })
    expect(server.targets.has('priv-1')).toBe(true)

    // 2. If a forgotten session returns in setSessions(), its pending owned-tab record is cleared.
    expect(
      'result' in
        (await tools.call(2, 's-return', 'browser_navigate', {
          url: 'http://localhost:5173/returns',
        })),
    ).toBe(true)
    const returningOwned = external.agentTab('s-return')!
    external.setSessions(['s-other'])
    await vi.waitFor(() => {
      expect(external.tabTarget(returningOwned)).toBeNull()
    })
    external.setSessions(['s-return', 's-other'])
    external.endSessions(['s-return'])
    await new Promise((r) => setTimeout(r, 30))
    expect(server.targets.has(returningOwned)).toBe(true)

    // 3. If another live session references the tab before endSessions() arrives, it stays open.
    expect(
      'result' in
        (await tools.call(3, 's-claimed', 'browser_navigate', {
          url: 'http://localhost:5173/claimed',
        })),
    ).toBe(true)
    const claimedOwned = external.agentTab('s-claimed')!
    external.setSessions(['s-keeper'])
    await vi.waitFor(() => {
      expect(external.tabTarget(claimedOwned)).toBeNull()
    })
    await external.shareTab('s-keeper', claimedOwned)
    external.endSessions(['s-claimed'])
    await new Promise((r) => setTimeout(r, 30))
    expect(server.targets.has(claimedOwned)).toBe(true)
  })
})
