import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_SESSION_TABS } from '@shared/browser'
import { IDLE_CONTROL } from '@shared/control'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from './extension-framing'
import { ExternalBrowserManager, classifyExtensionDebuggerDetach } from './external'
import { ExtensionServer, type ExtensionTabRecord } from './extension-server'
import { nativeMessagingTargets, registerNativeMessagingHosts } from './native-messaging'
import type { BrowserViews } from './views'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  WebContentsView: class {},
  session: { fromPartition: () => ({}) },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const { BrowserTools } = await import('./tools')

class MockExtensionClient {
  private socket!: Socket
  private readonly decoder = new NativeFrameDecoder()
  private readonly reassembler = new ExtensionChunkReassembler()
  readonly tabs = new Map<number, ExtensionTabRecord>()
  readonly attached = new Set<number>()
  readonly commands: { tabId: number; method: string; params?: Record<string, unknown> }[] = []
  readonly overlayUpdates: { tabId: number; kind: string }[] = []
  readonly overlayInjecting: { tabId: number; active: boolean }[] = []
  readonly focusedTabs: number[] = []
  readonly closedTabs: number[] = []
  readonly detachedTabs: number[] = []
  readonly protocolLog: { method: string; tabId: number; kind?: string }[] = []
  readonly receivedStates: unknown[] = []
  readonly receivedWelcomes: Record<string, unknown>[] = []
  readonly receivedPings: number[] = []
  readonly receivedPongs: number[] = []
  dropPings = false
  pingDelayMs = 0
  dropTabsList = false
  socketClosed = false
  failNextAttachError: string | null = null
  failNextIdleOverlayUpdates = 0
  readonly failNavigateUrls = new Map<string, string>()
  readonly redirectUrls = new Map<string, string>()
  onMouseReleased: ((tabId: number) => void) | null = null
  private nextTabId = 100
  screenshotPayload = 'iVBORw0KGgo='

  async connectUnix(socketPath: string): Promise<void> {
    this.socket = createConnection(socketPath)
    await new Promise<void>((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    this.wireSocket()
  }

  async connectTcp(port: number, token: string): Promise<void> {
    this.socket = createConnection({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      this.socket.once('connect', resolve)
      this.socket.once('error', reject)
    })
    this.wireSocket()
    this.send({ type: 'auth', token })
  }

  send(msg: object): void {
    for (const frame of encodeExtensionFrames(msg)) {
      this.socket.write(packNativeFrame(frame))
    }
  }

  hello(
    instanceId = 'profile-work',
    profileName = 'Work',
    overrides?: {
      browserName?: string
      browserId?: string
      extensionVersion?: string
      reconnect?: Record<string, unknown>
    },
  ): void {
    this.send({
      type: 'hello',
      instanceId,
      profileName,
      browserName: overrides?.browserName ?? 'Google Chrome',
      ...(overrides?.browserId ? { browserId: overrides.browserId } : {}),
      browserVersion: '144.0.7500.12',
      extensionVersion: overrides?.extensionVersion ?? '0.1.0',
      extensionId: 'icabonnjfbldjdjdlidaagfclkhgakhe',
      ...(overrides?.reconnect ? { reconnect: overrides.reconnect } : {}),
    })
  }

  close(): void {
    this.socket?.destroy()
  }

  private wireSocket(): void {
    this.socket.on('close', () => {
      this.socketClosed = true
    })
    this.socket.on('data', (chunk: Buffer) => {
      for (const raw of this.decoder.push(chunk)) {
        const msg = this.reassembler.push(raw) as Record<string, unknown> | null
        if (!msg) continue
        if (msg.type === 'welcome') {
          this.receivedWelcomes.push(msg)
          this.receivedStates.push(msg.state)
          continue
        }
        if (msg.type === 'stateSync') {
          this.receivedStates.push(msg.state)
          continue
        }
        if (msg.type === 'ping') {
          const ts = Number(msg.ts)
          this.receivedPings.push(ts)
          if (!this.dropPings) {
            if (this.pingDelayMs > 0) {
              setTimeout(() => {
                if (!this.socket.destroyed) this.send({ type: 'pong', ts })
              }, this.pingDelayMs)
            } else {
              this.send({ type: 'pong', ts })
            }
          }
          continue
        }
        if (msg.type === 'pong') {
          this.receivedPongs.push(Number(msg.ts))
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
  }

  /** When true, `tabs.create` respects `params.active === false` like real Chrome background tabs. */
  honorCreateActive = false
  /** Optional delay before answering `tabs.list`, for race-condition tests. */
  tabsListDelayMs = 0
  /** Optional error returned by `tabs.list` while keeping the connection alive. */
  failTabsListError: string | null = null
  /** Optional gate pausing `cdp.detach` replies to test mid-detach races. */
  detachGate: Promise<void> | null = null
  onDetachEntered: (() => void) | null = null

  private handleReq(id: number, method: string, params: Record<string, unknown>): void {
    if (method === 'tabs.list') {
      if (this.dropTabsList) return
      if (this.failTabsListError) {
        this.send({ type: 'reply', id, ok: false, error: this.failTabsListError })
        return
      }
      const reply = (): void => {
        this.send({ type: 'reply', id, ok: true, result: { tabs: [...this.tabs.values()] } })
      }
      if (this.tabsListDelayMs > 0) {
        setTimeout(reply, this.tabsListDelayMs)
      } else {
        reply()
      }
      return
    }
    if (method === 'tabs.create') {
      const tabId = this.nextTabId++
      const tab: ExtensionTabRecord = {
        tabId,
        windowId: 1,
        title: 'New Tab',
        url: String(params.url ?? 'about:blank'),
        active: this.honorCreateActive ? params.active !== false : true,
        groupId: 77,
        inKettuGroup: true,
      }
      this.tabs.set(tabId, tab)
      this.send({ type: 'reply', id, ok: true, result: { tab } })
      return
    }
    if (method === 'tabs.focus') {
      this.focusedTabs.push(Number(params.tabId))
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'tabs.close') {
      const tabId = Number(params.tabId)
      this.closedTabs.push(tabId)
      this.tabs.delete(tabId)
      this.attached.delete(tabId)
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'cdp.attach') {
      if (this.failNextAttachError) {
        const error = this.failNextAttachError
        this.failNextAttachError = null
        this.send({ type: 'reply', id, ok: false, error })
        return
      }
      const tabId = Number(params.tabId)
      this.attached.add(tabId)
      const targetId = this.tabs.get(tabId)?.targetId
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
      this.detachedTabs.push(tabId)
      this.protocolLog.push({ method: 'cdp.detach', tabId })
      const finish = (): void => {
        this.attached.delete(tabId)
        this.send({ type: 'reply', id, ok: true, result: { detached: true } })
      }
      if (this.detachGate) {
        this.onDetachEntered?.()
        const gate = this.detachGate
        void gate.then(finish)
        return
      }
      finish()
      return
    }
    if (method === 'overlay.update') {
      const tabId = Number(params.tabId)
      const kind = String(params.kind ?? 'idle')
      this.overlayUpdates.push({
        tabId,
        kind,
      })
      this.protocolLog.push({ method: 'overlay.update', tabId, kind })
      if (kind === 'idle' && this.failNextIdleOverlayUpdates > 0) {
        this.failNextIdleOverlayUpdates -= 1
        this.send({
          type: 'reply',
          id,
          ok: false,
          error: 'Could not establish connection. Receiving end does not exist.',
        })
        return
      }
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'overlay.setInjecting') {
      this.overlayInjecting.push({
        tabId: Number(params.tabId),
        active: params.active === true,
      })
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'cdp.send') {
      const tabId = Number(params.tabId)
      const cdpMethod = String(params.method)
      const cdpParams = (params.params ?? {}) as Record<string, unknown>
      this.commands.push({ tabId, method: cdpMethod, params: cdpParams })

      if (cdpMethod === 'Page.navigate') {
        const requestedUrl = String(cdpParams.url ?? 'about:blank')
        const errorText = this.failNavigateUrls.get(requestedUrl)
        if (errorText) {
          this.send({ type: 'reply', id, ok: true, result: { frameId: 'main', errorText } })
          return
        }
        const url = this.redirectUrls.get(requestedUrl) ?? requestedUrl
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
      if (cdpMethod === 'Page.getFrameTree') {
        this.send({
          type: 'reply',
          id,
          ok: true,
          result: {
            frameTree: {
              frame: { id: 'main', url: this.tabs.get(tabId)?.url ?? 'about:blank' },
            },
          },
        })
        return
      }
      if (cdpMethod === 'Page.reload') {
        const url = this.tabs.get(tabId)?.url ?? 'about:blank'
        this.send({ type: 'reply', id, ok: true, result: {} })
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
      if (cdpMethod === 'Input.dispatchMouseEvent') {
        if (cdpParams.type === 'mouseReleased') {
          this.onMouseReleased?.(tabId)
        }
        this.send({ type: 'reply', id, ok: true, result: {} })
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
                role: { value: 'button' },
                name: { value: 'Continue' },
                backendDOMNodeId: 42,
              },
            ],
          },
        })
        return
      }
      if (cdpMethod === 'DOM.resolveNode') {
        this.send({ type: 'reply', id, ok: true, result: { object: { objectId: 'obj-42' } } })
        return
      }
      if (cdpMethod === 'Runtime.callFunctionOn') {
        this.send({
          type: 'reply',
          id,
          ok: true,
          result: { result: { value: { x: 100, y: 60, covered: null, inside: true } } },
        })
        return
      }
      if (cdpMethod === 'Runtime.evaluate') {
        this.send({
          type: 'reply',
          id,
          ok: true,
          result: { result: { type: 'object', objectId: 'obj-global' } },
        })
        return
      }
      if (cdpMethod === 'Page.captureScreenshot') {
        this.send({ type: 'reply', id, ok: true, result: { data: this.screenshotPayload } })
        return
      }
      this.send({ type: 'reply', id, ok: true, result: {} })
      return
    }
    this.send({ type: 'reply', id, ok: false, error: `Unknown method ${method}` })
  }
}

function makeFakeViews(opts?: {
  checkOrigin?: (sessionId: string, url: string) => Promise<'allow' | 'deny' | 'timeout'>
  needsOriginApproval?: (sessionId: string, url: string) => boolean
  setStrictOrigins?: (sessionId: string, strict: boolean) => void
}): BrowserViews {
  return {
    hasWindow: () => true,
    isReadOnly: () => false,
    agentTab: () => null,
    tabContents: () => null,
    setDriving: vi.fn(),
    setProject: vi.fn(),
    setStrictOrigins: vi.fn((sessionId: string, strict: boolean) =>
      opts?.setStrictOrigins?.(sessionId, strict),
    ),
    setOriginWait: vi.fn(),
    userTabFor: () => null,
    allowTab: vi.fn(),
    readyAgentTab: vi.fn(async () => {}),
    needsOriginApproval: vi.fn((sessionId: string, url: string) =>
      opts?.needsOriginApproval ? opts.needsOriginApproval(sessionId, url) : false,
    ),
    checkOrigin: vi.fn(async (sessionId: string, url: string) =>
      opts?.checkOrigin ? opts.checkOrigin(sessionId, url) : ('allow' as const),
    ),
    controlChanged: vi.fn(),
    acted: vi.fn(),
  } as unknown as BrowserViews
}

describe('ExtensionServer + ExternalBrowserManager (MV3 Native Messaging)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function setup(options?: {
    transport?: 'unix' | 'tcp'
    browserSettings?: Partial<SettingsFile['browser']>
    checkOrigin?: (sessionId: string, url: string) => Promise<'allow' | 'deny' | 'timeout'>
    needsOriginApproval?: (sessionId: string, url: string) => boolean
    setStrictOrigins?: (sessionId: string, strict: boolean) => void
    extensionOverlayRetryMs?: number
    tabSwitchDetachReconcileMs?: number
  }) {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-test-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const settings: SettingsFile = {
      ...DEFAULT_SETTINGS,
      browser: {
        ...DEFAULT_SETTINGS.browser,
        defaultEngine: 'extension',
        isolateTabs: true,
        autoTakeOverOnInteract: true,
        idleDetach: 'manual',
        ...options?.browserSettings,
      },
    }
    const views = makeFakeViews({
      checkOrigin: options?.checkOrigin,
      needsOriginApproval: options?.needsOriginApproval,
      setStrictOrigins: options?.setStrictOrigins,
    })
    const toolsRef: { current: InstanceType<typeof BrowserTools> | null } = { current: null }

    const onExternalNotice = vi.fn()
    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.52',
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
      onExternalNotice,
      log: vi.fn(),
      registerHost: async () => ({
        hostPath: '/tmp/kettu-browser-host',
        registeredBrowsers: ['Google Chrome'],
        error: null,
      }),
      extensionServerOptions: {
        transport: options?.transport ?? 'tcp',
        socketPath: join(dir, 'browser.sock'),
        connectFilePath: join(dir, 'browser-host.txt'),
      },
      extensionOverlayRetryMs: options?.extensionOverlayRetryMs,
      tabSwitchDetachReconcileMs: options?.tabSwitchDetachReconcileMs,
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())

    const opened = vi.fn()
    const handedBack = vi.fn()
    const tools = new BrowserTools({
      views,
      external,
      controlChanged: vi.fn(),
      handedBack,
      opened,
      log: vi.fn(),
    })
    toolsRef.current = tools
    return {
      external,
      tools,
      views,
      opened,
      handedBack,
      onExternalNotice,
      server: external.getExtensionServer(),
    }
  }

  it('rejects unauthenticated TCP connections and accepts authenticated extension with >1 MiB chunked payloads', async () => {
    const { external, tools, opened, server } = await setup({ transport: 'tcp' })
    expect(server.port).toBeGreaterThan(0)
    expect(server.authToken).toBeTruthy()

    // Wrong token must immediately close the socket.
    const bad = createConnection({ host: '127.0.0.1', port: server.port! })
    const closed = new Promise<boolean>((resolve) => bad.once('close', () => resolve(true)))
    bad.write(packNativeFrame({ type: 'auth', token: 'wrong-token' }))
    expect(await closed).toBe(true)

    // Authenticated extension connects cleanly and transfers a > 1.4 MiB chunked screenshot.
    const ext = new MockExtensionClient()
    ext.tabs.set(1, {
      tabId: 1,
      windowId: 1,
      title: 'Private Inbox',
      url: 'https://mail.google.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    const ping = await external.pingExtensionInstance('prof-work')
    expect(ping.ok).toBe(true)

    // Private tab must stay hidden from browser_tabs(list).
    const emptyList = await tools.call(1, 's1', 'browser_tabs', { action: 'list' })
    expect('result' in emptyList && emptyList.result.value.tabs).toEqual([])
    expect(external.sessionState('s1').privateTabCount).toBe(1)

    // Navigate creates a tab inside the orange Kettu tab group without auto-opening Kettu's side panel.
    const nav = await tools.call(2, 's1', 'browser_navigate', {
      url: 'https://dashboard.stripe.com/invoices',
    })
    expect('result' in nav).toBe(true)
    expect(opened).not.toHaveBeenCalled()
    const state = external.sessionState('s1')
    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0].inKettuGroup).toBe(true)

    // Send a > 1.4 MiB screenshot reply that MUST traverse 768 KiB chunking end-to-end.
    const bigBase64 = Buffer.alloc(1_100_000, 0x42).toString('base64')
    ext.screenshotPayload = bigBase64
    const target = external.tabTarget(state.tabs[0].id)!
    const shot = await target.sendCommand<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
    })
    expect(shot.data).toBe(bigBase64)
  })

  it('handles popup shareTab, strict explicit takeover/handBack gating, input pass-through, replaced_with_devtools, and immediate idle detach', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { idleDetach: 'immediate' },
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'GitHub Pull Requests',
      url: 'https://github.com/KettuAI/Kettu/pulls',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setSessionEngine('s1', 'extension')

    // 用户在扩展弹窗点击「共享此标签给 Kettu」。
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 55 })
    await vi.waitFor(() => {
      expect(external.sessionState('s1').tabs.some((t) => t.shared)).toBe(true)
    })

    // 智能体开始操作共享标签 -> 控制权进入 agent 锁定态。
    const snap = await tools.call(1, 's1', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    // 旧版扩展上报的 userInteract 不再自动抢走控制权，防止异步竞态自踢。
    ext.send({ type: 'userInteract', tabId: 55 })
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s1').kind).toBe('agent')

    // 智能体执行点击时成对调用 overlay.setInjecting(true / false) 瞬时穿透护盾。
    ext.overlayInjecting.length = 0
    const clickRes = await tools.call(2, 's1', 'browser_click', { ref: 'e1' })
    expect('result' in clickRes).toBe(true)
    expect(ext.overlayInjecting.filter((e) => e.active).length).toBeGreaterThan(0)
    expect(ext.overlayInjecting.filter((e) => e.active).length).toBe(
      ext.overlayInjecting.filter((e) => !e.active).length,
    )

    // 只有用户显式点击「接管（takeOver）」才切入用户接管态并立即冻结智能体。
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    // 用户接管并断开调试（例如打开了 DevTools）期间，智能体新调用不得偷偷重新 attach。
    ext.attached.delete(55)
    ext.send({ type: 'debuggerDetached', tabId: 55, reason: 'replaced_with_devtools' })
    let blockedResolved = false
    const pendingCall = tools.call(3, 's1', 'browser_snapshot', {}).then((res) => {
      blockedResolved = true
      return res
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(blockedResolved).toBe(false)
    expect(ext.attached.has(55)).toBe(false)

    // 用户点击「交还（handBack）」后，才重新附加调试器并继续完成挂起的调用。
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
    })
    const afterHandBack = await pendingCall
    expect('result' in afterHandBack).toBe(true)
    expect(ext.attached.has(55)).toBe(true)

    // 回合结束且配置 immediate 空闲断开时，自动发送 cdp.detach 消除顶部调试提示条。
    tools.turnEnded('s1')
    await vi.waitFor(() => {
      expect(ext.attached.size).toBe(0)
    })

    // 下一回合调用自动无缝重连调试器。
    const snap2 = await tools.call(4, 's1', 'browser_snapshot', {})
    expect('result' in snap2).toBe(true)
    expect(ext.attached.has(55)).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    // 用户打开 Chrome DevTools 触发 replaced_with_devtools，优雅切入用户接管态。
    ext.attached.delete(55)
    ext.send({ type: 'debuggerDetached', tabId: 55, reason: 'replaced_with_devtools' })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
  })

  it('auto-switches a focused builtin/autoconnect session to extension on popup shareTab', async () => {
    const { external, tools, onExternalNotice, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'builtin' },
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(88, {
      tabId: 88,
      windowId: 1,
      title: 'LINUX DO Topic',
      url: 'https://linux.do/t/topic/3187222/133',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-main', 'Default')

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 模拟桌面端当前正打开一个尚未启用外部浏览器的普通对话（默认仍为 builtin）。
    external.setActiveSession({
      sessionId: 's-chat',
      title: '排查浏览器共享',
      agentName: 'Claude',
      readOnly: false,
    })

    // 扩展弹窗点击「共享此标签给 Kettu」：即使会话从未切过引擎，也能自动切至 extension 并共享成功。
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 88 })
    await vi.waitFor(() => {
      expect(external.engineOf('s-chat')).toBe('extension')
      expect(external.sessionState('s-chat').tabs.some((t) => t.shared)).toBe(true)
    })

    // 桌面端推送给扩展的 stateSync 应带会话标题、已共享标签 ID 与成功反馈。
    const latestState = ext.receivedStates.at(-1) as Record<string, unknown>
    expect(latestState.sessionId).toBe('s-chat')
    expect(latestState.sessionTitle).toBe('排查浏览器共享')
    expect(latestState.sharedTabIds).toEqual([88])
    expect((latestState.actionFeedback as { kind?: string } | null)?.kind).toBe('ok')
    expect(onExternalNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'shared', sessionId: 's-chat', tabTitle: 'LINUX DO Topic' }),
    )

    // 直接发起对话调用 browser_snapshot，应直接读取已共享的桌面浏览器标签。
    const snap = await tools.call(1, 's-chat', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
  })

  it('stages popup shareTab when no regular session is focused, supports revoke, and auto-claims on next session', async () => {
    const { external, tools, onExternalNotice, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'autoconnect' },
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(91, {
      tabId: 91,
      windowId: 1,
      title: 'Signed-in Dashboard',
      url: 'https://app.example.com/dashboard',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-main', 'Default')

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 模拟桌面端停在新建会话页（尚无 sessionId）。
    external.setActiveSession(null)

    ext.send({ type: 'userAction', action: 'shareTab', tabId: 91 })
    await vi.waitFor(() => {
      const latest = ext.receivedStates.at(-1) as Record<string, unknown> | undefined
      expect(latest?.pendingShare).toBe(true)
      expect(latest?.sharedTabIds).toEqual([91])
    })
    expect(onExternalNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'pending-shared', sessionId: null }),
    )

    // 先验证待绑定态下点击收回能够清空暂存。
    ext.send({ type: 'userAction', action: 'revokeTab', tabId: 91 })
    await vi.waitFor(() => {
      const latest = ext.receivedStates.at(-1) as Record<string, unknown> | undefined
      expect(latest?.pendingShare).toBe(false)
      expect(latest?.sharedTabIds).toEqual([])
    })

    // 再次暂存，随后直接通过新会话触发浏览器工具调用，自动认领并切到 extension 引擎。
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 91 })
    await vi.waitFor(() => {
      expect(external.hasPendingSharedTabs()).toBe(true)
    })

    const snap = await tools.call(1, 's-new', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
    expect(external.engineOf('s-new')).toBe('extension')
    expect(external.sessionState('s-new').tabs.some((t) => t.shared)).toBe(true)
    expect(external.hasPendingSharedTabs()).toBe(false)
  })

  it('rejects popup shareTab with explicit error feedback when focused on an isolated Bot work session', async () => {
    const { external, onExternalNotice, server } = await setup({ transport: 'tcp' })

    const ext = new MockExtensionClient()
    ext.tabs.set(99, {
      tabId: 99,
      windowId: 1,
      title: 'Private Console',
      url: 'https://console.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-main', 'Default')

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setActiveSession({
      sessionId: 'bot-work-1',
      title: 'Bot Task',
      agentName: 'Bot',
      readOnly: true,
    })

    ext.send({ type: 'userAction', action: 'shareTab', tabId: 99 })
    await vi.waitFor(() => {
      const latest = ext.receivedStates.at(-1) as Record<string, unknown> | undefined
      const fb = latest?.actionFeedback as { kind?: string; code?: string } | null | undefined
      expect(fb?.kind).toBe('error')
      expect(fb?.code).toBe('bot_isolated')
    })
    expect(external.sessionState('bot-work-1').tabs).toHaveLength(0)
    expect(onExternalNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'rejected',
        sessionId: 'bot-work-1',
        reason: 'bot-isolated',
      }),
    )
  })

  it('uses hostInfo browserId to override legacy extension Chrome fallback and preserves multi-profile instances (#4265)', async () => {
    const { external, server } = await setup({ transport: 'tcp' })

    // 场景 1：Vivaldi 拉起宿主上报 hostBrowserId: 'vivaldi'，旧版扩展仍自报 Google Chrome；
    // 同一浏览器连接两个 Profile 时应各自保留独立 instanceId，并同时校正为 Vivaldi。
    const vivaldiDefault = new MockExtensionClient()
    await vivaldiDefault.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => vivaldiDefault.close())
    vivaldiDefault.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'vivaldi' })
    // 后续重复/伪造的 hostInfo 必须被忽略。
    vivaldiDefault.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'chrome' })
    vivaldiDefault.hello('vivaldi-default', 'Default', { browserName: 'Google Chrome' })

    const vivaldiWork = new MockExtensionClient()
    await vivaldiWork.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => vivaldiWork.close())
    vivaldiWork.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'vivaldi' })
    vivaldiWork.hello('vivaldi-work', 'Work', { browserName: 'Google Chrome' })

    // 场景 2：宿主确认非已知浏览器（hostBrowserId: 'unknown'），旧版扩展泛化报 Google Chrome ->
    // 保持连接可用且不再错标为 Google Chrome。
    const unknownBrowser = new MockExtensionClient()
    await unknownBrowser.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => unknownBrowser.close())
    unknownBrowser.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'unknown' })
    unknownBrowser.hello('unknown-prof', 'Personal', { browserName: 'Google Chrome' })

    // 场景 3：向后兼容旧版 kettu-browser-host（不发 hostInfo 帧）。
    const legacyHost = new MockExtensionClient()
    await legacyHost.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => legacyHost.close())
    legacyHost.hello('legacy-edge', 'Default', { browserName: 'Microsoft Edge' })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(4)
    })

    const status = await external.status()
    const byId = new Map(status.extensionInstances.map((inst) => [inst.instanceId, inst]))

    expect(byId.get('vivaldi-default')).toMatchObject({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      profileName: 'Default',
    })
    expect(byId.get('vivaldi-work')).toMatchObject({
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      profileName: 'Work',
    })
    expect(byId.get('unknown-prof')).toMatchObject({
      browserId: 'unknown',
      browserName: 'Chromium',
      profileName: 'Personal',
    })
    expect(byId.get('legacy-edge')).toMatchObject({
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      profileName: 'Default',
    })

    // 未知浏览器连接仍可正常 ping 通信，且默认会话展示的浏览器名也被正确校正为 Vivaldi。
    expect((await external.pingExtensionInstance('unknown-prof')).ok).toBe(true)
    expect(external.sessionState('s-vivaldi').browserName).toBe('Vivaldi')
  })

  it('exposes multi-profile browser_targets and enforces approval, isolation, disambiguation and offline errors in browser_select_target (#4814)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension' },
    })

    const extDefault = new MockExtensionClient()
    extDefault.tabs.set(11, {
      tabId: 11,
      windowId: 1,
      title: 'Default Home',
      url: 'https://default.example.com',
      active: true,
      groupId: 1,
      inKettuGroup: true,
    })
    await extDefault.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extDefault.close())
    extDefault.hello('prof-default', 'default', { browserName: 'Google Chrome' })

    const extTest2 = new MockExtensionClient()
    await extTest2.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extTest2.close())
    extTest2.hello('prof-test2', 'test2', { browserName: 'Google Chrome' })

    const extEdgeWork = new MockExtensionClient()
    await extEdgeWork.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extEdgeWork.close())
    extEdgeWork.hello('prof-edge-work', 'work', { browserName: 'Microsoft Edge' })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(3)
    })

    // 1. 普通会话（含 Bot 主对话）：browser_targets 返回当前绑定目标与全部 3 个已连接 Profile。
    const initialTargets = await tools.call(1, 's-multi', 'browser_targets', {})
    expect('result' in initialTargets).toBe(true)
    if (!('result' in initialTargets)) return
    expect(initialTargets.result.value).toMatchObject({
      engine: 'extension',
      defaultEngine: 'extension',
      isolated: false,
      currentTarget: {
        id: 'prof-default',
        engine: 'extension',
        name: 'Google Chrome · default',
        profileName: 'default',
        browserId: 'chrome',
        browserName: 'Google Chrome',
        mode: 'extension',
        online: true,
      },
    })
    const listedTargets = initialTargets.result.value.targets as Array<Record<string, unknown>>
    expect(listedTargets).toHaveLength(3)
    expect(listedTargets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'prof-default',
          name: 'Google Chrome · default',
          profileName: 'default',
          browserId: 'chrome',
          mode: 'extension',
          extensionVersion: '0.1.0',
          online: true,
          isDefault: true,
          activeTabs: 1,
          current: true,
        }),
        expect.objectContaining({
          id: 'prof-test2',
          name: 'Google Chrome · test2',
          profileName: 'test2',
          isDefault: false,
          current: false,
        }),
        expect.objectContaining({
          id: 'prof-edge-work',
          name: 'Microsoft Edge · work',
          profileName: 'work',
          browserId: 'edge',
          isDefault: false,
          current: false,
        }),
      ]),
    )

    // 2. 选择当前已绑定的默认目标：幂等返回，不弹审批卡。
    const sameTarget = await tools.call(2, 's-multi', 'browser_select_target', {
      target: 'default',
    })
    expect('result' in sameTarget && sameTarget.result.value).toMatchObject({
      switched: false,
      engine: 'extension',
      currentTarget: { id: 'prof-default' },
    })

    // 3. 首次跨 Profile 切换至 test2：必须返回 needs_allow 审批要求，且不提前改变绑定状态。
    const needAllow = await tools.call(3, 's-multi', 'browser_select_target', {
      target: 'test2',
    })
    expect('error' in needAllow).toBe(true)
    if ('error' in needAllow) {
      expect(needAllow.error.code).toBe('needs_allow')
      expect(needAllow.error.target).toEqual({
        id: 'prof-test2',
        name: 'Google Chrome · test2',
      })
    }

    // 4. 审批通过（携带 allowTarget）后完成切换，并在 test2 内打开网页且与 default 标签隔离。
    const switched = await tools.call(
      4,
      's-multi',
      'browser_select_target',
      { target: 'test2' },
      '',
      undefined,
      undefined,
      { allowTarget: 'prof-test2' },
    )
    expect('result' in switched && switched.result.value).toMatchObject({
      switched: true,
      engine: 'extension',
      currentTarget: { id: 'prof-test2', name: 'Google Chrome · test2' },
    })

    const navInTest2 = await tools.call(5, 's-multi', 'browser_navigate', {
      url: 'http://localhost:5173/in-test2',
    })
    expect('result' in navInTest2).toBe(true)
    expect(
      extTest2.commands.some(
        (c) => c.method === 'Page.navigate' && c.params?.url === 'http://localhost:5173/in-test2',
      ),
    ).toBe(true)
    expect(extDefault.commands.some((c) => c.method === 'Page.navigate')).toBe(false)

    // 5. 切回原本的 default 和再次切去已批准过的 test2 均无需再次审批，且各自标签列表互不串台。
    const backToDefault = await tools.call(6, 's-multi', 'browser_select_target', {
      target: 'prof-default',
    })
    expect('result' in backToDefault && backToDefault.result.value).toMatchObject({
      switched: true,
      currentTarget: { id: 'prof-default' },
    })
    const defaultTabs = await tools.call(7, 's-multi', 'browser_tabs', { action: 'list' })
    expect('result' in defaultTabs && defaultTabs.result.value.tabs).toEqual([])

    const backToTest2 = await tools.call(8, 's-multi', 'browser_select_target', {
      target: 'Google Chrome · test2',
    })
    expect('result' in backToTest2 && backToTest2.result.value).toMatchObject({
      switched: true,
      currentTarget: { id: 'prof-test2' },
    })
    const test2Tabs = await tools.call(9, 's-multi', 'browser_tabs', { action: 'list' })
    expect('result' in test2Tabs && (test2Tabs.result.value.tabs as unknown[]).length).toBe(1)

    // 6. 切回 builtin 无需审批；随后切至未批准过的 Edge Profile 需审批。
    const toBuiltin = await tools.call(10, 's-multi', 'browser_select_target', {
      target: 'builtin',
    })
    expect('result' in toBuiltin && toBuiltin.result.value).toMatchObject({
      switched: true,
      engine: 'builtin',
      currentTarget: { id: 'builtin', mode: 'builtin' },
    })
    const needEdgeAllow = await tools.call(11, 's-multi', 'browser_select_target', {
      target: 'work',
    })
    expect('error' in needEdgeAllow && needEdgeAllow.error.code).toBe('needs_allow')

    // 7. 重名 Profile 消歧 + 离线/不存在目标报错提示先调 browser_targets。
    const extChromeWork = new MockExtensionClient()
    await extChromeWork.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extChromeWork.close())
    extChromeWork.hello('prof-chrome-work', 'work', { browserName: 'Google Chrome' })
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(4)
    })

    const ambiguous = await tools.call(12, 's-multi', 'browser_select_target', { target: 'work' })
    expect('error' in ambiguous && ambiguous.error.code).toBe('invalid')
    if ('error' in ambiguous) {
      expect(ambiguous.error.message).toContain('prof-edge-work')
      expect(ambiguous.error.message).toContain('prof-chrome-work')
    }

    extTest2.close()
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(3)
    })
    const offline = await tools.call(13, 's-multi', 'browser_select_target', { target: 'test2' })
    expect('error' in offline && offline.error.code).toBe('unavailable')
    if ('error' in offline) {
      expect(offline.error.message).toContain('browser_targets')
    }

    // 8. 隔离 Bot 工作会话硬拦截：即使 views.isReadOnly() 为 false，传入 isolated: true 也强制锁定内置浏览器。
    const botTargets = await tools.call(
      14,
      'bot-work-isolated',
      'browser_targets',
      {},
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('result' in botTargets && botTargets.result.value).toMatchObject({
      engine: 'builtin',
      isolated: true,
      currentTarget: { id: 'builtin', engine: 'builtin' },
      targets: [],
    })

    const botSelectExt = await tools.call(
      15,
      'bot-work-isolated',
      'browser_select_target',
      { target: 'default' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('error' in botSelectExt && botSelectExt.error.code).toBe('not_allowed')

    const botSelectBuiltin = await tools.call(
      16,
      'bot-work-isolated',
      'browser_select_target',
      { target: 'builtin' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('result' in botSelectBuiltin && botSelectBuiltin.result.value).toMatchObject({
      switched: false,
      engine: 'builtin',
      isolated: true,
    })

    // 9. 扩展模式不支持 browser_upload_file：返回明确 unavailable 提示并引导回退 browser_ask_user；
    // 隔离 Bot 会话仍优先触发既有的 not_allowed 外部浏览器拦截（#4602）。
    const extUpload = await tools.call(17, 's-ext-upload', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: ['/tmp/demo.pdf'],
    })
    expect('error' in extUpload).toBe(true)
    if ('error' in extUpload) {
      expect(extUpload.error.code).toBe('unavailable')
      expect(extUpload.error.message).toContain('Desktop extension')
      expect(extUpload.error.message).toContain('browser_ask_user')
    }

    // Isolated Bot sessions always resolve to the built-in browser regardless of global defaultEngine
    // and never touch the desktop extension bridge.
    const botUpload = await tools.call(
      18,
      'bot-work-ext-upload',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: ['/tmp/demo.pdf'] },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('error' in botUpload && botUpload.error.code).toBe('invalid')
    expect(external.engineOf('bot-work-ext-upload')).toBe('builtin')
  })

  it('opens user-clicked session links in the connected extension, reuses matching session tabs, isolates private tabs, and falls back when offline (#4976)', async () => {
    const { external, views, server } = await setup({ transport: 'tcp' })

    // Offline extension: returns false so the caller can fall back to the system browser.
    await expect(external.openLink('s-link', 'https://example.com/docs')).resolves.toBe(false)
    expect(external.sessionState('s-link').tabs).toEqual([])

    // Invalid or non-http(s) URLs must be rejected before touching any external browser.
    for (const bad of [
      'javascript:alert(1)',
      'chrome://settings',
      'file:///etc/passwd',
      'not-a-url',
    ]) {
      await expect(external.openLink('s-link', bad)).rejects.toThrow(/http or https/)
    }

    const ext = new MockExtensionClient()
    ext.tabs.set(1, {
      tabId: 1,
      windowId: 1,
      title: 'Private Inbox',
      url: 'https://mail.google.com/',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // First click with no linked Chrome tab opens a new tab in the Kettu group and focuses it
    // without attaching the debugger or triggering an agent origin prompt.
    await expect(external.openLink('s-link', 'https://example.com/docs/')).resolves.toBe(true)
    const afterFirst = external.sessionState('s-link')
    expect(afterFirst.tabs).toHaveLength(1)
    expect(afterFirst.tabs[0]?.url).toBe('https://example.com/docs/')
    expect(afterFirst.tabs[0]?.inKettuGroup).toBe(true)
    expect(afterFirst.agentTab).toBe(afterFirst.tabs[0]?.id)
    expect(ext.attached.size).toBe(0)
    expect(views.checkOrigin).not.toHaveBeenCalled()
    expect(ext.focusedTabs).toHaveLength(1)

    const firstNumericTabId = ext.focusedTabs[0]!

    // Re-clicking the same canonical URL focuses the existing session tab without creating a duplicate.
    await expect(external.openLink('s-link', 'https://example.com/docs')).resolves.toBe(true)
    expect(external.sessionState('s-link').tabs).toHaveLength(1)
    expect(ext.focusedTabs).toEqual([firstNumericTabId, firstNumericTabId])

    // Clicking a URL already open in an unshared private tab must open a new Kettu tab instead of
    // focusing or exposing the private tab, and must not disturb the session's existing agentTab.
    await expect(external.openLink('s-link', 'https://mail.google.com/')).resolves.toBe(true)
    const afterSecond = external.sessionState('s-link')
    expect(afterSecond.tabs).toHaveLength(2)
    expect(afterSecond.agentTab).toBe(afterFirst.agentTab)
    expect(afterSecond.tabs.some((tab) => tab.id.endsWith(':1'))).toBe(false)
    expect(ext.focusedTabs[2]).not.toBe(1)

    // Read-only focused Bot work sessions must never drive the external browser.
    external.setActiveSession({
      sessionId: 'bot-work-ro',
      title: 'Bot work',
      agentName: 'Claude',
      readOnly: true,
    })
    await expect(external.openLink('bot-work-ro', 'https://example.com')).resolves.toBe(false)
    expect(external.sessionState('bot-work-ro').tabs).toEqual([])
  })

  it('closes unreferenced owned tabs on endSessions() while preserving shared tabs and live-referenced tabs in extension mode (#5907)', async () => {
    const { external, tools, server } = await setup({ transport: 'tcp' })

    const ext = new MockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'User Inbox',
      url: 'https://mail.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // s1 owns tab 100 (exclusive) and tab 101 (also referenced by live s2), and shares user tab 55.
    const nav1 = await tools.call(1, 's1', 'browser_navigate', {
      url: 'http://localhost:5173/first',
    })
    expect('result' in nav1).toBe(true)
    const ownedOnlyId = external.agentTab('s1')!
    const ownedOnlyNumeric = Number(ownedOnlyId.split(':').at(-1))

    const newTab = await tools.call(2, 's1', 'browser_tabs', { action: 'new' })
    expect('result' in newTab).toBe(true)
    const sharedOwnedId = external.agentTab('s1')!
    const sharedOwnedNumeric = Number(sharedOwnedId.split(':').at(-1))

    await external.shareTab('s1', 'ext:prof-work:55')
    await external.shareTab('s2', sharedOwnedId)

    external.setActiveSession({
      sessionId: 's1',
      title: 'Ending session',
      agentName: 'Claude',
      readOnly: false,
    })

    // setSessions() keeps detach-only semantics without closing tabs.
    const navRec = await tools.call(3, 's-reconcile', 'browser_navigate', {
      url: 'http://localhost:5173/reconcile',
    })
    expect('result' in navRec).toBe(true)
    const recId = external.agentTab('s-reconcile')!
    const recNumeric = Number(recId.split(':').at(-1))
    external.setSessions(['s1', 's2'])
    await vi.waitFor(() => {
      expect(ext.attached.has(recNumeric)).toBe(false)
    })
    expect(ext.tabs.has(recNumeric)).toBe(true)
    expect(ext.closedTabs).not.toContain(recNumeric)

    // endSessions(['s1']) closes ownedOnlyNumeric, detaches user tab 55 without closing it,
    // and keeps sharedOwnedNumeric open and attached for live session s2.
    external.endSessions(['s1'])
    await vi.waitFor(() => {
      expect(ext.closedTabs).toContain(ownedOnlyNumeric)
      expect(ext.attached.has(55)).toBe(false)
    })
    expect(ext.tabs.has(ownedOnlyNumeric)).toBe(false)
    expect(external.tabTarget(ownedOnlyId)).toBeNull()
    expect(ext.tabs.has(55)).toBe(true)
    expect(ext.closedTabs).not.toContain(55)
    expect(ext.tabs.has(sharedOwnedNumeric)).toBe(true)
    expect(ext.closedTabs).not.toContain(sharedOwnedNumeric)
    expect(ext.attached.has(sharedOwnedNumeric)).toBe(true)

    // Sidebar archive/delete order in extension mode: setSessions() already dropped s-reconcile
    // above without closing recNumeric; subsequent endSessions(['s-reconcile']) closes it.
    external.endSessions(['s-reconcile'])
    await vi.waitFor(() => {
      expect(ext.closedTabs).toContain(recNumeric)
    })
    expect(ext.tabs.has(recNumeric)).toBe(false)

    const latestState = ext.receivedStates.at(-1) as Record<string, unknown> | undefined
    expect(latestState?.sessionId).toBeNull()
    expect(latestState?.ownedTabIds).toEqual([])
  })

  it('unlinks user-clicked openLink tabs on endSessions() without closing them even after agent claims them, while still closing agent-owned tabs and enforcing MAX_SESSION_TABS (#12100)', async () => {
    const { external, tools, server } = await setup({ transport: 'tcp' })

    const ext = new MockExtensionClient()
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-12100', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 1. User clicks a link, then agent also opens an owned tab in the same session.
    await expect(external.openLink('s-link-end', 'https://example.com/pr/12100')).resolves.toBe(
      true,
    )
    const clickedTabId = external.sessionState('s-link-end').tabs[0]!.id
    const clickedTabNum = Number(clickedTabId.split(':').at(-1))
    expect(ext.attached.has(clickedTabNum)).toBe(false)

    const newOwned = await tools.call(1, 's-link-end', 'browser_tabs', { action: 'new' })
    expect('result' in newOwned).toBe(true)
    const ownedTabId = external.agentTab('s-link-end')!
    const ownedTabNum = Number(ownedTabId.split(':').at(-1))
    expect(ownedTabNum).not.toBe(clickedTabNum)

    external.endSessions(['s-link-end'])
    await vi.waitFor(() => {
      expect(ext.closedTabs).toContain(ownedTabNum)
    })
    expect(ext.tabs.has(ownedTabNum)).toBe(false)
    expect(ext.tabs.has(clickedTabNum)).toBe(true)
    expect(ext.closedTabs).not.toContain(clickedTabNum)
    expect(external.sessionState('s-link-end').tabs).toEqual([])

    // 2. Agent can operate on a clicked-link tab directly (no needs_allow) and navigate it;
    // ending the session detaches the debugger without closing the user's tab.
    await expect(
      external.openLink('s-direct-use', 'http://localhost:5173/clicked-first'),
    ).resolves.toBe(true)
    const directUseTabId = external.agentTab('s-direct-use')!
    const directUseTabNum = Number(directUseTabId.split(':').at(-1))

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
    expect(ext.attached.has(directUseTabNum)).toBe(true)

    external.endSessions(['s-direct-use'])
    await vi.waitFor(() => {
      expect(ext.attached.has(directUseTabNum)).toBe(false)
    })
    expect(ext.tabs.has(directUseTabNum)).toBe(true)
    expect(ext.closedTabs).not.toContain(directUseTabNum)
    expect(external.tabTarget(directUseTabId)).toBeNull()

    // 3. Agent already owns a tab, user clicks a link, agent later selects/claims that clicked tab;
    // ending the session closes only the agent-owned tab and detaches the claimed user tab.
    const agentFirst = await tools.call(5, 's-claim', 'browser_navigate', {
      url: 'http://localhost:5173/agent-owned',
    })
    expect('result' in agentFirst).toBe(true)
    const claimOwnedId = external.agentTab('s-claim')!
    const claimOwnedNum = Number(claimOwnedId.split(':').at(-1))

    await expect(external.openLink('s-claim', 'http://localhost:5173/user-clicked')).resolves.toBe(
      true,
    )
    expect(external.agentTab('s-claim')).toBe(claimOwnedId)
    const claimClickedId = external
      .sessionState('s-claim')
      .tabs.find((t) => t.id !== claimOwnedId)!.id
    const claimClickedNum = Number(claimClickedId.split(':').at(-1))

    const selectClicked = await tools.call(6, 's-claim', 'browser_tabs', {
      action: 'select',
      index: 1,
    })
    expect('result' in selectClicked).toBe(true)
    expect(external.agentTab('s-claim')).toBe(claimClickedId)
    expect(ext.attached.has(claimClickedNum)).toBe(true)
    const snapClaimed = await tools.call(7, 's-claim', 'browser_snapshot', {})
    expect('result' in snapClaimed).toBe(true)

    external.endSessions(['s-claim'])
    await vi.waitFor(() => {
      expect(ext.closedTabs).toContain(claimOwnedNum)
      expect(ext.attached.has(claimClickedNum)).toBe(false)
    })
    expect(ext.tabs.has(claimOwnedNum)).toBe(false)
    expect(ext.tabs.has(claimClickedNum)).toBe(true)
    expect(ext.closedTabs).not.toContain(claimClickedNum)

    // 4. Another live session shares the clicked tab before the first ends; both endSessions leave it open.
    await expect(external.openLink('s-peer-1', 'http://localhost:5173/peer-link')).resolves.toBe(
      true,
    )
    const peerTabId = external.agentTab('s-peer-1')!
    const peerTabNum = Number(peerTabId.split(':').at(-1))
    await external.shareTab('s-peer-2', peerTabId, { makeActive: true })
    expect(ext.attached.has(peerTabNum)).toBe(true)

    external.endSessions(['s-peer-1'])
    expect(ext.tabs.has(peerTabNum)).toBe(true)
    expect(ext.attached.has(peerTabNum)).toBe(true)
    expect(ext.closedTabs).not.toContain(peerTabNum)

    external.endSessions(['s-peer-2'])
    await vi.waitFor(() => {
      expect(ext.attached.has(peerTabNum)).toBe(false)
    })
    expect(ext.tabs.has(peerTabNum)).toBe(true)
    expect(ext.closedTabs).not.toContain(peerTabNum)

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
    // Focusing an already-linked URL still succeeds at the cap.
    await expect(external.openLink('s-limit', 'https://example.com/limit-0')).resolves.toBe(true)
    const overNew = await tools.call(8, 's-limit', 'browser_tabs', { action: 'new' })
    expect('error' in overNew).toBe(true)
    external.endSessions(['s-limit'])
  })

  it('rolls back newly created about:blank tabs in load() on extension attach or navigate failure, without closing reused tabs (#5907)', async () => {
    const { external, server } = await setup({ transport: 'tcp' })

    const ext = new MockExtensionClient()
    ext.tabs.set(70, {
      tabId: 70,
      windowId: 1,
      title: 'Shared Tab',
      url: 'https://docs.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-work', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 1. Attach failure on a brand-new about:blank tab rolls it back and closes the tab.
    ext.failNextAttachError = 'Debugger attach failed'
    await expect(external.load('s-ext-attach-fail', 'http://localhost:5173/a')).rejects.toThrow(
      /Debugger attach failed/,
    )
    expect(external.agentTab('s-ext-attach-fail')).toBeNull()
    expect(external.sessionState('s-ext-attach-fail').tabs).toEqual([])
    expect(ext.closedTabs).toHaveLength(1)
    expect(ext.tabs.has(ext.closedTabs[0]!)).toBe(false)

    // 2. Navigate failure on a brand-new about:blank tab rolls it back and closes the tab.
    ext.failNavigateUrls.set('http://localhost:5173/fail', 'net::ERR_NAME_NOT_RESOLVED')
    await expect(external.load('s-ext-nav-fail', 'http://localhost:5173/fail')).rejects.toThrow(
      /ERR_NAME_NOT_RESOLVED/,
    )
    expect(external.agentTab('s-ext-nav-fail')).toBeNull()
    expect(external.sessionState('s-ext-nav-fail').tabs).toEqual([])
    expect(ext.closedTabs).toHaveLength(2)
    expect(ext.tabs.has(ext.closedTabs[1]!)).toBe(false)

    // 3. Navigate failure on an existing reused tab keeps the tab open and active.
    await external.load('s-ext-reuse', 'http://localhost:5173/ok')
    const existingId = external.agentTab('s-ext-reuse')!
    const existingNumeric = Number(existingId.split(':').at(-1))
    await expect(external.load('s-ext-reuse', 'http://localhost:5173/fail')).rejects.toThrow(
      /ERR_NAME_NOT_RESOLVED/,
    )
    expect(external.agentTab('s-ext-reuse')).toBe(existingId)
    expect(ext.tabs.has(existingNumeric)).toBe(true)
    expect(ext.closedTabs).not.toContain(existingNumeric)
  })

  it('registers the macOS Native Messaging manifest for Dia when Dia User Data exists (#5920)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kettu-dia-nm-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const diaUserData = join(home, 'Library', 'Application Support', 'Dia', 'User Data')
    await mkdir(diaUserData, { recursive: true })
    const sourceBin = join(home, 'kettu-browser-host-src')
    await writeFile(sourceBin, '#!/bin/sh\nexit 0\n', 'utf8')

    const env = {
      platform: 'darwin' as const,
      home,
      localAppData: null,
      xdgDataHome: null,
      xdgConfigHome: null,
    }
    const diaTarget = nativeMessagingTargets(env).find((t) => t.browserId === 'dia')
    expect(diaTarget).toEqual({
      browserId: 'dia',
      browserName: 'Dia',
      probeDir: diaUserData,
      manifestPath: join(diaUserData, 'NativeMessagingHosts', 'sh.kettu.browser.json'),
    })

    const res = await registerNativeMessagingHosts({ sourceBinaryPath: sourceBin, env })
    expect(res.error).toBeNull()
    expect(res.registeredBrowsers).toContain('Dia')
    const manifest = JSON.parse(await readFile(diaTarget!.manifestPath, 'utf8')) as {
      name: string
      path: string
      type: string
    }
    expect(manifest.name).toBe('sh.kettu.browser')
    expect(manifest.type).toBe('stdio')
    expect(manifest.path).toBe(res.hostPath)
  })

  it('switches a session directly between connected extension profiles without altering global default or other sessions (#5920)', async () => {
    const { external, server } = await setup({ transport: 'tcp' })

    const extA = new MockExtensionClient()
    const extB = new MockExtensionClient()
    await extA.connectTcp(server.port!, server.authToken!)
    await extB.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extA.close())
    cleanups.push(() => extB.close())

    extA.send({ type: 'hostInfo', hostBrowserId: 'dia' })
    extA.hello('dia-work', 'Work', { browserName: 'Google Chrome' })
    extB.send({ type: 'hostInfo', hostBrowserId: 'dia' })
    extB.hello('dia-personal', 'Personal', { browserName: 'Google Chrome' })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(2)
    })

    // Host browser identity resolves both Dia profiles as Dia (not Google Chrome).
    const statusBefore = await external.status()
    expect(
      statusBefore.extensionInstances.map((i) => ({
        id: i.instanceId,
        browserId: i.browserId,
        browserName: i.browserName,
        profileName: i.profileName,
      })),
    ).toEqual([
      { id: 'dia-work', browserId: 'dia', browserName: 'Dia', profileName: 'Work' },
      { id: 'dia-personal', browserId: 'dia', browserName: 'Dia', profileName: 'Personal' },
    ])

    // s1 opens a page in default profile dia-work; s2 also uses dia-work.
    await external.load('s1', 'http://localhost:5173/work')
    await external.load('s2', 'http://localhost:5173/work-s2')
    const workTabS1 = external.agentTab('s1')
    expect(workTabS1).toMatch(/^ext:dia-work:/)

    // User switches s1 directly to dia-personal from the side-panel switcher.
    const switched = external.setSessionExtensionInstance('s1', 'dia-personal')
    expect(switched.engine).toBe('extension')
    expect(switched.connected).toBe(true)
    expect(switched.browserName).toBe('Dia')
    expect(switched.profileName).toBe('Personal')
    expect(switched.instanceId).toBe('dia-personal')
    // Profile A tabs stay isolated while viewing Profile B.
    expect(switched.tabs).toEqual([])
    expect(external.agentTab('s1')).toBeNull()

    // Global default and session s2 remain untouched on dia-work.
    expect(external.getExtensionServer().getDefaultInstanceId()).toBe('dia-work')
    expect(external.sessionState('s2').instanceId).toBe('dia-work')

    // Subsequent agent selectTarget to the user-chosen profile requires no redundant approval.
    const alreadyBound = await external.selectTarget('s1', 'dia-personal', {
      isolated: false,
      builtinOnline: true,
    })
    expect('result' in alreadyBound && alreadyBound.result.value).toMatchObject({
      switched: false,
      engine: 'extension',
    })

    // Switching back to dia-work restores s1's original dia-work tab.
    const back = external.setSessionExtensionInstance('s1', 'dia-work')
    expect(back.instanceId).toBe('dia-work')
    expect(back.tabs.map((t) => t.id)).toEqual([workTabS1])
    expect(external.agentTab('s1')).toBe(workTabS1)

    // Unknown or offline instance IDs throw instead of silently falling back to the default profile.
    expect(() => external.setSessionExtensionInstance('s1', 'dia-offline')).toThrow(
      /not connected/i,
    )
    expect(external.sessionState('s1').instanceId).toBe('dia-work')
  })

  it('sends idle before cdp.detach on profile switch and endSessions, and ignores stale profile callbacks (#6325)', async () => {
    const { external, tools, server } = await setup({ transport: 'tcp' })

    const extA = new MockExtensionClient()
    const extB = new MockExtensionClient()
    await extA.connectTcp(server.port!, server.authToken!)
    await extB.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extA.close())
    cleanups.push(() => extB.close())

    extA.hello('prof-a', 'Work')
    extB.hello('prof-b', 'Personal')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(2)
    })

    // s1 locks a tab in prof-a via BrowserTools (agent state).
    const navA = await tools.call(1, 's1', 'browser_navigate', { url: 'http://localhost:5173/a' })
    expect('result' in navA).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    const tabAId = external.agentTab('s1')!
    const tabANumeric = Number(tabAId.split(':').at(-1))
    expect(extA.attached.has(tabANumeric)).toBe(true)

    // Switching s1 to prof-b sends overlay.update(idle) BEFORE cdp.detach on prof-a's tab.
    const logBeforeSwitch = extA.protocolLog.length
    external.setSessionExtensionInstance('s1', 'prof-b')
    await vi.waitFor(() => {
      expect(extA.attached.has(tabANumeric)).toBe(false)
    })
    const switchLog = extA.protocolLog.slice(logBeforeSwitch)
    const idleIdx = switchLog.findIndex(
      (e) => e.method === 'overlay.update' && e.tabId === tabANumeric && e.kind === 'idle',
    )
    const detachIdx = switchLog.findIndex(
      (e) => e.method === 'cdp.detach' && e.tabId === tabANumeric,
    )
    expect(idleIdx).toBeGreaterThanOrEqual(0)
    expect(detachIdx).toBeGreaterThan(idleIdx)

    // Stale Page.frameNavigated from prof-a must not send any overlay update.
    const updatesBeforeNav = extA.overlayUpdates.length
    extA.send({
      type: 'cdpEvent',
      tabId: tabANumeric,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'main', url: 'http://localhost:5173/a-reloaded' } },
    })
    await new Promise((r) => setTimeout(r, 40))
    expect(extA.overlayUpdates.slice(updatesBeforeNav)).toEqual([])
    expect(tools.control('s1').kind).toBe('agent')

    // Stale userAction(takeOver) from prof-a must not resurrect a non-idle overlay or steal s1 control;
    // instead it clears any lingering overlay on prof-a with idle.
    const updatesBeforeStaleAction = extA.overlayUpdates.length
    extA.send({ type: 'userAction', action: 'takeOver', tabId: tabANumeric })
    await vi.waitFor(() => {
      expect(extA.overlayUpdates.slice(updatesBeforeStaleAction)).toEqual([
        { tabId: tabANumeric, kind: 'idle' },
      ])
    })
    expect(tools.control('s1').kind).toBe('agent')

    // s1 locks a tab in prof-b that idle s2 also shares; ending s1 sends idle to revoke s1's lock
    // without detaching or closing the tab still referenced by s2.
    const navB = await tools.call(2, 's1', 'browser_navigate', { url: 'http://localhost:5173/b' })
    expect('result' in navB).toBe(true)
    const tabBId = external.agentTab('s1')!
    const tabBNumeric = Number(tabBId.split(':').at(-1))
    await external.shareTab('s2', tabBId)

    const bLogBeforeEnd = extB.protocolLog.length
    external.endSessions(['s1'])
    await vi.waitFor(() => {
      expect(
        extB.protocolLog
          .slice(bLogBeforeEnd)
          .some(
            (e) => e.method === 'overlay.update' && e.tabId === tabBNumeric && e.kind === 'idle',
          ),
      ).toBe(true)
    })
    expect(extB.attached.has(tabBNumeric)).toBe(true)
    expect(extB.closedTabs).not.toContain(tabBNumeric)
  })

  it('enforces strictOrigins across JS navigation, link clicks, HTTP redirects, disallowed schemes, and tab selection in Extension mode (#6379)', async () => {
    const { BrowserOrigins, BrowserOriginStore, originOf } = await import('./origins')
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-origins-'))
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

    const { external, tools, views, server } = await setup({
      transport: 'tcp',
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

    const ext = new MockExtensionClient()
    ext.tabs.set(77, {
      tabId: 77,
      windowId: 1,
      title: 'Corporate Banking',
      url: 'https://bank.example.com/dashboard',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-strict', 'Strict')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    const strictOpts = { strictOrigins: true }

    // 1. Blank tab -> JS navigation to unapproved origin blocks all subsequent tools until approved.
    const blank = await tools.call(
      1,
      's-ext-strict',
      'browser_tabs',
      { action: 'new' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in blank).toBe(true)
    const tabId = external.agentTab('s-ext-strict')!
    const numericTabId = Number(tabId.split(':').at(-1))

    const evalNav = await tools.call(
      2,
      's-ext-strict',
      'browser_evaluate',
      { function: "() => { window.location.href = 'https://github.com/settings/tokens' }" },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in evalNav).toBe(true)

    ext.tabs.get(numericTabId)!.url = 'https://github.com/settings/tokens'
    ext.tabs.get(numericTabId)!.title = 'GitHub Tokens'
    ext.send({
      type: 'cdpEvent',
      tabId: numericTabId,
      method: 'Page.frameNavigated',
      params: { frame: { id: 'main', url: 'https://github.com/settings/tokens' } },
    })
    await new Promise((r) => setTimeout(r, 20))

    const cmdsBeforeBlocked = ext.commands.length
    for (const [idx, [toolName, args]] of (
      [
        ['browser_snapshot', {}],
        ['browser_evaluate', { function: '() => document.title' }],
        ['browser_click', { ref: 'e1' }],
        ['browser_take_screenshot', {}],
        ['browser_network_requests', {}],
        ['browser_reload', {}],
      ] as [string, Record<string, unknown>][]
    ).entries()) {
      const res = await tools.call(
        3 + idx,
        's-ext-strict',
        toolName,
        args,
        '',
        undefined,
        undefined,
        strictOpts,
      )
      expect('error' in res && res.error.code, toolName).toBe('not_allowed')
    }
    const blockedCmds = ext.commands.slice(cmdsBeforeBlocked)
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

    // Approving https://github.com unlocks snapshot access.
    nextDecision = 'session'
    const approvedSnap = await tools.call(
      10,
      's-ext-strict',
      'browser_snapshot',
      {},
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in approvedSnap).toBe(true)

    // 2. Link click from localhost to unapproved origin blocks click result before snapshot capture.
    nextDecision = 'deny'
    const navLocal = await tools.call(
      11,
      's-ext-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/start' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in navLocal).toBe(true)

    ext.onMouseReleased = (clickedTabId) => {
      const rec = ext.tabs.get(clickedTabId)
      if (rec) {
        rec.url = 'https://mail.google.com/inbox'
        rec.title = 'Gmail Inbox'
      }
      ext.send({
        type: 'cdpEvent',
        tabId: clickedTabId,
        method: 'Page.frameNavigated',
        params: { frame: { id: 'main', url: 'https://mail.google.com/inbox' } },
      })
    }
    const cmdsBeforeClick = ext.commands.length
    const clickBlocked = await tools.call(
      12,
      's-ext-strict',
      'browser_click',
      { ref: 'e1' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    ext.onMouseReleased = null
    expect('error' in clickBlocked && clickBlocked.error.code).toBe('not_allowed')
    expect(
      ext.commands.slice(cmdsBeforeClick).some((c) => c.method === 'Accessibility.getFullAXTree'),
    ).toBe(false)

    // 3. HTTP 302 redirect from localhost to unapproved origin in Extension mode preserves the
    //    redirected URL and fails closed with zero snapshot leakage.
    ext.redirectUrls.set('http://localhost:5173/redirect', 'https://bank.example.com/account')
    const cmdsBeforeRedirect = ext.commands.length
    const redirectBlocked = await tools.call(
      13,
      's-ext-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/redirect' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in redirectBlocked && redirectBlocked.error.code).toBe('not_allowed')
    expect(
      ext.commands
        .slice(cmdsBeforeRedirect)
        .some((c) => c.method === 'Accessibility.getFullAXTree'),
    ).toBe(false)

    // 4. Disallowed schemes fail closed without invoking checkOrigin.
    const checkCallsBeforeSchemes = vi.mocked(views.checkOrigin).mock.calls.length
    for (const [idx, badUrl] of [
      'chrome://settings',
      'file:///etc/passwd',
      'chrome-extension://icabonnjfbldjdjdlidaagfclkhgakhe/options.html',
    ].entries()) {
      ext.tabs.get(numericTabId)!.url = badUrl
      ext.send({
        type: 'cdpEvent',
        tabId: numericTabId,
        method: 'Page.frameNavigated',
        params: { frame: { id: 'main', url: badUrl } },
      })
      await new Promise((r) => setTimeout(r, 15))
      const res = await tools.call(
        14 + idx,
        's-ext-strict',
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
      's-ext-strict',
      'browser_navigate',
      { url: 'http://localhost:5173/safe' },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    await external.shareTab('s-ext-strict', 'ext:prof-strict:77', { makeActive: false })
    expect(external.agentTab('s-ext-strict')).toBe(tabId)

    const selectDenied = await tools.call(
      21,
      's-ext-strict',
      'browser_tabs',
      { action: 'select', index: 1 },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('error' in selectDenied && selectDenied.error.code).toBe('not_allowed')
    expect(external.agentTab('s-ext-strict')).toBe(tabId)

    nextDecision = 'session'
    const selectAllowed = await tools.call(
      22,
      's-ext-strict',
      'browser_tabs',
      { action: 'select', index: 1 },
      '',
      undefined,
      undefined,
      strictOpts,
    )
    expect('result' in selectAllowed).toBe(true)
    expect(external.agentTab('s-ext-strict')).toBe('ext:prof-strict:77')
  })

  it('tracks and cleans up extension targetId mappings while staying backward-compatible with 0.1.3 extensions (#6325)', async () => {
    const { external, tools, server } = await setup({ transport: 'tcp' })

    // 1. Modern extension reporting optional targetId on tabs.list / tabUpdated / cdp.attach.
    const modernExt = new MockExtensionClient()
    modernExt.tabs.set(41, {
      tabId: 41,
      windowId: 1,
      title: 'Docs',
      url: 'https://docs.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
      targetId: 'CDP-TARGET-41',
    })
    modernExt.tabs.set(42, {
      tabId: 42,
      windowId: 1,
      title: 'Dashboard',
      url: 'https://dash.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
      targetId: 'CDP-TARGET-42',
    })
    await modernExt.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => modernExt.close())
    modernExt.hello('prof-modern', 'Modern')
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-modern:41')).toBe('CDP-TARGET-41')
      expect(external.resolvedCdpTargetId('ext:prof-modern:42')).toBe('CDP-TARGET-42')
    })

    // Updating a tab's targetId replaces the prior mapping cleanly.
    modernExt.tabs.set(41, {
      ...modernExt.tabs.get(41)!,
      targetId: 'CDP-TARGET-41-NEW',
    })
    modernExt.send({ type: 'tabUpdated', tab: modernExt.tabs.get(41)! })
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-modern:41')).toBe('CDP-TARGET-41-NEW')
    })

    // Removing a tab clears its mapping immediately.
    modernExt.tabs.delete(42)
    modernExt.send({ type: 'tabRemoved', tabId: 42 })
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-modern:42')).toBeNull()
    })

    // Spoofed overlayConflict from the extension when no direct CDP peer exists is ignored.
    external.setSessionEngine('s-modern', 'extension')
    await external.shareTab('s-modern', 'ext:prof-modern:41', { makeActive: true })
    expect('result' in (await tools.call(1, 's-modern', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('s-modern').kind).toBe('agent')
    const logBeforeSpoof = modernExt.protocolLog.length
    modernExt.send({
      type: 'overlayConflict',
      tabId: 41,
      targetId: 'CDP-TARGET-41-NEW',
      conflictingHostId: '__kettu_ext_overlay_host__',
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s-modern').kind).toBe('agent')
    expect(modernExt.attached.has(41)).toBe(true)
    expect(
      modernExt.protocolLog
        .slice(logBeforeSpoof)
        .some(
          (entry) =>
            (entry.method === 'overlay.update' && entry.kind === 'idle') ||
            entry.method === 'cdp.detach',
        ),
    ).toBe(false)

    // Disconnecting the extension instance clears all remaining targetId mappings for that instance.
    modernExt.close()
    await vi.waitFor(() => {
      expect(external.resolvedCdpTargetId('ext:prof-modern:41')).toBeNull()
    })

    // 2. Legacy 0.1.3 extension omitting targetId everywhere continues working with zero degradation.
    const legacyExt = new MockExtensionClient()
    legacyExt.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'Legacy Page',
      url: 'https://legacy.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await legacyExt.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => legacyExt.close())
    legacyExt.hello('prof-legacy', 'Legacy')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setSessionEngine('s-legacy', 'extension')
    await external.shareTab('s-legacy', 'ext:prof-legacy:55', { makeActive: true })
    expect(external.resolvedCdpTargetId('ext:prof-legacy:55')).toBeNull()
    const legacySnap = await tools.call(2, 's-legacy', 'browser_snapshot', {})
    expect('result' in legacySnap).toBe(true)
    expect(tools.control('s-legacy').kind).toBe('agent')
    expect(legacyExt.attached.has(55)).toBe(true)
  })

  it('resyncs or clears stale extension overlays on handBack/takeOver drift, missing sessions, and detached DevTools transitions (#7588)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { idleDetach: 'immediate' },
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'Workspace App',
      url: 'https://app.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(56, {
      tabId: 56,
      windowId: 1,
      title: 'Secondary Tab',
      url: 'https://docs.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-7588', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 1. !targetSession: stale handBack or takeOver on an unowned tab must clear overlay to idle.
    const updatesBeforeUnowned = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeUnowned)).toContainEqual({
        tabId: 55,
        kind: 'idle',
      })
    })
    const updatesBeforeUnownedTakeOver = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeUnownedTakeOver)).toContainEqual({
        tabId: 55,
        kind: 'idle',
      })
    })

    // 2. Normal handBack works, and repeated/drifted handBack while state is already 'agent'
    //    resyncs the overlay back to 'agent' instead of silently doing nothing.
    external.setSessionEngine('s1', 'extension')
    await external.shareTab('s1', 'ext:prof-7588:55', { makeActive: true })
    expect('result' in (await tools.call(1, 's1', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    const updatesBeforeNormalHandBack = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
      expect(ext.overlayUpdates.slice(updatesBeforeNormalHandBack)).toContainEqual({
        tabId: 55,
        kind: 'agent',
      })
    })

    // State is now 'agent' (controls.handBack returns false): clicking a stale Hand back pill must resync to 'agent'.
    const updatesBeforeAgentDrift = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeAgentDrift)).toEqual([
        { tabId: 55, kind: 'agent' },
      ])
    })
    expect(tools.control('s1').kind).toBe('agent')

    // 3. Stale takeOver while already in 'you' resyncs to 'you', and handBack on a non-agentTab
    //    owned/shared by the same session clears only the stale tab without mutating s1's control.
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
    const updatesBeforeYouDrift = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 55 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeYouDrift)).toEqual([{ tabId: 55, kind: 'you' }])
    })
    expect(tools.control('s1').kind).toBe('you')

    await external.shareTab('s1', 'ext:prof-7588:56', { makeActive: true })
    expect(external.agentTab('s1')).toBe('ext:prof-7588:56')
    const updatesBeforeWrongTab = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeWrongTab)).toContainEqual({
        tabId: 55,
        kind: 'idle',
      })
    })
    expect(tools.control('s1').kind).toBe('you')

    // 4. Turn ended -> control is 'idle' and debugger detached: clicking a stale Hand back pill
    //    must still send idle to clear the tab's floating bar.
    tools.turnEnded('s1')
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('idle')
      expect(ext.attached.size).toBe(0)
    })
    const updatesBeforeIdleDrift = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 56 })
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeIdleDrift)).toEqual([
        { tabId: 56, kind: 'idle' },
      ])
    })

    // 5. Detached debugger via replaced_with_devtools with no pending tool call:
    //    takeOver -> you, handBack -> agent, and turnEnded -> idle all push overlay.update even while detached.
    expect('result' in (await tools.call(2, 's1', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    expect(ext.attached.has(56)).toBe(true)

    const updatesBeforeDevTools = ext.overlayUpdates.length
    ext.attached.delete(56)
    ext.send({ type: 'debuggerDetached', tabId: 56, reason: 'replaced_with_devtools' })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
      expect(ext.overlayUpdates.slice(updatesBeforeDevTools)).toContainEqual({
        tabId: 56,
        kind: 'you',
      })
    })
    expect(ext.attached.has(56)).toBe(false)

    const updatesBeforeDetachedHandBack = ext.overlayUpdates.length
    ext.send({ type: 'userAction', action: 'handBack', tabId: 56 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
      expect(ext.overlayUpdates.slice(updatesBeforeDetachedHandBack)).toContainEqual({
        tabId: 56,
        kind: 'agent',
      })
    })
    expect(ext.attached.has(56)).toBe(false)

    const updatesBeforeDetachedTurnEnd = ext.overlayUpdates.length
    tools.turnEnded('s1')
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('idle')
      expect(ext.overlayUpdates.slice(updatesBeforeDetachedTurnEnd)).toContainEqual({
        tabId: 56,
        kind: 'idle',
      })
    })

    // 6. Desktop UI resyncOverlay also forces the real control state onto the active extension tab.
    const updatesBeforeResync = ext.overlayUpdates.length
    external.resyncOverlay('s1')
    await vi.waitFor(() => {
      expect(ext.overlayUpdates.slice(updatesBeforeResync)).toEqual([{ tabId: 56, kind: 'idle' }])
    })
  })

  it('retries transient extension overlay.update failures, recovers on tabUpdated, and clears stranded overlays on reconnect (#7588)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      extensionOverlayRetryMs: 25,
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(70, {
      tabId: 70,
      windowId: 1,
      title: 'Dashboard',
      url: 'https://dash.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-retry', 'Work')
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setSessionEngine('s-retry', 'extension')
    await external.shareTab('s-retry', 'ext:prof-retry:70', { makeActive: true })
    expect('result' in (await tools.call(1, 's-retry', 'browser_snapshot', {}))).toBe(true)
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 70 })
    await vi.waitFor(() => {
      expect(tools.control('s-retry').kind).toBe('you')
    })

    // 1. Transient failure on idle overlay.update automatically retries once after extensionOverlayRetryMs.
    ext.failNextIdleOverlayUpdates = 1
    const updatesBeforeTransient = ext.overlayUpdates.length
    tools.turnEnded('s-retry')
    await vi.waitFor(() => {
      const idleAttempts = ext.overlayUpdates
        .slice(updatesBeforeTransient)
        .filter((u) => u.tabId === 70 && u.kind === 'idle')
      expect(idleAttempts.length).toBe(2)
    })

    // 2. If both initial send and single timer retry fail (e.g. long navigation), next tabUpdated heals it.
    expect('result' in (await tools.call(2, 's-retry', 'browser_snapshot', {}))).toBe(true)
    ext.failNextIdleOverlayUpdates = 2
    const updatesBeforeNavHeal = ext.overlayUpdates.length
    tools.turnEnded('s-retry')
    await vi.waitFor(() => {
      const idleAttempts = ext.overlayUpdates
        .slice(updatesBeforeNavHeal)
        .filter((u) => u.tabId === 70 && u.kind === 'idle')
      expect(idleAttempts.length).toBe(2)
    })
    // Wait briefly to verify no unbounded retry timer loop fires.
    await new Promise((r) => setTimeout(r, 60))
    expect(
      ext.overlayUpdates
        .slice(updatesBeforeNavHeal)
        .filter((u) => u.tabId === 70 && u.kind === 'idle').length,
    ).toBe(2)

    ext.send({
      type: 'tabUpdated',
      tab: { ...ext.tabs.get(70)!, url: 'https://dash.example.com/loaded' },
    })
    await vi.waitFor(() => {
      const idleAttempts = ext.overlayUpdates
        .slice(updatesBeforeNavHeal)
        .filter((u) => u.tabId === 70 && u.kind === 'idle')
      expect(idleAttempts.length).toBe(3)
    })

    // 3. Extension disconnect while tab 70 holds an active overlay -> reconnect sweeps tab 70 to idle.
    expect('result' in (await tools.call(3, 's-retry', 'browser_snapshot', {}))).toBe(true)
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 70 })
    await vi.waitFor(() => {
      expect(tools.control('s-retry').kind).toBe('you')
    })

    ext.close()
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(0)
      expect(tools.control('s-retry').kind).toBe('idle')
    })

    const extReconnected = new MockExtensionClient()
    extReconnected.tabs.set(70, {
      tabId: 70,
      windowId: 1,
      title: 'Dashboard',
      url: 'https://dash.example.com/loaded',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await extReconnected.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extReconnected.close())
    extReconnected.hello('prof-retry', 'Work')

    await vi.waitFor(() => {
      expect(extReconnected.overlayUpdates).toContainEqual({ tabId: 70, kind: 'idle' })
    })
  })

  it('classifies extension debuggerDetached reasons accurately across foreground, background, DevTools, and legacy builds (#7001)', () => {
    expect(classifyExtensionDebuggerDetach(10, 'replaced_with_devtools')).toBe('takeover_confirmed')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        devtoolsAttached: true,
        windowFocused: false,
      }),
    ).toBe('takeover_confirmed')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        selfInitiated: true,
        tabActive: true,
        windowFocused: true,
      }),
    ).toBe('ignore')
    expect(
      classifyExtensionDebuggerDetach(10, 'background_detach', {
        rawReason: 'canceled_by_user',
        tabActive: false,
        windowFocused: false,
      }),
    ).toBe('ignore')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        tabActive: false,
        windowFocused: true,
        activeTabId: 20,
      }),
    ).toBe('ignore')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        tabActive: true,
        windowFocused: false,
      }),
    ).toBe('ignore')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        tabActive: true,
        windowFocused: true,
        activeTabId: 20,
      }),
    ).toBe('ignore')
    expect(
      classifyExtensionDebuggerDetach(10, 'canceled_by_user', {
        tabActive: true,
        windowFocused: true,
        activeTabId: 10,
      }),
    ).toBe('takeover_foreground_cancel')
    expect(classifyExtensionDebuggerDetach(10, 'canceled_by_user')).toBe('verify_legacy_active')
    expect(classifyExtensionDebuggerDetach(10, 'target_closed')).toBe('ignore')
    expect(classifyExtensionDebuggerDetach(10, 'self_detached')).toBe('ignore')
  })

  it('keeps agent running when user switches to other tabs in Dia/Chrome across new and legacy extensions (#7001)', async () => {
    const { external, tools, handedBack, server } = await setup({
      transport: 'tcp',
      tabSwitchDetachReconcileMs: 500,
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(55, {
      tabId: 55,
      windowId: 1,
      title: 'Controlled Tab',
      url: 'https://app.example.com/compose',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(56, {
      tabId: 56,
      windowId: 1,
      title: 'Secondary Shared Tab',
      url: 'https://docs.example.com/guide',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(60, {
      tabId: 60,
      windowId: 1,
      title: 'Personal Browsing Tab',
      url: 'https://news.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('dia-work', 'Default', { browserId: 'dia', browserName: 'Dia' })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setSessionEngine('s1', 'extension')
    await external.shareTab('s1', 'ext:dia-work:56', { makeActive: false })
    await external.shareTab('s1', 'ext:dia-work:55', { makeActive: true })

    expect('result' in (await tools.call(1, 's1', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    expect(external.agentTab('s1')).toBe('ext:dia-work:55')

    // 1. New extension (v0.1.5): user switches to tab 60 and Dia detaches background tab 55.
    ext.tabs.get(55)!.active = false
    ext.tabs.get(60)!.active = true
    ext.attached.delete(55)
    ext.send({ type: 'tabActivated', tabId: 60, windowId: 1 })
    ext.send({
      type: 'debuggerDetached',
      tabId: 55,
      reason: 'background_detach',
      rawReason: 'canceled_by_user',
      tabActive: false,
      windowFocused: false,
      activeTabId: 60,
      devtoolsAttached: false,
      selfInitiated: false,
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s1').kind).toBe('agent')
    // Next agent tool call silently reattaches in background without user_has_control.
    expect('result' in (await tools.call(2, 's1', 'browser_snapshot', {}))).toBe(true)
    expect(ext.attached.has(55)).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    // 2. Raw canceled_by_user with windowFocused: false (another browser window or app focused) must not pause.
    ext.attached.delete(55)
    ext.send({
      type: 'debuggerDetached',
      tabId: 55,
      reason: 'canceled_by_user',
      tabActive: true,
      windowFocused: false,
      devtoolsAttached: false,
      selfInitiated: false,
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(tools.control('s1').kind).toBe('agent')
    expect('result' in (await tools.call(3, 's1', 'browser_snapshot', {}))).toBe(true)

    // 3. Dia event-order race: canceled_by_user arrives moments before tabActivated(60) in the same window.
    ext.attached.delete(55)
    ext.send({
      type: 'debuggerDetached',
      tabId: 55,
      reason: 'canceled_by_user',
      tabActive: true,
      windowFocused: true,
      activeTabId: 55,
      devtoolsAttached: false,
      selfInitiated: false,
    })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
    ext.send({ type: 'tabActivated', tabId: 60, windowId: 1 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
    })
    expect(handedBack).not.toHaveBeenCalled()
    expect('result' in (await tools.call(4, 's1', 'browser_snapshot', {}))).toBe(true)

    // 4. Backward compatibility with legacy extension (<= 0.1.4): raw canceled_by_user with no metadata
    //    while tab 55 is inactive must probe tabs.list and NOT pause the agent.
    ext.tabs.get(55)!.active = false
    ext.tabs.get(60)!.active = true
    ext.attached.delete(55)
    ext.send({ type: 'debuggerDetached', tabId: 55, reason: 'canceled_by_user' })
    await new Promise((r) => setTimeout(r, 50))
    expect(tools.control('s1').kind).toBe('agent')
    expect('result' in (await tools.call(5, 's1', 'browser_snapshot', {}))).toBe(true)

    // 5. Actions on other tabs (tabless takeOver, unrelated tab 60, secondary shared tab 56) never pause tab 55.
    ext.send({ type: 'userAction', action: 'takeOver' })
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 60 })
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 56 })
    ext.send({ type: 'userAction', action: 'detachTab', tabId: 56 })
    ext.send({ type: 'debuggerDetached', tabId: 56, reason: 'replaced_with_devtools' })
    await new Promise((r) => setTimeout(r, 40))
    expect(tools.control('s1').kind).toBe('agent')

    // 6. Legacy extension (<= 0.1.4) raw canceled_by_user while user IS actively on controlled tab 55 pauses tab 55.
    ext.tabs.get(55)!.active = true
    ext.tabs.get(60)!.active = false
    ext.attached.delete(55)
    ext.send({ type: 'debuggerDetached', tabId: 55, reason: 'canceled_by_user' })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
    })
    expect('result' in (await tools.call(6, 's1', 'browser_snapshot', {}))).toBe(true)

    // 7. Chrome 130+ DevTools takeover (canceled_by_user + devtoolsAttached: true, even with unfocused window)
    //    marks controlled tab 55 as taken over and is NOT reverted by switching tabs afterwards.
    ext.attached.delete(55)
    ext.send({
      type: 'debuggerDetached',
      tabId: 55,
      reason: 'canceled_by_user',
      tabActive: true,
      windowFocused: false,
      devtoolsAttached: true,
      selfInitiated: false,
    })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
    ext.send({ type: 'tabActivated', tabId: 60, windowId: 1 })
    await new Promise((r) => setTimeout(r, 40))
    expect(tools.control('s1').kind).toBe('you')
  })

  it('isolates per-tab control states in stateSync.tabControls across concurrent sessions and clears takeover on revoke (#7001)', async () => {
    const { external, tools, server } = await setup({ transport: 'tcp' })

    const ext = new MockExtensionClient()
    ext.tabs.set(10, {
      tabId: 10,
      windowId: 1,
      title: 'Session 1 Tab',
      url: 'https://s1.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(11, {
      tabId: 11,
      windowId: 1,
      title: 'Session 1 Idle Tab',
      url: 'https://s1-idle.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(20, {
      tabId: 20,
      windowId: 1,
      title: 'Session 2 Tab',
      url: 'https://s2.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    ext.tabs.set(30, {
      tabId: 30,
      windowId: 1,
      title: 'User Private Tab',
      url: 'https://private.example.com',
      active: false,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('dia-multi', 'Work', { browserId: 'dia', browserName: 'Dia' })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    external.setSessionEngine('s1', 'extension')
    external.setSessionEngine('s2', 'extension')
    await external.shareTab('s1', 'ext:dia-multi:11', { makeActive: false })
    await external.shareTab('s1', 'ext:dia-multi:10', { makeActive: true })
    await external.shareTab('s2', 'ext:dia-multi:20', { makeActive: true })

    expect('result' in (await tools.call(1, 's1', 'browser_snapshot', {}))).toBe(true)
    expect('result' in (await tools.call(2, 's2', 'browser_snapshot', {}))).toBe(true)

    await vi.waitFor(() => {
      const latest = ext.receivedStates.at(-1) as {
        tabControls?: Array<{ tabId: number; sessionId: string; controlKind: string }>
      }
      expect(latest?.tabControls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId: 10, sessionId: 's1', controlKind: 'agent' }),
          expect.objectContaining({ tabId: 20, sessionId: 's2', controlKind: 'agent' }),
        ]),
      )
      // Idle owned/shared tab 11 and private tab 30 must not appear in tabControls.
      expect(latest?.tabControls?.map((c) => c.tabId)).not.toContain(11)
      expect(latest?.tabControls?.map((c) => c.tabId)).not.toContain(30)
    })

    // Taking over tab 10 pauses ONLY s1; s2 continues operating tab 20 uninterrupted.
    ext.send({ type: 'userAction', action: 'takeOver', tabId: 10 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
      expect(tools.control('s2').kind).toBe('agent')
      const latest = ext.receivedStates.at(-1) as {
        tabControls?: Array<{ tabId: number; sessionId: string; controlKind: string }>
      }
      expect(latest?.tabControls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tabId: 10, sessionId: 's1', controlKind: 'you' }),
          expect.objectContaining({ tabId: 20, sessionId: 's2', controlKind: 'agent' }),
        ]),
      )
    })

    expect('result' in (await tools.call(3, 's2', 'browser_snapshot', {}))).toBe(true)
    expect(tools.control('s1').kind).toBe('you')
    expect(tools.control('s2').kind).toBe('agent')

    // Revoking taken-over tab 10 clears takeover instead of leaking 'you' onto s1's remaining tab 11.
    await external.revokeTab('s1', 'ext:dia-multi:10')
    expect(tools.control('s1').kind).toBe('idle')
    expect(external.agentTab('s1')).toBe('ext:dia-multi:11')
    expect(tools.control('s2').kind).toBe('agent')
  })

  it('lists and navigates connected Edge extension with zero shared tabs and matches short UI names (#8276)', async () => {
    const { external, tools, server, opened } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', isolateTabs: false },
    })

    const extEdge = new MockExtensionClient()
    await extEdge.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extEdge.close())
    extEdge.hello('edge-default', 'Default', {
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      extensionVersion: '0.1.4',
    })

    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(1)
    })

    // 1. With defaultEngine='extension', isolateTabs=false, and zero shared tabs, browser_targets
    // reports defaultEngine='extension' and exposes the connected Edge target.
    const inspected = await tools.call(1, 's-edge-zero-tabs', 'browser_targets', {})
    expect('result' in inspected).toBe(true)
    if (!('result' in inspected)) return
    expect(inspected.result.value).toMatchObject({
      engine: 'extension',
      defaultEngine: 'extension',
      isolated: false,
      currentTarget: {
        id: 'edge-default',
        engine: 'extension',
        name: 'Microsoft Edge · Default',
        profileName: 'Default',
        browserId: 'edge',
        browserName: 'Microsoft Edge',
        mode: 'extension',
        online: true,
      },
      targets: [
        expect.objectContaining({
          id: 'edge-default',
          name: 'Microsoft Edge · Default',
          profileName: 'Default',
          browserId: 'edge',
          browserName: 'Microsoft Edge',
          mode: 'extension',
          extensionVersion: '0.1.4',
          online: true,
          isDefault: true,
          activeTabs: 0,
          current: true,
        }),
      ],
    })

    // 2. browser_select_target accepts "default", short UI label "Edge · Default", and full label.
    for (const [callId, query] of [
      [2, 'default'],
      [3, 'Edge · Default'],
      [4, 'Edge Default'],
      [5, 'Microsoft Edge · Default'],
    ] as const) {
      const selected = await tools.call(callId, 's-edge-zero-tabs', 'browser_select_target', {
        target: query,
      })
      expect('result' in selected).toBe(true)
      if ('result' in selected) {
        expect(selected.result.value).toMatchObject({
          switched: false,
          engine: 'extension',
          isolated: false,
          currentTarget: { id: 'edge-default', browserId: 'edge' },
        })
      }
    }

    // 3. Switching away to builtin and back via short UI label "Edge · Default" works cleanly.
    const toBuiltin = await tools.call(6, 's-edge-zero-tabs', 'browser_select_target', {
      target: 'builtin',
    })
    expect('result' in toBuiltin && toBuiltin.result.value).toMatchObject({
      switched: true,
      engine: 'builtin',
    })
    const backViaShortName = await tools.call(7, 's-edge-zero-tabs', 'browser_select_target', {
      target: 'Edge · Default',
    })
    expect('result' in backViaShortName && backViaShortName.result.value).toMatchObject({
      switched: true,
      engine: 'extension',
      currentTarget: { id: 'edge-default', name: 'Microsoft Edge · Default' },
    })

    // 4. Short names distinguish browsers sharing profile "Default" ("Edge · Default" vs "Chrome · Default").
    const extChromeDefault = new MockExtensionClient()
    await extChromeDefault.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extChromeDefault.close())
    extChromeDefault.hello('chrome-default', 'Default', {
      browserId: 'chrome',
      browserName: 'Google Chrome',
      extensionVersion: '0.1.4',
    })
    await vi.waitFor(() => {
      expect(external.getExtensionServer().listConnections()).toHaveLength(2)
    })

    const stillUnique = await tools.call(8, 's-edge-zero-tabs', 'browser_select_target', {
      target: 'Edge · Default',
    })
    expect('result' in stillUnique && stillUnique.result.value).toMatchObject({
      switched: false,
      engine: 'extension',
      currentTarget: { id: 'edge-default' },
    })
    const chromeNeedsAllow = await tools.call(9, 's-edge-zero-tabs', 'browser_select_target', {
      target: 'Chrome · Default',
    })
    expect('error' in chromeNeedsAllow && chromeNeedsAllow.error).toMatchObject({
      code: 'needs_allow',
      target: { id: 'chrome-default', name: 'Google Chrome · Default' },
    })

    // 5. browser_navigate drives the connected Edge extension rather than the built-in browser.
    const nav = await tools.call(10, 's-edge-zero-tabs', 'browser_navigate', {
      url: 'https://edge-login.example.com/dashboard',
    })
    expect('result' in nav).toBe(true)
    if ('result' in nav) {
      expect(nav.result.value.url).toBe('https://edge-login.example.com/dashboard')
    }
    expect(opened).not.toHaveBeenCalled()
    expect(external.sessionState('s-edge-zero-tabs')).toMatchObject({
      engine: 'extension',
      connected: true,
      browserName: 'Microsoft Edge',
      profileName: 'Default',
      instanceId: 'edge-default',
    })
  })

  it('never routes tab actions to another profile with the same numeric tabId after the target profile disconnects', async () => {
    const { external, server } = await setup({ transport: 'tcp' })

    const extA = new MockExtensionClient()
    const extB = new MockExtensionClient()
    await extA.connectTcp(server.port!, server.authToken!)
    await extB.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => extA.close())
    cleanups.push(() => extB.close())

    extA.hello('prof-a', 'Work')
    extB.hello('prof-b', 'Personal')
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(2)
    })

    // Both profiles hold an independent tab with the exact same numeric Chrome tabId (42).
    const sharedNumericTabId = 42
    extA.tabs.set(sharedNumericTabId, {
      tabId: sharedNumericTabId,
      windowId: 1,
      title: 'Work Tab',
      url: 'https://work.example/page',
      active: true,
      groupId: 10,
      inKettuGroup: true,
    })
    extB.tabs.set(sharedNumericTabId, {
      tabId: sharedNumericTabId,
      windowId: 2,
      title: 'Personal Tab',
      url: 'https://personal.example/page',
      active: true,
      groupId: 20,
      inKettuGroup: false,
    })

    const tabAId = `ext:prof-a:${sharedNumericTabId}`
    await external.shareTab('s-work', tabAId)
    expect(extA.attached.has(sharedNumericTabId)).toBe(true)
    expect(extB.attached.has(sharedNumericTabId)).toBe(false)

    // Disconnect prof-a while prof-b stays alive (and even when prof-b is the default profile).
    server.setDefaultInstanceId('prof-b')
    extA.close()
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    // Explicit instance lookup returns null; default lookup returns prof-b.
    expect(server.getConnection('prof-a')).toBeNull()
    expect(server.getConnection('prof-b')?.instanceId).toBe('prof-b')
    expect(server.getDefaultConnection()?.instanceId).toBe('prof-b')
    expect(server.getConnection()?.instanceId).toBe('prof-b')
    expect(server.getConnection(null)?.instanceId).toBe('prof-b')

    // focusTab and shareTab for prof-a's tab reject as disconnected instead of touching prof-b's tab 42.
    await expect(external.focusTab(tabAId)).rejects.toThrow(/extension is not connected/i)
    expect(extB.focusedTabs).toEqual([])

    await expect(external.shareTab('s-other', tabAId)).rejects.toThrow(
      /extension is not connected/i,
    )
    expect(extB.attached.has(sharedNumericTabId)).toBe(false)

    // Closing a stale owned tab belonging to offline prof-a only cleans local tracking, never closes prof-b's tab 42.
    const sessionsMap = (
      external as unknown as {
        sessions: Map<
          string,
          {
            sessionId: string
            ownedTabs: string[]
            sharedTabs: string[]
            allowedTabs: Set<string>
            agentTab: string | null
            extensionInstanceId: string | null
          }
        >
      }
    ).sessions
    const workSession = sessionsMap.get('s-work')!
    workSession.ownedTabs = [tabAId]
    workSession.allowedTabs.add(tabAId)
    workSession.agentTab = tabAId
    workSession.extensionInstanceId = 'prof-a'

    // ensureAttached on an offline profile rejects as disconnected without attaching prof-b's tab 42.
    await expect(
      (
        external as unknown as {
          ensureAttached(sessionId: string, targetId: string): Promise<unknown>
        }
      ).ensureAttached('s-work', tabAId),
    ).rejects.toThrow(/extension is not connected/i)
    expect(extB.attached.has(sharedNumericTabId)).toBe(false)

    // closeSessionTab clears local state and never sends tabs.close to prof-b.
    const closedState = await external.closeSessionTab('s-work', tabAId)
    expect(closedState.tabs).toEqual([])
    expect(workSession.ownedTabs).toEqual([])
    expect(extB.closedTabs).toEqual([])
    expect(extB.overlayUpdates).toEqual([])
  })

  it('auto-closes temporary extension tabs on turn end while preserving kept, interacted, ungrouped, and shared tabs (#12799)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', autoCloseTabs: true },
    })

    const ext = new MockExtensionClient()
    ext.honorCreateActive = true
    ext.tabs.set(10, {
      tabId: 10,
      windowId: 1,
      title: 'User Tab',
      url: 'https://user.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-auto', 'Work')
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    // 1. Temporary tab opened without keep_open closes automatically when the turn ends.
    expect(
      'result' in
        (await tools.call(1, 's-temp', 'browser_navigate', { url: 'http://localhost:5173/temp' })),
    ).toBe(true)
    const tempTabId = Number(external.agentTab('s-temp')!.split(':').at(-1))
    expect(ext.tabs.has(tempTabId)).toBe(true)
    tools.turnEnded('s-temp')
    await vi.waitFor(() => {
      expect(ext.closedTabs).toContain(tempTabId)
      expect(external.agentTab('s-temp')).toBeNull()
    })

    // 2. Tab navigated with keep_open: true stays open across turns (even when reused without keep_open).
    expect(
      'result' in
        (await tools.call(2, 's-keep', 'browser_navigate', {
          url: 'http://localhost:5173/preview',
          keep_open: true,
        })),
    ).toBe(true)
    const keptTabId = Number(external.agentTab('s-keep')!.split(':').at(-1))
    tools.turnEnded('s-keep')
    await new Promise((r) => setTimeout(r, 40))
    expect(ext.closedTabs).not.toContain(keptTabId)
    expect(ext.tabs.has(keptTabId)).toBe(true)

    expect(
      'result' in
        (await tools.call(3, 's-keep', 'browser_navigate', {
          url: 'http://localhost:5173/preview-2',
        })),
    ).toBe(true)
    tools.turnEnded('s-keep')
    await new Promise((r) => setTimeout(r, 40))
    expect(ext.closedTabs).not.toContain(keptTabId)

    // 3. Background-created tab activated by the user stays open on turn end.
    expect(
      'result' in
        (await tools.call(4, 's-act', 'browser_navigate', {
          url: 'http://localhost:5173/activated',
        })),
    ).toBe(true)
    const activatedTabId = Number(external.agentTab('s-act')!.split(':').at(-1))
    ext.tabs.get(activatedTabId)!.active = true
    ext.send({ type: 'tabActivated', tabId: activatedTabId, windowId: 1 })
    tools.turnEnded('s-act')
    await new Promise((r) => setTimeout(r, 40))
    expect(ext.closedTabs).not.toContain(activatedTabId)

    // 4. Tab focused by the user from Kettu's side panel stays open on turn end.
    expect(
      'result' in
        (await tools.call(5, 's-focus', 'browser_navigate', {
          url: 'http://localhost:5173/focus',
        })),
    ).toBe(true)
    const focusedExtId = external.agentTab('s-focus')!
    const focusedTabId = Number(focusedExtId.split(':').at(-1))
    await external.focusTab(focusedExtId)
    tools.turnEnded('s-focus')
    await new Promise((r) => setTimeout(r, 40))
    expect(ext.closedTabs).not.toContain(focusedTabId)

    // 5. Tab dragged out of the orange Kettu group is promoted to user-shared and never closed.
    expect(
      'result' in
        (await tools.call(6, 's-drag', 'browser_navigate', {
          url: 'http://localhost:5173/dragged',
        })),
    ).toBe(true)
    const draggedTabId = Number(external.agentTab('s-drag')!.split(':').at(-1))
    const draggedRecord = ext.tabs.get(draggedTabId)!
    draggedRecord.inKettuGroup = false
    draggedRecord.groupId = -1
    tools.turnEnded('s-drag')
    await vi.waitFor(() => {
      const state = external.sessionState('s-drag')
      expect(state.tabs.find((t) => t.id === `ext:prof-auto:${draggedTabId}`)?.owner).toBe('user')
    })
    expect(ext.closedTabs).not.toContain(draggedTabId)
    external.endSessions(['s-drag'])
    await new Promise((r) => setTimeout(r, 40))
    expect(ext.closedTabs).not.toContain(draggedTabId)

    // 6. User-shared tabs are never closed on turn end or closeAllSessionTabs.
    await external.shareTab('s-keep', 'ext:prof-auto:10', { makeActive: false })
    const afterCloseAll = await external.closeAllSessionTabs('s-keep')
    expect(ext.closedTabs).toContain(keptTabId)
    expect(ext.closedTabs).not.toContain(10)
    expect(afterCloseAll.tabs.map((t) => t.id)).toEqual(['ext:prof-auto:10'])
  })

  it('respects browser.autoCloseTabs=false, cancels turn-end cleanup on new activity, and closes temporary tabs on shutdown (#12799)', async () => {
    // Part A: autoCloseTabs=false keeps temporary tabs open after turnEnded.
    const disabled = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', autoCloseTabs: false },
    })
    const extOff = new MockExtensionClient()
    await extOff.connectTcp(disabled.server.port!, disabled.server.authToken!)
    cleanups.push(() => extOff.close())
    extOff.hello('prof-off', 'Work')
    await vi.waitFor(() => {
      expect(disabled.server.listConnections()).toHaveLength(1)
    })

    expect(
      'result' in
        (await disabled.tools.call(1, 's-off', 'browser_navigate', {
          url: 'http://localhost:5173/off',
        })),
    ).toBe(true)
    const offTabId = Number(disabled.external.agentTab('s-off')!.split(':').at(-1))
    disabled.tools.turnEnded('s-off')
    await new Promise((r) => setTimeout(r, 40))
    expect(extOff.closedTabs).not.toContain(offTabId)

    // Part B: new turn starting while turnEnded refreshExtensionTabs is in-flight cancels close,
    // and shutdown() cleans up remaining temporary tabs while preserving kept tabs.
    const enabled = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', autoCloseTabs: true },
    })
    const extOn = new MockExtensionClient()
    await extOn.connectTcp(enabled.server.port!, enabled.server.authToken!)
    cleanups.push(() => extOn.close())
    extOn.hello('prof-on', 'Work')
    await vi.waitFor(() => {
      expect(enabled.server.listConnections()).toHaveLength(1)
    })

    expect(
      'result' in
        (await enabled.tools.call(1, 's-race', 'browser_navigate', {
          url: 'http://localhost:5173/race',
        })),
    ).toBe(true)
    const raceTabId = Number(enabled.external.agentTab('s-race')!.split(':').at(-1))
    extOn.tabsListDelayMs = 60
    enabled.tools.turnEnded('s-race')
    await new Promise((r) => setTimeout(r, 10))
    expect('result' in (await enabled.tools.call(2, 's-race', 'browser_snapshot', {}))).toBe(true)
    await new Promise((r) => setTimeout(r, 80))
    expect(extOn.closedTabs).not.toContain(raceTabId)
    expect(extOn.tabs.has(raceTabId)).toBe(true)

    extOn.tabsListDelayMs = 0
    expect(
      'result' in
        (await enabled.tools.call(3, 's-kept-shut', 'browser_navigate', {
          url: 'http://localhost:5173/keep-shut',
          keep_open: true,
        })),
    ).toBe(true)
    const keptShutTabId = Number(enabled.external.agentTab('s-kept-shut')!.split(':').at(-1))

    await enabled.external.shutdown()
    expect(extOn.closedTabs).toContain(raceTabId)
    expect(extOn.closedTabs).not.toContain(keptShutTabId)
  })

  it('fails closed when refreshExtensionTabs fails and re-verifies protection after detach before closing (#12909)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', autoCloseTabs: true, idleDetach: 'manual' },
    })

    const ext = new MockExtensionClient()
    ext.honorCreateActive = true
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-failclosed', 'Work')
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    // 1. If tabs.list fails transiently on turnEnded (MV3 worker busy while connection stays alive),
    // cleanup fails closed and does NOT close the tab using stale extKnownTabs metadata.
    expect(
      'result' in
        (await tools.call(1, 's-refresh-fail', 'browser_navigate', {
          url: 'http://localhost:5173/refresh-fail',
        })),
    ).toBe(true)
    const refreshFailTabId = Number(external.agentTab('s-refresh-fail')!.split(':').at(-1))
    ext.failTabsListError = 'Extension service worker temporarily busy'
    tools.turnEnded('s-refresh-fail')
    await new Promise((r) => setTimeout(r, 60))
    expect(ext.closedTabs).not.toContain(refreshFailTabId)
    expect(ext.tabs.has(refreshFailTabId)).toBe(true)
    expect(external.agentTab('s-refresh-fail')).toBe(`ext:prof-failclosed:${refreshFailTabId}`)
    ext.failTabsListError = null

    // 2. Post-detach recheck: user shares the tab to another session during detachTargetClean.
    expect(
      'result' in
        (await tools.call(2, 's-detach-share', 'browser_navigate', {
          url: 'http://localhost:5173/detach-share',
        })),
    ).toBe(true)
    const shareExtId = external.agentTab('s-detach-share')!
    const shareTabId = Number(shareExtId.split(':').at(-1))
    let releaseShareGate!: () => void
    let shareEnteredResolve!: () => void
    const shareEntered = new Promise<void>((r) => {
      shareEnteredResolve = r
    })
    ext.detachGate = new Promise<void>((r) => {
      releaseShareGate = r
    })
    ext.onDetachEntered = () => shareEnteredResolve()
    tools.turnEnded('s-detach-share')
    await shareEntered
    const sharePromise = external.shareTab('s-borrower', shareExtId)
    await vi.waitFor(() => {
      expect(external.sessionState('s-borrower').tabs.some((t) => t.id === shareExtId)).toBe(true)
    })
    ext.detachGate = null
    ext.onDetachEntered = null
    releaseShareGate()
    await sharePromise
    await new Promise((r) => setTimeout(r, 60))
    expect(ext.closedTabs).not.toContain(shareTabId)
    expect(ext.tabs.has(shareTabId)).toBe(true)

    // 3. Post-detach recheck: user drags tab out of the Kettu group during detachTargetClean.
    expect(
      'result' in
        (await tools.call(3, 's-detach-drag', 'browser_navigate', {
          url: 'http://localhost:5173/detach-drag',
        })),
    ).toBe(true)
    const dragExtId = external.agentTab('s-detach-drag')!
    const dragTabId = Number(dragExtId.split(':').at(-1))
    let releaseDragGate!: () => void
    let dragEnteredResolve!: () => void
    const dragEntered = new Promise<void>((r) => {
      dragEnteredResolve = r
    })
    ext.detachGate = new Promise<void>((r) => {
      releaseDragGate = r
    })
    ext.onDetachEntered = () => dragEnteredResolve()
    tools.turnEnded('s-detach-drag')
    await dragEntered
    const draggedRec = ext.tabs.get(dragTabId)!
    draggedRec.inKettuGroup = false
    draggedRec.groupId = -1
    ext.send({ type: 'tabUpdated', tab: draggedRec })
    await vi.waitFor(() => {
      expect(
        external.sessionState('s-detach-drag').tabs.find((t) => t.id === dragExtId)?.owner,
      ).toBe('user')
    })
    ext.detachGate = null
    ext.onDetachEntered = null
    releaseDragGate()
    await new Promise((r) => setTimeout(r, 60))
    expect(ext.closedTabs).not.toContain(dragTabId)
    expect(ext.tabs.has(dragTabId)).toBe(true)

    // 4. Post-detach recheck: user focuses the tab during detachTargetClean.
    expect(
      'result' in
        (await tools.call(4, 's-detach-focus', 'browser_navigate', {
          url: 'http://localhost:5173/detach-focus',
        })),
    ).toBe(true)
    const focusExtId = external.agentTab('s-detach-focus')!
    const focusTabId = Number(focusExtId.split(':').at(-1))
    let releaseFocusGate!: () => void
    let focusEnteredResolve!: () => void
    const focusEntered = new Promise<void>((r) => {
      focusEnteredResolve = r
    })
    ext.detachGate = new Promise<void>((r) => {
      releaseFocusGate = r
    })
    ext.onDetachEntered = () => focusEnteredResolve()
    tools.turnEnded('s-detach-focus')
    await focusEntered
    await external.focusTab(focusExtId)
    ext.detachGate = null
    ext.onDetachEntered = null
    releaseFocusGate()
    await new Promise((r) => setTimeout(r, 60))
    expect(ext.closedTabs).not.toContain(focusTabId)
    expect(ext.tabs.has(focusTabId)).toBe(true)

    // 5. Post-detach recheck inside closeSessionTab itself: sharing during detach aborts tabs.close.
    expect(
      'result' in
        (await tools.call(5, 's-close-race', 'browser_navigate', {
          url: 'http://localhost:5173/close-race',
        })),
    ).toBe(true)
    const closeRaceExtId = external.agentTab('s-close-race')!
    const closeRaceTabId = Number(closeRaceExtId.split(':').at(-1))
    let releaseCloseGate!: () => void
    let closeEnteredResolve!: () => void
    const closeEntered = new Promise<void>((r) => {
      closeEnteredResolve = r
    })
    ext.detachGate = new Promise<void>((r) => {
      releaseCloseGate = r
    })
    ext.onDetachEntered = () => closeEnteredResolve()
    const closePromise = external.closeSessionTab('s-close-race', closeRaceExtId)
    await closeEntered
    const closeSharePromise = external.shareTab('s-close-saver', closeRaceExtId)
    await vi.waitFor(() => {
      expect(external.sessionState('s-close-saver').tabs.some((t) => t.id === closeRaceExtId)).toBe(
        true,
      )
    })
    ext.detachGate = null
    ext.onDetachEntered = null
    releaseCloseGate()
    await Promise.all([closePromise, closeSharePromise])
    expect(ext.closedTabs).not.toContain(closeRaceTabId)
    expect(ext.tabs.has(closeRaceTabId)).toBe(true)
  })

  it('guards closeSessionTab against unowned tabs, ungrouped tabs, and tabs shared by other sessions (#12910)', async () => {
    const { external, tools, server } = await setup({
      transport: 'tcp',
      browserSettings: { defaultEngine: 'extension', autoCloseTabs: true, idleDetach: 'manual' },
    })

    const ext = new MockExtensionClient()
    ext.tabs.set(50, {
      tabId: 50,
      windowId: 1,
      title: 'Personal Tab',
      url: 'https://personal.example.com',
      active: true,
      groupId: -1,
      inKettuGroup: false,
    })
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('prof-close-guard', 'Work')
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    // 1. Unowned personal tab is never closed by closeSessionTab.
    expect(
      'result' in
        (await tools.call(1, 's-a', 'browser_navigate', { url: 'http://localhost:5173/a' })),
    ).toBe(true)
    const tabAExtId = external.agentTab('s-a')!
    const tabATabId = Number(tabAExtId.split(':').at(-1))
    await external.closeSessionTab('s-a', 'ext:prof-close-guard:50')
    expect(ext.closedTabs).not.toContain(50)
    expect(ext.tabs.has(50)).toBe(true)

    // 2. Tab owned by s-a and shared with s-b stays open when s-a calls closeSessionTab.
    await external.shareTab('s-b', tabAExtId)
    await external.closeSessionTab('s-a', tabAExtId)
    expect(ext.closedTabs).not.toContain(tabATabId)
    expect(ext.tabs.has(tabATabId)).toBe(true)

    // 3. Tab dragged out of Kettu group is revoked rather than closed by closeSessionTab.
    expect(
      'result' in
        (await tools.call(2, 's-ungrouped', 'browser_navigate', {
          url: 'http://localhost:5173/ungrouped',
        })),
    ).toBe(true)
    const ungroupedExtId = external.agentTab('s-ungrouped')!
    const ungroupedTabId = Number(ungroupedExtId.split(':').at(-1))
    ext.tabs.get(ungroupedTabId)!.inKettuGroup = false
    ext.tabs.get(ungroupedTabId)!.groupId = -1
    await external.listUserChromeTabs('s-ungrouped')
    await external.closeSessionTab('s-ungrouped', ungroupedExtId)
    expect(ext.closedTabs).not.toContain(ungroupedTabId)
    expect(ext.tabs.has(ungroupedTabId)).toBe(true)
    expect(external.sessionState('s-ungrouped').tabs).toEqual([])
  })
})

describe('ExtensionServer multi-instance socket protection (#5593)', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'does not unlink or take over a live Unix socket and does not unlink it on close',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const socketPath = join(dir, 'browser.sock')
      const connectFilePath = join(dir, 'browser-host.txt')

      const first = new ExtensionServer({
        appVersion: '1.0.0',
        transport: 'unix',
        socketPath,
        connectFilePath,
      })
      await first.start()
      cleanups.push(() => first.close())

      const firstIno = (await lstat(socketPath)).ino
      const firstConnect = await readFile(connectFilePath, 'utf8')

      const ext = new MockExtensionClient()
      await ext.connectUnix(socketPath)
      cleanups.push(() => ext.close())
      ext.hello('prof-primary', 'Primary')
      await vi.waitFor(() => {
        expect(first.listConnections()).toHaveLength(1)
      })

      // A second instance sharing the socket path must fail to take over without touching disk.
      const second = new ExtensionServer({
        appVersion: '1.0.0-dev',
        transport: 'unix',
        socketPath,
        connectFilePath,
      })
      await expect(second.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
      expect(second.isListening).toBe(false)
      expect(second.ipcPath).toBeNull()

      // Closing the second instance must not unlink the primary instance's socket or descriptor.
      await second.close()
      expect((await lstat(socketPath)).ino).toBe(firstIno)
      expect(await readFile(connectFilePath, 'utf8')).toBe(firstConnect)

      // Existing and new extension connections continue reaching the primary instance.
      expect(await first.getConnection('prof-primary')!.ping()).toBeGreaterThanOrEqual(0)
      const secondClient = new MockExtensionClient()
      await secondClient.connectUnix(socketPath)
      cleanups.push(() => secondClient.close())
      secondClient.hello('prof-secondary', 'Secondary')
      await vi.waitFor(() => {
        expect(first.listConnections()).toHaveLength(2)
      })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'cleans up a stale Unix socket left by a crashed process and binds cleanly',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))
      const socketPath = join(dir, 'browser.sock')
      const connectFilePath = join(dir, 'browser-host.txt')

      // Spawn a short-lived process that binds the socket and exits via SIGKILL to leave a real
      // stale Unix domain socket file behind.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '-e',
            `require('node:net').createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, 'SIGKILL'))`,
          ],
          { stdio: 'ignore' },
        )
        child.once('error', reject)
        child.once('exit', () => resolve())
      })
      expect((await lstat(socketPath)).isSocket()).toBe(true)

      const server = new ExtensionServer({
        appVersion: '1.0.0',
        transport: 'unix',
        socketPath,
        connectFilePath,
      })
      await server.start()
      cleanups.push(() => server.close())

      expect(server.isListening).toBe(true)
      expect(server.ipcPath).toBe(socketPath)
      const ext = new MockExtensionClient()
      await ext.connectUnix(socketPath)
      cleanups.push(() => ext.close())
      ext.hello('prof-recovered', 'Recovered')
      await vi.waitFor(() => {
        expect(server.listConnections()).toHaveLength(1)
      })
    },
  )

  it.skipIf(process.platform === 'win32')(
    'refuses to unlink a non-socket file and preserves a socket replaced by another instance on close',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-'))
      cleanups.push(() => rm(dir, { recursive: true, force: true }))

      // Regular file at socketPath must not be unlinked.
      const regularPath = join(dir, 'not-a-socket')
      await writeFile(regularPath, 'keep-me', 'utf8')
      const blocked = new ExtensionServer({
        appVersion: '1.0.0',
        transport: 'unix',
        socketPath: regularPath,
        connectFilePath: join(dir, 'unused.txt'),
      })
      await expect(blocked.start()).rejects.toThrow(/not a socket/)
      expect(await readFile(regularPath, 'utf8')).toBe('keep-me')

      // If another process externally replaces the socket while `first` is running, `first.close()`
      // must leave the replacement socket and connect file intact.
      const socketPath = join(dir, 'browser.sock')
      const connectFilePath = join(dir, 'browser-host.txt')
      const first = new ExtensionServer({
        appVersion: '1.0.0',
        transport: 'unix',
        socketPath,
        connectFilePath,
      })
      await first.start()
      cleanups.push(() => first.close())

      await unlink(socketPath)
      const replacement = new ExtensionServer({
        appVersion: '2.0.0',
        transport: 'unix',
        socketPath,
        connectFilePath,
      })
      await replacement.start()
      cleanups.push(() => replacement.close())
      const replacementIno = (await lstat(socketPath)).ino

      await first.close()
      expect((await lstat(socketPath)).ino).toBe(replacementIno)
      expect(await readFile(connectFilePath, 'utf8')).toContain(`socket=${socketPath}`)

      const ext = new MockExtensionClient()
      await ext.connectUnix(socketPath)
      cleanups.push(() => ext.close())
      ext.hello('prof-replacement', 'Replacement')
      await vi.waitFor(() => {
        expect(replacement.listConnections()).toHaveLength(1)
      })
    },
  )

  it('does not overwrite or unlink a live TCP connect descriptor, and recovers when stale', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const connectFilePath = join(dir, 'browser-host.txt')

    const first = new ExtensionServer({
      appVersion: '1.0.0',
      transport: 'tcp',
      connectFilePath,
    })
    await first.start()
    cleanups.push(() => first.close())
    const firstConnect = await readFile(connectFilePath, 'utf8')

    const second = new ExtensionServer({
      appVersion: '1.0.0-dev',
      transport: 'tcp',
      connectFilePath,
    })
    await expect(second.start()).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(second.isListening).toBe(false)
    await second.close()
    expect(await readFile(connectFilePath, 'utf8')).toBe(firstConnect)

    // Once the first server closes, a stale connect file pointing at the closed port does not block.
    const deadPort = first.port!
    await first.close()
    await writeFile(
      connectFilePath,
      `kettu-browser-host 1\nport=${deadPort}\ntoken=stale\n`,
      'utf8',
    )

    const third = new ExtensionServer({
      appVersion: '1.0.1',
      transport: 'tcp',
      connectFilePath,
    })
    await third.start()
    cleanups.push(() => third.close())
    expect(third.isListening).toBe(true)
    expect(await readFile(connectFilePath, 'utf8')).toContain(`port=${third.port}`)
  })

  it('forwards extensionUpdate in stateSync for outdated offline extensions and handles openExtensionUpdate userAction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-update-proto-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const focusKettu = vi.fn()
    const onOpenExtensionUpdate = vi.fn()
    const onExtensionConnectionsChanged = vi.fn()
    let latestVersion: string | null = '0.1.3'

    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.80',
      settings: () => ({ ...DEFAULT_SETTINGS }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: async () => 'allow',
      needsOriginApproval: () => false,
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      focusKettu,
      extensionUpdateFor: (conn) =>
        latestVersion && conn.extensionVersion !== latestVersion
          ? {
              latestVersion,
              releaseUrl: `https://github.com/KettuAI/browser-extension/releases/tag/v${latestVersion}`,
            }
          : null,
      onExtensionConnectionsChanged,
      onOpenExtensionUpdate,
      onSessionState: vi.fn(),
      log: vi.fn(),
      registerHost: async () => ({
        hostPath: '/tmp/kettu-browser-host',
        registeredBrowsers: ['Microsoft Edge'],
        error: null,
      }),
      extensionServerOptions: {
        transport: 'tcp',
        connectFilePath: join(dir, 'browser-host.txt'),
      },
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())
    const server = external.getExtensionServer()

    const ext = new MockExtensionClient()
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('edge-default', 'Default', { browserId: 'edge', browserName: 'Microsoft Edge' })

    await vi.waitFor(() => {
      expect(onExtensionConnectionsChanged).toHaveBeenCalledWith('connect')
      expect(ext.receivedStates.length).toBeGreaterThan(0)
    })

    const initialState = ext.receivedStates.at(-1) as Record<string, unknown>
    expect(initialState.extensionUpdate).toEqual({
      latestVersion: '0.1.3',
      releaseUrl: 'https://github.com/KettuAI/browser-extension/releases/tag/v0.1.3',
    })

    // User clicks "Update in Kettu" inside the extension popup.
    ext.send({ type: 'userAction', action: 'openExtensionUpdate' })
    await vi.waitFor(() => {
      expect(focusKettu).toHaveBeenCalledTimes(1)
      expect(onOpenExtensionUpdate).toHaveBeenCalledTimes(1)
    })
    expect(onOpenExtensionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        instanceId: 'edge-default',
        browserId: 'edge',
        browserName: 'Microsoft Edge',
      }),
    )

    // Clearing the update pushes a stateSync with extensionUpdate: null.
    const countBefore = ext.receivedStates.length
    latestVersion = null
    external.notifyExtensionUpdateChanged()
    await vi.waitFor(() => {
      expect(ext.receivedStates.length).toBeGreaterThan(countBefore)
    })
    expect((ext.receivedStates.at(-1) as Record<string, unknown>).extensionUpdate).toBeNull()
  })

  it('logs a warning instead of silently swallowing errors when startExtensionHost registration throws (#7550)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-reg-warn-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const log = vi.fn()
    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.85',
      settings: () => ({ ...DEFAULT_SETTINGS }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: async () => 'allow',
      needsOriginApproval: () => false,
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      onSessionState: vi.fn(),
      log,
      registerHost: async () => {
        throw new Error('EPERM: rename failed')
      },
      extensionServerOptions: {
        transport: 'tcp',
        connectFilePath: join(dir, 'browser-host.txt'),
      },
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())

    expect(log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('Could not register Native Messaging host: EPERM: rename failed'),
    )
    expect((await external.status()).nativeHostRegistered).toBe(false)
  })

  it('keeps idle connections warm with periodic heartbeats, echoes extension pings, and warns on slow pongs (#7243)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-hb-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const logs: Array<{ level: string; message: string; data?: Record<string, unknown> }> = []

    const server = new ExtensionServer({
      appVersion: '0.1.88',
      transport: 'tcp',
      connectFilePath: join(dir, 'browser-host.txt'),
      heartbeatIntervalMs: 60,
      heartbeatTimeoutMs: 250,
      maxMissedHeartbeats: 2,
      slowPingWarnMs: 50,
      events: {
        log: (level, message, data) => logs.push({ level, message, data }),
      },
    })
    await server.start()
    cleanups.push(() => server.close())

    const ext = new MockExtensionClient()
    ext.pingDelayMs = 65
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'edge', pid: 43210 })
    ext.hello('edge-idle', 'Default', { browserId: 'edge', browserName: 'Microsoft Edge' })

    await vi.waitFor(() => {
      expect(ext.receivedWelcomes).toHaveLength(1)
      expect(ext.receivedPings.length).toBeGreaterThanOrEqual(2)
    })
    expect(ext.receivedWelcomes[0]!.heartbeatIntervalMs).toBe(60)
    expect(server.listConnections()).toHaveLength(1)
    expect(server.getConnection('edge-idle')?.hostPid).toBe(43210)
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message === 'Slow extension heartbeat ping' &&
          entry.data?.instanceId === 'edge-idle',
      ),
    ).toBe(true)

    // Bidirectional keepalive: extension-initiated ping receives a matching pong from desktop.
    ext.send({ type: 'ping', ts: 987654 })
    await vi.waitFor(() => {
      expect(ext.receivedPongs).toContain(987654)
    })

    // Same-millisecond concurrent pings do not overwrite each other's waiters.
    const conn = server.getConnection('edge-idle')!
    ext.pingDelayMs = 0
    const [p1, p2] = await Promise.all([conn.ping(500), conn.ping(500)])
    expect(p1).toBeGreaterThanOrEqual(0)
    expect(p2).toBeGreaterThanOrEqual(0)
  })

  it('evicts unresponsive half-open connections on missed heartbeats and rejects in-flight pings immediately on close (#7243)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-evict-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const onExtensionConnectionsChanged = vi.fn()
    const logs: Array<{ level: string; message: string }> = []

    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.88',
      settings: () => ({ ...DEFAULT_SETTINGS }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: async () => 'allow',
      needsOriginApproval: () => false,
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      onExtensionConnectionsChanged,
      onSessionState: vi.fn(),
      log: (level, message) => logs.push({ level, message }),
      registerHost: async () => ({
        hostPath: '/tmp/kettu-browser-host',
        registeredBrowsers: ['Microsoft Edge'],
        error: null,
      }),
      extensionServerOptions: {
        transport: 'tcp',
        connectFilePath: join(dir, 'browser-host.txt'),
        heartbeatIntervalMs: 40,
        heartbeatTimeoutMs: 60,
        maxMissedHeartbeats: 2,
      },
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())
    const server = external.getExtensionServer()

    const ext = new MockExtensionClient()
    ext.dropPings = true
    await ext.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => ext.close())
    ext.hello('edge-frozen', 'Default', { browserId: 'edge', browserName: 'Microsoft Edge' })

    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    // Start an in-flight long ping (5s) and verify eviction rejects it immediately instead of
    // hanging for 5 full seconds.
    const conn = server.getConnection('edge-frozen')!
    const startedAt = Date.now()
    const pendingPing = conn.ping(5_000)

    await expect(pendingPing).rejects.toThrow(/heartbeat timed out/i)
    expect(Date.now() - startedAt).toBeLessThan(1_500)
    expect(server.listConnections()).toHaveLength(0)
    expect((await external.status()).extensionInstances).toHaveLength(0)
    expect(onExtensionConnectionsChanged).toHaveBeenCalledWith('disconnect')
    expect(server.getLastDisconnect('edge-frozen')?.info).toMatchObject({
      initiator: 'desktop',
      reason: 'heartbeat_timeout',
      missedHeartbeats: 2,
    })
    expect(
      logs.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes('initiator=desktop') &&
          entry.message.includes('reason=heartbeat_timeout'),
      ),
    ).toBe(true)
    await vi.waitFor(() => {
      expect(ext.socketClosed).toBe(true)
    })
  })

  it('evicts wedged connections on manual ping timeout and records browser hostClosing + reconnect gap diagnostics (#7243)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-diag-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const onExtensionConnectionsChanged = vi.fn()
    const logs: Array<{ level: string; message: string }> = []

    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.88',
      settings: () => ({ ...DEFAULT_SETTINGS }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: async () => 'allow',
      needsOriginApproval: () => false,
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      onExtensionConnectionsChanged,
      onSessionState: vi.fn(),
      log: (level, message) => logs.push({ level, message }),
      registerHost: async () => ({
        hostPath: '/tmp/kettu-browser-host',
        registeredBrowsers: ['Microsoft Edge'],
        error: null,
      }),
      extensionPingTimeoutMs: 60,
      extensionServerOptions: {
        transport: 'tcp',
        connectFilePath: join(dir, 'browser-host.txt'),
        heartbeatIntervalMs: 0,
      },
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())
    const server = external.getExtensionServer()

    // 1. Browser closes Native Messaging stdin -> kettu-browser-host sends hostClosing -> desktop
    // attributes disconnect to browser with exact exitCode/pid and logs reconnectGapMs on return.
    const firstClient = new MockExtensionClient()
    await firstClient.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => firstClient.close())
    firstClient.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'edge', pid: 9693 })
    firstClient.hello('edge-default', 'Default', {
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      extensionVersion: '0.1.6',
    })
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    firstClient.send({
      type: 'hostClosing',
      hostVersion: '0.1.0',
      initiator: 'browser',
      reason: 'browser_stdin_eof',
      exitCode: 0,
      uptimeMs: 119_000,
      pid: 9693,
    })
    firstClient.close()

    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(0)
    })
    expect(server.getLastDisconnect('edge-default')?.info).toMatchObject({
      initiator: 'browser',
      reason: 'browser_stdin_eof',
      exitCode: 0,
      hostPid: 9693,
      hostUptimeMs: 119_000,
    })

    // Reconnect with a new host PID and extension reconnect diagnostic report.
    const secondClient = new MockExtensionClient()
    secondClient.dropPings = true
    await secondClient.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => secondClient.close())
    secondClient.send({ type: 'hostInfo', hostVersion: '0.1.0', hostBrowserId: 'edge', pid: 12872 })
    secondClient.hello('edge-default', 'Default', {
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      extensionVersion: '0.1.6',
      reconnect: {
        initiator: 'browser',
        reason: 'service_worker_terminated',
        gapMs: 250,
        trigger: 'alarm',
        swRestarted: true,
      },
    })
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })
    expect(
      logs.some(
        (entry) =>
          entry.message.includes('Extension connected: Microsoft Edge · Default') &&
          entry.message.includes('pid=12872') &&
          entry.message.includes('reconnectGapMs=') &&
          entry.message.includes('extReason=service_worker_terminated') &&
          entry.message.includes('swRestarted=true'),
      ),
    ).toBe(true)

    // 2. Manual ping timing out evicts the wedged connection immediately and updates status.
    const pingRes = await external.pingExtensionInstance('edge-default')
    expect(pingRes.ok).toBe(false)
    expect(server.listConnections()).toHaveLength(0)
    expect((await external.status()).extensionInstances).toHaveLength(0)
    expect(onExtensionConnectionsChanged).toHaveBeenCalledWith('disconnect')
    expect(server.getLastDisconnect('edge-default')?.info).toMatchObject({
      initiator: 'desktop',
      reason: 'manual_ping_timeout',
    })
  })

  it('evicts a wedged connection when tabs.list times out and recovers seamlessly on fast reconnect (#7243)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-ext-tabs-recover-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: dir,
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      appVersion: '0.1.88',
      settings: () => ({
        ...DEFAULT_SETTINGS,
        browser: { ...DEFAULT_SETTINGS.browser, defaultEngine: 'extension' },
      }),
      control: () => IDLE_CONTROL,
      isInjecting: () => false,
      gateControl: () => Promise.resolve(),
      checkOrigin: async () => 'allow',
      needsOriginApproval: () => false,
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
      registerHost: async () => ({
        hostPath: '/tmp/kettu-browser-host',
        registeredBrowsers: ['Microsoft Edge'],
        error: null,
      }),
      extensionTabsListTimeoutMs: 60,
      extensionTimeoutProbeMs: 50,
      extensionReconnectWaitMs: 600,
      extensionServerOptions: {
        transport: 'tcp',
        connectFilePath: join(dir, 'browser-host.txt'),
        heartbeatIntervalMs: 0,
      },
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())
    const server = external.getExtensionServer()

    // Connect a healthy client first so initial refreshExtensionTabs succeeds, then wedge it.
    const wedged = new MockExtensionClient()
    await wedged.connectTcp(server.port!, server.authToken!)
    cleanups.push(() => wedged.close())
    wedged.hello('edge-recover', 'Default', { browserId: 'edge', browserName: 'Microsoft Edge' })
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(1)
    })

    wedged.dropTabsList = true
    wedged.dropPings = true

    // Simulate the extension fast-reconnecting right after desktop evicts the wedged connection.
    const recovered = new MockExtensionClient()
    recovered.tabs.set(42, {
      tabId: 42,
      windowId: 1,
      title: 'Recovered Edge Tab',
      url: 'https://example.com',
      active: true,
      groupId: 77,
      inKettuGroup: true,
    })
    cleanups.push(() => recovered.close())

    const tabsPromise = external.tabs('s-recover', { action: 'list' })
    await vi.waitFor(() => {
      expect(server.listConnections()).toHaveLength(0)
    })
    await recovered.connectTcp(server.port!, server.authToken!)
    recovered.hello('edge-recover', 'Default', { browserId: 'edge', browserName: 'Microsoft Edge' })

    const res = await tabsPromise
    expect(res.text).toContain('The browser’s tabs:')
    expect(server.listConnections()).toHaveLength(1)
    expect(server.getLastDisconnect('edge-recover')?.info).toMatchObject({
      initiator: 'desktop',
      reason: 'request_timeout_probe_failed',
    })
  })
})
