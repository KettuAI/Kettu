// Regression tests for #5518 and #5523:
// - #5518: Inject Kettu-managed `kettu_<id>` provider config inline from Kettu's providers store
//   when resuming Codex sessions so external edits/renames of ~/.codex/config.toml never fail with
//   "model provider kettu_<id> is no longer configured".
// - #5523: Pin provider on newly created Codex sessions inheriting defaultSelection (including
//   without legacy mainModel) or config.toml kettu_<id>; never attempt an in-place thread/resume
//   across different Codex model_providers (kettu_<a> <-> kettu_<b>, openai <-> kettu_<a>) — start
//   a fresh thread with carried context instead.

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  AgentRequestError,
  type AgentConnection,
  type HistoryMessage,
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
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'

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

function makeCodexProvider(id: string, name: string, modelId: string): ModelProvider {
  return {
    id,
    name,
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { responses: `https://${id}.example.com/v1` },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '4321' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: modelId,
        name: modelId,
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
  }
}

interface SimulatedCodexConfig {
  /** Top-level `model_provider` active in `~/.codex/config.toml` (defaults to `'openai'`). */
  activeProvider: string
  /** Provider keys defined in `~/.codex/config.toml` `[model_providers.<key>]`. */
  configuredProviders: Set<string>
  /** Whether the user is signed into official OpenAI (`codex login`). */
  signedInOpenAI: boolean
}

interface ThreadStateOnDisk {
  modelProvider: string
  model: string
  replayedUserText?: string
}

async function createCodexHarness(params?: {
  providers?: ModelProvider[]
  agentProvidersConfig?: AgentProvidersConfig
  codexConfig?: Partial<SimulatedCodexConfig>
  codexTomlText?: string
  seedSessions?: (repoDir: string) => SessionRecord[]
  seedThreadsOnDisk?: Record<string, ThreadStateOnDisk>
  seedStoredTurn?: { sessionId: string; userText: string; acpSessionId?: string }
  disableReadSessionProvider?: boolean
  deferPrompts?: boolean
}) {
  const dir = await makeTempDir('kettu-codex-resume-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })
  const codexDir = path.join(dir, '.codex')
  await mkdir(codexDir, { recursive: true })
  if (params?.codexTomlText !== undefined) {
    await writeFile(path.join(codexDir, 'config.toml'), params.codexTomlText, 'utf8')
  }

  const providerA = makeCodexProvider('op844', 'Provider A', 'gpt-5-a')
  const providerB = makeCodexProvider('844621257-qq-com', 'Provider B', 'gpt-5-b')
  const providers = params?.providers ?? [providerA, providerB]
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    codex: params?.agentProvidersConfig ?? {
      bindings: [
        { providerId: providerA.id, mainModel: 'gpt-5-a' },
        { providerId: providerB.id, mainModel: 'gpt-5-b' },
      ],
    },
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) => (id === 'codex' ? 'codex' : null),
      nameOf: () => 'Codex',
      envOf: () => ({}),
      configDirOf: () => null,
      listAgentIds: () => ['codex'],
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
      readProviderKey: async (id) => `sk-${id}`,
      importProvider: async () => providers[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  const codexConfig: SimulatedCodexConfig = {
    activeProvider: params?.codexConfig?.activeProvider ?? 'openai',
    configuredProviders: new Set(params?.codexConfig?.configuredProviders ?? ['openai']),
    signedInOpenAI: params?.codexConfig?.signedInOpenAI ?? true,
  }
  const diskThreads = new Map<string, ThreadStateOnDisk>(
    Object.entries(params?.seedThreadsOnDisk ?? {}),
  )

  const starts: { sessionId: string; modelProvider: string; options: SessionOptions }[] = []
  const resumes: {
    method: 'resumeSession' | 'loadSession'
    sessionId: string
    requestedProvider: string
    inlineProviders: string[]
    options: SessionOptions
  }[] = []
  const injectedHistory: { sessionId: string; messages: readonly HistoryMessage[] }[] = []
  const prompts: {
    sessionId: string
    modelProvider: string
    text: string
    deferred?: Deferred<PromptResult>
  }[] = []
  const targets = new Map<string, SessionTarget>()

  const resolveEffectiveCodexRequest = (options?: SessionOptions) => {
    const inlineConfig = options?.providerLaunch?.codexThreadConfig
    const inlineTable =
      inlineConfig?.config &&
      typeof inlineConfig.config.model_providers === 'object' &&
      inlineConfig.config.model_providers !== null
        ? Object.keys(inlineConfig.config.model_providers as Record<string, unknown>)
        : []
    const requestedProvider =
      inlineConfig?.modelProvider ??
      options?.codexModelProvider ??
      (options?.officialProviderIsolation ? 'openai' : codexConfig.activeProvider)
    const available = new Set<string>([
      'openai',
      ...codexConfig.configuredProviders,
      ...inlineTable,
    ])
    return { inlineConfig, inlineTable, requestedProvider, available }
  }

  const makeConfig = (model: string): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'agent',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'agent', name: 'Agent' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5-a', name: 'GPT-5 A' },
        { value: 'gpt-5-b', name: 'GPT-5 B' },
      ],
    },
  ]

  let seq = 0
  const handleResumeOrLoad = async (
    method: 'resumeSession' | 'loadSession',
    sessionId: string,
    options?: SessionOptions,
  ) => {
    const { inlineConfig, inlineTable, requestedProvider, available } =
      resolveEffectiveCodexRequest(options)
    resumes.push({
      method,
      sessionId,
      requestedProvider,
      inlineProviders: inlineTable,
      options: options ?? {},
    })
    if (!inlineConfig && requestedProvider === 'openai' && !codexConfig.signedInOpenAI) {
      throw new AgentRequestError('auth_required', 'Sign in to Codex')
    }
    const existing = diskThreads.get(sessionId)
    if (!existing) {
      throw new AgentRequestError(
        'agent_error',
        `no rollout found for thread id ${sessionId}`,
        -32002,
      )
    }
    // Enforce Codex 0.174+ provider existence check (#5518) before provider immutability (#5523).
    if (!available.has(existing.modelProvider)) {
      throw new AgentRequestError(
        'agent_error',
        `This chat uses model provider "${existing.modelProvider}", which is no longer configured. Restore this provider's configuration to continue`,
      )
    }
    if (requestedProvider !== existing.modelProvider) {
      throw new AgentRequestError(
        'agent_error',
        `failed to load configuration: Cannot change this thread's model provider from \`${existing.modelProvider}\` to \`${requestedProvider}\` on resume.`,
      )
    }
    if (method === 'loadSession' && existing.replayedUserText) {
      const target = targets.get(sessionId)
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'user',
              id: `replayed-u-${sessionId}`,
              at: 1,
              content: [{ type: 'text', text: existing.replayedUserText }],
            },
          },
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: `replayed-a-${sessionId}`,
              markdown: `Reply from ${existing.modelProvider}`,
              attachments: [],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
    }
    const model = inlineConfig?.model || existing.model
    return {
      config: makeConfig(model),
      modelProvider: existing.modelProvider,
    }
  }

  const fakeConnection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async (_cwd, options) => {
      const { inlineConfig, requestedProvider, available } = resolveEffectiveCodexRequest(options)
      if (!inlineConfig && requestedProvider === 'openai' && !codexConfig.signedInOpenAI) {
        throw new AgentRequestError('auth_required', 'Sign in to Codex')
      }
      if (!available.has(requestedProvider)) {
        throw new AgentRequestError(
          'agent_error',
          `model provider "${requestedProvider}" is not configured`,
        )
      }
      const sessionId = `thr-${++seq}`
      const model = inlineConfig?.model || 'gpt-5.4'
      diskThreads.set(sessionId, { modelProvider: requestedProvider, model })
      starts.push({ sessionId, modelProvider: requestedProvider, options: options ?? {} })
      return {
        sessionId,
        config: makeConfig(model),
        modelProvider: requestedProvider,
      }
    },
    resumeSession: async (sessionId, _cwd, options) =>
      handleResumeOrLoad('resumeSession', sessionId, options),
    loadSession: async (sessionId, _cwd, options) =>
      handleResumeOrLoad('loadSession', sessionId, options),
    ...(params?.disableReadSessionProvider
      ? {}
      : {
          readSessionProvider: async (sessionId: string) => {
            const existing = diskThreads.get(sessionId)
            return existing
              ? { modelProvider: existing.modelProvider, model: existing.model }
              : null
          },
        }),
    injectHistory: async (sessionId, messages) => {
      injectedHistory.push({ sessionId, messages })
      return true
    },
    setConfigOption: async (sessionId, optionId, value) => {
      const existing = diskThreads.get(sessionId)
      const model = optionId === 'model' ? String(value) : (existing?.model ?? 'gpt-5.4')
      if (existing && optionId === 'model') existing.model = model
      return makeConfig(model)
    },
    prompt: async (sessionId, blocks: readonly PromptBlock[]) => {
      const text = blocks
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n')
        .trim()
      const existing = diskThreads.get(sessionId)
      if (params?.deferPrompts) {
        const d = deferred<PromptResult>()
        prompts.push({
          sessionId,
          modelProvider: existing?.modelProvider ?? 'unknown',
          text,
          deferred: d,
        })
        return d.promise
      }
      prompts.push({
        sessionId,
        modelProvider: existing?.modelProvider ?? 'unknown',
        text,
      })
      return { stopReason: 'end_turn' as const, tokens: null, models: [] }
    },
    cancel: async () => {},
    register: (sessionId, target) => {
      targets.set(sessionId, target)
    },
    unregister: (sessionId) => {
      targets.delete(sessionId)
    },
    reopen: () => {},
    closeSession: async () => {},
  }

  const store = sessionsFile(dir, () => {})
  if (params?.seedSessions) {
    store.save({ version: 1, sessions: params.seedSessions(repoDir) })
    await store.flush()
  }
  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  optionsStore.started('codex', makeConfig('gpt-5.4'), repoDir)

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
      name: () => 'Codex',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        isDefault: true,
        capabilities: fakeRuntime.init.capabilities,
        limits: [],
        signIn: codexConfig.signedInOpenAI ? 'signed-in' : 'required',
        account: codexConfig.signedInOpenAI ? null : { kind: 'none', label: '', email: null },
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => fakeRuntime,
      ensureReady: async () => fakeRuntime,
      authRequired: vi.fn(),
      signedIn: vi.fn(),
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
    threads: params?.seedStoredTurn
      ? ({
          load: async (id: string) => {
            if (id !== params.seedStoredTurn!.sessionId) return null
            return {
              head: {
                agentId: 'codex',
                acpSessionId: params.seedStoredTurn!.acpSessionId ?? 'drifted-direct-a',
                projectPath: repoDir,
              },
              session: {
                config: makeConfig('gpt-5-a'),
                commands: [],
                usage: null,
              },
              entries: [
                {
                  pos: 0,
                  entry: {
                    kind: 'user',
                    id: 'stored-u-1',
                    at: 1,
                    content: [{ type: 'text', text: params.seedStoredTurn!.userText }],
                  },
                },
                {
                  pos: 1,
                  entry: {
                    kind: 'agent',
                    id: 'stored-a-1',
                    markdown: 'Stored reply from A',
                    attachments: [],
                    streaming: false,
                  },
                },
              ],
              setAside: [],
            }
          },
          save: async () => {},
          write: async () => {},
          checkpoint: async () => {},
          page: async () => null,
          delete: async () => {},
          flush: async () => {},
        } as never)
      : null,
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
    store,
    dir,
    codexDir,
    repoDir,
    providerA,
    providerB,
    codexConfig,
    diskThreads,
    starts,
    resumes,
    injectedHistory,
    prompts,
  }
}

describe('Codex resume provider injection (#5518) and provider switch isolation (#5523)', () => {
  it('A -> A: pins defaultSelection provider (even without legacy mainModel) so switching default provider never drifts resume', async () => {
    const h = await createCodexHarness({
      agentProvidersConfig: { bindings: [] },
      codexConfig: {
        activeProvider: 'kettu_op844',
        configuredProviders: new Set(['kettu_op844']),
        signedInOpenAI: false,
      },
    })
    await h.agentProviders.setSelectedProviders('codex', [
      { providerId: h.providerA.id },
      { providerId: h.providerB.id },
    ])
    // Clear legacy mainModel on binding and set defaultSelection without model.
    await h.agentProviders.updateBinding('codex', { providerId: h.providerA.id, mainModel: '' })
    await h.agentProviders.setDefaultSelection('codex', {
      kind: 'provider',
      providerId: h.providerA.id,
    })

    const created = await h.sessions.create({ agentId: 'codex', projectPath: h.repoDir }, 'win-1')
    expect(created.provider).toMatchObject({
      providerId: h.providerA.id,
      model: 'gpt-5-a',
      protocol: 'responses',
    })
    expect(h.starts[0]?.modelProvider).toBe('kettu_op844')
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'first turn on A' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    // Switch default provider to B and remove kettu_op844 from external config.toml.
    await h.agentProviders.setDefaultSelection('codex', {
      kind: 'provider',
      providerId: h.providerB.id,
      model: 'gpt-5-b',
    })
    h.codexConfig.activeProvider = 'kettu_844621257-qq-com'
    h.codexConfig.configuredProviders = new Set(['kettu_844621257-qq-com'])

    // Close and resume session A -> injects kettu_op844 inline and resumes cleanly (A -> A).
    await h.sessions.close(created.id)
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'second turn on A' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    expect(h.resumes.at(-1)).toMatchObject({
      sessionId: h.starts[0]!.sessionId,
      requestedProvider: 'kettu_op844',
      inlineProviders: ['kettu_op844'],
    })
    expect(h.prompts[1]?.modelProvider).toBe('kettu_op844')
  })

  it('B -> B: resumes cleanly when ~/.codex/config.toml provider section is edited/renamed externally (#5518)', async () => {
    const h = await createCodexHarness({
      agentProvidersConfig: {
        bindings: [{ providerId: '844621257-qq-com', mainModel: 'gpt-5-b' }],
        defaultSelection: {
          kind: 'provider',
          providerId: '844621257-qq-com',
          model: 'gpt-5-b',
        },
      },
      codexConfig: {
        activeProvider: 'my_renamed_custom',
        configuredProviders: new Set(['my_renamed_custom']),
        signedInOpenAI: false,
      },
      codexTomlText:
        'model_provider = "my_renamed_custom"\n[model_providers.my_renamed_custom]\nbase_url = "https://external.example/v1"\nrequires_openai_auth = false\n',
    })

    const created = await h.sessions.create({ agentId: 'codex', projectPath: h.repoDir }, 'win-1')
    expect(created.provider?.providerId).toBe('844621257-qq-com')
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'hello on B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    await h.sessions.close(created.id)
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'resume B after config.toml edit' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    expect(h.resumes.at(-1)).toMatchObject({
      sessionId: h.starts[0]!.sessionId,
      requestedProvider: 'kettu_844621257-qq-com',
      inlineProviders: ['kettu_844621257-qq-com'],
    })
    expect(h.prompts[1]?.modelProvider).toBe('kettu_844621257-qq-com')
  })

  it('B -> B (legacy unpinned session): restores kettu_<id> from Kettu store via readSessionProvider and via error fallback, and rejects deleted providers (#5518)', async () => {
    // 1) Legacy unpinned session with readSessionProvider available + no OpenAI sign-in.
    const hProactive = await createCodexHarness({
      codexConfig: {
        activeProvider: 'my_custom',
        configuredProviders: new Set(['my_custom']),
        signedInOpenAI: false,
      },
      seedThreadsOnDisk: {
        'legacy-b-1': {
          modelProvider: 'kettu_844621257-qq-com',
          model: 'gpt-5-b',
          replayedUserText: 'prior turn',
        },
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-legacy-b-1',
          agentId: 'codex',
          acpSessionId: 'legacy-b-1',
          projectPath: repoDir,
          title: 'Legacy B',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })

    const opened = await hProactive.sessions.open('sess-legacy-b-1')
    expect(opened.session.status).toBe('ready')
    expect(opened.session.provider).toMatchObject({
      providerId: '844621257-qq-com',
      model: 'gpt-5-b',
    })
    expect(hProactive.resumes).toHaveLength(1)
    expect(hProactive.resumes[0]).toMatchObject({
      requestedProvider: 'kettu_844621257-qq-com',
      inlineProviders: ['kettu_844621257-qq-com'],
    })

    // 2) Legacy unpinned session when readSessionProvider is unavailable -> recovers via error parser.
    const hFallback = await createCodexHarness({
      disableReadSessionProvider: true,
      codexConfig: {
        activeProvider: 'my_custom',
        configuredProviders: new Set(['my_custom']),
        signedInOpenAI: true,
      },
      seedThreadsOnDisk: {
        'legacy-b-2': {
          modelProvider: 'kettu_844621257-qq-com',
          model: 'gpt-5-b',
          replayedUserText: 'prior turn',
        },
        'legacy-deleted': {
          modelProvider: 'kettu_deleted-provider',
          model: 'gpt-5-x',
          replayedUserText: 'deleted provider turn',
        },
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-legacy-b-2',
          agentId: 'codex',
          acpSessionId: 'legacy-b-2',
          projectPath: repoDir,
          title: 'Legacy B Fallback',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
        {
          id: 'sess-deleted-provider',
          agentId: 'codex',
          acpSessionId: 'legacy-deleted',
          projectPath: repoDir,
          title: 'Deleted Provider Session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })

    const openedFallback = await hFallback.sessions.open('sess-legacy-b-2')
    expect(openedFallback.session.status).toBe('ready')
    expect(openedFallback.session.provider).toMatchObject({
      providerId: '844621257-qq-com',
      model: 'gpt-5-b',
    })
    expect(hFallback.resumes).toHaveLength(2)
    expect(hFallback.resumes[1]).toMatchObject({
      requestedProvider: 'kettu_844621257-qq-com',
      inlineProviders: ['kettu_844621257-qq-com'],
    })

    // 3) Provider actually deleted from Kettu store fails cleanly without retry loop.
    const openedDeleted = await hFallback.sessions.open('sess-deleted-provider')
    expect(openedDeleted.session.status).toBe('failed')
    expect(openedDeleted.session.error?.message).toMatch(/kettu_deleted-provider/)
    expect(hFallback.resumes.filter((r) => r.sessionId === 'legacy-deleted')).toHaveLength(1)
  })

  it('pins record.provider on newly created Codex session when Codex inherits kettu_<id> from config.toml (#5518, #5523)', async () => {
    const h = await createCodexHarness({
      codexConfig: {
        activeProvider: 'kettu_op844',
        configuredProviders: new Set(['kettu_op844']),
        signedInOpenAI: false,
      },
    })

    const created = await h.sessions.create({ agentId: 'codex', projectPath: h.repoDir }, 'win-1')
    expect(created.provider).toMatchObject({
      providerId: 'op844',
      protocol: 'responses',
    })

    // External edit removes kettu_op844 from config.toml; resume still succeeds via pinned provider.
    h.codexConfig.activeProvider = 'my_custom'
    h.codexConfig.configuredProviders = new Set(['my_custom'])
    await h.sessions.close(created.id)
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'after config edit' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.resumes.at(-1)).toMatchObject({
      requestedProvider: 'kettu_op844',
      inlineProviders: ['kettu_op844'],
    })
  })

  it('A -> B: switching Codex session across different kettu_<id> providers starts a fresh thread with carried context instead of mismatched thread/resume (#5523)', async () => {
    const h = await createCodexHarness({
      codexConfig: {
        activeProvider: 'openai',
        configuredProviders: new Set(['openai']),
        signedInOpenAI: false,
      },
    })

    const created = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: h.providerA.id, model: 'gpt-5-a', protocol: 'responses' },
      },
      'win-1',
    )
    const threadA = h.starts[0]!.sessionId
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn 1 on A' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.prompts[0]).toMatchObject({ sessionId: threadA, modelProvider: 'kettu_op844' })

    // Switch A -> B (both use responses protocol).
    await h.sessions.setProvider(
      created.id,
      { providerId: h.providerB.id, model: 'gpt-5-b', protocol: 'responses' },
      true,
    )
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'turn 2 on B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    // Must never call thread/resume on threadA with kettu_844621257-qq-com.
    expect(h.resumes).toHaveLength(0)
    expect(h.starts).toHaveLength(2)
    expect(h.starts[1]?.modelProvider).toBe('kettu_844621257-qq-com')
    expect(h.prompts[1]).toMatchObject({
      sessionId: h.starts[1]!.sessionId,
      modelProvider: 'kettu_844621257-qq-com',
    })
    expect(h.injectedHistory).toHaveLength(1)
    expect(h.injectedHistory[0]?.sessionId).toBe(h.starts[1]!.sessionId)
    expect(h.injectedHistory[0]?.messages.some((m) => m.text.includes('turn 1 on A'))).toBe(true)
  })

  it('A -> B (mid-turn queued switch): finishes turn on A then hands off to fresh thread on B (#5523)', async () => {
    const h = await createCodexHarness({
      deferPrompts: true,
      codexConfig: {
        activeProvider: 'openai',
        configuredProviders: new Set(['openai']),
        signedInOpenAI: false,
      },
    })

    const created = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: h.providerA.id, model: 'gpt-5-a', protocol: 'responses' },
      },
      'win-1',
    )
    await h.sessions.queue(created.id, [{ type: 'text', text: 'running on A' }], 'win-1')
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    const queuedSwitch = await h.sessions.setProvider(
      created.id,
      { providerId: h.providerB.id, model: 'gpt-5-b', protocol: 'responses' },
      true,
    )
    expect(queuedSwitch.pending).toBe(true)
    await h.sessions.queue(created.id, [{ type: 'text', text: 'queued for B' }], 'win-1')

    h.prompts[0]!.deferred!.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    expect(h.resumes).toHaveLength(0)
    expect(h.starts).toHaveLength(2)
    expect(h.starts[1]?.modelProvider).toBe('kettu_844621257-qq-com')
    expect(h.prompts[1]?.modelProvider).toBe('kettu_844621257-qq-com')
    expect(h.injectedHistory).toHaveLength(1)
  })

  it('A -> B (pre-existing drifted record): handles both missing-A (#5518) and A+B mismatch (#5523) via clean fresh thread handoff without retry dead-loop', async () => {
    // Table row 2 (only B configured -> #5518 missing A) AND table row 3 (A and B both configured -> #5523 mismatch).
    for (const configured of [
      new Set(['kettu_844621257-qq-com']),
      new Set(['kettu_op844', 'kettu_844621257-qq-com']),
    ]) {
      const h = await createCodexHarness({
        codexConfig: {
          activeProvider: 'kettu_844621257-qq-com',
          configuredProviders: configured,
          signedInOpenAI: false,
        },
        seedThreadsOnDisk: {
          'drifted-thr-a': {
            modelProvider: 'kettu_op844',
            model: 'gpt-5-a',
            replayedUserText: 'history from A',
          },
        },
        seedSessions: (repoDir) => [
          {
            id: 'sess-drifted',
            agentId: 'codex',
            acpSessionId: 'drifted-thr-a',
            projectPath: repoDir,
            title: 'Drifted Session',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: 1,
            parentId: null,
            origin: 'user',
            description: null,
            branch: null,
            provider: {
              providerId: '844621257-qq-com',
              model: 'gpt-5-b',
              protocol: 'responses',
            },
          },
        ],
      })

      // Opening uncached drifted session replays history under A and detaches for handoff to B.
      const snap = await h.sessions.open('sess-drifted')
      expect(snap.session.status).toBe('closed')
      expect(snap.session.provider?.providerId).toBe('844621257-qq-com')
      expect(snap.entries.some((e) => e.kind === 'user')).toBe(true)

      // Next turn runs on a fresh Codex thread under B with full replayed history injected.
      await h.sessions.prompt('sess-drifted', [{ type: 'text', text: 'continue on B' }])
      await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
      expect(h.prompts[0]?.modelProvider).toBe('kettu_844621257-qq-com')
      expect(h.injectedHistory).toHaveLength(1)
      expect(h.injectedHistory[0]?.messages.some((m) => m.text.includes('history from A'))).toBe(
        true,
      )
    }

    // Also verify direct attachStored recovery (prompting a cached drifted session via resumeSession).
    const hAttach = await createCodexHarness({
      codexConfig: {
        activeProvider: 'kettu_844621257-qq-com',
        configuredProviders: new Set(['kettu_op844', 'kettu_844621257-qq-com']),
        signedInOpenAI: false,
      },
      seedThreadsOnDisk: {
        'drifted-direct-a': {
          modelProvider: 'kettu_op844',
          model: 'gpt-5-a',
        },
      },
      seedStoredTurn: {
        sessionId: 'sess-drifted-direct',
        userText: 'cached turn from A',
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-drifted-direct',
          agentId: 'codex',
          acpSessionId: 'drifted-direct-a',
          projectPath: repoDir,
          title: 'Drifted Direct Attach',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: {
            providerId: '844621257-qq-com',
            model: 'gpt-5-b',
            protocol: 'responses',
          },
        },
      ],
    })
    await hAttach.sessions.prompt('sess-drifted-direct', [{ type: 'text', text: 'send on B' }])
    await vi.waitFor(() => expect(hAttach.prompts).toHaveLength(1))
    expect(hAttach.prompts[0]?.modelProvider).toBe('kettu_844621257-qq-com')
    expect(hAttach.resumes).toHaveLength(1)
    expect(hAttach.resumes[0]?.method).toBe('resumeSession')
    expect(hAttach.starts).toHaveLength(1)
    expect(hAttach.injectedHistory).toHaveLength(1)
    expect(
      hAttach.injectedHistory[0]?.messages.some((m) => m.text.includes('cached turn from A')),
    ).toBe(true)
  })

  it('openai -> kettu_<id>: switches from official openai to custom kettu provider via fresh thread with carried context (#5523)', async () => {
    const h = await createCodexHarness({
      codexConfig: {
        activeProvider: 'openai',
        configuredProviders: new Set(['openai']),
        signedInOpenAI: true,
      },
    })

    const created = await h.sessions.create(
      { agentId: 'codex', projectPath: h.repoDir, provider: null },
      'win-1',
    )
    expect(created.provider).toBeNull()
    expect(h.starts[0]?.modelProvider).toBe('openai')

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'official turn 1' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    await h.sessions.setProvider(
      created.id,
      { providerId: h.providerA.id, model: 'gpt-5-a', protocol: 'responses' },
      true,
    )
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'custom turn 2' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    expect(h.resumes).toHaveLength(0)
    expect(h.starts).toHaveLength(2)
    expect(h.starts[1]?.modelProvider).toBe('kettu_op844')
    expect(h.prompts[1]?.modelProvider).toBe('kettu_op844')
    expect(h.injectedHistory).toHaveLength(1)
    expect(h.injectedHistory[0]?.messages.some((m) => m.text.includes('official turn 1'))).toBe(
      true,
    )
  })

  it('kettu_<id> -> openai: switches from custom kettu provider to official openai cleanly even when config.toml has kettu_<id> (#5523)', async () => {
    const h = await createCodexHarness({
      codexConfig: {
        activeProvider: 'kettu_op844',
        configuredProviders: new Set(['kettu_op844']),
        signedInOpenAI: true,
      },
      codexTomlText:
        'model_provider = "kettu_op844"\n[model_providers.kettu_op844]\nbase_url = "https://op844.example.com/v1"\nrequires_openai_auth = false\n',
    })

    const created = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: h.providerA.id, model: 'gpt-5-a', protocol: 'responses' },
      },
      'win-1',
    )
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'custom turn 1' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.prompts[0]?.modelProvider).toBe('kettu_op844')

    // 1) Switch via setProvider(null) -> must NOT resume kettu_op844 thread; starts fresh openai thread.
    await h.sessions.setProvider(created.id, null)
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'official turn 2' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    expect(h.resumes).toHaveLength(0)
    expect(h.starts).toHaveLength(2)
    expect(h.starts[1]?.modelProvider).toBe('openai')
    expect(h.prompts[1]?.modelProvider).toBe('openai')
    expect(h.injectedHistory).toHaveLength(1)
    expect(h.injectedHistory[0]?.messages.some((m) => m.text.includes('custom turn 1'))).toBe(true)

    // 2) Official openai thread resumed later while config.toml has a different model_provider preserves openai.
    await h.sessions.close(created.id)
    h.codexConfig.activeProvider = 'my_custom'
    h.codexConfig.configuredProviders = new Set(['my_custom'])
    await writeFile(
      path.join(h.codexDir, 'config.toml'),
      'model_provider = "my_custom"\n[model_providers.my_custom]\nbase_url = "https://custom.example/v1"\n',
      'utf8',
    )
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'official turn 3' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(3))
    expect(h.prompts[2]?.modelProvider).toBe('openai')

    // 3) Switch kettu_<id> -> openai via switchAgent({ provider: null }) while config.toml has kettu_<id>.
    await writeFile(
      path.join(h.codexDir, 'config.toml'),
      'model_provider = "kettu_op844"\n[model_providers.kettu_op844]\nbase_url = "https://op844.example.com/v1"\nrequires_openai_auth = false\n',
      'utf8',
    )
    h.codexConfig.activeProvider = 'kettu_op844'
    h.codexConfig.configuredProviders = new Set(['kettu_op844'])
    const custom2 = await h.sessions.create(
      {
        agentId: 'codex',
        projectPath: h.repoDir,
        provider: { providerId: h.providerA.id, model: 'gpt-5-a', protocol: 'responses' },
      },
      'win-1',
    )
    await h.sessions.prompt(custom2.id, [{ type: 'text', text: 'custom handoff turn 1' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(4))
    await h.sessions.switchAgent({
      sessionId: custom2.id,
      agentId: 'codex',
      provider: null,
      content: [{ type: 'text', text: 'official via switchAgent' }],
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(5))
    expect(h.prompts[4]?.modelProvider).toBe('openai')
  })

  it('recovers when a deleted custom kettu_<id> provider session switches back to official OpenAI without terminal isolation (#5896)', async () => {
    // Legacy/unpinned Codex chat on disk bound to deleted kettu_danew, with no terminal.enabled
    // and no kettu_* in config.toml (shouldIsolateOfficialCodex === false).
    const h = await createCodexHarness({
      providers: [makeCodexProvider('844621257-qq-com', 'Provider B', 'gpt-5-b')],
      agentProvidersConfig: { bindings: [] },
      codexConfig: {
        activeProvider: 'openai',
        configuredProviders: new Set(['openai']),
        signedInOpenAI: true,
      },
      disableReadSessionProvider: true,
      seedThreadsOnDisk: {
        'thr-danew-1': { modelProvider: 'kettu_danew', model: 'gpt-5-danew' },
        'thr-danew-2': { modelProvider: 'kettu_danew', model: 'gpt-5-danew' },
        'thr-danew-3': { modelProvider: 'kettu_danew', model: 'gpt-5-danew' },
      },
      seedStoredTurn: {
        sessionId: 'sess-danew-cached',
        acpSessionId: 'thr-danew-3',
        userText: 'prior turn on danew',
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-danew-official',
          agentId: 'codex',
          acpSessionId: 'thr-danew-1',
          projectPath: repoDir,
          title: 'Danew Chat 1',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
        {
          id: 'sess-danew-direct-model',
          agentId: 'codex',
          acpSessionId: 'thr-danew-2',
          projectPath: repoDir,
          title: 'Danew Chat 2',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: { providerId: 'danew', model: 'gpt-5-danew', protocol: 'responses' },
        },
        {
          id: 'sess-danew-cached',
          agentId: 'codex',
          acpSessionId: 'thr-danew-3',
          projectPath: repoDir,
          title: 'Danew Chat Cached',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        },
      ],
    })

    // 1) Opening before switching still reports the missing provider clearly.
    const failedOpen = await h.sessions.open('sess-danew-official')
    expect(failedOpen.session.status).toBe('failed')
    expect(failedOpen.session.error?.message).toMatch(/kettu_danew/)

    // 2) Switching back to official OpenAI via setProvider(null) + setConfigOption recovers cleanly.
    await h.sessions.setProvider('sess-danew-official', null)
    await h.sessions.setConfigOption('sess-danew-official', 'model', 'gpt-5.4')
    await h.sessions.prompt('sess-danew-official', [{ type: 'text', text: 'continue on official' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.prompts[0]?.modelProvider).toBe('openai')

    // 3) Cached history session: switching back to official carries conversation into fresh openai thread.
    await h.sessions.setProvider('sess-danew-cached', null)
    await h.sessions.setConfigOption('sess-danew-cached', 'model', 'gpt-5.4')
    await h.sessions.prompt('sess-danew-cached', [{ type: 'text', text: 'continue with carry' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]?.modelProvider).toBe('openai')
    expect(h.injectedHistory).toHaveLength(1)
    expect(h.injectedHistory[0]?.messages.some((m) => m.text.includes('prior turn on danew'))).toBe(
      true,
    )

    // 4) Direct model switch via setConfigOption when the previously bound custom provider was deleted.
    await h.sessions.setConfigOption('sess-danew-direct-model', 'model', 'gpt-5.4')
    await h.sessions.prompt('sess-danew-direct-model', [{ type: 'text', text: 'direct official' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(3))
    expect(h.prompts[2]?.modelProvider).toBe('openai')
  })

  it('recovers when a deleted custom kettu_<id> provider session switches to another configured provider on both live and cold open (#5896)', async () => {
    const providerB = makeCodexProvider('844621257-qq-com', 'Provider B', 'gpt-5-b')
    const h = await createCodexHarness({
      providers: [providerB],
      agentProvidersConfig: {
        bindings: [{ providerId: providerB.id, mainModel: 'gpt-5-b' }],
      },
      codexConfig: {
        activeProvider: 'openai',
        configuredProviders: new Set(['openai']),
        signedInOpenAI: false,
      },
      disableReadSessionProvider: true,
      seedThreadsOnDisk: {
        'thr-deleted-a': { modelProvider: 'kettu_danew', model: 'gpt-5-danew' },
        'thr-deleted-cold': { modelProvider: 'kettu_danew', model: 'gpt-5-danew' },
      },
      seedStoredTurn: {
        sessionId: 'sess-deleted-to-b',
        acpSessionId: 'thr-deleted-a',
        userText: 'earlier context before credits ran out',
      },
      seedSessions: (repoDir) => [
        {
          id: 'sess-deleted-to-b',
          agentId: 'codex',
          acpSessionId: 'thr-deleted-a',
          projectPath: repoDir,
          title: 'Switch To Provider B',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          provider: { providerId: 'danew', model: 'gpt-5-danew', protocol: 'responses' },
        },
        {
          id: 'sess-cold-switched',
          agentId: 'codex',
          acpSessionId: 'thr-deleted-cold',
          projectPath: repoDir,
          title: 'Cold Open Switched To B',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          imported: true,
          provider: { providerId: providerB.id, model: 'gpt-5-b', protocol: 'responses' },
        },
      ],
    })

    // 1) Switch from deleted danew to Provider B via setProvider -> starts fresh thread on B with carried history.
    await h.sessions.setProvider(
      'sess-deleted-to-b',
      { providerId: providerB.id, model: 'gpt-5-b', protocol: 'responses' },
      true,
    )
    await h.sessions.prompt('sess-deleted-to-b', [{ type: 'text', text: 'continue on B' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    expect(h.prompts[0]?.modelProvider).toBe('kettu_844621257-qq-com')
    expect(h.injectedHistory).toHaveLength(1)
    expect(
      h.injectedHistory[0]?.messages.some((m) =>
        m.text.includes('earlier context before credits ran out'),
      ),
    ).toBe(true)

    // 2) Cold open() on a session already targeting Provider B while its old disk thread used deleted kettu_danew.
    const opened = await h.sessions.open('sess-cold-switched')
    expect(opened.session.status).toBe('ready')
    expect(opened.session.provider?.providerId).toBe(providerB.id)
    await h.sessions.prompt('sess-cold-switched', [{ type: 'text', text: 'send after cold open' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]?.modelProvider).toBe('kettu_844621257-qq-com')
  })
})
