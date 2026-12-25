// Regression tests for preserving and never silently widening permission modes across
// same-agent provider handoffs, cross-account switches, and unsupported target modes (#11563).

import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import type { AgentStatus } from '@shared/agent-host'
import type { ModelProvider } from '@shared/providers'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import type { AgentConnection, PromptResult, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import { AgentProviderManager } from '../providers/manager'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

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
const CLAUDE_ALT = 'claude-code~alt' as AgentId
const CODEX_ID = 'codex' as AgentId

function makeProvider(
  id: string,
  protocol: 'anthropic' | 'responses',
  modelId: string,
): ModelProvider {
  return {
    id,
    name: id,
    icon: id,
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints:
      protocol === 'anthropic'
        ? { anthropic: `https://${id}.example.com/anthropic` }
        : { responses: `https://${id}.example.com/v1` },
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

function claudeConfig(options?: {
  mode?: string
  includePlan?: boolean
  includeFullAccess?: boolean
  model?: string
}): ConfigOption[] {
  const modeChoices = [
    { value: 'default', name: 'Ask' },
    { value: 'acceptEdits', name: 'Accept edits' },
    ...(options?.includePlan !== false ? [{ value: 'plan', name: 'Plan' }] : []),
    { value: 'auto', name: 'Auto' },
    ...(options?.includeFullAccess !== false
      ? [{ value: 'bypassPermissions', name: 'Full access' }]
      : []),
  ]
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: options?.mode ?? 'acceptEdits',
      choices: modeChoices,
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: options?.model ?? 'claude-sonnet-4-6',
      choices: [
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    },
  ]
}

function codexConfig(options?: {
  mode?: string
  collaboration?: string
  includeCollaboration?: boolean
  includeFullAccess?: boolean
}): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: options?.mode ?? 'agent',
      choices: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'agent', name: 'Auto' },
        ...(options?.includeFullAccess !== false
          ? [{ value: 'agent-full-access', name: 'Full access' }]
          : []),
      ],
    },
    ...(options?.includeCollaboration !== false
      ? [
          {
            id: 'collaboration_mode',
            name: 'Collaboration',
            category: 'other' as const,
            type: 'select' as const,
            value: options?.collaboration ?? 'default',
            choices: [
              { value: 'default', name: 'Default' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ]
      : []),
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
      ],
    },
  ]
}

function optionValue(config: readonly ConfigOption[], id: string): string | boolean | undefined {
  return config.find((o) => o.id === id)?.value
}

interface HandoffHarnessOptions {
  dir?: string
  repoDir?: string
  settings?: Partial<HostSettings>
  initialConfigFor?: (agentId: AgentId, attach: SessionOptions, callIndex: number) => ConfigOption[]
  offersFullAccess?: (agentId: AgentId) => boolean
  refuseConfig?: (
    agentId: AgentId,
    optionId: string,
    value: string | boolean,
    callIndex: number,
  ) => Error | null
}

async function createHandoffHarness(opts: HandoffHarnessOptions = {}) {
  const dir = opts.dir ?? (await makeTempDir('kettu-handoff-mode-'))
  const repoDir = opts.repoDir ?? path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  const providers = [
    makeProvider('custom-anthropic', 'anthropic', 'custom-claude-model'),
    makeProvider('custom-responses', 'responses', 'custom-codex-model'),
  ]
  const providerMap = new Map(providers.map((p) => [p.id, p]))
  const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
    [CLAUDE_ID]: {
      bindings: [{ providerId: 'custom-anthropic', mainModel: 'custom-claude-model' }],
    },
    [CLAUDE_ALT]: {
      bindings: [{ providerId: 'custom-anthropic', mainModel: 'custom-claude-model' }],
    },
    [CODEX_ID]: {
      bindings: [{ providerId: 'custom-responses', mainModel: 'custom-codex-model' }],
    },
  }
  const key = randomBytes(32)
  const agentProviders = new AgentProviderManager({
    agents: {
      harnessOf: (id) => (id === CODEX_ID ? 'codex' : 'claude-code'),
      nameOf: (id) => (id === CODEX_ID ? 'Codex' : 'Claude Code'),
      envOf: () => ({}),
      configDirOf: () => null,
      listAgentIds: () => [CLAUDE_ID, CLAUDE_ALT, CODEX_ID],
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
  const sessionCountByAgent = new Map<AgentId, number>()
  const targets = new Map<string, SessionTarget>()
  const sessionConfigs = new Map<string, ConfigOption[]>()
  const sessionCallIndex = new Map<string, number>()
  const newSessionCalls: { agentId: AgentId; acpId: string; attach: SessionOptions }[] = []
  const setConfigCalls: { agentId: AgentId; acpId: string; id: string; value: string | boolean }[] =
    []
  const promptSnapshots: { agentId: AgentId; acpId: string; config: ConfigOption[] }[] = []

  const emitReply = (target: SessionTarget | undefined, text: string) => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown: text,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const runtimeFor = (agentId: AgentId) => {
    const isCodex = agentId === CODEX_ID
    const allowFull = opts.offersFullAccess ? opts.offersFullAccess(agentId) : true

    const connection: Partial<AgentConnection> = {
      isClosed: false,
      offersFullAccess: () => allowFull,
      newSession: async (_cwd, attach = {}) => {
        const callIndex = (sessionCountByAgent.get(agentId) ?? 0) + 1
        sessionCountByAgent.set(agentId, callIndex)
        const acpId = `acp-${agentId}-${++acpSeq}`
        const cfg = opts.initialConfigFor
          ? opts.initialConfigFor(agentId, attach, callIndex)
          : isCodex
            ? codexConfig({
                mode: attach.fullAccess && allowFull ? 'agent-full-access' : 'agent',
              })
            : claudeConfig({
                mode: attach.fullAccess && allowFull ? 'bypassPermissions' : 'acceptEdits',
              })
        sessionConfigs.set(acpId, structuredClone(cfg))
        sessionCallIndex.set(acpId, callIndex)
        newSessionCalls.push({ agentId, acpId, attach: { ...attach } })
        return { sessionId: acpId, config: structuredClone(cfg) }
      },
      resumeSession: async (acpId) => {
        const existing = sessionConfigs.get(acpId) ?? (isCodex ? codexConfig() : claudeConfig())
        return { sessionId: acpId, config: structuredClone(existing) }
      },
      setConfigOption: async (acpId, id, value) => {
        const callIndex = sessionCallIndex.get(acpId) ?? 1
        setConfigCalls.push({ agentId, acpId, id, value })
        const err = opts.refuseConfig?.(agentId, id, value, callIndex)
        if (err) throw err
        const prev = sessionConfigs.get(acpId) ?? []
        const next = prev.map((o) => (o.id === id ? { ...o, value } : o))
        sessionConfigs.set(acpId, structuredClone(next))
        return structuredClone(next)
      },
      prompt: async (acpId): Promise<PromptResult> => {
        promptSnapshots.push({
          agentId,
          acpId,
          config: structuredClone(sessionConfigs.get(acpId) ?? []),
        })
        emitReply(targets.get(acpId), `ok from ${agentId}`)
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
      closeSession: async () => {},
    }

    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    [CLAUDE_ID, runtimeFor(CLAUDE_ID)],
    [CLAUDE_ALT, runtimeFor(CLAUDE_ALT)],
    [CODEX_ID, runtimeFor(CODEX_ID)],
  ])

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  optionsStore.started(CLAUDE_ID, claudeConfig({ mode: 'acceptEdits' }))
  optionsStore.started(CLAUDE_ALT, claudeConfig({ mode: 'acceptEdits' }))
  optionsStore.started(CODEX_ID, codexConfig({ mode: 'agent' }))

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
    ...(opts.settings ?? {}),
  }

  const statusFor = (id: AgentId): AgentStatus =>
    ({
      id,
      harnessId: id === CODEX_ID ? 'codex' : 'claude-code',
      name: id,
      state: 'ready',
      cli: null,
      adapter: 'installed',
      registered: true,
      disabled: false,
      capabilities: { steering: false, context: false, rewind: false },
      version: '1.0.0',
      signedIn: true,
      limits: [],
    }) as unknown as AgentStatus

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      environmentConfig: () => null,
      restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
      offersFullAccess: (id: AgentId) => (opts.offersFullAccess ? opts.offersFullAccess(id) : true),
      whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
      authRequired: () => {},
      signedIn: () => {},
      sessionsChanged: () => {},
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      runtime: (id: AgentId) => runtimes.get(id) ?? null,
      status: (id: AgentId) => statusFor(id),
      statuses: () => [CLAUDE_ID, CLAUDE_ALT, CODEX_ID].map(statusFor),
    } as unknown as AgentManager,
    agentProviders,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
      ensure: () => {},
      touch: () => {},
      has: () => true,
    } as unknown as Projects,
    scratch: {
      contains: () => false,
      create: async () => dir,
      pathFor: () => repoDir,
      isScratch: () => false,
      remove: async () => {},
    } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    options: optionsStore,
    settings: () => settings,
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    sessions,
    optionsStore,
    newSessionCalls,
    setConfigCalls,
    promptSnapshots,
  }
}

describe('handoff permission mode preservation and fail-closed clamping (#11563)', () => {
  const prompt = (text: string) => [{ type: 'text' as const, text }]
  const customClaude = {
    providerId: 'custom-anthropic',
    protocol: 'anthropic' as const,
    model: 'custom-claude-model',
  }
  const customCodex = {
    providerId: 'custom-responses',
    protocol: 'responses' as const,
    model: 'custom-codex-model',
  }

  it('preserves Plan mode when handing off Claude Code from custom provider back to official account even when startMode and remembered mode are wider', async () => {
    const h = await createHandoffHarness({
      settings: { startModes: { [CLAUDE_ID]: 'acceptEdits' } },
    })
    // Global remembered mode is Full access, startMode is Accept edits.
    h.optionsStore.chose(
      CLAUDE_ID,
      claudeConfig()[0]!,
      'bypassPermissions',
      claudeConfig({ mode: 'bypassPermissions' }),
    )

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: customClaude,
      options: { mode: 'plan' },
      prompt: prompt('Turn 1 on provider in Plan mode'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[0]!.config, 'mode')).toBe('plan')

    // Hand off back to official account passing only model (as older/non-composer callers or
    // staged handoff without explicit mode option do).
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: null,
      options: { model: 'claude-opus-4-6' },
      content: prompt('Turn 2 on official must stay Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('plan')
    expect(optionValue(h.promptSnapshots[1]!.config, 'model')).toBe('claude-opus-4-6')
    const snap = await h.sessions.open(created.id)
    expect(snap.session.provider).toBeNull()
    expect(optionValue(snap.session.config, 'mode')).toBe('plan')
  })

  it('preserves Plan and Full access modes in the reverse direction (official -> custom provider)', async () => {
    const h = await createHandoffHarness({
      settings: { startModes: { [CLAUDE_ID]: 'acceptEdits' } },
    })

    // 1. Official Plan -> Custom provider must stay Plan (never widen to startMode acceptEdits).
    const planSession = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'plan' },
      prompt: prompt('Official turn 1 in Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(planSession.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: planSession.id,
      agentId: CLAUDE_ID,
      provider: customClaude,
      content: prompt('Provider turn 2 in Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(planSession.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('plan')

    // 2. Official Full access -> Custom provider must stay Full access (not drop to startMode acceptEdits).
    const fullSession = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Official turn 1 in Full access'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(fullSession.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: fullSession.id,
      agentId: CLAUDE_ID,
      provider: customClaude,
      content: prompt('Provider turn 2 in Full access'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(4))
    await vi.waitFor(() => expect(h.sessions.summary(fullSession.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[3]!.config, 'mode')).toBe('bypassPermissions')
  })

  it('preserves Codex permission mode and collaboration_mode=plan across custom <-> official handoff', async () => {
    const h = await createHandoffHarness({
      settings: { startModes: { [CODEX_ID]: 'agent' } },
    })

    const created = await h.sessions.create({
      agentId: CODEX_ID,
      projectPath: h.repoDir,
      provider: customCodex,
      options: { mode: 'read-only', collaboration_mode: 'plan' },
      prompt: prompt('Codex provider turn 1'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[0]!.config, 'mode')).toBe('read-only')
    expect(optionValue(h.promptSnapshots[0]!.config, 'collaboration_mode')).toBe('plan')

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CODEX_ID,
      provider: null,
      options: { model: 'gpt-5.4-mini' },
      content: prompt('Codex official turn 2'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('read-only')
    expect(optionValue(h.promptSnapshots[1]!.config, 'collaboration_mode')).toBe('plan')
  })

  it('clamps to a no-wider mode, notifies the user, and holds the prompt when target omits Plan mode', async () => {
    const h = await createHandoffHarness({
      initialConfigFor: (_agentId, _attach, callIndex) =>
        callIndex === 1
          ? claudeConfig({ mode: 'acceptEdits', includePlan: true })
          : // Official session omits Plan and defaults to editable acceptEdits.
            claudeConfig({ mode: 'acceptEdits', includePlan: false }),
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: customClaude,
      options: { mode: 'plan' },
      prompt: prompt('Turn 1 in Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: null,
      options: { model: 'claude-sonnet-4-6' },
      content: prompt('Turn 2 must not silently run editable'),
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.session.queuePaused).toBe(true)
    })

    // Prompt must NOT have been sent silently in editable acceptEdits mode.
    expect(h.promptSnapshots).toHaveLength(1)
    const snap = await h.sessions.open(created.id)
    // Underlying mode was clamped down to non-editable 'default' (Ask), never left at acceptEdits.
    expect(optionValue(snap.session.config, 'mode')).toBe('default')
    expect(
      snap.entries.some(
        (entry) =>
          entry.kind === 'notice' &&
          entry.severity === 'warning' &&
          entry.description?.includes('Ask'),
      ),
    ).toBe(true)
  })

  it('clamps live mode to no-wider when target offers Plan but refuses setConfigOption(mode, plan)', async () => {
    const h = await createHandoffHarness({
      refuseConfig: (_agentId, optionId, value, callIndex) =>
        callIndex === 2 && optionId === 'mode' && value === 'plan'
          ? new Error('plan mode unavailable')
          : null,
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: customClaude,
      options: { mode: 'plan' },
      prompt: prompt('Turn 1 in Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: null,
      options: { model: 'claude-sonnet-4-6' },
      content: prompt('Turn 2 refused plan'),
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.session.queuePaused).toBe(true)
    })

    expect(h.promptSnapshots).toHaveLength(1)
    const snap = await h.sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('default')
    expect(
      snap.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'warning'),
    ).toBe(true)
  })

  it('clamps to widest no-wider mode and notifies user when target omits Full access (reverse direction)', async () => {
    const h = await createHandoffHarness({
      initialConfigFor: (_agentId, _attach, callIndex) =>
        callIndex === 1
          ? claudeConfig({ mode: 'default', includeFullAccess: true })
          : claudeConfig({ mode: 'default', includeFullAccess: false }),
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Turn 1 in Full access'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: customClaude,
      content: prompt('Turn 2 target lacks Full access'),
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.session.queuePaused).toBe(true)
    })

    expect(h.promptSnapshots).toHaveLength(1)
    const snap = await h.sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('auto')
    expect(
      snap.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'warning'),
    ).toBe(true)
  })

  it('clamps Codex mode to read-only and notifies user when target drops collaboration_mode=plan', async () => {
    const h = await createHandoffHarness({
      initialConfigFor: (_agentId, _attach, callIndex) =>
        callIndex === 1
          ? codexConfig({ mode: 'agent', collaboration: 'default', includeCollaboration: true })
          : codexConfig({ mode: 'agent', includeCollaboration: false }),
    })

    const created = await h.sessions.create({
      agentId: CODEX_ID,
      projectPath: h.repoDir,
      provider: customCodex,
      options: { mode: 'agent', collaboration_mode: 'plan' },
      prompt: prompt('Codex turn 1 in collaboration plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CODEX_ID,
      provider: null,
      content: prompt('Codex turn 2 without collaboration plan'),
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.session.queuePaused).toBe(true)
    })

    expect(h.promptSnapshots).toHaveLength(1)
    const snap = await h.sessions.open(created.id)
    // Must clamp down from editable 'agent' to 'read-only' when plan collaboration is lost.
    expect(optionValue(snap.session.config, 'mode')).toBe('read-only')
    expect(
      snap.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'warning'),
    ).toBe(true)
  })

  it('clamps to no-wider and notifies user when switching across accounts whose target omits Plan', async () => {
    const h = await createHandoffHarness({
      initialConfigFor: (agentId) =>
        agentId === CLAUDE_ALT
          ? claudeConfig({ mode: 'acceptEdits', includePlan: false })
          : claudeConfig({ mode: 'acceptEdits', includePlan: true }),
    })

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'plan' },
      prompt: prompt('Turn 1 on primary in Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ALT,
      options: { mode: 'plan' },
      content: prompt('Turn 2 on alt without Plan'),
    })
    await vi.waitFor(async () => {
      const snap = await h.sessions.open(created.id)
      expect(snap.session.queuePaused).toBe(true)
    })

    expect(h.promptSnapshots).toHaveLength(1)
    const snap = await h.sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('default')
    expect(
      snap.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'warning'),
    ).toBe(true)
  })

  it('does not overwrite narrowed remembered mode when carrying Full access across custom <-> official handoffs', async () => {
    const h = await createHandoffHarness()
    const baseCfg = claudeConfig({ mode: 'default' })
    const modeOpt = baseCfg.find((o) => o.id === 'mode')!

    // Old session starts in Full access on custom provider.
    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: customClaude,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Turn 1 on custom in Full access'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // User later narrows the agent's remembered default mode to 'default'.
    h.optionsStore.chose(CLAUDE_ID, modeOpt, 'default', baseCfg)
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')

    // 1. Custom -> Official handoff (renderer passes displayed Full access in options).
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: null,
      options: { mode: 'bypassPermissions', model: 'claude-opus-4-6' },
      content: prompt('Turn 2 on official'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('bypassPermissions')
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')

    // 2. Official -> Custom handoff (old client passes empty options, host carries Full access).
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: customClaude,
      options: {},
      content: prompt('Turn 3 back on custom'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[2]!.config, 'mode')).toBe('bypassPermissions')
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')
  })

  it('persists carry skipRemember across host restart before first prompt after provider handoff', async () => {
    const h1 = await createHandoffHarness()
    const baseCfg = claudeConfig({ mode: 'default' })
    const modeOpt = baseCfg.find((o) => o.id === 'mode')!

    const created = await h1.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h1.repoDir,
      provider: customClaude,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Turn 1 in Full access'),
    })
    await vi.waitFor(() => expect(h1.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h1.sessions.summary(created.id).status).toBe('ready'))

    h1.optionsStore.chose(CLAUDE_ID, modeOpt, 'default', baseCfg)
    expect(h1.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')

    // Perform handOver without sending the next turn yet, then reload from disk.
    const internal = h1.sessions as unknown as {
      live: Map<string, unknown>
      handOver: (
        live: unknown,
        agentId: AgentId,
        values: Record<string, string | boolean>,
        summarize: boolean,
        provider?: unknown,
      ) => Promise<void>
    }
    await internal.handOver(
      internal.live.get(created.id),
      CLAUDE_ID,
      { mode: 'bypassPermissions' },
      false,
      null,
    )
    await h1.sessions.flush()

    // Reload persisted record into a brand-new SessionManager simulating host restart before send.
    const loaded = await sessionsFile(h1.dir, () => {}).load()
    const persisted = loaded.sessions.find((s) => s.id === created.id)
    expect(persisted?.carry?.values?.mode).toBe('bypassPermissions')
    expect(persisted?.carry?.skipRemember).toContain('mode')

    h1.sessions.shutdown()
    await h1.sessions.flush()

    const h2 = await createHandoffHarness({
      dir: h1.dir,
      repoDir: h1.repoDir,
      initialConfigFor: () => claudeConfig({ mode: 'default' }),
    })
    expect(h2.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')
    await h2.sessions.prompt(created.id, prompt('First turn after restart'))
    await vi.waitFor(() => expect(h2.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h2.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h2.promptSnapshots[0]!.config, 'mode')).toBe('bypassPermissions')
    expect(h2.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')
  })

  it('remembers a newly chosen permission mode when explicitly changed during provider handoff', async () => {
    const h = await createHandoffHarness()
    const baseCfg = claudeConfig({ mode: 'default' })
    const modeOpt = baseCfg.find((o) => o.id === 'mode')!

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      provider: customClaude,
      options: { mode: 'bypassPermissions' },
      prompt: prompt('Turn 1 in Full access'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    h.optionsStore.chose(CLAUDE_ID, modeOpt, 'default', baseCfg)
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('default')

    // User explicitly switches to a different mode ('plan') during the provider handoff.
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: CLAUDE_ID,
      provider: null,
      options: { mode: 'plan', model: 'claude-opus-4-6' },
      content: prompt('Turn 2 explicitly switched to Plan'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('plan')
    expect(h.optionsStore.rememberedOf(CLAUDE_ID).mode).toBe('plan')
  })

  it('does not overwrite remembered mode when maxRank clamps a target whose takeover values omit mode', async () => {
    const codexApprovalConfig = (): ConfigOption[] =>
      codexConfig({ mode: 'full-access', collaboration: 'default' }).map((opt) =>
        opt.category === 'mode' ? { ...opt, id: 'approval_mode' } : opt,
      )
    const h = await createHandoffHarness({
      initialConfigFor: (agentId) =>
        agentId === CODEX_ID ? codexApprovalConfig() : claudeConfig({ mode: 'default' }),
    })

    // Seed AgentOptionsStore for Codex with no remembered mode yet; its default initial config starts in full-access.
    h.optionsStore.seen(CODEX_ID, codexApprovalConfig())
    expect(h.optionsStore.rememberedOf(CODEX_ID)).toEqual({})

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'default' },
      prompt: prompt('Turn 1 on Claude'),
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Tool-driven takeover to Codex with maxRank=2 and NO mode key in carry.values.
    await h.sessions.switchAgentFromTool(created.id, {
      agentId: CODEX_ID,
      maxRank: 2,
    })
    await h.sessions.prompt(created.id, prompt('Turn 2 clamped on Codex'))
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Clamping to 'read-only' (rank 1) must take effect on the session without persisting as remembered default.
    expect(optionValue(h.promptSnapshots[1]!.config, 'approval_mode')).toBe('read-only')
    expect(h.optionsStore.rememberedOf(CODEX_ID)).toEqual({})
  })
})
