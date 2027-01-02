// 回归测试：验证工作流步骤会话（createStep）、PR AutoFix（runAutoFixTurn）、定时任务（createRun）
// 以及 Bot 主/工作会话均通过 resolveInitialProvider 正确继承智能体默认模型服务商（defaultSelection）
// 并尊重显式覆盖。

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeProviderModelChoice, type AgentProvidersConfig } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { DEFAULT_BOT_LIMITS } from '@shared/bots'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import { AgentRequestError, type AgentConnection, type SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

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
    id: 'custom-codex',
    name: 'Custom Codex Gateway',
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: {
      responses: 'https://gateway.example.com/v1',
      anthropic: 'https://gateway.example.com/anthropic',
    },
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
        id: 'custom-gpt-5',
        name: 'Custom GPT-5',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'preset',
      },
      {
        id: 'custom-gpt-5-mini',
        name: 'Custom GPT-5 Mini',
        contextWindow: 128_000,
        price: null,
        enabled: true,
        source: 'preset',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 12, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

async function createTestHarness(params: {
  agentId: AgentId
  agentProvidersConfig: Partial<Record<AgentId, AgentProvidersConfig>>
  providers?: ModelProvider[]
  rememberedModel?: string
  requireProviderForHidden?: boolean
  signIn?: 'unknown' | 'signed-in' | 'required'
  sessionTitles?: boolean
  isDefault?: boolean
  configDir?: string | null
  extraConfig?: ConfigOption[]
  providerUsed?: (providerId: string) => void
}) {
  const { agentId } = params
  const harnessId = agentId.startsWith('claude-code') ? 'claude-code' : 'codex'
  const dir = await makeTempDir('kettu-step-provider-')
  const repoDir = path.join(dir, 'repo')
  await writeFile(path.join(dir, 'dummy'), '')
  const providers = params.providers ?? [makeProvider()]
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    ...params.agentProvidersConfig,
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) => (id === agentId ? harnessId : null),
      nameOf: () => (harnessId === 'codex' ? 'Codex' : 'Claude Code'),
      envOf: () => ({}),
      configDirOf: (id) => (id === agentId ? (params.configDir ?? null) : null),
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
      readProviderKey: async () => 'sk-custom-secret',
      importProvider: async () => providers[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  const launches: SessionOptions[] = []
  const setConfigCalls: { optionId: string; value: string | boolean }[] = []
  const modeOption: ConfigOption = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: agentId === 'codex' ? 'agent' : 'default',
    choices:
      agentId === 'codex'
        ? [
            { value: 'read-only', name: 'Read only' },
            { value: 'workspace-write', name: 'Workspace write' },
            { value: 'agent', name: 'Agent' },
            { value: 'agent-full-access', name: 'Full access' },
          ]
        : [
            { value: 'default', name: 'Default' },
            { value: 'acceptEdits', name: 'Accept edits' },
          ],
  }
  const modelOption: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'custom-gpt-5',
    choices: [
      { value: 'custom-gpt-5', name: 'Custom GPT-5' },
      { value: 'custom-gpt-5-mini', name: 'Custom GPT-5 Mini' },
      { value: 'gpt-5.4', name: 'GPT-5.4' },
    ],
  }
  const configState: ConfigOption[] = [modeOption, modelOption, ...(params.extraConfig ?? [])]

  const fakeConnection: Partial<AgentConnection> = {
    isClosed: false,
    hiddenSessions: true,
    newSession: async (_cwd, opts) => {
      if (
        params.requireProviderForHidden &&
        opts?.hidden === 'titles' &&
        !opts.providerLaunch?.codexThreadConfig
      ) {
        throw new AgentRequestError('auth_required', 'Please run codex login')
      }
      launches.push(opts ?? {})
      return { sessionId: `acp-${launches.length}`, config: configState.map((o) => ({ ...o })) }
    },
    setConfigOption: async (_sid, optionId, value) => {
      setConfigCalls.push({ optionId, value })
      return configState.map((o) => (o.id === optionId ? { ...o, value: String(value) } : { ...o }))
    },
    setMode: async () => {},
    collect: async () => ['{"0":"Provider session title"}'],
    removeHidden: async () => {},
    prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
    cancel: async () => {},
    register: () => {},
    unregister: () => {},
    closeSession: async () => {},
  }

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  if (params.rememberedModel) {
    optionsStore.started(agentId, [modelOption], repoDir)
    optionsStore.chose(agentId, modelOption, params.rememberedModel, [modelOption])
  }

  const fakeRuntime = {
    init: {
      capabilities: {
        loadSession: true,
        closeSession: true,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection: fakeConnection,
  }
  const store = sessionsFile(dir, () => {})
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      name: () => (harnessId === 'codex' ? 'Codex' : 'Claude Code'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        isDefault: params.isDefault ?? !agentId.includes('~'),
        capabilities: fakeRuntime.init.capabilities,
        limits: [],
        signIn: params.signIn ?? 'signed-in',
        account: params.signIn === 'required' ? { kind: 'none', label: '', email: null } : null,
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => fakeRuntime,
      ensureReady: async () => fakeRuntime,
      authRequired: () => {},
      signedIn: () => {},
      refreshLimits: async () => {},
    } as unknown as AgentManager,
    agentProviders,
    ...(params.providerUsed ? { providerUsed: params.providerUsed } : {}),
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
    settings: () =>
      ({
        startModes: {},
        sessionTitles: params.sessionTitles ?? false,
        lightModel: { mode: 'small' },
      }) as never,
  })
  managers.push(sessions)
  return { sessions, store, optionsStore, dir, repoDir, launches, setConfigCalls }
}

describe('Internal session creation resolves agent defaultSelection provider', () => {
  it('createStep inherits Codex defaultSelection provider, persists record.provider, and threads providerLaunch', async () => {
    const { sessions, store, repoDir, launches } = await createTestHarness({
      agentId: 'codex',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'custom-codex',
            model: 'custom-gpt-5',
          },
        },
      },
    })

    const summary = await sessions.createStep({
      agentId: 'codex',
      projectPath: repoDir,
      worktree: null,
      prepare: false,
      options: {},
      prompt: 'Run step 1',
      title: 'Task · Step 1',
      task: { taskId: 'task-1', stepId: 'step-1', roundId: 'round-1' },
    })

    expect(summary.provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
      protocol: 'responses',
    })
    expect(launches).toHaveLength(1)
    expect(launches[0].providerLaunch?.codexThreadConfig).toMatchObject({
      model: 'custom-gpt-5',
      modelProvider: 'kettu_custom-codex',
    })

    await sessions.flush()
    const saved = await store.load()
    expect(saved.sessions.find((s) => s.id === summary.id)?.provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
    })
  })

  it('tells once that a turn on a model provider ended, and nothing for the official one (#6346)', async () => {
    const providerUsed = vi.fn()
    const { sessions, repoDir } = await createTestHarness({
      agentId: 'codex',
      agentProvidersConfig: {
        codex: { bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }] },
      },
      providerUsed,
    })
    const run = async (provider: { providerId: string; model: string } | null) => {
      const { id } = await sessions.create(
        {
          agentId: 'codex',
          projectPath: repoDir,
          provider,
          prompt: [{ type: 'text', text: 'Hello' }],
        },
        'win-1',
      )
      await vi.waitFor(() => expect(sessions.summary(id).status).toBe('ready'))
    }

    await run({ providerId: 'custom-codex', model: 'custom-gpt-5' })
    await vi.waitFor(() => expect(providerUsed.mock.calls).toEqual([['custom-codex']]))
    await run(null)
    expect(providerUsed).toHaveBeenCalledTimes(1)
  })

  it('createStep respects explicit provider override, explicit null official override, and encoded model choice', async () => {
    const secondProvider = makeProvider({
      id: 'second-provider',
      name: 'Second Gateway',
      endpoints: { responses: 'https://second.example.com/v1' },
      models: [
        {
          id: 'second-model',
          name: 'Second Model',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const { sessions, repoDir, launches } = await createTestHarness({
      agentId: 'codex',
      providers: [makeProvider(), secondProvider],
      agentProvidersConfig: {
        codex: {
          bindings: [
            { providerId: 'custom-codex', mainModel: 'custom-gpt-5' },
            { providerId: 'second-provider', mainModel: 'second-model' },
          ],
          defaultSelection: {
            kind: 'provider',
            providerId: 'custom-codex',
            model: 'custom-gpt-5',
          },
        },
      },
    })

    // 1) Explicit provider override
    const explicitStep = await sessions.createStep({
      agentId: 'codex',
      projectPath: repoDir,
      worktree: null,
      prepare: false,
      options: {},
      provider: { providerId: 'second-provider', model: 'second-model' },
      prompt: 'Run explicit',
      title: 'Task · Explicit',
      task: { taskId: 'task-1', stepId: 'step-1', roundId: 'round-1' },
    })
    expect(explicitStep.provider).toMatchObject({
      providerId: 'second-provider',
      model: 'second-model',
    })
    expect(launches[0].providerLaunch?.codexThreadConfig?.model).toBe('second-model')

    // 2) Explicit null override (official)
    const officialStep = await sessions.createStep({
      agentId: 'codex',
      projectPath: repoDir,
      worktree: null,
      prepare: false,
      options: {},
      provider: null,
      prompt: 'Run official',
      title: 'Task · Official',
      task: { taskId: 'task-1', stepId: 'step-2', roundId: 'round-2' },
    })
    expect(officialStep.provider).toBeNull()
    expect(launches[1].providerLaunch).toBeUndefined()

    // 3) Encoded model option decodes provider + clean model ID
    const encodedStep = await sessions.createStep({
      agentId: 'codex',
      projectPath: repoDir,
      worktree: null,
      prepare: false,
      options: { model: encodeProviderModelChoice('second-provider', 'second-model') },
      prompt: 'Run encoded',
      title: 'Task · Encoded',
      task: { taskId: 'task-1', stepId: 'step-3', roundId: 'round-3' },
    })
    expect(encodedStep.provider).toMatchObject({
      providerId: 'second-provider',
      model: 'second-model',
    })
    expect(launches[2].providerLaunch?.codexThreadConfig?.model).toBe('second-model')
  })

  it('runAutoFixTurn inherits defaultSelection provider and launches with providerLaunch', async () => {
    const { sessions, repoDir, launches } = await createTestHarness({
      agentId: 'codex',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'custom-codex',
            model: 'custom-gpt-5',
          },
        },
      },
    })

    const result = await sessions.runAutoFixTurn({
      agentId: 'codex',
      projectPath: repoDir,
      title: 'AutoFix · PR #1',
      prompt: 'Fix failing CI check',
    })

    expect(result).toMatchObject({ ok: true, error: null })
    expect(launches).toHaveLength(1)
    expect(launches[0].providerLaunch?.codexThreadConfig).toMatchObject({
      model: 'custom-gpt-5',
      modelProvider: 'kettu_custom-codex',
    })
  })

  it('createRun, createBotMainSession, and createBotWorkSession inherit defaultSelection provider without remembered-model clobbering', async () => {
    const { sessions, repoDir, launches, setConfigCalls } = await createTestHarness({
      agentId: 'codex',
      rememberedModel: 'gpt-5.4',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'custom-codex',
            model: 'custom-gpt-5',
          },
        },
      },
    })

    const routineSummary = await sessions.createRun({
      agentId: 'codex',
      projectPath: repoDir,
      options: {},
      prompt: 'Scheduled routine',
      routine: { routineId: 'r-1', runId: 'run-1', trigger: 'manual', scheduledFor: null },
      scope: { level: 'edit', web: false },
      mode: null,
    })
    expect(routineSummary.provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
    })
    expect(launches[0].providerLaunch?.codexThreadConfig?.model).toBe('custom-gpt-5')

    await sessions.createBotMainSession({
      workspaceDir: repoDir,
      workspaceScoped: false,
      title: 'Bot Main',
      bot: {
        id: 'bot-1',
        name: 'Helper',
        handle: 'helper',
        description: 'Test helper',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'codex',
        model: null,
        effort: null,
        grants: [],
        limits: DEFAULT_BOT_LIMITS,
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
    })
    expect(launches[1].providerLaunch?.codexThreadConfig?.model).toBe('custom-gpt-5')

    await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'codex',
      model: null,
      prompt: 'Do bot work',
      title: 'Bot Work',
      level: 'write',
      bot: {
        botId: 'bot-1',
        role: 'work',
        homeHostId: null,
        botName: 'Helper',
        botHandle: 'helper',
      },
    })
    expect(launches[2].providerLaunch?.codexThreadConfig?.model).toBe('custom-gpt-5')
    expect(setConfigCalls.some((c) => c.optionId === 'model' && c.value === 'gpt-5.4')).toBe(false)
  })

  it('threads bound Codex providerLaunch into hidden title tasks without requiring codex login (#5545)', async () => {
    const { sessions, repoDir, launches } = await createTestHarness({
      agentId: 'codex',
      requireProviderForHidden: true,
      signIn: 'required',
      sessionTitles: true,
      agentProvidersConfig: {
        codex: {
          bindings: [
            {
              providerId: 'custom-codex',
              mainModel: 'custom-gpt-5',
              fastModel: 'custom-gpt-5-mini',
            },
          ],
          defaultSelection: {
            kind: 'provider',
            providerId: 'custom-codex',
            model: 'custom-gpt-5',
          },
        },
      },
    })

    const created = await sessions.create(
      {
        agentId: 'codex',
        projectPath: repoDir,
      },
      'win-1',
    )
    const titled = await sessions.titleTask(created.id, 'Investigate custom provider auto title')
    expect(titled).toBe('Provider session title')
    const hiddenLaunch = launches.find((opts) => opts.hidden === 'titles')
    expect(hiddenLaunch?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5-mini',
    })
  })

  it('resolves bound provider and injects config.toml for an added Codex agent without defaultSelection (#5779)', async () => {
    const addedRoot = await makeTempDir('kettu-added-codex-session-')
    const configDir = path.join(addedRoot, 'codex~work')
    await mkdir(configDir, { recursive: true })
    const { sessions, repoDir, launches } = await createTestHarness({
      agentId: 'codex~work',
      isDefault: false,
      signIn: 'unknown',
      configDir,
      agentProvidersConfig: {
        'codex~work': {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
        },
      },
    })

    const created = await sessions.create(
      {
        agentId: 'codex~work',
        projectPath: repoDir,
      },
      'win-1',
    )
    expect(created.provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
      protocol: 'responses',
    })
    expect(launches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5',
    })
    const injectedToml = await readFile(path.join(configDir, 'config.toml'), 'utf8')
    expect(injectedToml).toContain('model_provider = "kettu_custom-codex"')
    expect(injectedToml).toContain('requires_openai_auth = false')
  })

  it('forces first usable bound provider when officialDisabled is true even while signed in officially', async () => {
    const { sessions, repoDir, launches, store } = await createTestHarness({
      agentId: 'codex',
      signIn: 'signed-in',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
          officialDisabled: true,
        },
      },
    })

    const created = await sessions.create(
      {
        agentId: 'codex',
        projectPath: repoDir,
      },
      'win-1',
    )
    expect(created.provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
      protocol: 'responses',
    })
    expect(launches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5',
    })

    // Explicit null must not silently mark explicitOfficial=true when officialDisabled is set.
    const explicitNull = await sessions.create(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: null,
      },
      'win-1',
    )
    await sessions.flush()
    const saved = await store.load()
    const explicitRecord = saved.sessions.find((s) => s.id === explicitNull.id)
    expect(explicitRecord?.explicitOfficial).toBeUndefined()
  })

  it('decodes encoded provider model choices for Bot main and work sessions without official sign-in (#5657)', async () => {
    const { sessions, repoDir, launches } = await createTestHarness({
      agentId: 'codex',
      signIn: 'required',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
          officialDisabled: true,
        },
      },
    })

    const encodedModel = encodeProviderModelChoice('custom-codex', 'custom-gpt-5-mini')
    const botDir = path.join(repoDir, 'bot-space')
    await mkdir(botDir, { recursive: true })
    const main = await sessions.createBotMainSession({
      bot: {
        id: 'bot-1',
        name: 'Dev Bot',
        handle: 'dev',
        description: '',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        agentId: 'codex',
        model: encodedModel,
        effort: null,
        grants: [],
        limits: DEFAULT_BOT_LIMITS,
        paused: false,
        mainSessionId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      workspaceDir: botDir,
      workspaceScoped: true,
      title: 'Dev Bot',
    })
    expect(sessions.summary(main.sessionId).provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5-mini',
    })
    expect(launches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5-mini',
    })

    const work = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'codex',
      model: encodedModel,
      prompt: 'Check build',
      title: 'Work',
      level: 'read',
      bot: {
        botId: 'bot-1',
        role: 'work',
        homeHostId: null,
        botName: 'Dev Bot',
        botHandle: 'dev',
      },
    })
    expect(sessions.summary(work.sessionId).provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5-mini',
    })
    expect(launches[1]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5-mini',
    })

    // Live Bot model sync switches provider models and clears provider when returning to official.
    await sessions.syncBotModelOptions(main.sessionId, {
      model: encodeProviderModelChoice('custom-codex', 'custom-gpt-5'),
    })
    expect(sessions.summary(main.sessionId).provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
    })
  })
})

describe('Side Chat provider routing and officialDisabled (#5870)', () => {
  async function createMultiAgentSideHarness(params: {
    configs: Partial<Record<AgentId, AgentProvidersConfig>>
    signIn?: Partial<Record<AgentId, 'unknown' | 'signed-in' | 'required'>>
    providers?: ModelProvider[]
  }) {
    const dir = await makeTempDir('kettu-side-provider-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const providers = params.providers ?? [makeProvider()]
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = { ...params.configs }
    const key = randomBytes(32)
    const agentIds: AgentId[] = ['codex', 'claude-code', 'claude-code~empty']
    const harnessOf = (id: AgentId) => (id.startsWith('claude-code') ? 'claude-code' : 'codex')
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (agentIds.includes(id) ? harnessOf(id) : null),
        nameOf: (id) =>
          id === 'codex' ? 'Codex' : id === 'claude-code~empty' ? 'Claude Empty' : 'Claude Code',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => agentIds,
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
        getProviderSync: (id) => providers.find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-side-secret',
        importProvider: async () => providers[0]!,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const codexSideCalls: Parameters<NonNullable<AgentConnection['sideQuestion']>>[] = []
    const claudeForkCalls: { sessionId: string; cwd: string; options: SessionOptions }[] = []
    const claudeAnswerCalls: {
      dir: string
      overrides?: Parameters<NonNullable<AgentConnection['answerQuestion']>>[4]
    }[] = []
    const claudeNativeSideCalls: unknown[] = []

    const makeConfig = (modelValue: string): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: modelValue,
        choices: [{ value: modelValue, name: modelValue }],
      },
    ]

    const codexConnection: Partial<AgentConnection> = {
      isClosed: false,
      hiddenSessions: true,
      newSession: async () => ({ sessionId: 'acp-codex-1', config: makeConfig('gpt-5.4') }),
      sideQuestion: async (...args) => {
        codexSideCalls.push(args)
        args[2].text('Codex side answer')
        return { text: 'Codex side answer', synthetic: false }
      },
      setConfigOption: async (_sid, id, value) =>
        makeConfig(id === 'model' ? String(value) : 'gpt-5.4'),
      removeHidden: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }

    const claudeConnection: Partial<AgentConnection> = {
      isClosed: false,
      hiddenSessions: true,
      newSession: async () => ({
        sessionId: 'acp-claude-1',
        config: makeConfig('claude-sonnet-4-6'),
      }),
      sideQuestion: async (sid, ask) => {
        claudeNativeSideCalls.push({ sid, ask })
        return { text: 'Official native side answer', synthetic: false }
      },
      forkSession: async (sid, cwd, options = {}) => {
        claudeForkCalls.push({ sessionId: sid, cwd, options })
        return {
          sessionId: `acp-fork-${claudeForkCalls.length}`,
          config: makeConfig('custom-gpt-5-mini'),
        }
      },
      answerQuestion: async (dirPath, _prompt, text, _signal, overrides) => {
        claudeAnswerCalls.push({ dir: dirPath, overrides })
        text('Claude hidden answer')
        return 'Claude hidden answer'
      },
      collect: async () => ['Claude fork answer'],
      setConfigOption: async (_sid, id, value) =>
        makeConfig(id === 'model' ? String(value) : 'claude-sonnet-4-6'),
      removeHidden: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }

    const runtimes: Record<
      string,
      { init: { capabilities: Record<string, unknown> }; connection: Partial<AgentConnection> }
    > = {
      codex: {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: codexConnection,
      },
      'claude-code': {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            forkSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: claudeConnection,
      },
      'claude-code~empty': {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            forkSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: claudeConnection,
      },
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        ids: () => agentIds,
        has: (id: AgentId) => agentIds.includes(id),
        name: (id: AgentId) =>
          id === 'codex' ? 'Codex' : id === 'claude-code~empty' ? 'Claude Empty' : 'Claude Code',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: (id: AgentId) => ({
          id,
          isDefault: !id.includes('~'),
          registered: true,
          uninstalled: false,
          hidden: false,
          state: 'ready',
          capabilities: runtimes[id].init.capabilities,
          limits: [],
          signIn: params.signIn?.[id] ?? 'signed-in',
          account:
            params.signIn?.[id] === 'required'
              ? { kind: 'none', label: '', email: null }
              : { kind: 'account', label: 'Pro', email: 'dev@example.com' },
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes[id],
        ensureReady: async (id: AgentId) => runtimes[id],
        authRequired: () => {},
        signedIn: () => {},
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
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    managers.push(sessions)

    return {
      sessions,
      repoDir,
      codexSideCalls,
      claudeForkCalls,
      claudeAnswerCalls,
      claudeNativeSideCalls,
    }
  }

  it('unwraps encoded provider model and passes providerLaunch on Codex sideOwn and Claude sideFork', async () => {
    const h = await createMultiAgentSideHarness({
      configs: {
        codex: { bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }] },
        'claude-code': { bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }] },
      },
    })

    const encoded = encodeProviderModelChoice('custom-codex', 'custom-gpt-5-mini')

    // 1) Codex main session asking a side question on a Model API model.
    const codexSession = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir },
      'win-1',
    )
    await h.sessions.sideAsk(codexSession.id, 'Explain this diff', null, null, 'queue', undefined, {
      model: encoded,
    })
    await vi.waitFor(() => expect(h.codexSideCalls).toHaveLength(1))
    const codexAsk = h.codexSideCalls[0]![1]
    expect(codexAsk.model).toBe('custom-gpt-5-mini')
    expect(codexAsk.options?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'custom-gpt-5-mini',
    })

    // 2) Claude main session asking a side question on a Model API model routes through fork with providerLaunch.
    const claudeSession = await h.sessions.create(
      { agentId: 'claude-code', projectPath: h.repoDir },
      'win-1',
    )
    await h.sessions.sideAsk(claudeSession.id, 'Check edge cases', null, null, 'queue', undefined, {
      model: encoded,
    })
    await vi.waitFor(() => expect(h.claudeForkCalls).toHaveLength(1))
    expect(h.claudeNativeSideCalls).toHaveLength(0)
    expect(h.claudeForkCalls[0]!.options.providerLaunch?.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://gateway.example.com/anthropic',
      ANTHROPIC_MODEL: 'custom-gpt-5-mini',
    })
  })

  it('routes officialDisabled side-chat agents through bound providers and excludes zero-source agents', async () => {
    const h = await createMultiAgentSideHarness({
      signIn: { 'claude-code': 'required', 'claude-code~empty': 'required' },
      configs: {
        codex: { bindings: [] },
        'claude-code': {
          officialDisabled: true,
          bindings: [{ providerId: 'custom-codex', mainModel: 'custom-gpt-5' }],
        },
        'claude-code~empty': {
          officialDisabled: true,
          bindings: [],
        },
      },
    })

    const codexSession = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir },
      'win-1',
    )

    // officialDisabled + usable bound provider stays available in sideAgents; zero-source agent is excluded.
    const others = h.sessions.sideAgents(codexSession.id).map((a) => a.agentId)
    expect(others).toContain('claude-code')
    expect(others).not.toContain('claude-code~empty')

    // Cross-agent side question targeting officialDisabled Claude without explicit model injects bound providerLaunch.
    await h.sessions.sideAsk(codexSession.id, 'Summarize this', null, 'claude-code')
    await vi.waitFor(() => expect(h.claudeAnswerCalls).toHaveLength(1))
    expect(h.claudeAnswerCalls[0]!.overrides?.providerLaunch?.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://gateway.example.com/anthropic',
      ANTHROPIC_MODEL: 'custom-gpt-5',
    })

    // Same-agent officialDisabled Claude session (even without record.provider) uses fork + bound providerLaunch.
    const claudeSession = await h.sessions.create(
      { agentId: 'claude-code', projectPath: h.repoDir },
      'win-1',
    )
    await h.sessions.sideAsk(claudeSession.id, 'Check security', null, null)
    await vi.waitFor(() =>
      expect(h.claudeForkCalls.length + h.claudeNativeSideCalls.length).toBeGreaterThanOrEqual(1),
    )
    // Since claudeSession was created with officialDisabled=true, its main record.provider is already bound
    // (or fork inherits providerLaunch); native official sideQuestion is never called without a provider.
    expect(h.sessions.summary(claudeSession.id).provider).toMatchObject({
      providerId: 'custom-codex',
      model: 'custom-gpt-5',
    })
  })
})

describe('Explicit bare model provider resolution and runtime config sync (#6703)', () => {
  async function createSyncHarness(params: {
    agentId?: AgentId
    agentProvidersConfig: Partial<Record<AgentId, AgentProvidersConfig>>
    providers: ModelProvider[]
    initialModel?: string
    offeredModels?: string[]
    seedProjectDefaultModel?: string
    seedRememberedModel?: string
    signIn?: 'unknown' | 'signed-in' | 'required'
  }) {
    const agentId: AgentId = params.agentId ?? 'codex'
    const harnessId = harnessOf(agentId)
    const dir = await makeTempDir('kettu-6703-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      ...params.agentProvidersConfig,
    }
    const key = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === agentId ? harnessId : null),
        nameOf: () => (harnessId === 'codex' ? 'Codex' : 'Claude Code'),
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
        listProviders: async () => params.providers,
        getProvider: async (id) => params.providers.find((p) => p.id === id) ?? null,
        getProviderSync: (id) => params.providers.find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-6703-secret',
        importProvider: async () => params.providers[0]!,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const offered = params.offeredModels ?? ['gpt-6.1-terra', 'gpt-6.3-astra', 'gpt-6.4-nova']
    const makeConfig = (activeModel: string, effort = 'medium'): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: harnessId === 'codex' ? 'agent' : 'default',
        choices:
          harnessId === 'codex'
            ? [
                { value: 'read-only', name: 'Read only' },
                { value: 'agent', name: 'Agent' },
                { value: 'agent-full-access', name: 'Full access' },
              ]
            : [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: activeModel,
        choices: offered.map((id) => ({ value: id, name: id })),
      },
      {
        id: harnessId === 'codex' ? 'reasoning_effort' : 'effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: effort,
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const launches: SessionOptions[] = []
    const setConfigCalls: { acpId: string; optionId: string; value: string | boolean }[] = []
    const activeByAcp = new Map<string, { model: string; effort: string }>()
    const targets = new Map<
      string,
      { apply: (output: { patches: unknown[]; effects: unknown[] }) => void }
    >()

    const fakeConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        launches.push(opts ?? {})
        const acpId = `acp-${launches.length}`
        const launchedModel =
          opts?.providerLaunch?.acpModel ??
          opts?.providerLaunch?.codexThreadConfig?.model ??
          opts?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL ??
          params.initialModel ??
          offered[0]!
        activeByAcp.set(acpId, { model: launchedModel, effort: 'medium' })
        return { sessionId: acpId, config: makeConfig(launchedModel, 'medium') }
      },
      setConfigOption: async (acpId, optionId, value) => {
        setConfigCalls.push({ acpId, optionId, value })
        const cur = activeByAcp.get(acpId) ?? { model: offered[0]!, effort: 'medium' }
        if (optionId === 'model') cur.model = String(value)
        else if (optionId === 'reasoning_effort' || optionId === 'effort') {
          cur.effort = String(value)
        }
        activeByAcp.set(acpId, cur)
        return makeConfig(cur.model, cur.effort)
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: (acpId, target) => {
        targets.set(
          acpId,
          target as unknown as {
            apply: (output: { patches: unknown[]; effects: unknown[] }) => void
          },
        )
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      closeSession: async () => {},
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    if (params.seedProjectDefaultModel) {
      optionsStore.started(agentId, makeConfig(params.seedProjectDefaultModel), repoDir)
    }
    if (params.seedRememberedModel) {
      const seededConfig = makeConfig(params.seedProjectDefaultModel ?? offered[0]!)
      const modelOpt = seededConfig.find((o) => o.category === 'model')!
      optionsStore.chose(agentId, modelOpt, params.seedRememberedModel, seededConfig)
    }

    const fakeRuntime = {
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: fakeConnection,
    }
    const store = sessionsFile(dir, () => {})
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        name: () => (harnessId === 'codex' ? 'Codex' : 'Claude Code'),
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          isDefault: !agentId.includes('~'),
          capabilities: fakeRuntime.init.capabilities,
          limits: [],
          signIn: params.signIn ?? 'signed-in',
          account: params.signIn === 'required' ? { kind: 'none', label: '', email: null } : null,
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => fakeRuntime,
        ensureReady: async () => fakeRuntime,
        authRequired: () => {},
        signedIn: () => {},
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
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    managers.push(sessions)
    return { sessions, store, repoDir, launches, setConfigCalls, targets, makeConfig }
  }

  it('resolves explicit bare model passed by start_session and createBotWorkSession onto session.provider.model instead of stale defaults', async () => {
    const provider = makeProvider({
      id: 'gateway-codex',
      name: 'Gateway Codex',
      endpoints: { responses: 'https://gateway.example.com/v1' },
      models: [
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const { sessions, store, repoDir, launches } = await createSyncHarness({
      providers: [provider],
      seedProjectDefaultModel: 'gpt-6.1-terra',
      seedRememberedModel: 'gpt-6.3-astra',
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'gateway-codex', mainModel: 'gpt-6.1-terra' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'gateway-codex',
            model: 'gpt-6.1-terra',
          },
        },
      },
    })

    // 1) Local start_session (`startedBy`) with explicit bare model + effort.
    const localChild = await sessions.create({
      agentId: 'codex',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Run task on Astra' }],
      options: { model: 'gpt-6.3-astra', reasoning_effort: 'high' },
      startedBy: 'parent-1',
    })
    expect(localChild.provider).toMatchObject({
      providerId: 'gateway-codex',
      model: 'gpt-6.3-astra',
      protocol: 'responses',
    })
    expect(localChild.model).toBe('gpt-6.3-astra')
    expect(launches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_gateway-codex',
      model: 'gpt-6.3-astra',
    })

    // 2) Paired-host start_session (`remoteStartedBy`) with explicit bare model.
    const remoteChild = await sessions.create({
      agentId: 'codex',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Remote task on Astra' }],
      options: { model: 'gpt-6.3-astra', reasoning_effort: 'high' },
      remoteStartedBy: { hostId: 'mac-home', hostName: 'Mac', sessionId: 'origin-1' },
    })
    expect(remoteChild.provider).toMatchObject({
      providerId: 'gateway-codex',
      model: 'gpt-6.3-astra',
      protocol: 'responses',
    })
    expect(remoteChild.model).toBe('gpt-6.3-astra')

    // 3) Bot work session dispatch with explicit bare model.
    const botWork = await sessions.createBotWorkSession({
      projectPath: repoDir,
      agentId: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      prompt: 'Bot task on Astra',
      title: 'Bot Astra',
      level: 'read',
      bot: {
        botId: 'bot-1',
        role: 'work',
        homeHostId: null,
        botName: 'Helper',
        botHandle: 'helper',
      },
    })
    const botSummary = sessions.summary(botWork.sessionId)
    expect(botSummary.provider).toMatchObject({
      providerId: 'gateway-codex',
      model: 'gpt-6.3-astra',
      protocol: 'responses',
    })
    expect(botSummary.model).toBe('gpt-6.3-astra')

    await sessions.flush()
    const saved = await store.load()
    for (const id of [localChild.id, remoteChild.id, botWork.sessionId]) {
      const record = saved.sessions.find((s) => s.id === id)
      expect(record?.provider?.model).toBe('gpt-6.3-astra')
      expect(record?.model).toBe('gpt-6.3-astra')
      expect(record?.config?.model).toBe('gpt-6.3-astra')
      const opened = await sessions.open(id)
      expect(opened.session.provider?.model).toBe('gpt-6.3-astra')
    }
  })

  it('resolves explicit bare model under officialDisabled and across multiple bindings without hijacking official defaultSelection', async () => {
    const providerA = makeProvider({
      id: 'prov-a',
      endpoints: { responses: 'https://a.example.com/v1' },
      models: [
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'prov-b',
      endpoints: { responses: 'https://b.example.com/v1' },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    // 1) officialDisabled with no defaultSelection picks the binding supporting the requested bare model.
    const disabledHarness = await createSyncHarness({
      providers: [providerA, providerB],
      agentProvidersConfig: {
        codex: {
          bindings: [
            { providerId: 'prov-a', mainModel: 'gpt-6.1-terra' },
            { providerId: 'prov-b', mainModel: 'gpt-6.3-astra' },
          ],
          officialDisabled: true,
        },
      },
    })
    const routed = await disabledHarness.sessions.create({
      agentId: 'codex',
      projectPath: disabledHarness.repoDir,
      options: { model: 'gpt-6.3-astra' },
      startedBy: 'parent-1',
    })
    expect(routed.provider).toMatchObject({
      providerId: 'prov-b',
      model: 'gpt-6.3-astra',
    })
    expect(routed.model).toBe('gpt-6.3-astra')
    expect(disabledHarness.launches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-b',
      model: 'gpt-6.3-astra',
    })

    // 2) defaultSelection: official stays official even when a bound provider lists the same bare model.
    const officialHarness = await createSyncHarness({
      providers: [providerA, providerB],
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'prov-b', mainModel: 'gpt-6.3-astra' }],
          defaultSelection: { kind: 'official' },
        },
      },
    })
    const official = await officialHarness.sessions.create({
      agentId: 'codex',
      projectPath: officialHarness.repoDir,
      options: { model: 'gpt-6.3-astra' },
      startedBy: 'parent-1',
    })
    expect(official.provider).toBeNull()
    expect(officialHarness.launches[0]?.providerLaunch).toBeUndefined()
  })

  it('keeps Kimi provider models across agent switches and config pushes (#14890)', async () => {
    const provider = makeProvider()
    const model = provider.models[0]!.id
    const h = await createSyncHarness({
      agentId: 'kimi',
      providers: [provider],
      agentProvidersConfig: {},
      seedProjectDefaultModel: 'old-model',
    })
    const { id } = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Start' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))
    await h.sessions.switchAgent({
      sessionId: id,
      agentId: 'kimi',
      provider: { providerId: provider.id, model },
      options: { effort: 'high' },
      content: [{ type: 'text', text: 'Continue' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))
    expect(h.sessions.summary(id).provider?.model).toBe(model)
    for (const running of [model, 'kettu-model']) {
      h.targets.get(h.sessions.summary(id).acpSessionId!)!.apply({
        patches: [{ op: 'session.update', changes: { config: h.makeConfig(running, 'high') } }],
        effects: [],
      })
    }
    await h.sessions.flush()
    const saved = (await h.store.load()).sessions.find((s) => s.id === id)!
    expect(saved).toMatchObject({
      model,
      provider: { model },
      config: { model: 'kettu-model', effort: 'high' },
    })
  })

  it('keeps session.provider.model and session.model synchronized across applyStartOptions, setConfigOption, and agent config updates', async () => {
    // Provider catalog is stale (only lists gpt-6.1-terra), while Codex accepts gpt-6.3-astra / gpt-6.4-nova at runtime.
    const staleCatalogProvider = makeProvider({
      id: 'gateway-stale',
      endpoints: { responses: 'https://gateway.example.com/v1' },
      models: [
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const { sessions, store, repoDir, targets, makeConfig } = await createSyncHarness({
      providers: [staleCatalogProvider],
      agentProvidersConfig: {
        codex: {
          bindings: [{ providerId: 'gateway-stale', mainModel: 'gpt-6.1-terra' }],
          defaultSelection: {
            kind: 'provider',
            providerId: 'gateway-stale',
            model: 'gpt-6.1-terra',
          },
        },
      },
    })

    // 1) Runtime applyStartOptions switches from stale catalog default to gpt-6.3-astra.
    const created = await sessions.create({
      agentId: 'codex',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Start on unlisted model' }],
      options: { model: 'gpt-6.3-astra' },
      startedBy: 'parent-1',
    })
    expect(created.provider).toMatchObject({
      providerId: 'gateway-stale',
      model: 'gpt-6.3-astra',
    })
    expect(created.model).toBe('gpt-6.3-astra')
    expect((await sessions.open(created.id)).session.provider?.model).toBe('gpt-6.3-astra')

    // Wait for the opening prompt turn to finish before testing idle runtime model switches.
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // 2) Direct runtime setConfigOption updates session.provider.model and session.model.
    await sessions.setConfigOption(created.id, 'model', 'gpt-6.4-nova')
    expect(sessions.summary(created.id).provider?.model).toBe('gpt-6.4-nova')
    expect(sessions.summary(created.id).model).toBe('gpt-6.4-nova')
    expect((await sessions.open(created.id)).session.provider?.model).toBe('gpt-6.4-nova')

    // 3) Agent-pushed session.update config notification updates session.provider.model and session.model.
    const acpId = sessions.summary(created.id).acpSessionId!
    targets.get(acpId)!.apply({
      patches: [{ op: 'session.update', changes: { config: makeConfig('gpt-6.1-terra', 'high') } }],
      effects: [],
    })
    expect(sessions.summary(created.id).provider?.model).toBe('gpt-6.1-terra')
    expect(sessions.summary(created.id).model).toBe('gpt-6.1-terra')
    expect((await sessions.open(created.id)).session.provider?.model).toBe('gpt-6.1-terra')

    await sessions.flush()
    const saved = await store.load()
    const persistedRecord = saved.sessions.find((s) => s.id === created.id)
    expect(persistedRecord?.provider?.model).toBe('gpt-6.1-terra')
    expect(persistedRecord?.model).toBe('gpt-6.1-terra')
    expect(persistedRecord?.config?.model).toBe('gpt-6.1-terra')
  })

  it('does not clobber Claude Code provider.model when runtime config reports the default sentinel', async () => {
    const claudeProvider = makeProvider({
      id: 'deepseek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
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
    })
    const { sessions, repoDir, targets, makeConfig } = await createSyncHarness({
      agentId: 'claude-code',
      providers: [claudeProvider],
      offeredModels: ['default', 'deepseek-chat', 'deepseek-reasoner'],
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

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      options: { model: 'deepseek-reasoner' },
      startedBy: 'parent-1',
    })
    expect(created.provider).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
    })

    // A runtime config push reporting Claude Code's 'default' alias must not overwrite provider.model.
    const acpId = sessions.summary(created.id).acpSessionId!
    targets.get(acpId)!.apply({
      patches: [{ op: 'session.update', changes: { config: makeConfig('default') } }],
      effects: [],
    })
    expect(sessions.summary(created.id).provider?.model).toBe('deepseek-reasoner')
    expect(sessions.summary(created.id).model).toBe('deepseek-reasoner')
  })

  it('handOver strips stale bare model options when switching with an explicit provider model and decodes encoded choices (#7124)', async () => {
    const providerA = makeProvider({
      id: 'prov-a',
      name: 'Provider A',
      endpoints: {
        responses: 'https://a.example.com/v1',
        anthropic: 'https://a.example.com/anthropic',
      },
      models: [
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: {
        responses: 'https://b.example.com/v1',
        anthropic: 'https://b.example.com/anthropic',
      },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gpt-6.4-nova',
          name: 'GPT-6.4 Nova',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    const dir = await makeTempDir('kettu-7124-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const agentIds: AgentId[] = ['claude-code', 'codex']
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': { bindings: [] },
      codex: {
        bindings: [
          { providerId: 'prov-a', mainModel: 'gpt-6.1-terra' },
          { providerId: 'prov-b', mainModel: 'gpt-6.3-astra' },
        ],
      },
    }
    const key = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : id === 'codex' ? 'codex' : null),
        nameOf: (id) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => agentIds,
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
        listProviders: async () => [providerA, providerB],
        getProvider: async (id) => [providerA, providerB].find((p) => p.id === id) ?? null,
        getProviderSync: (id) => [providerA, providerB].find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-7124-secret',
        importProvider: async () => providerA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const codexConfig = (activeModel: string, effort = 'medium'): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [{ value: 'agent', name: 'Agent' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: activeModel,
        choices: [
          { value: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
          { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
          { value: 'gpt-6.4-nova', name: 'GPT-6.4 Nova' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: effort,
        choices: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    const claudeConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-sonnet-4-6',
        choices: [{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
      },
    ]

    const codexLaunches: SessionOptions[] = []
    const codexSetConfigCalls: { optionId: string; value: string | boolean }[] = []
    const observedCarries: Array<Record<string, string | boolean> | undefined> = []
    const observedSkipRemembers: Array<string[] | undefined> = []

    const store = sessionsFile(dir, () => {})
    const codexConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        codexLaunches.push(opts ?? {})
        const launchedModel = opts?.providerLaunch?.codexThreadConfig?.model ?? 'gpt-6.1-terra'
        return {
          sessionId: `acp-codex-${codexLaunches.length}`,
          config: codexConfig(launchedModel),
        }
      },
      setConfigOption: async (_sid, optionId, value) => {
        codexSetConfigCalls.push({ optionId, value })
        const curModel =
          codexLaunches.at(-1)?.providerLaunch?.codexThreadConfig?.model ?? 'gpt-6.1-terra'
        return codexConfig(
          optionId === 'model' ? String(value) : curModel,
          optionId === 'reasoning_effort' ? String(value) : 'medium',
        )
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }
    const claudeConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => ({ sessionId: 'acp-claude-1', config: claudeConfig() }),
      setConfigOption: async () => claudeConfig(),
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }

    const runtimes: Record<
      string,
      { init: { capabilities: Record<string, unknown> }; connection: Partial<AgentConnection> }
    > = {
      'claude-code': {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: claudeConnection,
      },
      codex: {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: codexConnection,
      },
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    optionsStore.started('codex', codexConfig('gpt-6.1-terra'), repoDir)

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        ids: () => agentIds,
        has: (id: AgentId) => agentIds.includes(id),
        name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: (id: AgentId) => ({
          id,
          isDefault: true,
          registered: true,
          uninstalled: false,
          hidden: false,
          state: 'ready',
          capabilities: runtimes[id]!.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes[id],
        ensureReady: async (id: AgentId) => runtimes[id],
        authRequired: () => {},
        signedIn: () => {},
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
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    managers.push(sessions)

    // Spy on persisted carry.values right when handOver writes the record before attach consumes it.
    const baseSave = store.save.bind(store)
    store.save = (data) => {
      for (const rec of data.sessions) {
        if (rec?.carry) {
          observedCarries.push(rec.carry.values ? { ...rec.carry.values } : undefined)
          observedSkipRemembers.push(
            rec.carry.skipRemember ? [...rec.carry.skipRemember] : undefined,
          )
        }
      }
      baseSave(data)
    }

    // Start a session on Claude Code and finish an initial turn so switching enters handOver().
    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Initial Claude turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // 1) Switch from Claude Code to Codex with an explicit provider+model AND a conflicting bare model option.
    await sessions.switchAgent(
      {
        sessionId: created.id,
        agentId: 'codex',
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { model: 'gpt-6.1-terra', reasoning_effort: 'high' },
        content: [{ type: 'text', text: 'Continue on Astra' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    expect(observedCarries[0]).toEqual({ reasoning_effort: 'high' })
    expect(codexLaunches[0]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-b',
      model: 'gpt-6.3-astra',
    })
    expect(codexSetConfigCalls).toEqual([{ optionId: 'reasoning_effort', value: 'high' }])
    expect(sessions.summary(created.id).provider).toMatchObject({
      providerId: 'prov-b',
      model: 'gpt-6.3-astra',
    })
    expect(sessions.summary(created.id).model).toBe('gpt-6.3-astra')

    // 2) Switch provider on the same agent with a conflicting encoded model option.
    observedCarries.length = 0
    observedSkipRemembers.length = 0
    codexSetConfigCalls.length = 0
    await sessions.switchAgent(
      {
        sessionId: created.id,
        agentId: 'codex',
        provider: { providerId: 'prov-b', model: 'gpt-6.4-nova' },
        options: {
          model: encodeProviderModelChoice('prov-a', 'gpt-6.1-terra'),
          reasoning_effort: 'high',
        },
        content: [{ type: 'text', text: 'Continue on Nova' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

    // Same-agent provider handoff carries the session's displayed mode without marking it as an explicit default.
    expect(observedCarries[0]).toEqual({ mode: 'agent', reasoning_effort: 'high' })
    expect(observedSkipRemembers[0]).toContain('mode')
    expect(codexLaunches[1]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-b',
      model: 'gpt-6.4-nova',
    })
    expect(codexSetConfigCalls.some((c) => c.optionId === 'model')).toBe(false)
    expect(sessions.summary(created.id).provider).toMatchObject({
      providerId: 'prov-b',
      model: 'gpt-6.4-nova',
    })

    // 3) Switching from Claude Code to Codex with a provider-encoded option and no explicit provider.
    const encodedSession = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Second Claude session' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(encodedSession.id).status).toBe('ready'))

    observedCarries.length = 0
    await sessions.switchAgent(
      {
        sessionId: encodedSession.id,
        agentId: 'codex',
        options: {
          model: encodeProviderModelChoice('prov-b', 'gpt-6.3-astra'),
          reasoning_effort: 'high',
        },
        content: [{ type: 'text', text: 'Encoded switch to Codex' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(encodedSession.id).status).toBe('ready'))

    // Encoded model value must be decoded in carry.values (no raw kettu_provider:: token).
    expect(observedCarries[0]).toEqual({ model: 'gpt-6.3-astra', reasoning_effort: 'high' })
    expect(codexLaunches[2]?.providerLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-b',
      model: 'gpt-6.3-astra',
    })
    expect(sessions.summary(encodedSession.id).provider).toMatchObject({
      providerId: 'prov-b',
      model: 'gpt-6.3-astra',
    })
  })

  it('records EarlierAgent.provider on handOver and resumes an earlier native session only when the resolved provider matches (#7195)', async () => {
    const claudeProviderA = makeProvider({
      id: 'claude-prov-a',
      name: 'Claude Provider A',
      endpoints: { anthropic: 'https://claude-a.example.com/anthropic' },
      models: [
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    const dir = await makeTempDir('kettu-7195-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const agentIds: AgentId[] = ['claude-code', 'codex']
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': {
        bindings: [{ providerId: 'claude-prov-a', mainModel: 'claude-sonnet-4-6' }],
      },
      codex: { bindings: [] },
    }
    const key = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : id === 'codex' ? 'codex' : null),
        nameOf: (id) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => agentIds,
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
        listProviders: async () => [claudeProviderA],
        getProvider: async (id) => (id === claudeProviderA.id ? claudeProviderA : null),
        getProviderSync: (id) => (id === claudeProviderA.id ? claudeProviderA : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-7195-secret',
        importProvider: async () => claudeProviderA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const claudeConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-sonnet-4-6',
        choices: [{ value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' }],
      },
    ]
    const codexConfig = (): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [{ value: 'agent', name: 'Agent' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-6.1-terra',
        choices: [{ value: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' }],
      },
    ]

    const claudeNewCalls: string[] = []
    const claudeLoadCalls: string[] = []
    let codexCount = 0

    const claudeConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => {
        const sid = `acp-claude-${claudeNewCalls.length + 1}`
        claudeNewCalls.push(sid)
        return { sessionId: sid, config: claudeConfig() }
      },
      loadSession: async (sessionId) => {
        claudeLoadCalls.push(sessionId)
        return { config: claudeConfig() }
      },
      setConfigOption: async () => claudeConfig(),
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      closeSession: async () => {},
    }
    const codexConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => ({ sessionId: `acp-codex-${++codexCount}`, config: codexConfig() }),
      loadSession: async () => ({ config: codexConfig() }),
      setConfigOption: async () => codexConfig(),
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      closeSession: async () => {},
    }

    const runtimes: Record<
      string,
      { init: { capabilities: Record<string, unknown> }; connection: Partial<AgentConnection> }
    > = {
      'claude-code': {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: claudeConnection,
      },
      codex: {
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection: codexConnection,
      },
    }

    const store = sessionsFile(dir, () => {})
    store.save({
      version: 1,
      sessions: [
        {
          id: 'sess-legacy-default',
          agentId: 'codex',
          acpSessionId: 'acp-codex-legacy-1',
          projectPath: repoDir,
          title: 'Legacy Default',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          earlier: [{ agentId: 'claude-code', acpSessionId: 'acp-claude-legacy-1', endedAt: 'e1' }],
        },
        {
          id: 'sess-legacy-non-default',
          agentId: 'codex',
          acpSessionId: 'acp-codex-legacy-2',
          projectPath: repoDir,
          title: 'Legacy Non-Default',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          earlier: [{ agentId: 'claude-code', acpSessionId: 'acp-claude-legacy-2', endedAt: 'e1' }],
        },
      ],
    })
    await store.flush()

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        ids: () => agentIds,
        has: (id: AgentId) => agentIds.includes(id),
        name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: (id: AgentId) => ({
          id,
          isDefault: true,
          registered: true,
          uninstalled: false,
          hidden: false,
          state: 'ready',
          capabilities: runtimes[id]!.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes[id],
        ensureReady: async (id: AgentId) => runtimes[id],
        authRequired: () => {},
        signedIn: () => {},
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      agentProviders,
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
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    await sessions.load()
    managers.push(sessions)

    // 1) Non-default provider on Claude Code -> Codex -> plain switch back to Claude Code (default official):
    //    must record EarlierAgent.provider and start a fresh native session instead of resuming.
    const mismatch = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        provider: { providerId: 'claude-prov-a', model: 'claude-sonnet-4-6' },
        prompt: [{ type: 'text', text: 'Turn 1 on provider A' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(mismatch.id).status).toBe('ready'))
    expect(claudeNewCalls).toEqual(['acp-claude-1'])

    await sessions.switchAgent(
      {
        sessionId: mismatch.id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Turn 2 on Codex' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(mismatch.id).status).toBe('ready'))
    await sessions.flush()
    const savedAfterCodex = (await store.load()).sessions.find((s) => s.id === mismatch.id)
    expect(savedAfterCodex?.earlier).toHaveLength(1)
    expect(savedAfterCodex?.earlier?.[0]).toMatchObject({
      agentId: 'claude-code',
      acpSessionId: 'acp-claude-1',
      provider: {
        providerId: 'claude-prov-a',
        model: 'claude-sonnet-4-6',
        protocol: 'anthropic',
      },
    })

    await sessions.switchAgent(
      {
        sessionId: mismatch.id,
        agentId: 'claude-code',
        content: [{ type: 'text', text: 'Turn 3 back to official Claude' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(mismatch.id).status).toBe('ready'))
    expect(claudeLoadCalls).toEqual([])
    expect(claudeNewCalls).toEqual(['acp-claude-1', 'acp-claude-2'])
    expect(sessions.summary(mismatch.id).provider).toBeNull()

    // 2) Official Claude Code -> Codex -> plain switch back to Claude Code (still default official):
    //    records provider: null and resumes the earlier official native session.
    claudeNewCalls.length = 0
    claudeLoadCalls.length = 0
    const officialMatch = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Official turn 1' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))
    const officialNativeId = claudeNewCalls[0]!

    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Switch to Codex' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))
    await sessions.flush()
    const savedOfficial = (await store.load()).sessions.find((s) => s.id === officialMatch.id)
    expect(savedOfficial?.earlier?.[0]).toMatchObject({
      agentId: 'claude-code',
      acpSessionId: officialNativeId,
      provider: null,
    })

    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'claude-code',
        content: [{ type: 'text', text: 'Back to official Claude' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))
    expect(claudeLoadCalls).toEqual([officialNativeId])
    expect(claudeNewCalls).toEqual([officialNativeId])

    // 3) Legacy record without provider: resumes when resolved provider is default, starts fresh otherwise.
    claudeNewCalls.length = 0
    claudeLoadCalls.length = 0
    await sessions.switchAgent(
      {
        sessionId: 'sess-legacy-default',
        agentId: 'claude-code',
        content: [{ type: 'text', text: 'Resume legacy default' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary('sess-legacy-default').status).toBe('ready'))
    expect(claudeLoadCalls).toEqual(['acp-claude-legacy-1'])
    expect(claudeNewCalls).toEqual([])

    claudeNewCalls.length = 0
    claudeLoadCalls.length = 0
    await sessions.switchAgent(
      {
        sessionId: 'sess-legacy-non-default',
        agentId: 'claude-code',
        options: {
          model: encodeProviderModelChoice('claude-prov-a', 'claude-sonnet-4-6'),
        },
        content: [{ type: 'text', text: 'Non-default must not resume legacy' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary('sess-legacy-non-default').status).toBe('ready'))
    expect(claudeLoadCalls).toEqual([])
    expect(claudeNewCalls).toHaveLength(1)
    expect(sessions.summary('sess-legacy-non-default').provider).toMatchObject({
      providerId: 'claude-prov-a',
      model: 'claude-sonnet-4-6',
    })

    // 4) Default changes to claude-prov-a: an earlier official (provider: null) entry must NOT resume,
    //    while an earlier claude-prov-a entry DOES resume.
    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'Back to Codex before default change' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))

    persisted['claude-code'] = {
      bindings: [{ providerId: 'claude-prov-a', mainModel: 'claude-sonnet-4-6' }],
      defaultSelection: {
        kind: 'provider',
        providerId: 'claude-prov-a',
        model: 'claude-sonnet-4-6',
      },
    }

    claudeNewCalls.length = 0
    claudeLoadCalls.length = 0
    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'claude-code',
        content: [{ type: 'text', text: 'Official earlier must not resume under prov-a' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))
    expect(claudeLoadCalls).toEqual([])
    expect(claudeNewCalls).toHaveLength(1)
    const provANativeId = claudeNewCalls[0]!
    expect(sessions.summary(officialMatch.id).provider).toMatchObject({
      providerId: 'claude-prov-a',
      model: 'claude-sonnet-4-6',
    })

    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'codex',
        content: [{ type: 'text', text: 'To Codex from prov-a' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))

    claudeNewCalls.length = 0
    claudeLoadCalls.length = 0
    await sessions.switchAgent(
      {
        sessionId: officialMatch.id,
        agentId: 'claude-code',
        content: [{ type: 'text', text: 'Back to prov-a should resume' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(sessions.summary(officialMatch.id).status).toBe('ready'))
    expect(claudeLoadCalls).toEqual([provANativeId])
    expect(claudeNewCalls).toEqual([])
  })

  it('reusing a prepared session in prepare() applies resolved options instead of raw params.options (#7196)', async () => {
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { responses: 'https://prov-b.example.com/v1' },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    const dir = await makeTempDir('kettu-7196-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const agentIds: AgentId[] = ['codex']
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [{ providerId: 'prov-b', mainModel: 'gpt-6.3-astra' }],
      },
    }
    const key = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => agentIds,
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
        listProviders: async () => [providerB],
        getProvider: async (id) => (id === providerB.id ? providerB : null),
        getProviderSync: (id) => (id === providerB.id ? providerB : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-7196-secret',
        importProvider: async () => providerB,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const codexConfig = (activeModel: string, effort = 'medium'): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [{ value: 'agent', name: 'Agent' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: activeModel,
        choices: [
          { value: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
          { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: effort,
        choices: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const newSessionCalls: SessionOptions[] = []
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    let activeModel = 'gpt-6.1-terra'
    let activeEffort = 'medium'

    const codexConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        newSessionCalls.push(opts ?? {})
        activeModel = opts?.providerLaunch?.codexThreadConfig?.model ?? 'gpt-6.1-terra'
        activeEffort = 'medium'
        return {
          sessionId: `acp-codex-prep-${newSessionCalls.length}`,
          config: codexConfig(activeModel, activeEffort),
        }
      },
      setConfigOption: async (_sid, optionId, value) => {
        setConfigCalls.push({ optionId, value })
        if (optionId === 'model') activeModel = String(value)
        if (optionId === 'reasoning_effort') activeEffort = String(value)
        return codexConfig(activeModel, activeEffort)
      },
      prompt: async () => ({ stopReason: 'end_turn' as const, tokens: null, models: [] }),
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }

    const codexRuntime = {
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: codexConnection,
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    optionsStore.started('codex', codexConfig('gpt-6.1-terra'), repoDir)

    const diagnostics = new Diagnostics()
    const warnings: string[] = []
    const baseLog = diagnostics.log.bind(diagnostics)
    diagnostics.log = (level, message) => {
      if (level === 'warn') warnings.push(message)
      baseLog(level, message)
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        ids: () => agentIds,
        has: (id: AgentId) => agentIds.includes(id),
        name: () => 'Codex',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          id: 'codex' as AgentId,
          isDefault: true,
          registered: true,
          uninstalled: false,
          hidden: false,
          state: 'ready',
          capabilities: codexRuntime.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => codexRuntime,
        ensureReady: async () => codexRuntime,
        authRequired: () => {},
        signedIn: () => {},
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
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics,
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    managers.push(sessions)

    // 1) Explicit provider + stale bare model option: reusing the prepared session must strip the
    //    bare model just like the first prepare did, keeping the provider model intact.
    const first = await sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { model: 'gpt-6.1-terra', reasoning_effort: 'high' },
      },
      'win-1',
    )
    expect(newSessionCalls).toHaveLength(1)
    expect(setConfigCalls).toEqual([{ optionId: 'reasoning_effort', value: 'high' }])
    expect(first.provider).toMatchObject({ providerId: 'prov-b', model: 'gpt-6.3-astra' })
    expect(first.model).toBe('gpt-6.3-astra')

    setConfigCalls.length = 0
    const second = await sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { model: 'gpt-6.1-terra', reasoning_effort: 'medium' },
      },
      'win-1',
    )
    expect(second.id).toBe(first.id)
    expect(newSessionCalls).toHaveLength(1)
    expect(setConfigCalls).toEqual([{ optionId: 'reasoning_effort', value: 'medium' }])
    expect(second.provider).toMatchObject({ providerId: 'prov-b', model: 'gpt-6.3-astra' })
    expect(second.model).toBe('gpt-6.3-astra')

    // 2) Encoded provider/model choice in options: reuse must pass the decoded model rather than
    //    the raw encoded choice token, and must not pollute remembered official model options.
    setConfigCalls.length = 0
    warnings.length = 0
    const encodedFirst = await sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        options: {
          model: encodeProviderModelChoice('prov-b', 'gpt-6.3-astra'),
          reasoning_effort: 'high',
        },
      },
      'win-2',
    )
    expect(newSessionCalls).toHaveLength(2)

    setConfigCalls.length = 0
    warnings.length = 0
    const encodedSecond = await sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        options: {
          model: encodeProviderModelChoice('prov-b', 'gpt-6.3-astra'),
          reasoning_effort: 'medium',
        },
      },
      'win-2',
    )
    expect(encodedSecond.id).toBe(encodedFirst.id)
    expect(newSessionCalls).toHaveLength(2)
    expect(setConfigCalls).toEqual([{ optionId: 'reasoning_effort', value: 'medium' }])
    expect(warnings.some((msg) => msg.includes('kettu-provider:'))).toBe(false)
    expect(encodedSecond.provider).toMatchObject({ providerId: 'prov-b', model: 'gpt-6.3-astra' })
    expect(encodedSecond.model).toBe('gpt-6.3-astra')
    expect(optionsStore.rememberedOf('codex').model).toBeUndefined()
  })

  it('implicitly adopting an in-flight prepared session in create() applies resolved options without remembering provider models (#7211)', async () => {
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { responses: 'https://prov-b.example.com/v1' },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })

    const dir = await makeTempDir('kettu-7211-')
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })
    const agentIds: AgentId[] = ['codex']
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [{ providerId: 'prov-b', mainModel: 'gpt-6.3-astra' }],
      },
    }
    const key = randomBytes(32)
    const agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => agentIds,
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
        listProviders: async () => [providerB],
        getProvider: async (id) => (id === providerB.id ? providerB : null),
        getProviderSync: (id) => (id === providerB.id ? providerB : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-7211-secret',
        importProvider: async () => providerB,
      },
      backups: new SealedConfigBackups({
        folder: path.join(dir, 'backups'),
        ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const codexConfig = (activeModel: string, effort = 'medium'): ConfigOption[] => [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [{ value: 'agent', name: 'Agent' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: activeModel,
        choices: [
          { value: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
          { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        value: effort,
        choices: [
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const newSessionCalls: SessionOptions[] = []
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    const promptCalls: string[] = []
    let activeModel = 'gpt-6.1-terra'
    let activeEffort = 'medium'
    let initialModelOverride: string | null = null
    let pendingGate: { entered: () => void; release: Promise<void> } | null = null

    const armGate = (): { entered: Promise<void>; release: () => void } => {
      let entered!: () => void
      let release!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve
      })
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve
      })
      pendingGate = { entered, release: releasePromise }
      return { entered: enteredPromise, release }
    }

    const codexConnection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, opts) => {
        newSessionCalls.push(opts ?? {})
        if (pendingGate) {
          const gate = pendingGate
          pendingGate = null
          gate.entered()
          await gate.release
        }
        activeModel =
          initialModelOverride ?? opts?.providerLaunch?.codexThreadConfig?.model ?? 'gpt-6.1-terra'
        activeEffort = 'medium'
        return {
          sessionId: `acp-codex-adopt-${newSessionCalls.length}`,
          config: codexConfig(activeModel, activeEffort),
        }
      },
      setConfigOption: async (_sid, optionId, value) => {
        setConfigCalls.push({ optionId, value })
        if (optionId === 'model') activeModel = String(value)
        if (optionId === 'reasoning_effort') activeEffort = String(value)
        return codexConfig(activeModel, activeEffort)
      },
      prompt: async (sessionId) => {
        promptCalls.push(sessionId)
        return { stopReason: 'end_turn' as const, tokens: null, models: [] }
      },
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      closeSession: async () => {},
    }

    const codexRuntime = {
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection: codexConnection,
    }

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    optionsStore.started('codex', codexConfig('gpt-6.1-terra'), repoDir)

    const diagnostics = new Diagnostics()
    const warnings: string[] = []
    const baseLog = diagnostics.log.bind(diagnostics)
    diagnostics.log = (level, message) => {
      if (level === 'warn') warnings.push(message)
      baseLog(level, message)
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        ids: () => agentIds,
        has: (id: AgentId) => agentIds.includes(id),
        name: () => 'Codex',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          id: 'codex' as AgentId,
          isDefault: true,
          registered: true,
          uninstalled: false,
          hidden: false,
          state: 'ready',
          capabilities: codexRuntime.init.capabilities,
          limits: [],
          signIn: 'signed-in',
          account: { kind: 'account', label: 'Pro', email: 'dev@example.com' },
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => codexRuntime,
        ensureReady: async () => codexRuntime,
        authRequired: () => {},
        signedIn: () => {},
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
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics,
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          lightModel: { mode: 'small' },
        }) as never,
    })
    managers.push(sessions)

    // 1) Explicit provider + stale bare model key on first send while prepare() is in-flight:
    //    implicit adoption must strip the stale bare model and keep the provider model intact.
    const gate1 = armGate()
    const preparePromise1 = sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { model: 'gpt-6.1-terra', reasoning_effort: 'high' },
      },
      'win-1',
    )
    await gate1.entered

    const createPromise1 = sessions.create(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { model: 'gpt-6.1-terra', reasoning_effort: 'medium' },
        prompt: [{ type: 'text', text: 'Send before prepare answers' }],
      },
      'win-1',
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    gate1.release()

    const [prepared1, created1] = await Promise.all([preparePromise1, createPromise1])
    await vi.waitFor(() => expect(sessions.summary(created1.id).status).toBe('ready'))

    expect(created1.id).toBe(prepared1.id)
    expect(newSessionCalls).toHaveLength(1)
    expect(setConfigCalls).toEqual([
      { optionId: 'reasoning_effort', value: 'high' },
      { optionId: 'reasoning_effort', value: 'medium' },
    ])
    expect(created1.provider).toMatchObject({ providerId: 'prov-b', model: 'gpt-6.3-astra' })
    expect(sessions.summary(created1.id).model).toBe('gpt-6.3-astra')
    expect(promptCalls).toHaveLength(1)
    expect(optionsStore.rememberedOf('codex').model).toBeUndefined()

    // 2) Encoded provider/model choice on implicit adoption when adopt() applies the decoded model:
    //    must pass the decoded model id, emit no encoded-token warning, and never remember it.
    setConfigCalls.length = 0
    warnings.length = 0
    initialModelOverride = 'gpt-6.1-terra'
    const gate2 = armGate()
    const preparePromise2 = sessions.prepare(
      {
        agentId: 'codex',
        projectPath: repoDir,
        provider: { providerId: 'prov-b', model: 'gpt-6.3-astra' },
        options: { reasoning_effort: 'high' },
      },
      'win-2',
    )
    await gate2.entered

    const createPromise2 = sessions.create(
      {
        agentId: 'codex',
        projectPath: repoDir,
        options: {
          model: encodeProviderModelChoice('prov-b', 'gpt-6.3-astra'),
          reasoning_effort: 'medium',
        },
        prompt: [{ type: 'text', text: 'Send encoded choice before prepare answers' }],
      },
      'win-2',
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    gate2.release()

    const [prepared2, created2] = await Promise.all([preparePromise2, createPromise2])
    await vi.waitFor(() => expect(sessions.summary(created2.id).status).toBe('ready'))

    expect(created2.id).toBe(prepared2.id)
    expect(newSessionCalls).toHaveLength(2)
    expect(setConfigCalls).toEqual([
      { optionId: 'reasoning_effort', value: 'high' },
      { optionId: 'model', value: 'gpt-6.3-astra' },
      { optionId: 'reasoning_effort', value: 'medium' },
    ])
    expect(warnings.some((msg) => msg.includes('kettu-provider:'))).toBe(false)
    expect(created2.provider).toMatchObject({ providerId: 'prov-b', model: 'gpt-6.3-astra' })
    expect(sessions.summary(created2.id).model).toBe('gpt-6.3-astra')
    expect(promptCalls).toHaveLength(2)
    expect(optionsStore.rememberedOf('codex').model).toBeUndefined()
  })
})

describe('Remembered choices of a provider-backed session', () => {
  it('keeps the provider model out of the native cache when a legacy mode is picked (#8462)', async () => {
    const legacyMode: ConfigOption = {
      id: SYNTHETIC_MODE_ID,
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'ask',
      choices: [
        { value: 'ask', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
      ],
    }
    const effort: ConfigOption = {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [{ value: 'high', name: 'High' }],
    }
    const { sessions, optionsStore, repoDir } = await createTestHarness({
      agentId: 'codex',
      agentProvidersConfig: { codex: { bindings: [{ providerId: 'custom-codex' }] } },
      extraConfig: [legacyMode, effort],
    })
    optionsStore.started('codex', [legacyMode], repoDir)

    const session = await sessions.create({
      agentId: 'codex',
      projectPath: repoDir,
      provider: { providerId: 'custom-codex', model: 'custom-gpt-5' },
    })
    await sessions.setConfigOption(session.id, SYNTHETIC_MODE_ID, 'auto')

    expect(optionsStore.rememberedOf('codex')).toEqual({ [SYNTHETIC_MODE_ID]: 'auto' })
    expect(optionsStore.get('codex')?.levels).toEqual({})
  })
})

describe('Routine createRun resolves kettu-provider:* models across harnesses (#8363)', () => {
  it.each([
    {
      agentId: 'opencode' as const,
      harnessId: 'opencode' as const,
      agentName: 'OpenCode',
      effortOptionId: 'effort',
      modelId: 'workbuddy/deepseek-v4.1-flash',
      setupModelValue: 'kettu_magpie/workbuddy/deepseek-v4.1-flash',
      nativeChoices: [
        { value: 'opencode/big-pickle', name: 'opencode/big-pickle' },
        { value: 'workbuddy/deepseek-v4.1-flash', name: 'workbuddy/deepseek-v4.1-flash' },
      ],
    },
    {
      agentId: 'pi' as const,
      harnessId: 'pi' as const,
      agentName: 'Pi',
      effortOptionId: 'thought_level',
      modelId: 'workbuddy/deepseek-v4.1-flash',
      setupModelValue: 'kettu_magpie/workbuddy/deepseek-v4.1-flash',
      nativeChoices: [
        {
          value: 'magpie/workbuddy/deepseek-v4.1-flash',
          name: 'magpie/workbuddy/deepseek-v4.1-flash',
          modelId: 'workbuddy/deepseek-v4.1-flash',
        },
      ],
    },
    {
      agentId: 'claude-code' as const,
      harnessId: 'claude-code' as const,
      agentName: 'Claude Code',
      effortOptionId: 'effort',
      modelId: 'workbuddy/deepseek-v4.1-flash',
      setupModelValue: 'default',
      nativeChoices: [
        { value: 'default', name: 'Default' },
        { value: 'sonnet', name: 'Sonnet' },
      ],
    },
    {
      // A native model named like the provider's is not the provider's model (#8472).
      agentId: 'opencode' as const,
      harnessId: 'opencode' as const,
      agentName: 'OpenCode',
      effortOptionId: 'effort',
      modelId: 'gpt-5',
      setupModelValue: 'gpt-5',
      nativeChoices: [{ value: 'kettu_magpie/gpt-5', name: 'Magpie GPT-5', modelId: 'gpt-5' }],
      sentModel: 'kettu_magpie/gpt-5',
    },
    {
      // A native model named like the provider's is not the provider's model (#8472).
      agentId: 'pi' as const,
      harnessId: 'pi' as const,
      agentName: 'Pi',
      effortOptionId: 'thought_level',
      modelId: 'gpt-5',
      setupModelValue: 'gpt-5',
      nativeChoices: [{ value: 'kettu_magpie/gpt-5', name: 'Magpie GPT-5', modelId: 'gpt-5' }],
      sentModel: 'kettu_magpie/gpt-5',
    },
  ])(
    'executes createRun with encoded kettu-provider:* model and effort on $agentId without clobbering onto colliding native choices',
    async ({
      agentId,
      harnessId,
      agentName,
      effortOptionId,
      modelId,
      setupModelValue,
      nativeChoices,
      sentModel,
    }: {
      agentId: 'opencode' | 'pi' | 'claude-code'
      harnessId: 'opencode' | 'pi' | 'claude-code'
      agentName: string
      effortOptionId: string
      modelId: string
      setupModelValue: string
      nativeChoices: NonNullable<ConfigOption['choices']>
      sentModel?: string
    }) => {
      const dir = await makeTempDir(`kettu-routine-provider-${agentId}-`)
      const repoDir = path.join(dir, 'repo')
      await mkdir(repoDir, { recursive: true })

      const gateway = makeProvider({
        id: 'magpie',
        name: 'Magpie',
        isLocal: true,
        endpoints: {
          chat: 'http://127.0.0.1:4100/v1',
          anthropic: 'http://127.0.0.1:4100/anthropic',
        },
        models: [
          {
            id: modelId,
            name: 'DeepSeek V4.1 Flash',
            contextWindow: 128_000,
            reasoning: true,
            reasoningLevels: ['low', 'medium', 'high'],
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      })
      const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
        [agentId]: { bindings: [{ providerId: gateway.id }] },
      }
      const key = randomBytes(32)
      const agentProviders = new AgentProviderManager({
        agents: {
          harnessOf: (id) => (id === agentId ? harnessId : null),
          nameOf: () => agentName,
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
          listProviders: async () => [gateway],
          getProvider: async (id) => (id === gateway.id ? gateway : null),
          getProviderSync: (id) => (id === gateway.id ? gateway : null),
          listPresets: async () => [],
          readProviderKey: async () => 'sk-local',
          importProvider: async () => gateway,
        },
        backups: new SealedConfigBackups({
          folder: path.join(dir, 'backups'),
          ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
          log: () => {},
          key: () => key,
        }),
      })

      const launches: SessionOptions[] = []
      const setConfigCalls: Array<{ optionId: string; value: string | boolean }> = []
      const promptCalls: string[] = []
      let currentModel = setupModelValue
      let currentEffort = 'medium'
      const makeConfig = (): ConfigOption[] => [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: currentModel,
          choices: nativeChoices,
        },
        {
          id: effortOptionId,
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          value: currentEffort,
          choices: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ]

      const fakeConnection: Partial<AgentConnection> = {
        isClosed: false,
        hiddenSessions: true,
        newSession: async (_cwd, opts) => {
          launches.push(opts ?? {})
          return { sessionId: `acp-${launches.length}`, config: makeConfig() }
        },
        setConfigOption: async (_sid, optionId, value) => {
          setConfigCalls.push({ optionId, value })
          if (optionId === 'model') currentModel = String(value)
          if (optionId === effortOptionId) currentEffort = String(value)
          return makeConfig()
        },
        prompt: async (sid) => {
          promptCalls.push(sid)
          return { stopReason: 'end_turn' as const, tokens: null, models: [] }
        },
        cancel: async () => {},
        register: () => {},
        unregister: () => {},
        closeSession: async () => {},
      }

      const optionsStore = new AgentOptionsStore({
        file: agentOptionsFile(dir, () => {}),
        changed: () => {},
      })
      await optionsStore.load()

      const fakeRuntime = {
        init: {
          capabilities: {
            loadSession: true,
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
          name: () => agentName,
          isDisabled: () => false,
          assertEnabled: () => {},
          runningConfig: () => null,
          sessionsChanged: () => {},
          restoreConfig: (_id: string, config: unknown[]) => config,
          status: () => ({
            isDefault: true,
            capabilities: fakeRuntime.init.capabilities,
            limits: [],
            signIn: 'signed-in',
            account: null,
          }),
          whileOpening: (_id: string, start: Promise<unknown>) => start,
          runtime: () => fakeRuntime,
          ensureReady: async () => fakeRuntime,
          authRequired: () => {},
          signedIn: () => {},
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
        file: sessionsFile(dir, () => {}),
        returned: returnedFile(dir, () => {}),
        portOpen: () => true,
        threads: null,
        reportsDir: path.join(dir, 'reports'),
        diagnostics: new Diagnostics(),
        git: () => null,
        events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
        settings: () =>
          ({
            startModes: {},
            sessionTitles: false,
            lightModel: { mode: 'small' },
          }) as never,
      })
      managers.push(sessions)

      const encoded = encodeProviderModelChoice('magpie', modelId)
      const summary = await sessions.createRun({
        agentId,
        projectPath: repoDir,
        options: { model: encoded, [effortOptionId]: 'high' },
        prompt: 'Run provider routine',
        routine: { routineId: 'r-8363', runId: 'run-8363', trigger: 'manual', scheduledFor: null },
        scope: { level: 'read', web: false },
        mode: null,
      })

      expect(summary.provider).toMatchObject({
        providerId: 'magpie',
        model: modelId,
      })
      expect(launches).toHaveLength(1)
      if (harnessId === 'opencode') {
        expect(launches[0]?.providerLaunch?.opencodeProviderEntry?.modelRef).toEqual({
          providerID: 'kettu_magpie',
          id: modelId,
        })
      } else if (harnessId === 'pi') {
        expect(launches[0]?.providerLaunch?.piProvider).toMatchObject({
          providerKey: 'kettu_magpie',
          model: modelId,
        })
      } else {
        expect(launches[0]?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL).toBe(modelId)
      }
      // Must never clobber the active kettu-managed provider model onto a colliding native choice.
      expect(setConfigCalls).toEqual([
        ...(sentModel ? [{ optionId: 'model', value: sentModel }] : []),
        { optionId: effortOptionId, value: 'high' },
      ])
      await vi.waitFor(() => expect(promptCalls).toHaveLength(1))
    },
  )
})
