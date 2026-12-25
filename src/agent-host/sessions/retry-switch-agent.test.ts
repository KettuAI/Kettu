// Regression tests for retryWithSwitchAgent inheriting custom providers via providerFor(),
// awaiting live.applyingPendingSwitch, guarding via userActions.during, and preserving permission
// modes (#11565, #11563).

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  AgentRequestError,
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
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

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

const CLAUDE_ID = 'claude-code' as AgentId
const OPENCODE_ID = 'opencode' as AgentId

function makeProvider(id: string, modelId: string): ModelProvider {
  return {
    id,
    name: `Provider ${id}`,
    icon: id,
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: { anthropic: `https://${id}.example.com/anthropic` },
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

async function createRetrySwitchHarness(options?: {
  settings?: Partial<HostSettings>
  onCloseSession?: (agentId: AgentId, acpId: string) => Promise<void> | void
  onPrompt?: (
    agentId: AgentId,
    acpId: string,
    text: string,
    attach: SessionOptions,
    config: ConfigOption[],
  ) => Promise<PromptResult>
}) {
  const dir = await makeTempDir('kettu-retry-switch-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  const providers = [makeProvider('shared-prov', 'shared-model'), makeProvider('prov-b', 'model-b')]
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    [CLAUDE_ID]: {
      bindings: [
        { providerId: 'shared-prov', mainModel: 'shared-model' },
        { providerId: 'prov-b', mainModel: 'model-b' },
      ],
    },
    [OPENCODE_ID]: {
      bindings: [{ providerId: 'shared-prov', mainModel: 'shared-model' }],
    },
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) => (id === OPENCODE_ID ? 'opencode' : 'claude-code'),
      nameOf: (id) => (id === OPENCODE_ID ? 'OpenCode' : 'Claude Code'),
      envOf: () => ({}),
      configDirOf: () => null,
      listAgentIds: () => [CLAUDE_ID, OPENCODE_ID],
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
      getProviderSync: (id) => providerMap.get(id) ?? null,
      listPresets: async () => [],
      readProviderKey: async () => 'sk-fake-key',
      importProvider: async () => providers[0]!,
    },
    backups: new SealedConfigBackups({
      folder: path.join(dir, 'backups'),
      ledger: configBackupsLedgerFile(path.join(dir, 'backups.json'), () => {}),
      log: () => {},
      key: () => key,
    }),
  })

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const sessionConfigs = new Map<string, ConfigOption[]>()
  const sessionLaunches = new Map<string, SessionOptions>()
  const launchCalls: { agentId: AgentId; acpId: string; attach: SessionOptions }[] = []
  const promptCalls: {
    agentId: AgentId
    acpId: string
    text: string
    attach: SessionOptions
    config: ConfigOption[]
  }[] = []

  const emitReply = (target: SessionTarget | undefined, markdown: string) => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const baseConfig = (agentId: AgentId): ConfigOption[] =>
    agentId === CLAUDE_ID
      ? [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'acceptEdits',
            choices: [
              { value: 'default', name: 'Ask' },
              { value: 'acceptEdits', name: 'Accept edits' },
              { value: 'plan', name: 'Plan' },
              { value: 'bypassPermissions', name: 'Full access' },
            ],
          },
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'claude-sonnet-4-6',
            choices: [
              { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
              { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
            ],
          },
        ]
      : [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'openai/gpt-5',
            choices: [
              { value: 'openai/gpt-5', name: 'GPT-5' },
              { value: 'kettu_shared-prov/shared-model', name: 'Shared Model' },
            ],
          },
        ]

  const runtimeFor = (agentId: AgentId) => {
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async (_cwd, attach = {}) => {
        const acpId = `acp-${agentId}-${++acpSeq}`
        const cfg = structuredClone(baseConfig(agentId))
        sessionConfigs.set(acpId, cfg)
        sessionLaunches.set(acpId, { ...attach })
        launchCalls.push({ agentId, acpId, attach: { ...attach } })
        return { sessionId: acpId, config: structuredClone(cfg) }
      },
      resumeSession: async (acpId, _cwd, attach = {}) => {
        const cfg = structuredClone(sessionConfigs.get(acpId) ?? baseConfig(agentId))
        sessionConfigs.set(acpId, cfg)
        sessionLaunches.set(acpId, { ...attach })
        launchCalls.push({ agentId, acpId, attach: { ...attach } })
        return { sessionId: acpId, config: structuredClone(cfg) }
      },
      setConfigOption: async (acpId, id, value) => {
        const prev = sessionConfigs.get(acpId) ?? baseConfig(agentId)
        const next = prev.map((o) => (o.id === id ? { ...o, value } : o))
        sessionConfigs.set(acpId, structuredClone(next))
        return structuredClone(next)
      },
      prompt: async (acpId, blocks: readonly PromptBlock[]) => {
        const text = blocks
          .flatMap((b) => (b.type === 'text' ? [b.text] : []))
          .join('\n')
          .trim()
        const attach = sessionLaunches.get(acpId) ?? {}
        const cfg = structuredClone(sessionConfigs.get(acpId) ?? [])
        promptCalls.push({ agentId, acpId, text, attach, config: cfg })
        if (options?.onPrompt) {
          return options.onPrompt(agentId, acpId, text, attach, cfg)
        }
        emitReply(targets.get(acpId), `Reply from ${agentId}`)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      register: (acpId, target) => {
        targets.set(acpId, target)
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      closeSession: async (acpId) => {
        await options?.onCloseSession?.(agentId, acpId)
      },
    }
    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    [CLAUDE_ID, runtimeFor(CLAUDE_ID)],
    [OPENCODE_ID, runtimeFor(OPENCODE_ID)],
  ])

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  optionsStore.started(CLAUDE_ID, baseConfig(CLAUDE_ID))
  optionsStore.started(OPENCODE_ID, baseConfig(OPENCODE_ID))

  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...(options?.settings ?? {}),
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => (id === OPENCODE_ID ? 'OpenCode' : 'Claude Code'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      environmentConfig: () => null,
      restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
      offersFullAccess: () => true,
      whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
      authRequired: () => {},
      signedIn: () => {},
      sessionsChanged: () => {},
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      runtime: (id: AgentId) => runtimes.get(id) ?? null,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in', limits: [] }),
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
    settings: () => settings,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    repoDir,
    sessions,
    optionsStore,
    launchCalls,
    promptCalls,
  }
}

describe('sessions.retry with switchAgent (#11565, #11563)', () => {
  const prompt = (text: string) => [{ type: 'text' as const, text }]
  const sharedProvider = {
    providerId: 'shared-prov',
    protocol: 'anthropic' as const,
    model: 'shared-model',
  }

  it('inherits the bound third-party provider via providerFor() instead of silently switching to the official account', async () => {
    let failedOnce = false
    const h = await createRetrySwitchHarness({
      onPrompt: async (agentId) => {
        if (agentId === CLAUDE_ID && !failedOnce) {
          failedOnce = true
          throw new AgentRequestError('agent_error', 'transient upstream failure')
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: sharedProvider,
      prompt: prompt('Retry me on OpenCode'),
    })
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Retry switching to OpenCode without explicitly passing provider: must inherit shared-prov.
    await h.sessions.retry(created.id, undefined, { agentId: OPENCODE_ID })

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    expect(h.promptCalls[1]!.agentId).toBe(OPENCODE_ID)
    const snap = await h.sessions.open(created.id)
    expect(snap.session.agentId).toBe(OPENCODE_ID)
    expect(snap.session.provider?.providerId).toBe('shared-prov')
    expect(snap.session.provider?.model).toBe('shared-model')
  })

  it('waits for live.applyingPendingSwitch and guards the session under userActions.during during retry handoff', async () => {
    const closeGate = deferred<void>()
    const closeStarted = deferred<void>()
    const promptGate = deferred<PromptResult>()
    let closeCount = 0

    const h = await createRetrySwitchHarness({
      onCloseSession: async (agentId) => {
        closeCount++
        if (agentId === CLAUDE_ID && closeCount === 1) {
          closeStarted.resolve()
          await closeGate.promise
        }
      },
      onPrompt: async (agentId) => {
        if (agentId === CLAUDE_ID) return promptGate.promise
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: sharedProvider,
      prompt: prompt('Turn with queued provider switch that fails'),
    })
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))

    // Queue a same-protocol switch to prov-b during the running turn.
    await h.sessions.setProvider(
      created.id,
      { providerId: 'prov-b', protocol: 'anthropic', model: 'model-b' },
      true,
    )

    // Fail the turn: failTurn triggers applyPendingSwitchAfterTurn, which pauses in closeSession.
    promptGate.reject(new AgentRequestError('agent_error', 'turn failed'))
    await closeStarted.promise

    const internal = h.sessions as unknown as {
      userActions: { has(id: string): boolean }
      live: Map<string, { applyingPendingSwitch: Promise<void> | null }>
    }
    expect(internal.live.get(created.id)?.applyingPendingSwitch).not.toBeNull()

    // Start retryWithSwitchAgent while applyingPendingSwitch is still in flight.
    const retryPromise = h.sessions.retry(created.id, undefined, { agentId: OPENCODE_ID })

    // While retryWithSwitchAgent is blocked awaiting applyingPendingSwitch, userActions must hold
    // the session against idle release.
    await vi.waitFor(() => expect(internal.userActions.has(created.id)).toBe(true))
    // OpenCode must not launch until applyingPendingSwitch has finished.
    expect(h.launchCalls.some((c) => c.agentId === OPENCODE_ID)).toBe(false)

    closeGate.resolve()
    await retryPromise

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(internal.userActions.has(created.id)).toBe(false)
    expect(h.promptCalls[1]!.agentId).toBe(OPENCODE_ID)
    // After applyingPendingSwitch moved record.provider to prov-b (which OpenCode does not bind),
    // retryWithSwitchAgent saw the settled state instead of racing with stale shared-prov.
    const snap = await h.sessions.open(created.id)
    expect(snap.session.agentId).toBe(OPENCODE_ID)
    expect(snap.session.provider).toBeNull()
  })

  it('preserves Plan mode when retrying a failed turn with staged handoff back to official account', async () => {
    let failedOnce = false
    const h = await createRetrySwitchHarness({
      settings: { startModes: { [CLAUDE_ID]: 'acceptEdits' } },
      onPrompt: async () => {
        if (!failedOnce) {
          failedOnce = true
          throw new AgentRequestError('agent_error', 'provider failed')
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: sharedProvider,
      options: { mode: 'plan' },
      prompt: prompt('Retry back to official in Plan mode'),
    })
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.retry(created.id, undefined, {
      agentId: CLAUDE_ID,
      provider: null,
      options: { model: 'claude-opus-4-6' },
    })

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.promptCalls[1]!.config.find((o) => o.id === 'mode')?.value).toBe('plan')
    expect(h.promptCalls[1]!.config.find((o) => o.id === 'model')?.value).toBe('claude-opus-4-6')
  })

  it('does not overwrite narrowed remembered mode when retrying in Full access across a provider handoff', async () => {
    let failedOnce = false
    const h = await createRetrySwitchHarness({
      onPrompt: async () => {
        if (!failedOnce) {
          failedOnce = true
          throw new AgentRequestError('agent_error', 'provider failed')
        }
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: sharedProvider,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Retry in Full access'),
    })
    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const modeOpt = h.promptCalls[0]!.config.find((o) => o.id === 'mode')!
    h.optionsStore.chose(CLAUDE_ID, modeOpt, 'default', h.promptCalls[0]!.config)
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')

    await h.sessions.retry(created.id, undefined, {
      agentId: CLAUDE_ID,
      provider: null,
      options: { mode: 'bypassPermissions', model: 'claude-opus-4-6' },
    })

    await vi.waitFor(() => expect(h.promptCalls).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.promptCalls[1]!.config.find((o) => o.id === 'mode')?.value).toBe('bypassPermissions')
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')
  })
})
