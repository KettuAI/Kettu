// 防复发回归测试：验证纯静态模型服务商的 4 条核心会话与账号隔离硬不变量：
// 1) 未选用模型服务商时默认零侵入透传（绝不触发 officialProviderIsolation）；
// 2) 仅用户显式传入 provider: null 切回官方时才触发 officialProviderIsolation；
// 3) 第三方服务商会话不上报全局账号（不覆盖订阅与套餐限额），且 401/鉴权错误不锁死智能体全局登录态；
// 4) 第三方服务商会话启动时不被历史记忆的官方模型覆写。

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount } from '@shared/agent-host'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../catalog'
import { claudeSdkDriver } from '../claude/driver'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import { AgentRequestError, type AgentConnection, type SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { HostedContext } from '../driver'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { FakeChild, FakeClaudeSdk } from '../testing/fake-claude-sdk'
import { AgentProviderManager } from './manager'

const tempDirs: string[] = []
const managers: SessionManager[] = []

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
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    icon: 'deepseek',
    kind: 'preset',
    presetId: 'deepseek',
    followPresetUpdates: true,
    endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '1234' },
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
        source: 'preset',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('ClaudeConnection 单会话服务商隔离（不变量 #1 / #4）', () => {
  it('带 providerLaunch 时注入 claudeFlagEnv 且跳过 reportAccount，不覆盖全局官方订阅', async () => {
    const dir = await makeTempDir('kettu-claude-provider-')
    const entry = path.join(dir, 'sdk.mjs')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const sdk = new FakeClaudeSdk()
    const accounts: AgentAccount[] = []
    const context: HostedContext = {
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: (account) => accounts.push(account),
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: {
        PATH: '/usr/bin',
        HOME: dir,
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        ANTHROPIC_AUTH_TOKEN: 'user-magpie-token',
      },
      claudeSettingsDir: path.join(dir, 'claude-settings'),
      spawn: () => new FakeChild() as never,
    }
    const connection = claudeSdkDriver(async () => sdk).connect(context)
    await connection.initialize('1.0.0')

    // 1) 带 providerLaunch 启动：应跳过 reportAccount，注入服务商环境变量，并屏蔽原生 apiKeyHelper / 顶层 model。
    await connection.newSession(dir, {
      providerLaunch: {
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-secret',
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_CUSTOM_HEADERS: '',
          ANTHROPIC_MODEL: 'deepseek-chat',
        },
        claudeFlagEnv: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-secret',
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_CUSTOM_HEADERS: '',
          ANTHROPIC_MODEL: 'deepseek-chat',
        },
      },
    })
    expect(accounts).toHaveLength(0)
    expect(sdk.queries[0].options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-secret',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_CUSTOM_HEADERS: '',
      ANTHROPIC_MODEL: 'deepseek-chat',
    })
    expect(sdk.queries[0].flagSettings).toMatchObject({
      apiKeyHelper: '',
      model: 'deepseek-chat',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-secret',
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_CUSTOM_HEADERS: '',
        ANTHROPIC_MODEL: 'deepseek-chat',
      },
    })

    // 2) 未带 providerLaunch 且未设 officialProviderIsolation：零侵入保留用户原 Magpie 环境并正常上报账号。
    await connection.newSession(dir, {})
    expect(accounts.length).toBeGreaterThan(0)
    expect(sdk.queries[1].options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: 'user-magpie-token',
    })
  })

  it('用户 settings.json 配置 apiKeyHelper + 非官方 ANTHROPIC_BASE_URL 时，即使带 officialProviderIsolation 也不清空 BASE_URL/模型变量', async () => {
    const dir = await makeTempDir('kettu-claude-apikeyhelper-')
    const entry = path.join(dir, 'sdk.mjs')
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const claudeDir = path.join(dir, '.claude')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        apiKeyHelper: '/usr/local/bin/third-party-key',
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.third-party.example/anthropic',
          ANTHROPIC_MODEL: 'custom-sonnet',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom-haiku',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'custom-sonnet',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'custom-opus',
          CLAUDE_CODE_SUBAGENT_MODEL: 'custom-subagent',
        },
      }),
    )
    const sdk = new FakeClaudeSdk()
    const context: HostedContext = {
      def: CLAUDE_CODE,
      hooks: {
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      },
      spec: {
        command: entry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: entry, args: [], env: {} },
      },
      env: {
        PATH: '/usr/bin',
        HOME: dir,
        CLAUDE_CONFIG_DIR: claudeDir,
      },
      claudeSettingsDir: path.join(dir, 'claude-settings'),
      spawn: () => new FakeChild() as never,
    }
    const connection = claudeSdkDriver(async () => sdk).connect(context)
    await connection.initialize('1.0.0')

    await connection.newSession(dir, { officialProviderIsolation: true })
    expect(sdk.queries[0].options.env?.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(sdk.queries[0].options.env?.ANTHROPIC_MODEL).toBeUndefined()
    expect(sdk.queries[0].options.extraArgs?.settings).toBeUndefined()
  })

  it('clears a leaked CLAUDE_CODE_AUTO_COMPACT_WINDOW from a foreign settings.json gateway without clobbering clean or explicit user config (#11240)', async () => {
    const providerEnv = {
      ANTHROPIC_BASE_URL: 'https://api.example.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-provider-token',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_CUSTOM_HEADERS: '',
      ANTHROPIC_MODEL: 'custom-1m',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
    }
    const openWithSettings = async (settingsJson: Record<string, unknown>) => {
      const dir = await makeTempDir('kettu-claude-compact-leak-')
      const entry = path.join(dir, 'sdk.mjs')
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
      const claudeDir = path.join(dir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      await writeFile(path.join(claudeDir, 'settings.json'), JSON.stringify(settingsJson))
      const sdk = new FakeClaudeSdk()
      sdk.settings = settingsJson
      const context: HostedContext = {
        def: CLAUDE_CODE,
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
        spec: {
          command: entry,
          args: [],
          env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
          shell: false,
          display: { command: entry, args: [], env: {} },
        },
        env: { PATH: '/usr/bin', HOME: dir, CLAUDE_CONFIG_DIR: claudeDir },
        claudeSettingsDir: path.join(dir, 'claude-settings'),
        spawn: () => new FakeChild() as never,
      }
      const connection = claudeSdkDriver(async () => sdk).connect(context)
      await connection.initialize('1.0.0')
      await connection.newSession(dir, {
        providerLaunch: { env: providerEnv, claudeFlagEnv: providerEnv },
      })
      return sdk.queries[0]
    }

    // 1) Foreign gateway settings.json with stale CLAUDE_CODE_AUTO_COMPACT_WINDOW -> cleared to ''.
    const fromForeign = await openWithSettings({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '128000',
      },
    })
    expect(fromForeign.options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('')
    expect(
      (fromForeign.flagSettings?.env as Record<string, unknown>)?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    ).toBe('')

    // 2) Clean settings.json (no foreign gateway) -> CLAUDE_CODE_AUTO_COMPACT_WINDOW stays unset.
    const fromClean = await openWithSettings({ autoCompactWindow: 800_000 })
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in (fromClean.options.env ?? {})).toBe(false)
    expect(
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW' in
        ((fromClean.flagSettings?.env as Record<string, unknown>) ?? {}),
    ).toBe(false)

    // 3) User's own settings.json without foreign gateway explicitly sets CLAUDE_CODE_AUTO_COMPACT_WINDOW -> not cleared.
    const fromUserExplicit = await openWithSettings({
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' },
    })
    expect(
      'CLAUDE_CODE_AUTO_COMPACT_WINDOW' in
        ((fromUserExplicit.flagSettings?.env as Record<string, unknown>) ?? {}),
    ).toBe(false)

    // 4) When providerLaunch itself sets CLAUDE_CODE_AUTO_COMPACT_WINDOW (e.g. claude-* < 1M),
    // clearing a foreign gateway must not wipe out the provider's cap.
    const cappedDir = await makeTempDir('kettu-claude-compact-cap-')
    const cappedEntry = path.join(cappedDir, 'sdk.mjs')
    await writeFile(path.join(cappedDir, 'package.json'), JSON.stringify({ version: '0.3.314' }))
    const cappedClaudeDir = path.join(cappedDir, '.claude')
    await mkdir(cappedClaudeDir, { recursive: true })
    const cappedSdk = new FakeClaudeSdk()
    cappedSdk.settings = {
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '128000',
      },
    }
    const cappedConnection = claudeSdkDriver(async () => cappedSdk).connect({
      def: CLAUDE_CODE,
      hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      spec: {
        command: cappedEntry,
        args: [],
        env: { CLAUDE_CODE_EXECUTABLE: '/opt/claude/bin/claude' },
        shell: false,
        display: { command: cappedEntry, args: [], env: {} },
      },
      env: { PATH: '/usr/bin', HOME: cappedDir, CLAUDE_CONFIG_DIR: cappedClaudeDir },
      claudeSettingsDir: path.join(cappedDir, 'claude-settings'),
      spawn: () => new FakeChild() as never,
    })
    await cappedConnection.initialize('1.0.0')
    const cappedEnv = {
      ...providerEnv,
      ANTHROPIC_MODEL: 'claude-opus-4-8',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
    }
    await cappedConnection.newSession(cappedDir, {
      providerLaunch: { env: cappedEnv, claudeFlagEnv: cappedEnv },
    })
    expect(cappedSdk.queries[0].options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000')
    expect(
      (cappedSdk.queries[0].flagSettings?.env as Record<string, unknown>)
        ?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    ).toBe('200000')
  })
})

describe('SessionManager 纯静态服务商硬不变量（#1 / #2 / #4 / #5）', () => {
  async function createHarness(params?: {
    agentId?: 'claude-code' | 'deepseek' | 'hermes'
    agentProvidersConfig?: Partial<Record<AgentId, AgentProvidersConfig>>
    newSessionError?: Error
    rememberedModel?: string
    providerOverrides?: Partial<ModelProvider>
    claudeSettings?: Record<string, unknown>
    account?: AgentAccount | null
    seedSessions?: (repoDir: string) => SessionRecord[]
    newSessionConfig?: ConfigOption[]
    seedNativeOptions?: ConfigOption[]
  }) {
    const agentId = params?.agentId ?? 'claude-code'
    const dir = await makeTempDir('kettu-session-iso-')
    const repoDir = path.join(dir, 'repo')
    await writeFile(path.join(dir, 'dummy'), '')
    if (params?.claudeSettings) {
      const claudeDir = path.join(dir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      await writeFile(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify(params.claudeSettings, null, 2),
      )
    }
    const store = sessionsFile(dir, () => {})
    if (params?.seedSessions) {
      store.save({ version: 1, sessions: params.seedSessions(repoDir) })
      await store.flush()
    }
    const provider = makeProvider(params?.providerOverrides)
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      ...(params?.agentProvidersConfig ?? {}),
    }
    const key = randomBytes(32)
    const providerLibraryListeners = new Set<() => void>()
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === agentId ? agentId : null),
        nameOf: () =>
          agentId === 'deepseek'
            ? 'DeepSeek Harness'
            : agentId === 'hermes'
              ? 'Hermes Agent'
              : 'Claude Code',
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
        listProviders: async () => [provider],
        getProvider: async (id) => (id === provider.id ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-ds-test-key',
        importProvider: async () => provider,
        onProvidersChanged: (listener) => {
          providerLibraryListeners.add(listener)
          return () => providerLibraryListeners.delete(listener)
        },
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const receivedOptions: SessionOptions[] = []
    const resumedOptions: SessionOptions[] = []
    const closedSessions: string[] = []
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    const authRequired = vi.fn()
    const signedIn = vi.fn()
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'deepseek-chat',
      choices: [
        { value: 'deepseek-chat', name: 'DeepSeek Chat' },
        { value: 'claude-opus-4-1', name: 'Claude Opus 4.1' },
      ],
    }

    const sessionConfig = params?.newSessionConfig ?? [modelOption]
    const fakeConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        receivedOptions.push(opts ?? {})
        if (params?.newSessionError) throw params.newSessionError
        return { sessionId: `acp-${receivedOptions.length}`, config: sessionConfig }
      },
      resumeSession: async (sessionId, _cwd, opts) => {
        resumedOptions.push(opts ?? {})
        return { sessionId, config: sessionConfig }
      },
      loadSession: async (_sessionId, _cwd, opts) => {
        resumedOptions.push(opts ?? {})
        return { config: sessionConfig, commands: [] }
      },
      setConfigOption: async (_sid, optionId, value) => {
        setConfigCalls.push({ optionId, value })
        return [{ ...modelOption, value: String(value) }]
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      closeSession: async (sid) => {
        closedSessions.push(sid)
      },
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    if (params?.seedNativeOptions) {
      optionsStore.started(agentId, params.seedNativeOptions, repoDir)
    }
    if (params?.rememberedModel) {
      optionsStore.started(agentId, [modelOption], repoDir)
      optionsStore.chose(agentId, modelOption, params.rememberedModel, [modelOption])
    }

    const fakeRuntime = {
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: fakeConnection,
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        name: () =>
          agentId === 'deepseek'
            ? 'DeepSeek Harness'
            : agentId === 'hermes'
              ? 'Hermes Agent'
              : 'Claude Code',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          capabilities: fakeRuntime.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: params?.account ?? null,
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => fakeRuntime,
        ensureReady: async () => fakeRuntime,
        authRequired,
        signedIn,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      agentProviders,
      options: optionsStore,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
      file: store,
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {} }) as never,
    })
    if (params?.seedSessions) {
      await sessions.load()
    }
    managers.push(sessions)
    return {
      sessions,
      agentProviders,
      optionsStore,
      store,
      dir,
      repoDir,
      receivedOptions,
      resumedOptions,
      closedSessions,
      setConfigCalls,
      authRequired,
      signedIn,
      emitProviderLibraryChanged: () => {
        for (const listener of providerLibraryListeners) listener()
      },
    }
  }

  it('未指定 provider 且未配置服务商时保持零侵入透传；仅显式 provider: null 才启用官方隔离', async () => {
    const { sessions, repoDir, receivedOptions } = await createHarness()

    // 默认未选服务商（provider 省略）
    await sessions.prepare({ agentId: 'claude-code', projectPath: repoDir }, 'win-1')
    expect(receivedOptions[0].providerLaunch).toBeUndefined()
    expect(receivedOptions[0].officialProviderIsolation).toBeUndefined()

    // 显式切回官方（provider: null）
    await sessions.prepare(
      { agentId: 'claude-code', projectPath: repoDir, provider: null, replace: true },
      'win-1',
    )
    expect(receivedOptions[1].providerLaunch).toBeUndefined()
    expect(receivedOptions[1].officialProviderIsolation).toBe(true)
  })

  it('第三方服务商会话遇到 auth_required 绝不锁死智能体全局登录态', async () => {
    const { sessions, repoDir, authRequired } = await createHarness({
      newSessionError: new AgentRequestError('auth_required', 'Invalid API key 401'),
    })

    await expect(
      sessions.prepare(
        {
          agentId: 'claude-code',
          projectPath: repoDir,
          provider: { providerId: 'deepseek', model: 'deepseek-chat' },
        },
        'win-1',
      ),
    ).rejects.toThrow(/Invalid API key 401/)

    expect(authRequired).not.toHaveBeenCalled()
  })

  it('第三方服务商会话启动时跳过历史记忆的官方模型，绝不覆写服务商模型', async () => {
    const { sessions, repoDir, receivedOptions, setConfigCalls, signedIn } = await createHarness({
      rememberedModel: 'claude-opus-4-1',
    })

    await sessions.prepare(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-1',
    )

    expect(receivedOptions[0].providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe('deepseek-chat')
    expect(
      setConfigCalls.some((c) => c.optionId === 'model' && c.value === 'claude-opus-4-1'),
    ).toBe(false)
    // 使用第三方服务商不篡改全局官方 signedIn 状态。
    expect(signedIn).not.toHaveBeenCalled()
  })

  it('DeepSeek 静态服务商会话装配 dshProvider、跳过官方记忆模型覆写，且 401 绝不锁死全局登录态', async () => {
    const { sessions, repoDir, receivedOptions, setConfigCalls, signedIn } = await createHarness({
      agentId: 'deepseek',
      rememberedModel: 'claude-opus-4-1',
      providerOverrides: {
        endpoints: {
          anthropic: 'https://api.deepseek.com/anthropic',
          chat: 'https://api.deepseek.com/v1',
        },
      },
    })

    // 1) 未指定 provider 时零侵入透传（不注入 providerLaunch）
    await sessions.prepare({ agentId: 'deepseek', projectPath: repoDir }, 'win-1')
    expect(receivedOptions[0].providerLaunch).toBeUndefined()

    // 2) 显式选用静态服务商时装配 dshProvider 且跳过官方记忆模型覆写、不触发 signedIn
    setConfigCalls.length = 0
    signedIn.mockClear()
    await sessions.prepare(
      {
        agentId: 'deepseek',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
        replace: true,
      },
      'win-1',
    )
    expect(receivedOptions[1].providerLaunch?.dshProvider).toMatchObject({
      providerKey: 'kettu_deepseek',
      api: 'openai-completions',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-ds-test-key',
    })
    expect(
      setConfigCalls.some((c) => c.optionId === 'model' && c.value === 'claude-opus-4-1'),
    ).toBe(false)
    expect(signedIn).not.toHaveBeenCalled()

    // 3) DeepSeek 第三方服务商会话遇 auth_required 绝不调用 agents.authRequired 锁死全局登录态
    const failing = await createHarness({
      agentId: 'deepseek',
      newSessionError: new AgentRequestError('auth_required', '401 invalid custom key'),
      providerOverrides: {
        endpoints: { chat: 'https://api.deepseek.com/v1' },
      },
    })
    await expect(
      failing.sessions.prepare(
        {
          agentId: 'deepseek',
          projectPath: failing.repoDir,
          provider: { providerId: 'deepseek', model: 'deepseek-chat' },
        },
        'win-1',
      ),
    ).rejects.toThrow(/401 invalid custom key/)
    expect(failing.authRequired).not.toHaveBeenCalled()
  })

  it('switches models under the same custom provider without reusing a stale prepared thread', async () => {
    const { sessions, repoDir, receivedOptions } = await createHarness({
      providerOverrides: {
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            contextWindow: 128_000,
            price: null,
            enabled: true,
            source: 'preset',
          },
          {
            id: 'deepseek-reasoner',
            name: 'DeepSeek Reasoner',
            contextWindow: 128_000,
            price: null,
            enabled: true,
            source: 'preset',
          },
        ],
      },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'deepseek',
            model: 'deepseek-chat',
          },
        },
      },
    })

    // 1) Initial prepare warms up the default model (deepseek-chat).
    const firstPrepared = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repoDir },
      'win-1',
    )
    expect(firstPrepared.provider?.model).toBe('deepseek-chat')
    expect(receivedOptions).toHaveLength(1)
    expect(receivedOptions[0].providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe('deepseek-chat')

    // 2) Creating a session with a different model under the same provider (even passing the
    // stale preparedId) must NOT adopt the old prepared thread.
    const createdExplicit = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        preparedId: firstPrepared.id,
        provider: { providerId: 'deepseek', model: 'deepseek-reasoner' },
      },
      'win-1',
    )
    expect(createdExplicit.id).not.toBe(firstPrepared.id)
    expect(createdExplicit.provider).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
    })
    expect(receivedOptions).toHaveLength(2)
    expect(receivedOptions[1].providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe(
      'deepseek-reasoner',
    )

    // 3) Calling prepare again with another model under the same provider must not hit the old
    // preparedKey cache; it opens a fresh prepared thread for the new model.
    const secondPrepared = await sessions.prepare(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-reasoner' },
      },
      'win-1',
    )
    expect(secondPrepared.id).not.toBe(firstPrepared.id)
    expect(secondPrepared.provider?.model).toBe('deepseek-reasoner')
    expect(receivedOptions).toHaveLength(3)
    expect(receivedOptions[2].providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe(
      'deepseek-reasoner',
    )

    // 4) Creating without an explicit preparedId while switching back to deepseek-chat must not
    // implicitly adopt the deepseek-reasoner prepared slot.
    const createdImplicit = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-1',
    )
    expect(createdImplicit.id).not.toBe(secondPrepared.id)
    expect(createdImplicit.provider).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(receivedOptions).toHaveLength(4)
    expect(receivedOptions[3].providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe('deepseek-chat')
  })

  it('Claude Code 原生配置 apiKeyHelper + 非官方 ANTHROPIC_BASE_URL 时，绑定服务商后选 provider: null 保持零侵入透传', async () => {
    const { sessions, store, repoDir, receivedOptions } = await createHarness({
      claudeSettings: {
        apiKeyHelper: '/usr/local/bin/corp-key-helper',
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.corp.example/anthropic',
          ANTHROPIC_MODEL: 'corp-sonnet',
        },
      },
      account: { kind: 'api_key', label: 'API key', email: null },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
        },
      },
    })

    // 1) 显式选择默认/官方槽位（provider: null）：绝不触发 officialProviderIsolation，且不持久化 explicitOfficial
    const created = await sessions.create(
      { agentId: 'claude-code', projectPath: repoDir, provider: null },
      'win-1',
    )
    expect(receivedOptions[0].providerLaunch).toBeUndefined()
    expect(receivedOptions[0].officialProviderIsolation).toBeUndefined()

    // 2) 从已绑定的服务商会话切回默认/官方槽位（setProvider(null)）：同样不写入 explicitOfficial
    const customSession = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-1',
    )
    await sessions.setProvider(customSession.id, null)
    await sessions.flush()
    const saved = await store.load()
    expect(saved.sessions.find((s) => s.id === created.id)?.explicitOfficial).toBeUndefined()
    expect(saved.sessions.find((s) => s.id === customSession.id)?.explicitOfficial).toBeUndefined()
  })

  it('原生存在外部自定义端点且未开启 Kettu 终端直写时，即使绑定了 Kettu 服务商也保持默认槽位零侵入透传', async () => {
    const legacyId = 'legacy-explicit-official-with-binding'
    const { sessions, repoDir, store, receivedOptions, resumedOptions } = await createHarness({
      claudeSettings: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-token',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Magpie: 1',
        },
      },
      agentProvidersConfig: {
        'claude-code': {
          // Bound for per-session use only (terminal.enabled is off).
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
        },
      },
      seedSessions: (dir) => [
        {
          id: legacyId,
          agentId: 'claude-code',
          acpSessionId: 'acp-legacy-1',
          projectPath: dir,
          title: 'Legacy explicit official session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          explicitOfficial: true,
        },
      ],
    })

    // 1) Explicit provider: null must NOT strip external ANTHROPIC_* env vars.
    const nativeSession = await sessions.create(
      { agentId: 'claude-code', projectPath: repoDir, provider: null },
      'win-1',
    )
    expect(receivedOptions[0].providerLaunch).toBeUndefined()
    expect(receivedOptions[0].officialProviderIsolation).toBeUndefined()

    // 2) Switching back from a Kettu provider session to provider: null stays passthrough too.
    const kettuSession = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-1',
    )
    expect(receivedOptions[1].providerLaunch?.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_CUSTOM_HEADERS: '',
    })
    await sessions.setProvider(kettuSession.id, null)

    // 3) Resuming a legacy explicitOfficial: true session heals and drops isolation.
    await sessions.prompt(legacyId, [{ type: 'text', text: 'resume passthrough' }])
    expect(resumedOptions).toHaveLength(1)
    expect(resumedOptions[0].officialProviderIsolation).toBeUndefined()

    await sessions.flush()
    const saved = await store.load()
    expect(saved.sessions.find((s) => s.id === nativeSession.id)?.explicitOfficial).toBeUndefined()
    expect(saved.sessions.find((s) => s.id === kettuSession.id)?.explicitOfficial).toBeUndefined()
    expect(saved.sessions.find((s) => s.id === legacyId)?.explicitOfficial).toBeUndefined()
  })

  it('开启 Kettu 终端直写后断开最后一个模型服务商时自动清理过期 explicitOfficial 并回收隔离连接', async () => {
    const staleId = 'stale-explicit-official-session'
    const { sessions, agentProviders, store, resumedOptions, closedSessions } = await createHarness(
      {
        claudeSettings: {
          env: {
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'kettu-terminal-token',
          },
        },
        agentProvidersConfig: {
          'claude-code': {
            bindings: [
              {
                providerId: 'deepseek',
                mainModel: 'deepseek-chat',
                terminal: { enabled: true },
              },
            ],
          },
        },
        seedSessions: (repoDir) => [
          {
            id: staleId,
            agentId: 'claude-code',
            acpSessionId: 'acp-stale-1',
            projectPath: repoDir,
            title: 'Stale official session',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            explicitOfficial: true,
          },
        ],
      },
    )

    // 断开前：因为开启了 Kettu 终端直写且无 apiKeyHelper，恢复会话会带 officialProviderIsolation: true
    await sessions.prompt(staleId, [{ type: 'text', text: 'before disconnect' }])
    await vi.waitFor(() => {
      expect(sessions.summary(staleId)?.status).toBe('ready')
    })
    expect(resumedOptions).toHaveLength(1)
    expect(resumedOptions[0].officialProviderIsolation).toBe(true)

    // 断开最后一个绑定服务商：应立即清理 explicitOfficial 并释放隔离连接
    await agentProviders.disconnectProvider('claude-code', 'deepseek')
    await vi.waitFor(() => {
      expect(closedSessions).toContain('acp-stale-1')
    })
    await sessions.flush()
    const saved = await store.load()
    expect(saved.sessions.find((s) => s.id === staleId)?.explicitOfficial).toBeUndefined()

    // 断开后再次发送消息：重连时不再携带 officialProviderIsolation
    await sessions.prompt(staleId, [{ type: 'text', text: 'after disconnect' }])
    await vi.waitFor(() => {
      expect(resumedOptions).toHaveLength(2)
    })
    expect(resumedOptions[1].officialProviderIsolation).toBeUndefined()
  })

  it('旧版遗留 explicitOfficial: true 会话在原生 apiKeyHelper + 非官方端点下恢复时自动自愈', async () => {
    const wedgedId = 'wedged-apikeyhelper-session'
    const { sessions, store, resumedOptions } = await createHarness({
      claudeSettings: {
        apiKeyHelper: '/usr/local/bin/corp-key-helper',
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.corp.example/anthropic',
        },
      },
      account: { kind: 'api_key', label: 'API key', email: null },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
        },
      },
      seedSessions: (repoDir) => [
        {
          id: wedgedId,
          agentId: 'claude-code',
          acpSessionId: 'acp-wedged-1',
          projectPath: repoDir,
          title: 'Wedged session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          explicitOfficial: true,
        },
      ],
    })

    await sessions.prompt(wedgedId, [{ type: 'text', text: 'recover me' }])
    expect(resumedOptions).toHaveLength(1)
    expect(resumedOptions[0].officialProviderIsolation).toBeUndefined()
    await sessions.flush()
    const saved = await store.load()
    expect(saved.sessions.find((s) => s.id === wedgedId)?.explicitOfficial).toBeUndefined()
  })

  it('合法的官方 OAuth 订阅 + Kettu 终端直写仍正常启用 officialProviderIsolation', async () => {
    const { sessions, repoDir, receivedOptions } = await createHarness({
      claudeSettings: {
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-terminal',
        },
      },
      account: { kind: 'account', label: 'Claude Max', email: 'user@example.com' },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [
            {
              providerId: 'deepseek',
              mainModel: 'deepseek-chat',
              terminal: { enabled: true },
            },
          ],
          defaultSelection: { kind: 'official' },
        },
      },
    })

    await sessions.prepare({ agentId: 'claude-code', projectPath: repoDir }, 'win-1')
    expect(receivedOptions[0].providerLaunch).toBeUndefined()
    expect(receivedOptions[0].officialProviderIsolation).toBe(true)
  })

  it('keeps active prepared claude-code session on setDefaultSelection in passthrough mode while dropping on binding/isolation/provider changes (#6303)', async () => {
    const {
      sessions,
      agentProviders,
      repoDir,
      closedSessions,
      setConfigCalls,
      emitProviderLibraryChanged,
    } = await createHarness({
      claudeSettings: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'external-proxy-token',
        },
      },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
        },
      },
    })

    // 1) Active prepared session in default passthrough mode (shouldIsolateOfficialClaude === false)
    // must survive agentProviders.setDefaultSelection so follow-up setConfigOption and setProvider succeed.
    const prepared = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repoDir },
      'win-1',
    )
    await agentProviders.setDefaultSelection('claude-code', {
      kind: 'official',
      model: 'claude-opus-4-1',
    })
    await agentProviders.setDefaultSelection('claude-code', {
      kind: 'provider',
      providerId: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(closedSessions).toEqual([])
    expect(sessions.has(prepared.id)).toBe(true)

    await sessions.setConfigOption(prepared.id, 'model', 'claude-opus-4-1')
    expect(
      sessions.summary(prepared.id).prepared?.config.find((o) => o.id === 'model')?.value,
    ).toBe('claude-opus-4-1')
    expect(setConfigCalls).toContainEqual({ optionId: 'model', value: 'claude-opus-4-1' })

    const switched = await sessions.setProvider(prepared.id, null)
    expect(switched.provider).toBeNull()
    expect(sessions.has(prepared.id)).toBe(true)

    // 2) Toggling officialDisabled or changing bindings still drops the prepared session.
    await agentProviders.setOfficialDisabled('claude-code', true)
    await vi.waitFor(() => {
      expect(sessions.has(prepared.id)).toBe(false)
    })

    // 3) Re-enable official, prepare a custom-provider session, and verify library definition edits drop it.
    await agentProviders.setOfficialDisabled('claude-code', false)
    const providerPrepared = await sessions.prepare(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-2',
    )
    expect(sessions.has(providerPrepared.id)).toBe(true)
    emitProviderLibraryChanged()
    await vi.waitFor(() => {
      expect(sessions.has(providerPrepared.id)).toBe(false)
    })

    // 4) Disconnecting the binding also drops an active prepared session.
    const nextPrepared = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repoDir },
      'win-3',
    )
    expect(sessions.has(nextPrepared.id)).toBe(true)
    await agentProviders.disconnectProvider('claude-code', 'deepseek')
    await vi.waitFor(() => {
      expect(sessions.has(nextPrepared.id)).toBe(false)
    })
  })

  it('drops an invalidated explicitOfficial prepared session even on defaultSelectionOnly reconciliation (#6303)', async () => {
    const { sessions, agentProviders, repoDir } = await createHarness({
      claudeSettings: {
        env: {
          ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-deepseek-terminal',
        },
      },
      account: { kind: 'account', label: 'Claude Max', email: 'user@example.com' },
      agentProvidersConfig: {
        'claude-code': {
          bindings: [
            {
              providerId: 'deepseek',
              mainModel: 'deepseek-chat',
              terminal: { enabled: true },
            },
          ],
          defaultSelection: { kind: 'official' },
        },
      },
    })

    // Prepare with explicitOfficial: true (isolation enabled via terminal.enabled).
    const prepared = await sessions.prepare(
      { agentId: 'claude-code', projectPath: repoDir },
      'win-1',
    )
    expect(sessions.has(prepared.id)).toBe(true)

    // Turning off terminal write invalidates official isolation and drops the prepared session.
    await agentProviders.updateBinding('claude-code', {
      providerId: 'deepseek',
      terminal: { enabled: false },
    })
    await vi.waitFor(() => {
      expect(sessions.has(prepared.id)).toBe(false)
    })
  })

  it('keeps Hermes native agent-options cache isolated from provider-run prepare/create and drops prepared sessions on unbind (#8383)', async () => {
    const nativeHermesOptions: ConfigOption[] = [
      {
        id: 'edit_approval_policy',
        name: 'Edits',
        category: 'mode',
        type: 'select',
        value: 'ask',
        choices: [
          { value: 'ask', name: 'Ask' },
          { value: 'auto', name: 'Auto' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'native-openrouter-model',
        choices: [
          { value: 'native-openrouter-model', name: 'Native OpenRouter', group: 'OpenRouter' },
        ],
      },
    ]
    const providerRunConfig: ConfigOption[] = [
      nativeHermesOptions[0]!,
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'custom:kettu:deepseek-chat',
        choices: [
          { value: 'custom:kettu:deepseek-chat', name: 'kettu · deepseek-chat' },
          { value: 'custom:kettu:models/leaked', name: 'kettu · models/leaked' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'default' },
          { value: 'low', name: 'low' },
          { value: 'high', name: 'high' },
        ],
      },
    ]

    const { sessions, agentProviders, optionsStore, repoDir } = await createHarness({
      agentId: 'hermes',
      seedNativeOptions: nativeHermesOptions,
      newSessionConfig: providerRunConfig,
      providerOverrides: {
        endpoints: { chat: 'https://api.deepseek.com/v1' },
      },
      agentProvidersConfig: {
        hermes: {
          bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
          defaultSelection: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-chat' },
        },
      },
    })

    // 1. Preparing a Hermes provider-run session must not overwrite cached native models or levels.
    const prepared = await sessions.prepare(
      {
        agentId: 'hermes',
        projectPath: repoDir,
        provider: { providerId: 'deepseek', model: 'deepseek-chat' },
      },
      'win-1',
    )
    expect(sessions.has(prepared.id)).toBe(true)
    expect(optionsStore.get('hermes')?.config.find((o) => o.id === 'model')?.choices).toEqual([
      { value: 'native-openrouter-model', name: 'Native OpenRouter', group: 'OpenRouter' },
    ])
    expect(Object.keys(optionsStore.get('hermes')?.levels ?? {})).toEqual([])

    // 2. Unbinding the provider immediately drops the stale prepared Hermes provider session.
    await agentProviders.disconnectProvider('hermes', 'deepseek')
    await vi.waitFor(() => {
      expect(sessions.has(prepared.id)).toBe(false)
    })

    // 3. Re-binding and creating a non-prepared provider session also leaves native options untouched.
    await agentProviders.setSelectedProviders('hermes', [
      { providerId: 'deepseek', mainModel: 'deepseek-chat' },
    ])
    const created = await sessions.create({
      agentId: 'hermes',
      projectPath: repoDir,
      provider: { providerId: 'deepseek', model: 'deepseek-chat' },
    })
    expect(created.provider?.providerId).toBe('deepseek')
    expect(optionsStore.get('hermes')?.config.find((o) => o.id === 'model')?.choices).toEqual([
      { value: 'native-openrouter-model', name: 'Native OpenRouter', group: 'OpenRouter' },
    ])
    expect(Object.keys(optionsStore.get('hermes')?.levels ?? {})).toEqual([])
  })

  it.each(['claude-code', 'deepseek', 'hermes'] as const)(
    'remembers the mode of %s used on a model provider alone, and none of its models (#10794)',
    async (agentId) => {
      const mode: ConfigOption = {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'plan', name: 'Plan' },
        ],
      }
      const model: ConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'deepseek-chat',
        choices: [{ value: 'deepseek-chat', name: 'DeepSeek Chat' }],
      }
      const level: ConfigOption = {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [{ value: 'high', name: 'High' }],
      }
      const provider = { providerId: 'deepseek', model: 'deepseek-chat' }
      const { sessions, optionsStore, repoDir } = await createHarness({
        agentId,
        newSessionConfig: [mode, model, level],
        providerOverrides: {
          endpoints: {
            anthropic: 'https://api.deepseek.com/anthropic',
            chat: 'https://api.deepseek.com/v1',
          },
        },
        agentProvidersConfig: {
          [agentId]: { bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }] },
        },
      })
      const expectModeAlone = () => {
        const kept = optionsStore.get(agentId)
        expect(kept?.config).toEqual([mode])
        expect(optionsStore.known(agentId)).toBe(false)
      }

      await sessions.prepare({ agentId, projectPath: repoDir, provider }, 'win-1')
      expectModeAlone()
      const created = await sessions.create({ agentId, projectPath: repoDir, provider })
      expect(created.provider?.providerId).toBe('deepseek')
      expectModeAlone()

      await sessions.setConfigOption(created.id, 'mode', 'plan')
      expect(optionsStore.rememberedOf(agentId)).toEqual({ mode: 'plan' })
      expectModeAlone()
    },
  )
})
