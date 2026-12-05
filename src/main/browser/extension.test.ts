import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IDLE_CONTROL } from '@shared/control'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from './extension-framing'
import { ExternalBrowserManager } from './external'
import type { ExtensionTabRecord } from './extension-server'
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
  readonly receivedStates: unknown[] = []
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

  hello(instanceId = 'profile-work', profileName = 'Work'): void {
    this.send({
      type: 'hello',
      instanceId,
      profileName,
      browserName: 'Google Chrome',
      browserVersion: '144.0.7500.12',
      extensionVersion: '0.1.0',
      extensionId: 'icabonnjfbldjdjdlidaagfclkhgakhe',
    })
  }

  close(): void {
    this.socket?.destroy()
  }

  private wireSocket(): void {
    this.socket.on('data', (chunk: Buffer) => {
      for (const raw of this.decoder.push(chunk)) {
        const msg = this.reassembler.push(raw) as Record<string, unknown> | null
        if (!msg) continue
        if (msg.type === 'stateSync' || msg.type === 'welcome') {
          this.receivedStates.push(msg.state)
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
  }

  private handleReq(id: number, method: string, params: Record<string, unknown>): void {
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
        active: true,
        groupId: 77,
        inKettuGroup: true,
      }
      this.tabs.set(tabId, tab)
      this.send({ type: 'reply', id, ok: true, result: { tab } })
      return
    }
    if (method === 'tabs.focus') {
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'tabs.close') {
      const tabId = Number(params.tabId)
      this.tabs.delete(tabId)
      this.attached.delete(tabId)
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'cdp.attach') {
      this.attached.add(Number(params.tabId))
      this.send({ type: 'reply', id, ok: true, result: { attached: true } })
      return
    }
    if (method === 'cdp.detach') {
      this.attached.delete(Number(params.tabId))
      this.send({ type: 'reply', id, ok: true, result: { detached: true } })
      return
    }
    if (method === 'overlay.update') {
      this.send({ type: 'reply', id, ok: true, result: { ok: true } })
      return
    }
    if (method === 'cdp.send') {
      const tabId = Number(params.tabId)
      const cdpMethod = String(params.method)
      const cdpParams = (params.params ?? {}) as Record<string, unknown>
      this.commands.push({ tabId, method: cdpMethod, params: cdpParams })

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
                role: { value: 'button' },
                name: { value: 'Continue' },
                backendDOMNodeId: 42,
              },
            ],
          },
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

function makeFakeViews(): BrowserViews {
  return {
    hasWindow: () => true,
    isReadOnly: () => false,
    agentTab: () => null,
    tabContents: () => null,
    setDriving: vi.fn(),
    setProject: vi.fn(),
    setOriginWait: vi.fn(),
    userTabFor: () => null,
    allowTab: vi.fn(),
    readyAgentTab: vi.fn(async () => {}),
    checkOrigin: vi.fn(async () => 'allow' as const),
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
    const views = makeFakeViews()
    const toolsRef: { current: InstanceType<typeof BrowserTools> | null } = { current: null }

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
    })
    await external.startExtensionHost()
    cleanups.push(() => external.shutdown())

    const opened = vi.fn()
    const tools = new BrowserTools({
      views,
      external,
      controlChanged: vi.fn(),
      opened,
      log: vi.fn(),
    })
    toolsRef.current = tools
    return { external, tools, opened, server: external.getExtensionServer() }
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

  it('handles popup shareTab, trusted user auto-takeover, replaced_with_devtools, and immediate idle detach', async () => {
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

    // User clicks "Share this tab with Kettu" in the extension Popup.
    ext.send({ type: 'userAction', action: 'shareTab', tabId: 55 })
    await vi.waitFor(() => {
      expect(external.sessionState('s1').tabs.some((t) => t.shared)).toBe(true)
    })

    // Agent drives the shared tab -> control becomes 'agent'.
    const snap = await tools.call(1, 's1', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    // User clicks in Chrome -> extension sends userInteract -> automatic takeover!
    ext.send({ type: 'userInteract', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })

    // User clicks "Hand back" in Popup -> control returns to 'agent'.
    ext.send({ type: 'userAction', action: 'handBack', tabId: 55 })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('agent')
    })

    // Turn ends with idleDetach: 'immediate' -> Kettu sends cdp.detach to clear Chrome's yellow bar.
    tools.turnEnded('s1')
    await vi.waitFor(() => {
      expect(ext.attached.size).toBe(0)
    })

    // Next agent call transparently re-attaches the debugger.
    const snap2 = await tools.call(2, 's1', 'browser_snapshot', {})
    expect('result' in snap2).toBe(true)
    expect(ext.attached.has(55)).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')

    // User opens Chrome DevTools -> Chrome detaches debugger & emits replaced_with_devtools,
    // which gracefully hands control to the user without crashing the turn.
    ext.attached.delete(55)
    ext.send({ type: 'debuggerDetached', tabId: 55, reason: 'replaced_with_devtools' })
    await vi.waitFor(() => {
      expect(tools.control('s1').kind).toBe('you')
    })
  })
})
