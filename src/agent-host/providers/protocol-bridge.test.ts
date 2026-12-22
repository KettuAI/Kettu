// Core tests for protocol conversion routing, per-process bridge token leases, auth forwarding,
// mid-session cross-protocol switches, conversion failure notices, and isolation guardrails.

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, HarnessId, ThreadEntry } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import {
  ProtocolBridgeSupervisor,
  type BridgeHelperProcess,
  type HostToBridgeMessage,
} from '../bridge'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptResult,
  type SessionOptions,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { AgentProviderManager } from './manager'

class FakeBridgeHelper implements BridgeHelperProcess {
  readonly written: HostToBridgeMessage[] = []
  private stdoutListeners: ((chunk: Buffer | string) => void)[] = []
  private exitListeners: ((code: number | null, signal: string | null) => void)[] = []
  private pendingStdout: string[] = []
  private exited = false

  emit(msg: Record<string, unknown>): void {
    const line = `${JSON.stringify(msg)}\n`
    if (this.stdoutListeners.length === 0) {
      this.pendingStdout.push(line)
      return
    }
    for (const listener of this.stdoutListeners) listener(line)
  }

  write(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    const parsed = JSON.parse(trimmed) as HostToBridgeMessage
    this.written.push(parsed)
    if (parsed.type === 'shutdown') {
      queueMicrotask(() => this.exit(0, null))
    }
  }

  endStdin(): void {
    queueMicrotask(() => this.exit(0, null))
  }

  onStdout(listener: (chunk: Buffer | string) => void): void {
    this.stdoutListeners.push(listener)
    if (this.pendingStdout.length > 0) {
      const queued = this.pendingStdout.splice(0)
      for (const chunk of queued) listener(chunk)
    }
  }

  onStderr(): void {
    // Unused in tests.
  }

  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exitListeners.push(listener)
    if (this.exited) listener(0, null)
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.exit(null, signal)
  }

  exit(code: number | null, signal: string | null): void {
    if (this.exited) return
    this.exited = true
    for (const listener of this.exitListeners) listener(code, signal)
  }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []
const supervisors: ProtocolBridgeSupervisor[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(supervisors.splice(0).map((s) => s.stop()))
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeProvider(
  overrides: Partial<ModelProvider> & { id: string; name: string },
): ModelProvider {
  return {
    icon: overrides.id,
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { chat: `https://${overrides.id}.example.com/v1` },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '9999' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        contextWindow: 128_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function createFakeBridge(options?: {
  port?: number
  failStartup?: boolean
  failDownload?: string
  onSpawn?: (port: number, attempt: number, helper: FakeBridgeHelper) => void
}) {
  const helpers: FakeBridgeHelper[] = []
  const requestedPorts: number[] = []
  const spawnHelper = vi.fn(async (port: number) => {
    requestedPorts.push(port)
    if (options?.failStartup) return null
    const helper = new FakeBridgeHelper()
    helpers.push(helper)
    if (options?.onSpawn) {
      options.onSpawn(port, helpers.length, helper)
    } else {
      helper.emit({ type: 'ready', host: '127.0.0.1', port: options?.port ?? 48123 })
    }
    return helper
  })
  const supervisor = new ProtocolBridgeSupervisor({
    resolveHelper: async () => {
      if (options?.failDownload) throw new Error(options.failDownload)
      return '/fake/kettu-protocol-bridge'
    },
    spawnHelper,
    idleExitMs: 60_000,
    restartDelaysMs: [10],
  })
  supervisors.push(supervisor)
  return { supervisor, helpers, spawnHelper, requestedPorts }
}

describe('AgentProviderManager protocol conversion routing and lease issuance', () => {
  it('keeps direct routes off the sidecar and routes converted Codex/Claude sessions through per-process leases without leaking real secrets', async () => {
    const root = await makeTempDir('kettu-bridge-mgr-')
    const { supervisor, helpers, spawnHelper } = createFakeBridge({ port: 48201 })

    const chatOnly = makeProvider({
      id: 'deepseek-chat-only',
      name: 'DeepSeek Chat Only',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
      authKind: 'x-api-key',
      headers: { 'X-Tenant': 'acme' },
    })
    const directAnthropic = makeProvider({
      id: 'anthropic-direct',
      name: 'Anthropic Direct',
      endpoints: { anthropic: 'https://api.anthropic.com' },
      authKind: 'x-api-key',
    })
    const localLoopbackChat = makeProvider({
      id: 'local-chat',
      name: 'Local Chat Proxy',
      kind: 'local',
      isLocal: true,
      endpoints: { chat: 'http://127.0.0.1:11434/v1' },
      authKind: 'bearer',
      headers: { 'X-Local-Auth': 'keep-me' },
    })
    const providers = [chatOnly, directAnthropic, localLoopbackChat]
    const keys: Record<string, string> = {
      'deepseek-chat-only': 'sk-real-upstream-secret',
      'anthropic-direct': 'sk-ant-direct-secret',
      'local-chat': 'short-local-tok',
    }
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: { bindings: [{ providerId: 'deepseek-chat-only', mainModel: 'deepseek-chat' }] },
      'claude-code': {
        bindings: [
          { providerId: 'anthropic-direct', mainModel: 'claude-sonnet-4-5' },
          { providerId: 'local-chat', mainModel: 'deepseek-chat' },
        ],
      },
    }
    const backupKey = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' || id === 'claude-code' ? (id as HarnessId) : null),
        nameOf: (id) => id,
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex', 'claude-code'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => providers,
        getProvider: async (id) => providers.find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async (id) => keys[id] ?? null,
        importProvider: async () => chatOnly,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => backupKey,
      }),
      bridge: supervisor,
    })

    // 1) Direct route never starts or touches the sidecar.
    const direct = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'anthropic-direct',
      model: 'claude-sonnet-4-5',
    })
    expect(direct.converted).toBe(false)
    expect(direct.launch.bridgeLease).toBeUndefined()
    expect(spawnHelper).not.toHaveBeenCalled()

    // 2) Converted Codex + Chat-only provider starts sidecar on demand, injects wire_api=responses +
    // loopback URL + lease token, and keeps real upstream key & custom headers inside sidecar only.
    const codexConverted = await manager.prepareSessionLaunch({
      agentId: 'codex',
      providerId: 'deepseek-chat-only',
      model: 'deepseek-chat',
    })
    expect(codexConverted.converted).toBe(true)
    expect(codexConverted.protocol).toBe('chat')
    expect(codexConverted.launch.bridgeLease?.upstreamProtocol).toBe('chat')
    const codexLeaseToken = codexConverted.launch.bridgeLease!.token
    expect(codexLeaseToken).toMatch(/^kpb_/)
    expect(codexConverted.launch.codexThreadConfig).toMatchObject({
      model: 'deepseek-chat',
      config: {
        model_providers: {
          'kettu_deepseek-chat-only': {
            base_url: 'http://127.0.0.1:48201/v1',
            wire_api: 'responses',
            requires_openai_auth: false,
            experimental_bearer_token: codexLeaseToken,
          },
        },
      },
    })
    // Real upstream key and upstream headers must NOT leak into agent launch config.
    expect(JSON.stringify(codexConverted.launch)).not.toContain('sk-real-upstream-secret')
    expect(JSON.stringify(codexConverted.launch)).not.toContain('X-Tenant')

    // Verify exact lease message sent to sidecar over control channel.
    const codexLeaseMsg = helpers[0]!.written.find(
      (m) => m.type === 'lease_set' && m.token === codexLeaseToken,
    )
    expect(codexLeaseMsg).toMatchObject({
      type: 'lease_set',
      token: codexLeaseToken,
      upstreamUrl: 'https://api.deepseek.com/v1',
      agentProtocol: 'openai-response',
      upstreamProtocol: 'openai',
      authKind: 'x-api-key',
      apiKey: 'sk-real-upstream-secret',
      headers: { 'X-Tenant': 'acme' },
    })

    // 3) Converted Claude Code + loopback Chat provider preserves authKind & short token verbatim.
    const claudeLoopback = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'local-chat',
      model: 'deepseek-chat',
    })
    expect(claudeLoopback.converted).toBe(true)
    const claudeLeaseToken = claudeLoopback.launch.bridgeLease!.token
    expect(claudeLoopback.launch.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:48201',
      ANTHROPIC_AUTH_TOKEN: claudeLeaseToken,
      ANTHROPIC_API_KEY: '',
    })
    expect(JSON.stringify(claudeLoopback.launch)).not.toContain('short-local-tok')
    const claudeLeaseMsg = helpers[0]!.written.find(
      (m) => m.type === 'lease_set' && m.token === claudeLeaseToken,
    )
    expect(claudeLeaseMsg).toMatchObject({
      type: 'lease_set',
      token: claudeLeaseToken,
      upstreamUrl: 'http://127.0.0.1:11434/v1',
      agentProtocol: 'claude',
      upstreamProtocol: 'openai',
      authKind: 'bearer',
      apiKey: 'short-local-tok',
      headers: { 'X-Local-Auth': 'keep-me' },
    })

    // 4) Disabling conversion on the binding succeeds, blocks session launch, and forbids terminal write.
    await expect(
      manager.updateBinding('codex', {
        providerId: 'deepseek-chat-only',
        mainModel: 'deepseek-chat',
        terminal: { enabled: true },
      }),
    ).rejects.toThrow(/protocol conversion|Terminal configuration/i)

    const updated = await manager.updateBinding('codex', {
      providerId: 'deepseek-chat-only',
      mainModel: 'deepseek-chat',
      convert: false,
    })
    expect(updated.bindings[0]?.convert).toBe(false)
    await expect(
      manager.prepareSessionLaunch({
        agentId: 'codex',
        providerId: 'deepseek-chat-only',
        model: 'deepseek-chat',
      }),
    ).rejects.toThrow(/Protocol conversion is disabled/i)

    // Releasing each lease independently removes only that lease.
    codexConverted.launch.bridgeLease!.release()
    expect(supervisor.activeLeaseCount()).toBe(1)
    claudeLoopback.launch.bridgeLease!.release()
    expect(supervisor.activeLeaseCount()).toBe(0)
  })

  it('updates live lease origin/baseUrl and notifies listeners when EADDRINUSE forces a new bridge port', async () => {
    const root = await makeTempDir('kettu-bridge-origin-')
    const { supervisor, helpers, requestedPorts } = createFakeBridge({
      onSpawn: (port, attempt, helper) => {
        if (attempt === 1) {
          queueMicrotask(() => helper.emit({ type: 'ready', host: '127.0.0.1', port: 48301 }))
        } else if (attempt === 2) {
          queueMicrotask(() => {
            helper.emit({ type: 'port_in_use', port, error: 'EADDRINUSE' })
            helper.exit(3, null)
          })
        } else {
          queueMicrotask(() => helper.emit({ type: 'ready', host: '127.0.0.1', port: 48302 }))
        }
      },
    })

    const chatOnly = makeProvider({
      id: 'deepseek-chat-only',
      name: 'DeepSeek Chat Only',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
    })
    const providers = [chatOnly]
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: { bindings: [{ providerId: 'deepseek-chat-only', mainModel: 'deepseek-chat' }] },
      'claude-code': {
        bindings: [{ providerId: 'deepseek-chat-only', mainModel: 'deepseek-chat' }],
      },
    }
    const backupKey = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' || id === 'claude-code' ? (id as HarnessId) : null),
        nameOf: (id) => id,
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex', 'claude-code'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => providers,
        getProvider: async (id) => providers.find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-real-secret',
        importProvider: async () => chatOnly,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => backupKey,
      }),
      bridge: supervisor,
    })

    const codexPrepared = await manager.prepareSessionLaunch({
      agentId: 'codex',
      providerId: 'deepseek-chat-only',
      model: 'deepseek-chat',
    })
    const claudePrepared = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'deepseek-chat-only',
      model: 'deepseek-chat',
    })

    const codexLease = codexPrepared.launch.bridgeLease!
    const claudeLease = claudePrepared.launch.bridgeLease!
    expect(codexLease.launchOrigin).toBe('http://127.0.0.1:48301')
    expect(codexLease.origin).toBe('http://127.0.0.1:48301')
    expect(codexLease.baseUrl).toBe('http://127.0.0.1:48301/v1')
    expect(claudeLease.launchOrigin).toBe('http://127.0.0.1:48301')
    expect(claudeLease.origin).toBe('http://127.0.0.1:48301')
    expect(claudeLease.baseUrl).toBe('http://127.0.0.1:48301')

    const codexEvents: { next: string; prev: string }[] = []
    const claudeEvents: { next: string; prev: string }[] = []
    codexLease.onOriginChange?.((next, prev) => codexEvents.push({ next, prev }))
    claudeLease.onOriginChange?.((next, prev) => claudeEvents.push({ next, prev }))

    // Crash bridge; port 48301 reports EADDRINUSE so supervisor falls back to 48302.
    helpers[0]!.exit(1, null)

    await vi.waitFor(() => expect(supervisor.currentOrigin()).toBe('http://127.0.0.1:48302'))
    expect(requestedPorts).toEqual([0, 48301, 0])
    expect(codexLease.origin).toBe('http://127.0.0.1:48302')
    expect(codexLease.baseUrl).toBe('http://127.0.0.1:48302/v1')
    expect(claudeLease.origin).toBe('http://127.0.0.1:48302')
    expect(claudeLease.baseUrl).toBe('http://127.0.0.1:48302')
    expect(codexEvents).toEqual([
      { prev: 'http://127.0.0.1:48301', next: 'http://127.0.0.1:48302' },
    ])
    expect(claudeEvents).toEqual([
      { prev: 'http://127.0.0.1:48301', next: 'http://127.0.0.1:48302' },
    ])

    codexLease.release()
    claudeLease.release()
    manager.dispose()
  })
})

describe('SessionManager protocol bridge lifecycle and conversion error handling', () => {
  async function createSessionHarness(options?: {
    agentId?: AgentId
    failBridgeStartup?: boolean
    failBridgeDownload?: string
    onBridgeSpawn?: (port: number, attempt: number, helper: FakeBridgeHelper) => void
    promptImpl?: (acpId: string, activeLaunch: SessionOptions | undefined) => Promise<PromptResult>
  }) {
    const agentId: AgentId = options?.agentId ?? 'claude-code'
    const dir = await makeTempDir('kettu-bridge-session-')
    const repoDir = path.join(dir, 'repo')
    await writeFile(path.join(dir, 'dummy'), '')

    const directProvider = makeProvider({
      id: 'anthropic-direct',
      name: 'Anthropic Direct',
      endpoints: { anthropic: 'https://api.anthropic.com' },
    })
    const chatProvider = makeProvider({
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      endpoints: { chat: 'https://api.deepseek.com/v1' },
    })
    const providers = [directProvider, chatProvider]
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      [agentId]: {
        bindings: [
          { providerId: 'anthropic-direct', mainModel: 'claude-sonnet-4-5' },
          { providerId: 'deepseek-chat', mainModel: 'deepseek-chat' },
        ],
      },
    }

    const { supervisor, helpers, requestedPorts } = createFakeBridge({
      port: 48209,
      failStartup: options?.failBridgeStartup,
      failDownload: options?.failBridgeDownload,
      onSpawn: options?.onBridgeSpawn,
    })
    const backupKey = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' || id === 'codex' ? (id as HarnessId) : null),
        nameOf: (id) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => [agentId],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: dir,
      port: {
        listProviders: async () => providers,
        getProvider: async (id) => providers.find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-upstream-secret',
        importProvider: async () => chatProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => backupKey,
      }),
      bridge: supervisor,
    })

    const launchHistory: SessionOptions[] = []
    const sessionAttachHistory: { kind: 'new' | 'resume'; opts: SessionOptions }[] = []
    let activeLaunch: SessionOptions | undefined
    const targets = new Map<string, SessionTarget>()
    const authRequired = vi.fn()
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'deepseek-chat',
      choices: [{ value: 'deepseek-chat', name: 'DeepSeek Chat' }],
    }

    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        activeLaunch = opts
        launchHistory.push(opts ?? {})
        sessionAttachHistory.push({ kind: 'new', opts: opts ?? {} })
        return { sessionId: `acp-${launchHistory.length}`, config: [modelOption] }
      },
      resumeSession: async (acpId, _cwd, opts) => {
        activeLaunch = opts
        launchHistory.push(opts ?? {})
        sessionAttachHistory.push({ kind: 'resume', opts: opts ?? {} })
        return { sessionId: acpId, config: [modelOption] }
      },
      readContext: async (_acpId, _cwd, opts) => {
        launchHistory.push(opts ?? {})
        return {
          model: 'deepseek-chat',
          used: 100,
          size: 128_000,
          categories: [],
          lists: [],
          observedAt: 1,
        }
      },
      sideQuestion: async (_acpId, ask) => {
        launchHistory.push(ask.options ?? {})
        return { text: 'side answer', synthetic: false }
      },
      prompt: async (acpId) => {
        if (options?.promptImpl) return options.promptImpl(acpId, activeLaunch)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
      register: (acpId, target) => targets.set(acpId, target),
      unregister: (acpId) => targets.delete(acpId),
      reopen: () => {},
      closeSession: vi.fn(async () => {}),
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        hasContext: () => true,
        name: () => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: string, config: unknown[]) => config,
        status: () => ({
          capabilities: { prompt: { image: false } },
          signIn: 'signed-in',
          account: null,
          limits: [],
        }),
        whileOpening: (_id: string, start: Promise<unknown>) => start,
        runtime: () => ({
          init: { capabilities: { resumeSession: true, closeSession: true } },
          connection,
        }),
        ensureReady: async () => ({
          init: { capabilities: { resumeSession: true, closeSession: true } },
          connection,
        }),
        authRequired,
        signedIn: vi.fn(),
      } as unknown as AgentManager,
      agentProviders,
      protocolBridge: supervisor,
      options: optionsStore,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)

    return {
      sessions,
      repoDir,
      supervisor,
      helpers,
      requestedPorts,
      launchHistory,
      sessionAttachHistory,
      authRequired,
      closeSession: connection.closeSession as ReturnType<typeof vi.fn>,
    }
  }

  it('keeps live session lease intact across readContext and sideAsk, and releases it on cross-protocol switch or shutdown', async () => {
    const h = await createSessionHarness({ agentId: 'codex' })

    const prepared = await h.sessions.prepare(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
      },
      'win-1',
    )
    const sessionId = prepared.id
    expect(h.supervisor.activeLeaseCount()).toBe(1)
    const liveToken = h.launchHistory[0]!.providerLaunch!.bridgeLease!.token

    // context() and sideAsk() each issue & release their own ephemeral lease.
    await h.sessions.context(sessionId, true)
    expect(h.supervisor.activeLeaseCount()).toBe(1)
    const contextToken = h.launchHistory[1]!.providerLaunch!.bridgeLease!.token
    expect(contextToken).not.toBe(liveToken)
    expect(
      h.helpers[0]!.written.some((m) => m.type === 'lease_delete' && m.token === contextToken),
    ).toBe(true)
    expect(
      h.helpers[0]!.written.some((m) => m.type === 'lease_delete' && m.token === liveToken),
    ).toBe(false)

    await h.sessions.sideAsk(sessionId, 'quick check', null, null)
    await vi.waitFor(() => expect(h.launchHistory.length).toBeGreaterThanOrEqual(3))
    await vi.waitFor(() => expect(h.supervisor.activeLeaseCount()).toBe(1))
    const sideToken = h.launchHistory[2]!.providerLaunch!.bridgeLease!.token
    expect(sideToken).not.toBe(liveToken)
    expect(
      h.helpers[0]!.written.some((m) => m.type === 'lease_delete' && m.token === sideToken),
    ).toBe(true)
    expect(
      h.helpers[0]!.written.some((m) => m.type === 'lease_delete' && m.token === liveToken),
    ).toBe(false)

    // Mid-session switch from converted Chat to direct Responses/Anthropic releases the bridge lease.
    await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'anthropic-direct',
        protocol: 'anthropic',
        model: 'claude-sonnet-4-5',
      },
      false,
    )
    expect(h.supervisor.activeLeaseCount()).toBe(0)
    expect(
      h.helpers[0]!.written.some((m) => m.type === 'lease_delete' && m.token === liveToken),
    ).toBe(true)
  })

  it('ends the turn with a provider error title when the upstream rejects a converted request', async () => {
    let bridgeHelperRef: FakeBridgeHelper | null = null
    const h = await createSessionHarness({
      agentId: 'codex',
      promptImpl: async (_acpId, launch) => {
        const token = launch?.providerLaunch?.bridgeLease?.token
        expect(token).toBeTruthy()
        bridgeHelperRef?.emit({
          type: 'conversion_error',
          token,
          status: 422,
          stage: 'upstream',
          detail: 'Unsupported tool schema for chat completions',
        })
        throw new AgentRequestError('agent_error', 'HTTP 422 from local bridge')
      },
    })

    const prepared = await h.sessions.prepare(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
      },
      'win-1',
    )
    bridgeHelperRef = h.helpers[0]!
    const sessionId = prepared.id

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'run converted turn' }], 'win-1')

    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      const notice = snap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
      )
      expect(notice).toMatchObject({
        cause: 'protocol_conversion_failed',
        title: 'Provider returned an error',
      })
      expect(notice!.description).toContain('422')
      expect(notice!.description).toContain('Unsupported tool schema')
    })

    expect(h.authRequired).not.toHaveBeenCalled()
  })

  it('ends the turn with a protocol conversion title when request/response translation fails', async () => {
    let bridgeHelperRef: FakeBridgeHelper | null = null
    const h = await createSessionHarness({
      agentId: 'codex',
      promptImpl: async (_acpId, launch) => {
        const token = launch?.providerLaunch?.bridgeLease?.token
        expect(token).toBeTruthy()
        bridgeHelperRef?.emit({
          type: 'conversion_error',
          token,
          status: 502,
          stage: 'request',
          detail: 'Could not convert openai-response request to openai',
        })
        throw new AgentRequestError('agent_error', 'HTTP 502 from local bridge')
      },
    })

    const prepared = await h.sessions.prepare(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
      },
      'win-1',
    )
    bridgeHelperRef = h.helpers[0]!
    const sessionId = prepared.id

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'run converted turn' }], 'win-1')

    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      const notice = snap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
      )
      expect(notice).toMatchObject({
        cause: 'protocol_conversion_failed',
        title: 'Protocol conversion failed',
      })
      expect(notice!.description).toContain('502')
      expect(notice!.description).toContain('Could not convert')
    })

    expect(h.authRequired).not.toHaveBeenCalled()
  })

  it('reports protocol_conversion_failed when the bridge binary fails to start without affecting direct sessions', async () => {
    const h = await createSessionHarness({
      agentId: 'claude-code',
      failBridgeStartup: true,
    })

    // Converted session startup fails cleanly when the bridge helper is unavailable.
    await expect(
      h.sessions.prepare(
        {
          agentId: 'claude-code',
          projectPath: h.repoDir,
          provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
        },
        'win-1',
      ),
    ).rejects.toThrow(/Protocol conversion helper binary/i)

    // Direct session continues to work unaffected.
    const direct = await h.sessions.prepare(
      {
        agentId: 'claude-code',
        projectPath: h.repoDir,
        provider: { providerId: 'anthropic-direct', model: 'claude-sonnet-4-5' },
        replace: true,
      },
      'win-1',
    )
    expect(direct.provider?.providerId).toBe('anthropic-direct')

    // Switching an existing session to a converted provider and sending a turn while the bridge
    // fails to start records a protocol_conversion_failed notice on the thread.
    await h.sessions.setProvider(
      direct.id,
      { providerId: 'deepseek-chat', protocol: 'chat', model: 'deepseek-chat' },
      false,
    )
    await h.sessions.queue(direct.id, [{ type: 'text', text: 'start converted' }], 'win-1')
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(direct.id)
      const notice = snap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
      )
      expect(notice).toMatchObject({
        cause: 'protocol_conversion_failed',
        title: 'Protocol conversion failed',
      })
    })
    expect(h.authRequired).not.toHaveBeenCalled()
  })

  it("shows the download failure on the thread when the converter can't be installed", async () => {
    const reason =
      "Kettu couldn't reach the download server. Check your network or proxy, then retry."
    const h = await createSessionHarness({ agentId: 'claude-code', failBridgeDownload: reason })

    const direct = await h.sessions.prepare(
      {
        agentId: 'claude-code',
        projectPath: h.repoDir,
        provider: { providerId: 'anthropic-direct', model: 'claude-sonnet-4-5' },
      },
      'win-1',
    )
    expect(direct.provider?.providerId).toBe('anthropic-direct')

    await h.sessions.setProvider(
      direct.id,
      { providerId: 'deepseek-chat', protocol: 'chat', model: 'deepseek-chat' },
      false,
    )
    await h.sessions.queue(direct.id, [{ type: 'text', text: 'start converted' }], 'win-1')
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(direct.id)
      const notice = snap.entries.find(
        (entry): entry is Extract<ThreadEntry, { kind: 'notice' }> => entry.kind === 'notice',
      )
      expect(notice).toMatchObject({
        severity: 'error',
        cause: 'protocol_conversion_failed',
        title: "Couldn't download the protocol converter",
        description: reason,
      })
    })
    expect(h.authRequired).not.toHaveBeenCalled()
  })

  it('refreshes an active session onto the new bridge origin after an unavoidable EADDRINUSE fallback', async () => {
    const promptBaseUrls: string[] = []
    const h = await createSessionHarness({
      agentId: 'codex',
      onBridgeSpawn: (port, attempt, helper) => {
        if (attempt === 1) {
          queueMicrotask(() => helper.emit({ type: 'ready', host: '127.0.0.1', port: 48401 }))
        } else if (attempt === 2) {
          queueMicrotask(() => {
            helper.emit({ type: 'port_in_use', port, error: 'EADDRINUSE' })
            helper.exit(3, null)
          })
        } else {
          queueMicrotask(() => helper.emit({ type: 'ready', host: '127.0.0.1', port: 48402 }))
        }
      },
      promptImpl: async (_acpId, activeLaunch) => {
        const providers = activeLaunch?.providerLaunch?.codexThreadConfig?.config
          .model_providers as Record<string, { base_url?: string }> | undefined
        const baseUrl = providers?.['kettu_deepseek-chat']?.base_url ?? ''
        promptBaseUrls.push(baseUrl)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const prepared = await h.sessions.prepare(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
      },
      'win-1',
    )
    expect(h.launchHistory).toHaveLength(1)
    expect(h.launchHistory[0]!.providerLaunch?.bridgeLease?.origin).toBe('http://127.0.0.1:48401')

    // Crash bridge and force port 48401 to fail with EADDRINUSE so fallback binds 48402.
    h.helpers[0]!.exit(1, null)

    await vi.waitFor(() => expect(h.supervisor.currentOrigin()).toBe('http://127.0.0.1:48402'))
    await vi.waitFor(() => expect(h.closeSession).toHaveBeenCalledTimes(1))
    expect(h.requestedPorts).toEqual([0, 48401, 0])

    // Next turn automatically re-attaches with the new bridge origin instead of sticking to 48401.
    await h.sessions.queue(prepared.id, [{ type: 'text', text: 'hello after fallback' }], 'win-1')
    await vi.waitFor(() => expect(promptBaseUrls).toEqual(['http://127.0.0.1:48402/v1']))
    expect(h.sessionAttachHistory.map((item) => item.kind)).toEqual(['new', 'resume'])
    expect(h.sessionAttachHistory[1]!.opts.providerLaunch?.bridgeLease?.origin).toBe(
      'http://127.0.0.1:48402',
    )
  })

  it('keeps an active session connected without detach when transient restart failure recovers on the same port', async () => {
    const promptBaseUrls: string[] = []
    const h = await createSessionHarness({
      agentId: 'codex',
      onBridgeSpawn: (port, attempt, helper) => {
        if (attempt === 1) {
          queueMicrotask(() => helper.emit({ type: 'ready', host: '127.0.0.1', port: 48501 }))
        } else if (attempt === 2) {
          // Transient crash before ready (no EADDRINUSE / EACCES).
          queueMicrotask(() => helper.exit(1, null))
        } else {
          queueMicrotask(() =>
            helper.emit({ type: 'ready', host: '127.0.0.1', port: port || 48501 }),
          )
        }
      },
      promptImpl: async (_acpId, activeLaunch) => {
        const providers = activeLaunch?.providerLaunch?.codexThreadConfig?.config
          .model_providers as Record<string, { base_url?: string }> | undefined
        const baseUrl = providers?.['kettu_deepseek-chat']?.base_url ?? ''
        promptBaseUrls.push(baseUrl)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const prepared = await h.sessions.prepare(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: 'deepseek-chat', model: 'deepseek-chat' },
      },
      'win-1',
    )
    h.helpers[0]!.exit(1, null)

    await vi.waitFor(() => expect(h.helpers).toHaveLength(3))
    await vi.waitFor(() => expect(h.supervisor.isRunning()).toBe(true))
    expect(h.requestedPorts).toEqual([0, 48501, 48501])
    expect(h.supervisor.currentOrigin()).toBe('http://127.0.0.1:48501')
    expect(h.closeSession).not.toHaveBeenCalled()

    await h.sessions.queue(prepared.id, [{ type: 'text', text: 'hello same port' }], 'win-1')
    await vi.waitFor(() => expect(promptBaseUrls).toEqual(['http://127.0.0.1:48501/v1']))
    expect(h.sessionAttachHistory.map((item) => item.kind)).toEqual(['new'])
  })
})
