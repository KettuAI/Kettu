// 回归测试（#4809）：验证会话运行中预约切换模型与同协议服务商、出队前自动落地生效、
// 多次切换/切回取消、手动停止/取消队列一致性、立即发送中断切换、跨官方/跨协议拦截与失败兜底。

import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  type AgentConnection,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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

function makeProvider(
  overrides: Partial<ModelProvider> & { id: string; name: string },
): ModelProvider {
  return {
    icon: overrides.id,
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { anthropic: `https://${overrides.id}.example.com/anthropic` },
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
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'deepseek-v4.1-flash-1017',
        name: 'DeepSeek V4.1 Flash 1017',
        contextWindow: 128_000,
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

async function createHarness(options?: {
  agentId?: AgentId
  steering?: boolean
  providers?: ModelProvider[]
  /** Whether Kettu can read the windows of the providers' models. */
  knowsWindows?: boolean
  initialModel?: string
  modelChoices?: { value: string; name: string }[]
  initialMode?: string
  modeChoices?: { value: string; name: string }[]
  initialEffort?: string
  effortChoices?: { value: string; name: string }[]
  cachedOfficialConfig?: ConfigOption[]
  setConfigShouldFail?: (optionId: string, value: string | boolean) => Error | null
}) {
  const dir = await makeTempDir('kettu-queued-model-')
  const repoDir = path.join(dir, 'repo')
  await writeFile(path.join(dir, 'dummy'), '')
  const agentId: AgentId = options?.agentId ?? 'claude-code'
  const providers = options?.providers ?? [
    makeProvider({ id: 'provider-a', name: 'Provider A' }),
    makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
    }),
    makeProvider({
      id: 'openai-responses',
      name: 'OpenAI Responses',
      endpoints: { responses: 'https://api.openai.com/v1' },
    }),
  ]
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    [agentId]: {
      bindings: providers.map((p) => ({
        providerId: p.id,
        mainModel: p.models[0]?.id ?? 'claude-opus-5-5',
      })),
    },
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) =>
        id === 'claude-code' ? 'claude-code' : id === 'opencode' ? 'opencode' : null,
      nameOf: () => (agentId === 'opencode' ? 'OpenCode' : 'Claude Code'),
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
      getProvider: async (id) => providerMap.get(id) ?? null,
      ...(options?.knowsWindows ? { getProviderSync: (id) => providerMap.get(id) ?? null } : {}),
      listPresets: async () => [],
      readProviderKey: async () => 'sk-test-provider-key',
      importProvider: async () => providers[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  const choices = options?.modelChoices ?? [
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017' },
    { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  ]
  let currentModel = options?.initialModel ?? choices[0]!.value
  const modeChoices = options?.modeChoices ?? [
    { value: 'default', name: 'Default' },
    { value: 'plan', name: 'Plan' },
    { value: 'bypassPermissions', name: 'Full access' },
  ]
  let currentMode = options?.initialMode ?? 'bypassPermissions'
  const effortChoices = options?.effortChoices
  let currentEffort = options?.initialEffort ?? effortChoices?.[0]?.value
  const makeConfig = (): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: currentModel,
      choices,
    },
    ...(effortChoices && currentEffort !== undefined
      ? [
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level' as const,
            type: 'select' as const,
            value: currentEffort,
            choices: effortChoices,
          },
        ]
      : []),
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: currentMode,
      choices: modeChoices,
    },
  ]

  const events: string[] = []
  const launchHistory: SessionOptions[] = []
  const promptCalls: {
    sessionId: string
    text: string
    modelAtCall: string
    modeAtCall: string
    providerModelAtLaunch?: string
    providerBaseUrlAtLaunch?: string
    deferred: Deferred<PromptResult>
  }[] = []
  const setConfigCalls: { optionId: string; value: string | boolean }[] = []
  const steerCalls: string[] = []
  const cancelCalls: string[] = []
  const closeCalls: string[] = []
  const targets = new Map<string, SessionTarget>()
  let activeLaunch: SessionOptions | undefined

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async (_cwd, opts) => {
      activeLaunch = opts
      launchHistory.push(opts ?? {})
      events.push(
        `newSession:${opts?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL ?? 'official'}`,
      )
      return { sessionId: `acp-${launchHistory.length}`, config: makeConfig() }
    },
    resumeSession: async (acpSessionId, _cwd, opts) => {
      activeLaunch = opts
      launchHistory.push(opts ?? {})
      events.push(
        `resumeSession:${opts?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL ?? 'official'}`,
      )
      if (!opts?.providerLaunch && options?.cachedOfficialConfig) {
        const officialModel = options.cachedOfficialConfig.find((o) => o.category === 'model')
        if (officialModel && typeof officialModel.value === 'string') {
          currentModel = officialModel.value
        }
        return {
          sessionId: acpSessionId,
          config: [
            ...structuredClone(options.cachedOfficialConfig),
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              value: currentMode,
              choices: modeChoices,
            },
          ],
        }
      }
      return { sessionId: acpSessionId, config: makeConfig() }
    },
    setConfigOption: async (_acpId, optionId, value) => {
      setConfigCalls.push({ optionId, value })
      events.push(`setConfig:${optionId}=${String(value)}`)
      const err = options?.setConfigShouldFail?.(optionId, value)
      if (err) throw err
      if (optionId === 'model' && typeof value === 'string') currentModel = value
      if (optionId === 'mode' && typeof value === 'string') currentMode = value
      if (optionId === 'effort' && typeof value === 'string') currentEffort = value
      if (!activeLaunch?.providerLaunch && options?.cachedOfficialConfig) {
        return [
          ...structuredClone(options.cachedOfficialConfig).map((o) =>
            o.id === optionId ? { ...o, value } : o,
          ),
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: currentMode,
            choices: modeChoices,
          },
        ]
      }
      return makeConfig()
    },
    prompt: async (acpId, blocks: readonly PromptBlock[]) => {
      const text = blocks
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n')
        .trim()
      const d = deferred<PromptResult>()
      promptCalls.push({
        sessionId: acpId,
        text,
        modelAtCall: currentModel,
        modeAtCall: currentMode,
        providerModelAtLaunch: activeLaunch?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL,
        providerBaseUrlAtLaunch: activeLaunch?.providerLaunch?.claudeFlagEnv?.ANTHROPIC_BASE_URL,
        deferred: d,
      })
      events.push(`prompt:${text}@${currentModel}`)
      return d.promise
    },
    steer: async (_acpId, blocks: readonly PromptBlock[]) => {
      const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n')
      steerCalls.push(text)
      events.push(`steer:${text}`)
      return 'injected' as const
    },
    cancel: async (acpId) => {
      cancelCalls.push(acpId)
      events.push(`cancel:${acpId}`)
      const current = promptCalls.at(-1)
      current?.deferred.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    },
    register: (acpId, target) => {
      targets.set(acpId, target)
    },
    unregister: (acpId) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    closeSession: async (acpId) => {
      closeCalls.push(acpId)
      events.push(`closeSession:${acpId}`)
    },
  }

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  if (options?.cachedOfficialConfig) {
    optionsStore.started(agentId, structuredClone(options.cachedOfficialConfig))
  }

  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      name: () => (agentId === 'opencode' ? 'OpenCode' : 'Claude Code'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        capabilities: { steering: options?.steering === true },
        signIn: 'signed-in',
        limits: [],
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: vi.fn(),
      signedIn: vi.fn(),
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
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)

  async function startSession(provider?: {
    providerId: string
    model: string
    protocol?: 'anthropic' | 'chat' | 'responses'
  }) {
    const created = await sessions.create(
      {
        agentId,
        projectPath: repoDir,
        ...(provider !== undefined ? { provider } : {}),
      },
      'win-1',
    )
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
    })
    return created.id
  }

  function finishPrompt(index: number, stopReason: StopReason = 'end_turn') {
    promptCalls[index]!.deferred.resolve({ stopReason, tokens: null, models: [] })
  }

  return {
    sessions,
    optionsStore,
    events,
    launchHistory,
    promptCalls,
    setConfigCalls,
    steerCalls,
    cancelCalls,
    closeCalls,
    targets,
    makeConfig,
    startSession,
    finishPrompt,
  }
}

describe('SessionManager 运行中预约模型与同协议服务商切换 (#4809)', () => {
  it('运行中预约切换模型并排队发送：保持预约展示不被冲掉，回合结束后先切模型再出队执行', async () => {
    const h = await createHarness()
    const sessionId = await h.startSession()

    // 首轮运行中
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'first-turn' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.promptCalls[0]!.modelAtCall).toBe('claude-opus-5-5')

    // 运行中选择 DeepSeek 模型：不立即调用底层 setConfigOption，而是写入 pending 预约态
    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    expect(h.setConfigCalls).toHaveLength(0)

    let snap = await h.sessions.open(sessionId)
    const modelOpt = snap.session.config.find((o) => o.category === 'model')
    expect(modelOpt?.value).toBe('claude-opus-5-5')
    expect(modelOpt?.pending).toEqual({ value: 'deepseek-v4.1-flash-1017', wait: 'turn' })

    // 模拟运行中底层推送一次 config 更新，预约态绝不能被冲掉回退
    const target = h.targets.get('acp-1')
    target?.apply({
      patches: [{ op: 'session.update', changes: { config: h.makeConfig() } }],
      effects: [],
    })
    snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toEqual({
      value: 'deepseek-v4.1-flash-1017',
      wait: 'turn',
    })

    // 发送排队消息，预约态持续保留
    const queued = await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'second-queued' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toEqual({
      value: 'deepseek-v4.1-flash-1017',
      wait: 'turn',
    })

    // 结束首轮 -> 必须先完成 setConfigOption，再以 DeepSeek 模型出队执行 second-queued
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.promptCalls[1]!.text).toBe('second-queued')
    expect(h.promptCalls[1]!.modelAtCall).toBe('deepseek-v4.1-flash-1017')
    const switchIndex = h.events.indexOf('setConfig:model=deepseek-v4.1-flash-1017')
    const secondPromptIndex = h.events.indexOf('prompt:second-queued@deepseek-v4.1-flash-1017')
    expect(switchIndex).toBeGreaterThan(-1)
    expect(secondPromptIndex).toBeGreaterThan(switchIndex)

    snap = await h.sessions.open(sessionId)
    const afterModel = snap.session.config.find((o) => o.category === 'model')
    expect(afterModel?.value).toBe('deepseek-v4.1-flash-1017')
    expect(afterModel?.pending).toBeUndefined()
  })

  it('运行中连续多次切换模型以最后一次为准；切回原模型取消预约不触发无谓切换', async () => {
    const h = await createHarness()
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    // 连续切换：Opus -> Sonnet -> DeepSeek -> 仅最后一次生效
    await h.sessions.setConfigOption(sessionId, 'model', 'claude-sonnet-5-5')
    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    let snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending?.value).toBe(
      'deepseek-v4.1-flash-1017',
    )

    // 切回原模型 Opus -> 取消预约
    await h.sessions.setConfigOption(sessionId, 'model', 'claude-opus-5-5')
    snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-2' }], 'win-1')
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.setConfigCalls).toHaveLength(0)
    expect(h.promptCalls[1]!.modelAtCall).toBe('claude-opus-5-5')

    // 第二轮中再次多次切换，最终保留最后一次 DeepSeek
    await h.sessions.setConfigOption(sessionId, 'model', 'claude-sonnet-5-5')
    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-3' }], 'win-1')
    h.finishPrompt(1, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(3))

    expect(h.setConfigCalls).toEqual([{ optionId: 'model', value: 'deepseek-v4.1-flash-1017' }])
    expect(h.promptCalls[2]!.modelAtCall).toBe('deepseek-v4.1-flash-1017')
  })

  it('运行中同服务商切换不在初始列表中的自定义模型：回合结束后重连并注入新模型执行排队消息', async () => {
    const h = await createHarness({
      // 模拟底层 init.models 只有内置 Claude 模型，没有自定义 DeepSeek 模型 ID
      modelChoices: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
    })
    const sessionId = await h.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'first-provider-turn' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.promptCalls[0]!.providerModelAtLaunch).toBe('claude-opus-5-5')

    // 运行中同服务商切换为 DeepSeek V4.1 Flash 1017
    const res = await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      false,
    )
    expect(res.pending).toBe(true)

    let snap = await h.sessions.open(sessionId)
    expect(snap.session.provider?.model).toBe('claude-opus-5-5')
    expect(snap.session.pendingProvider).toEqual({
      provider: {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      sameProtocol: false,
    })

    // 排队发消息
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'queued-deepseek' }], 'win-1')

    // 结束首轮 -> 自动断开旧进程、更新 provider 为新模型并按新 providerLaunch 重连执行排队消息
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.promptCalls[1]!.text).toBe('queued-deepseek')
    expect(h.promptCalls[1]!.providerModelAtLaunch).toBe('deepseek-v4.1-flash-1017')
    snap = await h.sessions.open(sessionId)
    expect(snap.session.provider?.model).toBe('deepseek-v4.1-flash-1017')
    expect(snap.session.pendingProvider).toBeNull()
  })

  it('运行中同协议跨服务商预约生效；切回原服务商可取消预约', async () => {
    const h = await createHarness()
    const sessionId = await h.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-a' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.promptCalls[0]!.providerBaseUrlAtLaunch).toBe(
      'https://provider-a.example.com/anthropic',
    )

    // 先预约同协议切到 DeepSeek
    const queuedSwitch = await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      true,
    )
    expect(queuedSwitch.pending).toBe(true)

    // 再切回原 Provider A（取消预约）
    const cancelledSwitch = await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'claude-opus-5-5',
      },
      false,
    )
    expect(cancelledSwitch.pending).toBe(false)
    let snap = await h.sessions.open(sessionId)
    expect(snap.session.pendingProvider).toBeNull()

    // 再次预约切到 DeepSeek 并排队发消息
    await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      true,
    )
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-b' }], 'win-1')

    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.promptCalls[1]!.text).toBe('turn-b')
    expect(h.promptCalls[1]!.providerBaseUrlAtLaunch).toBe('https://api.deepseek.com/anthropic')
    expect(h.promptCalls[1]!.providerModelAtLaunch).toBe('deepseek-v4.1-flash-1017')
    snap = await h.sessions.open(sessionId)
    expect(snap.session.provider?.providerId).toBe('deepseek')
    expect(snap.session.pendingProvider).toBeNull()
  })

  it('blocks mid-turn switch back to official subscription while allowing official-to-provider and cross-protocol switches next turn', async () => {
    // 1) Claude Code provider -> official subscription while running must reject as handoff.
    const hBackToOfficial = await createHarness({ agentId: 'claude-code' })
    const sBack = await hBackToOfficial.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })
    await hBackToOfficial.sessions.queue(sBack, [{ type: 'text', text: 'provider-turn' }], 'win-1')
    await vi.waitFor(() => expect(hBackToOfficial.promptCalls).toHaveLength(1))

    await expect(hBackToOfficial.sessions.setProvider(sBack, null, true)).rejects.toThrow(
      /交接|handoff|handing off|native session/i,
    )

    const snapBack = await hBackToOfficial.sessions.open(sBack)
    expect(snapBack.session.provider?.providerId).toBe('provider-a')
    expect(snapBack.session.pendingProvider ?? null).toBeNull()

    // 2) Claude Code official -> third-party provider queues for next turn (respawn + resume).
    const hOfficial = await createHarness({ agentId: 'claude-code' })
    const s1 = await hOfficial.startSession()
    await hOfficial.sessions.queue(s1, [{ type: 'text', text: 'official-turn' }], 'win-1')
    await vi.waitFor(() => expect(hOfficial.promptCalls).toHaveLength(1))

    const queuedOfficial = await hOfficial.sessions.setProvider(
      s1,
      {
        providerId: 'deepseek',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      true,
    )
    expect(queuedOfficial.pending).toBe(true)
    await hOfficial.sessions.queue(s1, [{ type: 'text', text: 'after-official' }], 'win-1')
    hOfficial.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(hOfficial.promptCalls).toHaveLength(2))
    expect(hOfficial.promptCalls[1]!.providerBaseUrlAtLaunch).toBe(
      'https://api.deepseek.com/anthropic',
    )
    const snap1 = await hOfficial.sessions.open(s1)
    expect(snap1.session.provider?.providerId).toBe('deepseek')
    expect(snap1.session.pendingProvider ?? null).toBeNull()

    // 3) OpenCode anthropic -> responses (cross-protocol) queues for next turn and resumes.
    const hProto = await createHarness({ agentId: 'opencode' })
    const s2 = await hProto.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })
    await hProto.sessions.queue(s2, [{ type: 'text', text: 'proto-turn' }], 'win-1')
    await vi.waitFor(() => expect(hProto.promptCalls).toHaveLength(1))

    const queuedProto = await hProto.sessions.setProvider(
      s2,
      {
        providerId: 'openai-responses',
        protocol: 'responses',
        model: 'gpt-5',
      },
      false,
    )
    expect(queuedProto.pending).toBe(true)
    await hProto.sessions.queue(s2, [{ type: 'text', text: 'after-proto' }], 'win-1')
    hProto.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(hProto.promptCalls).toHaveLength(2))

    const snap2 = await hProto.sessions.open(s2)
    expect(snap2.session.provider?.providerId).toBe('openai-responses')
    expect(snap2.session.pendingProvider ?? null).toBeNull()
  })

  it('用户手动停止（Esc/cancel）后暂停队列并落地预约模型，恢复队列后按新模型执行', async () => {
    const h = await createHarness()
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-to-cancel' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'paused-item' }], 'win-1')

    await h.sessions.cancel(sessionId)

    // 预约切换已自动落地，队列保持暂停不自动发，且无残留 pending
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      expect(snap.session.status).toBe('ready')
      expect(snap.session.queuePaused).toBe(true)
      expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe(
        'deepseek-v4.1-flash-1017',
      )
      expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
    })
    expect(h.promptCalls).toHaveLength(1)

    // 用户点击恢复队列 -> 直接以新模型 DeepSeek 执行
    await h.sessions.resumeQueue(sessionId)
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    expect(h.promptCalls[1]!.text).toBe('paused-item')
    expect(h.promptCalls[1]!.modelAtCall).toBe('deepseek-v4.1-flash-1017')
  })

  it('取消排队消息（unqueue）不影响运行中的模型预约，回合结束后模型仍正常生效', async () => {
    const h = await createHarness()
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'running-turn' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    const queued = await h.sessions.queue(sessionId, [{ type: 'text', text: 'to-remove' }], 'win-1')
    await h.sessions.unqueue(sessionId, queued.itemId!)

    // 移除排队消息后预约依然在
    let snap = await h.sessions.open(sessionId)
    expect(snap.session.queue).toHaveLength(0)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending?.value).toBe(
      'deepseek-v4.1-flash-1017',
    )

    // 回合结束后预约落地生效，不发已删除的消息
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(async () => {
      snap = await h.sessions.open(sessionId)
      expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe(
        'deepseek-v4.1-flash-1017',
      )
      expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
    })
    expect(h.promptCalls).toHaveLength(1)
  })

  it('支持 steering 的会话存在运行中模型预约时，立即发送（sendNow）中断旧回合切模型后再发送，不插话旧模型', async () => {
    const h = await createHarness({ steering: true })
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'old-model-turn' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    const queued = await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'urgent-new' }],
      'win-1',
    )

    await h.sessions.sendNow(sessionId, queued.itemId!)
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.steerCalls).toHaveLength(0)
    expect(h.cancelCalls).toHaveLength(1)
    expect(h.promptCalls[1]!.text).toBe('urgent-new')
    expect(h.promptCalls[1]!.modelAtCall).toBe('deepseek-v4.1-flash-1017')
  })

  it('回合结束后落地预约模型若底层失败，暂停队列并写入错误提示，绝不静默以旧模型执行排队消息', async () => {
    const h = await createHarness({
      setConfigShouldFail: (optionId, value) =>
        optionId === 'model' && value === 'deepseek-v4.1-flash-1017'
          ? new Error('upstream rejected model')
          : null,
    })
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setConfigOption(sessionId, 'model', 'deepseek-v4.1-flash-1017')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'must-not-run-on-opus' }], 'win-1')

    h.finishPrompt(0, 'end_turn')

    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      expect(snap.session.queuePaused).toBe(true)
      expect(snap.session.queue).toHaveLength(1)
      expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
      expect(
        snap.entries.some(
          (entry) =>
            entry.kind === 'notice' &&
            entry.severity === 'error' &&
            (entry.description ?? '').includes('upstream rejected model'),
        ),
      ).toBe(true)
    })
    // 绝没有用旧模型 Opus 静默发出排队消息
    expect(h.promptCalls).toHaveLength(1)
  })

  it('switches same-provider model when idle without stale restore reverting to the first model (#5532)', async () => {
    // 1) Target model is absent from initial choices (forces letGo + resumeSession).
    // Even if the resumed session still lists the first model in choices, restoreAttachedConfig
    // must not call setConfigOption with the stale first model.
    const h = await createHarness({
      modelChoices: [
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    })
    const sessionId = await h.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.promptCalls[0]!.providerModelAtLaunch).toBe('claude-opus-5-5')
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      expect(snap.session.status).toBe('ready')
    })

    await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'deepseek-v4.1-flash-1017',
      },
      false,
    )

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-2' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    expect(h.promptCalls[1]!.providerModelAtLaunch).toBe('deepseek-v4.1-flash-1017')
    // Must never revert back to claude-opus-5-5 during restoreAttachedConfig.
    expect(
      h.setConfigCalls.some((c) => c.optionId === 'model' && c.value === 'claude-opus-5-5'),
    ).toBe(false)
    h.finishPrompt(1, 'end_turn')
  })

  it('still pushes same-provider in-place model switch even if local config already shows the target model (#5532)', async () => {
    const h = await createHarness({
      initialModel: 'claude-sonnet-5-5',
      modelChoices: [
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    })
    const sessionId = await h.startSession({
      providerId: 'provider-a',
      protocol: 'anthropic',
      model: 'claude-opus-5-5',
    })

    await h.sessions.setProvider(
      sessionId,
      {
        providerId: 'provider-a',
        protocol: 'anthropic',
        model: 'claude-sonnet-5-5',
      },
      false,
    )

    expect(h.setConfigCalls).toContainEqual({ optionId: 'model', value: 'claude-sonnet-5-5' })
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'after-switch' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.promptCalls[0]!.modelAtCall).toBe('claude-sonnet-5-5')
    h.finishPrompt(0, 'end_turn')
  })

  it('starts Claude Code again with the window of the model it goes to (#10939)', async () => {
    const h = await createHarness({ knowsWindows: true })
    const provider = { providerId: 'provider-a', protocol: 'anthropic' as const }
    const sessionId = await h.startSession({ ...provider, model: 'claude-opus-5-5' })
    const usage = { used: 50_000, size: 4_194_304, cost: null, tokens: null }
    h.targets.get('acp-1')?.apply({
      patches: [{ op: 'session.update', changes: { usage } }],
      effects: [],
    })

    await h.sessions.setProvider(sessionId, { ...provider, model: 'deepseek-v4.1-flash-1017' })
    const { session } = await h.sessions.open(sessionId)
    expect(session.usage).toMatchObject({ used: 50_000, size: 128_000 })

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'after-switch' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    expect(h.launchHistory.at(-1)?.providerLaunch?.claudeFlagEnv).toMatchObject({
      ANTHROPIC_MODEL: 'deepseek-v4.1-flash-1017',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000',
    })
    h.finishPrompt(0, 'end_turn')
  })

  it('reconciles Antigravity Neon (xhigh) <-> Carbon (high) thinking effort during running and idle switches (#6452)', async () => {
    const dir = await makeTempDir('kettu-agy-effort-switch-')
    const repoDir = path.join(dir, 'repo')
    await writeFile(path.join(dir, 'dummy'), '')

    const neonLevels: ConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'xhigh',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    }
    const carbonLevels: ConfigOption = {
      id: 'thought_level',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    }
    const modelOption = (value: string): ConfigOption => ({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value,
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    })

    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(dir, () => {}),
      changed: () => {},
    })
    await optionsStore.load()
    optionsStore.started('antigravity', [modelOption('gemini-4-neon'), neonLevels], repoDir, {
      'gemini-4-neon': neonLevels,
      'gemini-4-carbon': carbonLevels,
    })

    let currentModel = 'gemini-4-neon'
    let currentEffort = 'xhigh'
    let currentChoices = neonLevels.choices!
    let staleOnSwitch = false
    const setConfigCalls: { optionId: string; value: string | boolean }[] = []
    const prompts: Deferred<PromptResult>[] = []
    const makeLiveConfig = (): ConfigOption[] => [
      modelOption(currentModel),
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: currentEffort,
        choices: currentChoices,
      },
    ]

    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => ({ sessionId: 'agy-1', config: makeLiveConfig() }),
      resumeSession: async () => ({ config: makeLiveConfig() }),
      setConfigOption: async (_acpId, optionId, value) => {
        setConfigCalls.push({ optionId, value })
        if (optionId === 'model' && typeof value === 'string') {
          currentModel = value
          if (!staleOnSwitch) {
            currentChoices = value === 'gemini-4-neon' ? neonLevels.choices! : carbonLevels.choices!
          }
        } else if (optionId === 'thought_level' && typeof value === 'string') {
          currentEffort = value
        }
        return makeLiveConfig()
      },
      prompt: async () => {
        const d = deferred<PromptResult>()
        prompts.push(d)
        return d.promise
      },
      cancel: async () => {},
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      closeSession: async () => {},
    }
    const runtime = {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        name: () => 'Google Antigravity',
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: { steering: false }, signIn: 'signed-in', limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        authRequired: vi.fn(),
        signedIn: vi.fn(),
      } as unknown as AgentManager,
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

    const created = await sessions.create({ agentId: 'antigravity', projectPath: repoDir }, 'win-1')
    await vi.waitFor(async () => {
      const snap = await sessions.open(created.id)
      expect(snap.session.status).toBe('ready')
    })

    // 1. Start a running turn on Neon (xhigh), then switch model to Carbon while running.
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(prompts).toHaveLength(1))

    await sessions.setConfigOption(created.id, 'model', 'gemini-4-carbon')
    let snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'model')?.pending?.value).toBe(
      'gemini-4-carbon',
    )
    // Effort immediately clamps xhigh -> high and shows Carbon's [low, medium, high] choices.
    expect(snap.session.config.find((o) => o.id === 'thought_level')).toMatchObject({
      value: 'high',
      choices: carbonLevels.choices,
    })

    // Cancelling back to Neon restores Neon's original xhigh and choices cleanly.
    await sessions.setConfigOption(created.id, 'model', 'gemini-4-neon')
    snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'model')?.pending).toBeUndefined()
    expect(snap.session.config.find((o) => o.id === 'thought_level')).toMatchObject({
      value: 'xhigh',
      choices: neonLevels.choices,
    })

    // Re-queue Carbon and finish the turn: upstream leaves stale xhigh, SessionManager clamps & syncs high.
    await sessions.setConfigOption(created.id, 'model', 'gemini-4-carbon')
    prompts[0]!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () => {
      const s = await sessions.open(created.id)
      expect(s.session.status).toBe('ready')
      expect(s.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-carbon')
    })
    snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'thought_level')).toMatchObject({
      value: 'high',
      choices: carbonLevels.choices,
    })
    expect(setConfigCalls).toEqual([
      { optionId: 'model', value: 'gemini-4-carbon' },
      { optionId: 'thought_level', value: 'high' },
    ])

    // 2. Start a running turn on Carbon (high), switch to Neon while running -> exposes xhigh,
    //    and queuing thought_level=xhigh applies right after model=gemini-4-neon on turn end.
    await sessions.prompt(created.id, [{ type: 'text', text: 'turn-2' }], 'win-1')
    await vi.waitFor(() => expect(prompts).toHaveLength(2))

    await sessions.setConfigOption(created.id, 'model', 'gemini-4-neon')
    snap = await sessions.open(created.id)
    expect(
      snap.session.config.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['low', 'medium', 'high', 'xhigh'])
    await sessions.setConfigOption(created.id, 'thought_level', 'xhigh')
    snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')

    prompts[1]!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(async () => {
      const s = await sessions.open(created.id)
      expect(s.session.status).toBe('ready')
      expect(s.session.config.find((o) => o.id === 'model')?.value).toBe('gemini-4-neon')
      expect(s.session.config.find((o) => o.id === 'thought_level')?.value).toBe('xhigh')
    })

    // 3. Idle switch Neon (xhigh) -> Carbon -> Neon even when upstream returns stale effort choices.
    staleOnSwitch = true
    await sessions.setConfigOption(created.id, 'model', 'gemini-4-carbon')
    snap = await sessions.open(created.id)
    expect(snap.session.config.find((o) => o.id === 'thought_level')).toMatchObject({
      value: 'high',
      choices: carbonLevels.choices,
    })
    await sessions.setConfigOption(created.id, 'model', 'gemini-4-neon')
    snap = await sessions.open(created.id)
    expect(
      snap.session.config.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value),
    ).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('clears companion pending native model and effort switch when OpenCode cancels deferred switch back to native (#7104)', async () => {
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'kettu_provider-a/claude-opus-5-5',
      modelChoices: [
        { value: 'openai/gpt-5', name: 'openai/GPT-5' },
        { value: 'anthropic/claude-sonnet-4', name: 'anthropic/Claude Sonnet 4' },
      ],
      initialEffort: 'high',
      effortChoices: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'default', name: 'Default' },
      ],
    })
    const originalProvider = {
      providerId: 'provider-a',
      protocol: 'anthropic' as const,
      model: 'claude-opus-5-5',
    }
    const sessionId = await h.startSession(originalProvider)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    // Queue switching back to OpenCode native source + native model B (plus effort) while running.
    const queued = await h.sessions.setProvider(sessionId, null, true)
    expect(queued.pending).toBe(true)
    await h.sessions.setConfigOption(sessionId, 'model', 'openai/gpt-5')
    await h.sessions.setConfigOption(sessionId, 'effort', 'low')

    let snap = await h.sessions.open(sessionId)
    expect(snap.session.pendingProvider).toEqual({ provider: null, sameProtocol: true })
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toEqual({
      value: 'openai/gpt-5',
      wait: 'turn',
    })
    expect(snap.session.config.find((o) => o.category === 'thought_level')?.value).toBe('low')

    // Undo / revert back to the active third-party provider before the turn ends.
    const cancelled = await h.sessions.setProvider(sessionId, originalProvider, false)
    expect(cancelled).toEqual({
      applied: 'in-place',
      provider: originalProvider,
      pending: false,
    })

    snap = await h.sessions.open(sessionId)
    expect(snap.session.provider).toEqual(originalProvider)
    expect(snap.session.pendingProvider).toBeNull()
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
    expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe(
      'kettu_provider-a/claude-opus-5-5',
    )
    expect(snap.session.config.find((o) => o.category === 'thought_level')?.value).toBe('high')

    // Queue next turn and end turn 1: must NOT write native model B or detach the live connection.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-2' }], 'win-1')
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))

    expect(h.setConfigCalls).toEqual([])
    expect(h.closeCalls).toEqual([])
    expect(h.promptCalls[1]!.modelAtCall).toBe('kettu_provider-a/claude-opus-5-5')
    snap = await h.sessions.open(sessionId)
    expect(snap.session.provider).toEqual(originalProvider)
    expect(snap.session.pendingProvider).toBeNull()
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
  })

  it('drains in-flight native model config queue before OpenCode undo clears pending switch (#7104)', async () => {
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'kettu_provider-a/claude-opus-5-5',
      modelChoices: [
        { value: 'openai/gpt-5', name: 'openai/GPT-5' },
        { value: 'anthropic/claude-sonnet-4', name: 'anthropic/Claude Sonnet 4' },
      ],
    })
    const originalProvider = {
      providerId: 'provider-a',
      protocol: 'anthropic' as const,
      model: 'claude-opus-5-5',
    }
    const sessionId = await h.startSession(originalProvider)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setProvider(sessionId, null, true)
    // Fire setConfigOption and undo back-to-back without awaiting the first call.
    const modelSwitch = h.sessions.setConfigOption(sessionId, 'model', 'openai/gpt-5')
    const undoSwitch = h.sessions.setProvider(sessionId, originalProvider, false)
    const [, undoResult] = await Promise.all([modelSwitch, undoSwitch])
    expect(undoResult.pending).toBe(false)

    let snap = await h.sessions.open(sessionId)
    expect(snap.session.pendingProvider).toBeNull()
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()

    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(async () => {
      const current = await h.sessions.open(sessionId)
      expect(current.session.status).toBe('ready')
    })

    expect(h.setConfigCalls).toEqual([])
    expect(h.closeCalls).toEqual([])
    snap = await h.sessions.open(sessionId)
    expect(snap.session.provider).toEqual(originalProvider)
  })

  it('still applies deferred OpenCode switch back to native model when not cancelled (#7104)', async () => {
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'kettu_provider-a/claude-opus-5-5',
      modelChoices: [
        { value: 'openai/gpt-5', name: 'openai/GPT-5' },
        { value: 'anthropic/claude-sonnet-4', name: 'anthropic/Claude Sonnet 4' },
      ],
    })
    const originalProvider = {
      providerId: 'provider-a',
      protocol: 'anthropic' as const,
      model: 'claude-opus-5-5',
    }
    const sessionId = await h.startSession(originalProvider)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setProvider(sessionId, null, true)
    await h.sessions.setConfigOption(sessionId, 'model', 'openai/gpt-5')

    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(async () => {
      const current = await h.sessions.open(sessionId)
      expect(current.session.provider).toBeNull()
      expect(current.session.pendingProvider).toBeNull()
      expect(current.session.config.find((o) => o.category === 'model')?.value).toBe('openai/gpt-5')
      expect(current.session.config.find((o) => o.category === 'model')?.pending).toBeUndefined()
    })
    expect(h.closeCalls).toEqual(['acp-1'])
  })

  it('preserves pending official model switch on redundant setProvider(null) when already official', async () => {
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'openai/gpt-5',
      modelChoices: [
        { value: 'openai/gpt-5', name: 'openai/GPT-5' },
        { value: 'anthropic/claude-sonnet-4', name: 'anthropic/Claude Sonnet 4' },
      ],
    })
    const sessionId = await h.startSession()

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    await h.sessions.setConfigOption(sessionId, 'model', 'anthropic/claude-sonnet-4')
    const res = await h.sessions.setProvider(sessionId, null, false)
    expect(res.pending).toBe(false)

    let snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.pending).toEqual({
      value: 'anthropic/claude-sonnet-4',
      wait: 'turn',
    })

    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() =>
      expect(h.setConfigCalls).toEqual([{ optionId: 'model', value: 'anthropic/claude-sonnet-4' }]),
    )
    snap = await h.sessions.open(sessionId)
    expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe(
      'anthropic/claude-sonnet-4',
    )
  })

  it('queues switching from custom provider back to an official model during an active turn when live config only lists provider models (#11564)', async () => {
    const officialConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'openai/gpt-5',
        choices: [
          { value: 'openai/gpt-5', name: 'GPT-5' },
          { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
        ],
      },
    ]
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'kettu_provider-a/claude-opus-5-5',
      // Live session config under custom provider P1 only lists P1's model, not official models.
      modelChoices: [{ value: 'kettu_provider-a/claude-opus-5-5', name: 'Provider A Opus' }],
      initialMode: 'plan',
      cachedOfficialConfig: officialConfig,
    })
    const originalProvider = {
      providerId: 'provider-a',
      protocol: 'anthropic' as const,
      model: 'claude-opus-5-5',
    }
    const sessionId = await h.startSession(originalProvider)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    // Queue switch back to official account + official model (not listed in live provider choices)
    // and queue a follow-up prompt.
    const providerRes = await h.sessions.setProvider(sessionId, null, true)
    expect(providerRes.pending).toBe(true)
    await h.sessions.setConfigOption(sessionId, 'model', 'anthropic/claude-sonnet-4')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-2-official' }], 'win-1')

    const midSnap = await h.sessions.open(sessionId)
    expect(midSnap.session.pendingProvider).toEqual({ provider: null, sameProtocol: true })
    expect(midSnap.session.config.find((o) => o.category === 'model')?.pending).toEqual({
      value: 'anthropic/claude-sonnet-4',
      wait: 'turn',
    })

    // Turn 1 ends -> disconnects provider-a, stores official model (with keepChoice), and runs
    // queued turn-2 on the official model while keeping Plan mode.
    h.finishPrompt(0, 'end_turn')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    expect(h.promptCalls[1]!.text).toBe('turn-2-official')
    expect(h.promptCalls[1]!.modelAtCall).toBe('anthropic/claude-sonnet-4')
    expect(h.promptCalls[1]!.modeAtCall).toBe('plan')

    h.finishPrompt(1, 'end_turn')
    await vi.waitFor(async () => {
      const current = await h.sessions.open(sessionId)
      expect(current.session.status).toBe('ready')
      expect(current.session.provider).toBeNull()
      expect(current.session.config.find((o) => o.category === 'model')?.value).toBe(
        'anthropic/claude-sonnet-4',
      )
      expect(current.session.config.find((o) => o.category === 'mode')?.value).toBe('plan')
    })
  })

  it('queues official model matching cached default value and preserves queued switch if connection disconnects mid-turn (#11564)', async () => {
    const officialConfig: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'openai/gpt-5',
        choices: [
          { value: 'openai/gpt-5', name: 'GPT-5' },
          { value: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
        ],
      },
    ]
    const h = await createHarness({
      agentId: 'opencode',
      initialModel: 'kettu_provider-a/claude-opus-5-5',
      modelChoices: [{ value: 'kettu_provider-a/claude-opus-5-5', name: 'Provider A Opus' }],
      initialMode: 'plan',
      cachedOfficialConfig: officialConfig,
    })
    const originalProvider = {
      providerId: 'provider-a',
      protocol: 'anthropic' as const,
      model: 'claude-opus-5-5',
    }
    const sessionId = await h.startSession(originalProvider)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'turn-1' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    // Pick official model 'openai/gpt-5' (same as cached default value) during active turn.
    await h.sessions.setProvider(sessionId, null, true)
    await h.sessions.setConfigOption(sessionId, 'model', 'openai/gpt-5')

    // Simulate agent process crash/disconnect mid-turn via agentExited.
    const internal = h.sessions as unknown as {
      agentExited: (agentId: AgentId, info?: { code?: number }) => void
      records: Map<string, { keptChoices?: string[]; provider?: unknown }>
    }
    internal.agentExited('opencode', { code: 1 })
    // Synchronously persisted onto the record before reopen settles keptChoices.
    expect(internal.records.get(sessionId)?.keptChoices).toContain('model')
    expect(internal.records.get(sessionId)?.provider).toBeUndefined()

    // Wait for closeAll to finish and verify queued official switch + model survived.
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(sessionId)
      expect(snap.session.provider).toBeNull()
      expect(snap.session.pendingProvider ?? null).toBeNull()
      expect(snap.session.config.find((o) => o.category === 'model')?.value).toBe('openai/gpt-5')
      expect(snap.session.config.find((o) => o.category === 'mode')?.value).toBe('plan')
    })

    // Next turn attaches on official account with openai/gpt-5 and keeps Plan mode.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'after-disconnect' }], 'win-1')
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    expect(h.promptCalls[1]!.modelAtCall).toBe('openai/gpt-5')
    expect(h.promptCalls[1]!.modeAtCall).toBe('plan')
    h.finishPrompt(1, 'end_turn')
  })
})
