// Regression tests for per-(agent, model) remembered reasoning effort preferences (#10227):
// per-model isolation, cross-agent isolation, manual-only recording, unsupported fallback to the
// model's default while preserving the saved value, Bot/Routine/Role/ongoing-session isolation,
// per-host persistence, and legacy-host compatibility.

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, KettuRole } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type Bot } from '@shared/bots'
import type { ModelReasoningLevel, ProviderModel } from '@shared/providers'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { pathKey } from '../paths'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type {
  StoredSession,
  StoredThread,
  ThreadHead,
  ThreadPage,
  ThreadWrite,
} from '../threads/model'
import type { ThreadStore } from '../threads/store'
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

const AGENT_A = 'claude-code' as AgentId
const AGENT_B = 'codex' as AgentId

interface ModelSpec {
  defaultEffort: string
  choices: string[]
}

const DEFAULT_MODEL_SPECS: Record<string, ModelSpec> = {
  'model-a': { defaultEffort: 'medium', choices: ['low', 'medium', 'high', 'xhigh'] },
  'model-b': { defaultEffort: 'medium', choices: ['low', 'medium', 'high', 'xhigh'] },
  'shared-model': { defaultEffort: 'medium', choices: ['low', 'medium', 'high', 'xhigh'] },
}

function makeConfig(
  model: string,
  effort: string,
  specs: Record<string, ModelSpec>,
  effortId = 'thought_level',
): ConfigOption[] {
  const spec = specs[model] ?? { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] }
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: model,
      choices: Object.keys(specs).map((value) => ({ value, name: value })),
    },
    {
      id: effortId,
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      value: effort,
      choices: spec.choices.map((value) => ({ value, name: value })),
    },
  ]
}

function optionValue(config: readonly ConfigOption[], id: string): string | boolean | undefined {
  return config.find((option) => option.id === id)?.value
}

function makeBot(agentId: AgentId, overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-1',
    name: 'Helper Bot',
    handle: 'helper',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId,
    model: null,
    effort: null,
    grants: [{ kind: 'computer', hostId: null, level: 'full' }],
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

interface HarnessOptions {
  dir?: string
  repoDir?: string
  modelSpecs?: Record<string, ModelSpec>
  defaultModel?: string
  /** When true, switching model keeps previous effort value on upstream (simulating agents that do not reset effort). */
  preserveEffortOnModelSwitch?: boolean
  /** When true, upstream `setConfigOption('model', ...)` omits `thought_level` from its response. */
  omitThoughtLevelOnModelSwitch?: boolean
  /** Optional custom refusal hook for `setConfigOption`. */
  refuseSetConfig?: (id: string, value: string | boolean) => Error | null
  /** When set, the first `setConfigOption('model', target)` throws so `attachAgain` swaps to a fresh connection. */
  failFirstModelSwitchForAttachAgain?: string
  roles?: KettuRole[]
  threads?: Partial<ThreadStore> | null
  providerModels?: Partial<ProviderModel>[]
}

async function createEffortHarness(opts: HarnessOptions = {}) {
  const dir = opts.dir ?? (await makeTempDir('kettu-remembered-efforts-'))
  const repoDir = opts.repoDir ?? path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  const modelSpecs: Record<string, ModelSpec> = structuredClone(
    opts.modelSpecs ?? DEFAULT_MODEL_SPECS,
  )
  const defaultModel = opts.defaultModel ?? 'model-a'
  const roles = opts.roles ?? []

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const sessionConfigs = new Map<string, ConfigOption[]>()
  const promptSnapshots: { agentId: AgentId; acpId: string; config: ConfigOption[] }[] = []
  const setConfigCalls: {
    connId: number
    agentId: AgentId
    acpId: string
    id: string
    value: string | boolean
  }[] = []
  let connSeq = 0
  let failedOnceForAttachAgain = false

  const makeConnection = (agentId: AgentId) => {
    const connId = ++connSeq
    const effortId = agentId === AGENT_A ? 'effort' : 'reasoning_effort'
    let closed = false
    const connection: Partial<AgentConnection> = {
      get isClosed() {
        return closed
      },
      newSession: async () => {
        const acpId = `acp-${agentId}-${++acpSeq}`
        const spec = modelSpecs[defaultModel]!
        const cfg = makeConfig(defaultModel, spec.defaultEffort, modelSpecs, effortId)
        sessionConfigs.set(acpId, structuredClone(cfg))
        const modelLevels = Object.fromEntries(
          Object.entries(modelSpecs).map(([model, modelSpec]) => [
            model,
            makeConfig(model, modelSpec.defaultEffort, modelSpecs, effortId).find(
              (o) => o.category === 'thought_level',
            )!,
          ]),
        )
        return { sessionId: acpId, config: structuredClone(cfg), modelLevels }
      },
      resumeSession: async (acpId) => {
        const spec = modelSpecs[defaultModel]!
        const existing =
          sessionConfigs.get(acpId) ??
          makeConfig(defaultModel, spec.defaultEffort, modelSpecs, effortId)
        sessionConfigs.set(acpId, structuredClone(existing))
        return { sessionId: acpId, config: structuredClone(existing) }
      },
      setConfigOption: async (acpId, id, value) => {
        setConfigCalls.push({ connId, agentId, acpId, id, value })
        const refused = opts.refuseSetConfig?.(id, value)
        if (refused) throw refused
        if (
          id === 'model' &&
          opts.failFirstModelSwitchForAttachAgain &&
          value === opts.failFirstModelSwitchForAttachAgain &&
          !failedOnceForAttachAgain
        ) {
          failedOnceForAttachAgain = true
          // Simulate agent process restart with a fresh connection on attachAgain.
          closed = true
          runtimes.set(agentId, runtimeFor(agentId))
          throw new Error(`Unknown model ${String(value)}`)
        }
        const prev = sessionConfigs.get(acpId) ?? []
        let next = prev.map((opt) => (opt.id === id ? { ...opt, value } : opt))
        if (id === 'model' && typeof value === 'string') {
          const spec = modelSpecs[value] ?? {
            defaultEffort: 'medium',
            choices: ['low', 'medium', 'high'],
          }
          const prevEffort = prev.find((o) => o.category === 'thought_level')?.value
          const nextEffortValue =
            opts.preserveEffortOnModelSwitch && typeof prevEffort === 'string'
              ? prevEffort
              : spec.defaultEffort
          next = next.map((opt) =>
            opt.category === 'thought_level'
              ? {
                  ...opt,
                  value: nextEffortValue,
                  choices: spec.choices.map((choice) => ({ value: choice, name: choice })),
                }
              : opt,
          )
        }
        sessionConfigs.set(acpId, structuredClone(next))
        if (id === 'model' && opts.omitThoughtLevelOnModelSwitch) {
          return structuredClone(next.filter((opt) => opt.category !== 'thought_level'))
        }
        return structuredClone(next)
      },
      prompt: async (acpId): Promise<PromptResult> => {
        const cfg = structuredClone(sessionConfigs.get(acpId) ?? [])
        promptSnapshots.push({ agentId, acpId, config: cfg })
        targets.get(acpId)?.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `m:reply-${++msgSeq}`,
                markdown: 'done',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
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
    return connection
  }

  const runtimeFor = (agentId: AgentId) => ({
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection: makeConnection(agentId),
  })

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    [AGENT_A, runtimeFor(AGENT_A)],
    [AGENT_B, runtimeFor(AGENT_B)],
  ])

  const statusFor = (id: AgentId): AgentStatus =>
    ({
      id,
      name: id,
      harnessId: id,
      state: 'ready',
      cli: null,
      adapter: 'installed',
      registered: true,
      disabled: false,
      capabilities: { steering: false, context: false, rewind: false },
      signedIn: true,
    }) as unknown as AgentStatus

  const agents = {
    has: (id: AgentId) => runtimes.has(id),
    assertEnabled: () => {},
    isDisabled: () => false,
    name: (id: AgentId) => id,
    runningConfig: () => null,
    environmentConfig: () => null,
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
    authRequired: () => {},
    sessionsChanged: () => {},
    status: (id: AgentId) => statusFor(id),
    statuses: () => [AGENT_A, AGENT_B].map(statusFor),
    runtime: (id: AgentId) => runtimes.get(id) ?? null,
    ensureReady: async (id: AgentId) => runtimes.get(id)!,
    signedIn: () => {},
    sessionActivityChanged: () => {},
    offersFullAccess: () => true,
  } as unknown as AgentManager

  const projects = {
    list: () => [],
    find: () => null,
    resolveDirectory: async (p: string) => p,
    add: async () => ({ path: repoDir, name: 'repo', git: false, branch: null }),
    ensure: () => {},
    touch: () => {},
    has: () => true,
  } as unknown as Projects

  const scratch = {
    contains: () => false,
    create: async () => dir,
    pathFor: () => repoDir,
    isScratch: () => false,
    remove: async () => {},
    folder: async () => path.join(dir, 'scratch'),
  } as unknown as ScratchFolders

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()

  const events = new Proxy(
    {},
    {
      get: () => () => {},
    },
  ) as unknown as SessionEvents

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
  }

  const sessions = new SessionManager({
    agents,
    projects,
    scratch,
    options: optionsStore,
    diagnostics: new Diagnostics(),
    settings: () => settings,
    events,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    threads: (opts.threads ?? null) as ThreadStore | null,
    agentProviders: opts.providerModels
      ? ({
          library: {
            getProviderSync: (id: string) =>
              id === 'p-test'
                ? { id: 'p-test', name: 'Test Provider', models: opts.providerModels }
                : null,
          },
          getConfig: () => ({ bindings: [] }),
          getProvider: async (id: string) =>
            id === 'p-test'
              ? { id: 'p-test', name: 'Test Provider', models: opts.providerModels }
              : null,
          isProviderClearedSync: () => false,
          pickUsableBindingSync: () => null,
          canPassThroughBareModelSync: () => false,
          resolveBoundProviderForModelSync: () => null,
          prepareSessionLaunch: async (params: { providerId: string; model: string }) => ({
            providerId: params.providerId,
            protocol: 'anthropic',
            model: params.model,
            converted: false,
            launch: { protocol: 'anthropic', model: params.model, env: {} },
          }),
        } as never)
      : undefined,
    reportsDir: path.join(dir, 'reports'),
    git: () => null,
    platform: 'darwin',
    portOpen: () => true,
    roles: {
      resolve: async (ref: string) => {
        const found = roles.find((r) => r.ref === ref)
        if (!found) throw new Error(`Unknown role ${ref}`)
        return found
      },
      find: async (ref: string) => roles.find((r) => r.ref === ref) ?? null,
      list: async () => roles,
    } as never,
    botChatLevel: () => 'full',
    botChatCeiling: () => 'full',
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    modelSpecs,
    optionsStore,
    sessions,
    runtimes,
    promptSnapshots,
    setConfigCalls,
    effortIdOf: (agentId: AgentId) => (agentId === AGENT_A ? 'effort' : 'reasoning_effort'),
  }
}

describe('per-(agent, model) remembered reasoning effort (#10227)', () => {
  it('remembers separate manual efforts for two models across switches, new sessions, and restart', async () => {
    const h1 = await createEffortHarness()
    const effortId = h1.effortIdOf(AGENT_A)

    const s1 = await h1.sessions.create({
      agentId: AGENT_A,
      projectPath: h1.repoDir,
      prompt: [{ type: 'text', text: 'start' }],
    })
    await vi.waitFor(() => expect(h1.sessions.summary(s1.id).status).toBe('ready'))

    // Manually pick xhigh on model-a, then switch to model-b and manually pick low.
    await h1.sessions.setConfigOption(s1.id, effortId, 'xhigh')
    await h1.sessions.setConfigOption(s1.id, 'model', 'model-b')
    await h1.sessions.setConfigOption(s1.id, effortId, 'low')

    // Switching back to model-a restores xhigh; switching back to model-b restores low.
    await h1.sessions.setConfigOption(s1.id, 'model', 'model-a')
    expect(optionValue((await h1.sessions.open(s1.id)).session.config, effortId)).toBe('xhigh')

    await h1.sessions.setConfigOption(s1.id, 'model', 'model-b')
    expect(optionValue((await h1.sessions.open(s1.id)).session.config, effortId)).toBe('low')

    // Reload on the same computer (restart): new sessions for model-a and model-b restore each model's effort.
    await h1.optionsStore.flush()
    h1.sessions.shutdown()
    await h1.sessions.flush()

    const h2 = await createEffortHarness({ dir: h1.dir, repoDir: h1.repoDir })
    const s2 = await h2.sessions.create({
      agentId: AGENT_A,
      projectPath: h2.repoDir,
      options: { model: 'model-a' },
      prompt: [{ type: 'text', text: 'model a' }],
    })
    await vi.waitFor(() => expect(h2.sessions.summary(s2.id).status).toBe('ready'))
    expect(optionValue((await h2.sessions.open(s2.id)).session.config, effortId)).toBe('xhigh')

    const s3 = await h2.sessions.create({
      agentId: AGENT_A,
      projectPath: h2.repoDir,
      options: { model: 'model-b' },
      prompt: [{ type: 'text', text: 'model b' }],
    })
    await vi.waitFor(() => expect(h2.sessions.summary(s3.id).status).toBe('ready'))
    expect(optionValue((await h2.sessions.open(s3.id)).session.config, effortId)).toBe('low')
  })

  it('isolates the same model name across two different agents', async () => {
    const h = await createEffortHarness({ defaultModel: 'shared-model' })

    const sa = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'a' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(sa.id).status).toBe('ready'))
    await h.sessions.setConfigOption(sa.id, h.effortIdOf(AGENT_A), 'xhigh')

    const sb = await h.sessions.create({
      agentId: AGENT_B,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'b' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(sb.id).status).toBe('ready'))
    // Agent B has no manual preference yet -> stays at default medium, unaffected by Agent A's xhigh.
    expect(optionValue((await h.sessions.open(sb.id)).session.config, h.effortIdOf(AGENT_B))).toBe(
      'medium',
    )

    await h.sessions.setConfigOption(sb.id, h.effortIdOf(AGENT_B), 'low')

    // New sessions for each agent use only that agent's remembered effort for shared-model.
    const sa2 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'a2' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(sa2.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(sa2.id)).session.config, h.effortIdOf(AGENT_A))).toBe(
      'xhigh',
    )

    const sb2 = await h.sessions.create({
      agentId: AGENT_B,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'b2' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(sb2.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(sb2.id)).session.config, h.effortIdOf(AGENT_B))).toBe(
      'low',
    )
  })

  it('does not remember automatic or programmatic effort changes', async () => {
    const h = await createEffortHarness({ preserveEffortOnModelSwitch: true })
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'start' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // 1. Programmatic setConfigOption({ remember: false }) must not record effort.
    await h.sessions.setConfigOption(s1.id, effortId, 'low', { remember: false })
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toBeUndefined()

    // 2. Manual pick on model-a records ONLY model-a; switching to model-b must NOT record model-b.
    await h.sessions.setConfigOption(s1.id, effortId, 'xhigh')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })

    // 3. Tool-started sub-session with explicit effort must not overwrite rememberedEfforts.
    const childId = await h.sessions.startFromTool(s1.id, {
      agentId: AGENT_A,
      options: { model: 'model-a', [effortId]: 'low' },
      prompt: 'subtask',
      report: false,
    })
    await vi.waitFor(() => expect(h.sessions.summary(childId).status).toBe('ready'))
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })
  })

  it('falls back to the model default when saved effort becomes unsupported, without deleting the saved value', async () => {
    const h = await createEffortHarness({ preserveEffortOnModelSwitch: true })
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'seed' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    // Manually save xhigh for model-a (whose default is medium) and high for model-b.
    await h.sessions.setConfigOption(s1.id, effortId, 'xhigh')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')
    await h.sessions.setConfigOption(s1.id, effortId, 'high')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'high',
    })

    // Model-a drops xhigh; its choices are now [low, medium, high] with default medium.
    h.modelSpecs['model-a'] = { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] }

    // 1. Switching to model-a falls back to model-a's default (medium, NOT clamped high) and keeps xhigh saved.
    await h.sessions.setConfigOption(s1.id, 'model', 'model-a')
    expect(optionValue((await h.sessions.open(s1.id)).session.config, effortId)).toBe('medium')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'high',
    })

    // 2. Creating a new session on model-a also falls back to default (medium) and keeps xhigh saved.
    const s2 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      options: { model: 'model-a' },
      prompt: [{ type: 'text', text: 'unsupported' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s2.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(s2.id)).session.config, effortId)).toBe('medium')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'high',
    })

    // 3. Once model-a supports xhigh again, switching and creating a new session both restore xhigh.
    h.modelSpecs['model-a'] = {
      defaultEffort: 'medium',
      choices: ['low', 'medium', 'high', 'xhigh'],
    }
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-a')
    expect(optionValue((await h.sessions.open(s1.id)).session.config, effortId)).toBe('xhigh')

    const s3 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      options: { model: 'model-a' },
      prompt: [{ type: 'text', text: 'restored' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s3.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(s3.id)).session.config, effortId)).toBe('xhigh')
  })

  it('does not affect ongoing sessions, Bots, Routines, or Roles', async () => {
    const reviewerRole: KettuRole = {
      ref: 'reviewer',
      name: 'reviewer',
      title: 'Reviewer',
      instructions: 'Review code carefully.',
      suggests: { model: 'model-a', effort: 'low' },
      needs: {},
      source: 'user',
    } as unknown as KettuRole

    const h = await createEffortHarness({ roles: [reviewerRole] })
    const effortId = h.effortIdOf(AGENT_A)

    // Ongoing session 1 starts at default medium on model-a.
    const ongoing = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'ongoing' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(ongoing.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(ongoing.id)).session.config, effortId)).toBe('medium')

    // Session 2 manually sets xhigh on model-a -> ongoing session 1 stays at medium.
    const s2 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'second' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s2.id).status).toBe('ready'))
    await h.sessions.setConfigOption(s2.id, effortId, 'xhigh')
    expect(optionValue((await h.sessions.open(ongoing.id)).session.config, effortId)).toBe('medium')

    // Bot with explicit effort uses its own effort and does not overwrite rememberedEfforts.
    const bot = makeBot(AGENT_A, { model: 'model-a', effort: 'low' })
    const { sessionId: botMainId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'full',
    })
    expect(optionValue((await h.sessions.open(botMainId)).session.config, effortId)).toBe('low')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })

    // Bot without explicit effort uses agent default (medium), unaffected by user's rememberedEfforts.
    const defaultBot = makeBot(AGENT_A, {
      id: 'bot-2',
      handle: 'bot2',
      model: 'model-a',
      effort: null,
    })
    const { sessionId: botDefaultId } = await h.sessions.createBotMainSession({
      bot: defaultBot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: defaultBot.name,
      level: 'full',
    })
    expect(optionValue((await h.sessions.open(botDefaultId)).session.config, effortId)).toBe(
      'medium',
    )
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })

    // Routine run uses its own effort (or default) and does not touch rememberedEfforts.
    const run = await h.sessions.createRun({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: 'nightly check',
      title: 'Nightly',
      mode: 'default',
      scope: { level: 'read', web: false },
      options: { model: 'model-a', [effortId]: 'low' },
      routine: { routineId: 'r-1', runId: 'run-1', trigger: 'manual', scheduledFor: null },
    })
    await vi.waitFor(() => expect(h.sessions.summary(run.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(run.id)).session.config, effortId)).toBe('low')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })

    // Role session with role-suggested effort keeps Role's effort and does not overwrite rememberedEfforts.
    const roleSession = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      role: 'reviewer',
      options: { model: 'model-a', [effortId]: 'low' },
      prompt: [{ type: 'text', text: 'review this' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(roleSession.id).status).toBe('ready'))
    expect(optionValue((await h.sessions.open(roleSession.id)).session.config, effortId)).toBe(
      'low',
    )
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({ 'model-a': 'xhigh' })
  })

  it('stores and uses per-model effort independently on each computer running the session', async () => {
    const computerA = await createEffortHarness()
    const computerB = await createEffortHarness()
    const effortId = computerA.effortIdOf(AGENT_A)

    const sa = await computerA.sessions.create({
      agentId: AGENT_A,
      projectPath: computerA.repoDir,
      prompt: [{ type: 'text', text: 'host A' }],
    })
    await vi.waitFor(() => expect(computerA.sessions.summary(sa.id).status).toBe('ready'))
    await computerA.sessions.setConfigOption(sa.id, effortId, 'xhigh')

    const sb = await computerB.sessions.create({
      agentId: AGENT_A,
      projectPath: computerB.repoDir,
      prompt: [{ type: 'text', text: 'host B' }],
    })
    await vi.waitFor(() => expect(computerB.sessions.summary(sb.id).status).toBe('ready'))
    await computerB.sessions.setConfigOption(sb.id, effortId, 'low')

    // New session on computer B uses computer B's saved effort (low), not computer A's (xhigh).
    const sb2 = await computerB.sessions.create({
      agentId: AGENT_A,
      projectPath: computerB.repoDir,
      prompt: [{ type: 'text', text: 'host B again' }],
    })
    await vi.waitFor(() => expect(computerB.sessions.summary(sb2.id).status).toBe('ready'))
    expect(optionValue((await computerB.sessions.open(sb2.id)).session.config, effortId)).toBe(
      'low',
    )

    // New session on computer A uses computer A's saved effort (xhigh).
    const sa2 = await computerA.sessions.create({
      agentId: AGENT_A,
      projectPath: computerA.repoDir,
      prompt: [{ type: 'text', text: 'host A again' }],
    })
    await vi.waitFor(() => expect(computerA.sessions.summary(sa2.id).status).toBe('ready'))
    expect(optionValue((await computerA.sessions.open(sa2.id)).session.config, effortId)).toBe(
      'xhigh',
    )
    expect(pathKey(computerA.dir, 'darwin')).not.toBe(pathKey(computerB.dir, 'darwin'))
  })

  it('restores per-model effort when switching models on a prepared session and validates optional remember flag', async () => {
    const h = await createEffortHarness({ preserveEffortOnModelSwitch: true })
    const effortId = h.effortIdOf(AGENT_A)

    const prep1 = await h.sessions.prepare({ agentId: AGENT_A, projectPath: h.repoDir }, 'port-1')
    await h.sessions.setConfigOption(prep1.id, effortId, 'xhigh')
    await h.sessions.setConfigOption(prep1.id, 'model', 'model-b')
    await h.sessions.setConfigOption(prep1.id, effortId, 'low')

    // Switching back to model-a on the prepared session restores xhigh.
    await h.sessions.setConfigOption(prep1.id, 'model', 'model-a')
    expect(optionValue(h.sessions.summary(prep1.id).prepared?.config ?? [], effortId)).toBe('xhigh')

    // Opening a brand-new prepared session starts on remembered model-a with its saved xhigh.
    await h.sessions.discard(prep1.id)
    const prep2 = await h.sessions.prepare({ agentId: AGENT_A, projectPath: h.repoDir }, 'port-1')
    expect(optionValue(prep2.prepared?.config ?? [], 'model')).toBe('model-a')
    expect(optionValue(prep2.prepared?.config ?? [], effortId)).toBe('xhigh')

    // Programmatic role update on prepared session (remember: false) does not overwrite saved xhigh.
    await h.sessions.setConfigOption(prep2.id, effortId, 'low', { remember: false })
    expect(optionValue(h.sessions.summary(prep2.id).prepared?.config ?? [], effortId)).toBe('low')
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts).toEqual({
      'model-a': 'xhigh',
      'model-b': 'low',
    })
  })

  it('keeps the agent actual effort and notifies when restoring remembered effort is rejected on model switch', async () => {
    const h = await createEffortHarness()
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'start' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // Save xhigh for model-a, then switch to model-b.
    await h.sessions.setConfigOption(s1.id, effortId, 'xhigh')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')

    // Reject restoring effort on the switch back to model-a while the agent reports medium.
    const runtime = h.runtimes.get(AGENT_A)!
    const origSetConfig = runtime.connection.setConfigOption!
    runtime.connection.setConfigOption = async (acpId, id, value) => {
      if (id === effortId && value === 'xhigh') {
        throw new Error('effort temporarily refused')
      }
      return origSetConfig(acpId, id, value)
    }

    await h.sessions.setConfigOption(s1.id, 'model', 'model-a')

    const opened = await h.sessions.open(s1.id)
    expect(optionValue(opened.session.config, effortId)).toBe('medium')
    expect(
      opened.entries.some(
        (entry) =>
          entry.kind === 'notice' &&
          /effort|xhigh/i.test(`${entry.title} ${entry.description ?? ''}`),
      ),
    ).toBe(true)
    // Remembered preference for model-a stays intact for later retries.
    expect(h.optionsStore.get(AGENT_A)?.rememberedEfforts?.['model-a']).toBe('xhigh')

    await h.sessions.prompt(s1.id, [{ type: 'text', text: 'next turn' }])
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots.at(-1)!.config, effortId)).toBe('medium')
  })

  it('notifies once and saves providerWantedEffort when reopening an unloaded session downgraded by provider refresh, without writing on read-only open (#11406)', async () => {
    const stored = new Map<
      string,
      {
        head: ThreadHead
        session: StoredSession
        entries: { pos: number; entry: ThreadEntry }[]
      }
    >()
    const writeCalls: string[] = []
    const threads: Partial<ThreadStore> = {
      write: async (id: string, change: ThreadWrite) => {
        writeCalls.push(id)
        const prev = stored.get(id)
        const entries = new Map<number, ThreadEntry>(
          (prev?.entries ?? []).map((item) => [item.pos, item.entry]),
        )
        if (change.replace) entries.clear()
        for (const item of change.entries ?? []) entries.set(item.pos, item.entry)
        stored.set(id, {
          head: change.head,
          session: change.session ?? prev!.session,
          entries: [...entries.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([pos, entry]) => ({ pos, entry })),
        })
      },
      page: async (id: string): Promise<ThreadPage | null> => {
        const rec = stored.get(id)
        if (!rec) return null
        return {
          head: rec.head,
          session: structuredClone(rec.session),
          entries: structuredClone(rec.entries.map((item) => item.entry)),
          from: 0,
          older: null,
          plan: null,
        }
      },
      window: async (id: string) => {
        const rec = stored.get(id)
        if (!rec) return null
        return {
          head: rec.head,
          session: structuredClone(rec.session),
          entries: structuredClone(rec.entries),
          setAside: [],
          left: [],
          from: 0,
        }
      },
      load: async (id: string): Promise<StoredThread | null> => {
        const rec = stored.get(id)
        if (!rec) return null
        return {
          head: rec.head,
          session: structuredClone(rec.session),
          entries: structuredClone(rec.entries),
          setAside: [],
        }
      },
      origins: async () => [],
    }

    const providerModels: Partial<ProviderModel>[] = [
      { id: 'custom-neon', reasoningLevels: ['high', 'xhigh', 'max'] as ModelReasoningLevel[] },
    ]
    const specs: Record<string, ModelSpec> = {
      'custom-neon': { defaultEffort: 'xhigh', choices: ['high', 'xhigh', 'max'] },
    }
    const h1 = await createEffortHarness({
      modelSpecs: specs,
      defaultModel: 'custom-neon',
      threads,
      providerModels,
    })
    const effortId = h1.effortIdOf(AGENT_A)
    const s1 = await h1.sessions.create({
      agentId: AGENT_A,
      projectPath: h1.repoDir,
      provider: { providerId: 'p-test', protocol: 'anthropic', model: 'custom-neon' },
      prompt: [{ type: 'text', text: 'first turn' }],
    })
    await vi.waitFor(() => expect(h1.sessions.summary(s1.id).status).toBe('ready'))
    await h1.sessions.setConfigOption(s1.id, effortId, 'xhigh')
    h1.sessions.shutdown()
    await h1.sessions.flush()

    // While the session is unloaded on disk, the provider refreshes and drops xhigh.
    providerModels[0]!.reasoningLevels = ['high', 'max'] as ModelReasoningLevel[]
    specs['custom-neon'] = { defaultEffort: 'high', choices: ['high', 'max'] }

    const h2 = await createEffortHarness({
      dir: h1.dir,
      repoDir: h1.repoDir,
      modelSpecs: specs,
      defaultModel: 'custom-neon',
      threads,
      providerModels,
    })
    const sessionsPath = sessionsFile(h1.dir, () => {}).file
    const rawBeforeRead = await readFile(sessionsPath, 'utf8')
    writeCalls.length = 0

    // Read-only open() displays lowered `high` without writing to disk or adding a notice.
    const viewed1 = await h2.sessions.open(s1.id)
    const viewed2 = await h2.sessions.open(s1.id)
    expect(optionValue(viewed1.session.config, effortId)).toBe('high')
    expect(optionValue(viewed2.session.config, effortId)).toBe('high')
    expect(viewed1.entries.filter((e) => e.kind === 'notice')).toHaveLength(0)
    expect(writeCalls).toHaveLength(0)
    await h2.sessions.flush()
    expect(await readFile(sessionsPath, 'utf8')).toBe(rawBeforeRead)

    // Reopening to actually use the session emits one warning notice and persists providerWantedEffort.
    await h2.sessions.prompt(s1.id, [{ type: 'text', text: 'second turn' }])
    await vi.waitFor(() => expect(h2.sessions.summary(s1.id).status).toBe('ready'))
    const reopened = await h2.sessions.open(s1.id)
    expect(optionValue(reopened.session.config, effortId)).toBe('high')
    const noticesAfterReopen = reopened.entries.filter((e) => e.kind === 'notice')
    expect(noticesAfterReopen).toHaveLength(1)
    h2.sessions.shutdown()
    await h2.sessions.flush()
    const savedIndex = JSON.parse(await readFile(sessionsPath, 'utf8')) as {
      sessions: { id: string; providerWantedEffort?: string }[]
    }
    expect(savedIndex.sessions.find((item) => item.id === s1.id)?.providerWantedEffort).toBe(
      'xhigh',
    )

    // Reopening again while xhigh is still absent must not duplicate the notice.
    const h3 = await createEffortHarness({
      dir: h1.dir,
      repoDir: h1.repoDir,
      modelSpecs: specs,
      defaultModel: 'custom-neon',
      threads,
      providerModels,
    })
    await h3.sessions.prompt(s1.id, [{ type: 'text', text: 'third turn' }])
    await vi.waitFor(() => expect(h3.sessions.summary(s1.id).status).toBe('ready'))
    expect((await h3.sessions.open(s1.id)).entries.filter((e) => e.kind === 'notice')).toHaveLength(
      1,
    )
    h3.sessions.shutdown()
    await h3.sessions.flush()

    // Once the provider restores xhigh, reopening recovers xhigh and clears providerWantedEffort.
    providerModels[0]!.reasoningLevels = ['high', 'xhigh', 'max'] as ModelReasoningLevel[]
    specs['custom-neon'] = { defaultEffort: 'high', choices: ['high', 'xhigh', 'max'] }
    const h4 = await createEffortHarness({
      dir: h1.dir,
      repoDir: h1.repoDir,
      modelSpecs: specs,
      defaultModel: 'custom-neon',
      threads,
      providerModels,
    })
    await h4.sessions.prompt(s1.id, [{ type: 'text', text: 'fourth turn' }])
    await vi.waitFor(() => expect(h4.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue((await h4.sessions.open(s1.id)).session.config, effortId)).toBe('xhigh')
    h4.sessions.shutdown()
    await h4.sessions.flush()
    const restoredIndex = JSON.parse(await readFile(sessionsPath, 'utf8')) as {
      sessions: { id: string; providerWantedEffort?: string }[]
    }
    expect(
      restoredIndex.sessions.find((item) => item.id === s1.id)?.providerWantedEffort,
    ).toBeUndefined()
  })

  it('syncs remembered effort to the running agent when model switch response omits thought_level (#11606)', async () => {
    const h = await createEffortHarness({
      omitThoughtLevelOnModelSwitch: true,
    })
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // Switch to model-b and remember 'low', then switch back to model-a and remember 'high'.
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')
    await h.sessions.setConfigOption(s1.id, effortId, 'low')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-a')
    await h.sessions.setConfigOption(s1.id, effortId, 'high')

    h.setConfigCalls.length = 0
    // Switch model-a ('high') -> model-b (remembered 'low') while upstream omits thought_level.
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')

    const snap = await h.sessions.open(s1.id)
    expect(optionValue(snap.session.config, 'model')).toBe('model-b')
    expect(optionValue(snap.session.config, effortId)).toBe('low')
    // Must actively push effort='low' to the running connection!
    expect(h.setConfigCalls.some((call) => call.id === effortId && call.value === 'low')).toBe(true)

    await h.sessions.prompt(s1.id, [{ type: 'text', text: 'turn 2 on model-b' }])
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots.at(-1)!.config, effortId)).toBe('low')
  })

  it('syncs remembered effort on the fresh connection when a model switch triggers attachAgain (#11606)', async () => {
    const h = await createEffortHarness({
      failFirstModelSwitchForAttachAgain: 'model-b',
      preserveEffortOnModelSwitch: true,
    })
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // Seed remembered effort 'xhigh' for model-b and mark model-b as newly listed after attach.
    const modelBOpt = makeConfig('model-b', 'medium', h.modelSpecs, effortId)
    h.optionsStore.seen(AGENT_A, modelBOpt)
    h.optionsStore.chose(
      AGENT_A,
      modelBOpt.find((o) => o.id === effortId)!,
      'xhigh',
      modelBOpt,
    )
    const liveMap = (
      h.sessions as unknown as { live: Map<string, { refreshedModels: Set<string> }> }
    ).live
    liveMap.get(s1.id)!.refreshedModels.add('model-b')

    // Session starts on model-a at 'medium'. Switch to model-b -> first attempt fails and triggers attachAgain.
    h.setConfigCalls.length = 0
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')

    const modelCalls = h.setConfigCalls.filter((c) => c.id === 'model' && c.value === 'model-b')
    expect(modelCalls).toHaveLength(2)
    const freshConnId = modelCalls[1]!.connId
    expect(freshConnId).not.toBe(modelCalls[0]!.connId)

    // Effort sync must be sent on the fresh post-attachAgain connection, not skipped on the closed old one.
    expect(
      h.setConfigCalls.some(
        (c) => c.connId === freshConnId && c.id === effortId && c.value === 'xhigh',
      ),
    ).toBe(true)

    await h.sessions.prompt(s1.id, [{ type: 'text', text: 'turn 2 after attachAgain' }])
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots.at(-1)!.config, effortId)).toBe('xhigh')
  })

  it('reverts displayed effort and emits a notice when omitted-thought_level effortSync is refused (#11606)', async () => {
    let refuseLow = false
    const h = await createEffortHarness({
      omitThoughtLevelOnModelSwitch: true,
      refuseSetConfig: (id, value) =>
        refuseLow && id === 'effort' && value === 'low' ? new Error('effort low rejected') : null,
    })
    const effortId = h.effortIdOf(AGENT_A)

    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')
    await h.sessions.setConfigOption(s1.id, effortId, 'low')
    await h.sessions.setConfigOption(s1.id, 'model', 'model-a')

    refuseLow = true
    await h.sessions.setConfigOption(s1.id, 'model', 'model-b')

    const snap = await h.sessions.open(s1.id)
    expect(optionValue(snap.session.config, effortId)).toBe('medium')
    expect(snap.entries.some((e) => e.kind === 'notice' && e.severity === 'error')).toBe(true)
  })

  it('preserves and syncs remembered effort during same-provider in-place model switches (#11607)', async () => {
    const providerModels: Partial<ProviderModel>[] = [
      { id: 'prov-a', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
      { id: 'prov-b', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
      { id: 'prov-c', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
    ]
    const specs: Record<string, ModelSpec> = {
      'prov-a': { defaultEffort: 'high', choices: ['low', 'medium', 'high'] },
      'prov-b': { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] },
      'prov-c': { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] },
    }
    // Upstream keeps previous model's effort on model switch (does not reset to prov-b's remembered effort).
    const h = await createEffortHarness({
      modelSpecs: specs,
      defaultModel: 'prov-a',
      preserveEffortOnModelSwitch: true,
      providerModels,
    })
    const effortId = h.effortIdOf(AGENT_A)
    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      provider: { providerId: 'p-test', protocol: 'anthropic', model: 'prov-a' },
      prompt: [{ type: 'text', text: 'turn 1 on prov-a' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // Remember 'low' for prov-b and 'high' for prov-a, and 'low' for prov-c.
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-b',
    })
    await h.sessions.setConfigOption(s1.id, effortId, 'low')
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-c',
    })
    await h.sessions.setConfigOption(s1.id, effortId, 'low')
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-a',
    })
    await h.sessions.setConfigOption(s1.id, effortId, 'high')

    // 1. In-place switch prov-a ('high') -> prov-b (remembered 'low'): must keep 'low' in config AND sync to connection.
    h.setConfigCalls.length = 0
    const res1 = await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-b',
    })
    expect(res1.applied).toBe('in-place')
    const snap1 = await h.sessions.open(s1.id)
    expect(optionValue(snap1.session.config, 'model')).toBe('prov-b')
    expect(optionValue(snap1.session.config, effortId)).toBe('low')
    expect(h.setConfigCalls.some((call) => call.id === effortId && call.value === 'low')).toBe(true)

    await h.sessions.prompt(s1.id, [{ type: 'text', text: 'turn 2 on prov-b' }])
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots.at(-1)!.config, effortId)).toBe('low')

    // 2. In-place switch prov-b ('low') -> prov-c (also remembered 'low'): effort already matches -> no redundant setConfigOption(effort).
    h.setConfigCalls.length = 0
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-c',
    })
    expect(h.setConfigCalls.some((call) => call.id === effortId)).toBe(false)
    const snap2 = await h.sessions.open(s1.id)
    expect(optionValue(snap2.session.config, effortId)).toBe('low')
  })

  it('syncs remembered effort during same-provider in-place switch even when upstream omits thought_level (#11607)', async () => {
    const providerModels: Partial<ProviderModel>[] = [
      { id: 'prov-a', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
      { id: 'prov-b', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
    ]
    const specs: Record<string, ModelSpec> = {
      'prov-a': { defaultEffort: 'high', choices: ['low', 'medium', 'high'] },
      'prov-b': { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] },
    }
    const h = await createEffortHarness({
      modelSpecs: specs,
      defaultModel: 'prov-a',
      preserveEffortOnModelSwitch: true,
      omitThoughtLevelOnModelSwitch: true,
      providerModels,
    })
    const effortId = h.effortIdOf(AGENT_A)
    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      provider: { providerId: 'p-test', protocol: 'anthropic', model: 'prov-a' },
      prompt: [{ type: 'text', text: 'turn 1 on prov-a' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-b',
    })
    await h.sessions.setConfigOption(s1.id, effortId, 'low')
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-a',
    })
    await h.sessions.setConfigOption(s1.id, effortId, 'high')

    h.setConfigCalls.length = 0
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-b',
    })
    expect(h.setConfigCalls.some((call) => call.id === effortId && call.value === 'low')).toBe(true)

    await h.sessions.prompt(s1.id, [{ type: 'text', text: 'turn 2 on prov-b' }])
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))
    expect(optionValue(h.promptSnapshots.at(-1)!.config, effortId)).toBe('low')
  })

  it('does not send effort when switching in-place on a custom provider to a model with reasoning disabled (#11607)', async () => {
    const providerModels: Partial<ProviderModel>[] = [
      { id: 'prov-a', reasoningLevels: ['low', 'medium', 'high'] as ModelReasoningLevel[] },
      { id: 'prov-no-reason', reasoning: false },
    ]
    const specs: Record<string, ModelSpec> = {
      'prov-a': { defaultEffort: 'high', choices: ['low', 'medium', 'high'] },
      'prov-no-reason': { defaultEffort: 'medium', choices: ['low', 'medium', 'high'] },
    }
    const h = await createEffortHarness({
      modelSpecs: specs,
      defaultModel: 'prov-a',
      preserveEffortOnModelSwitch: true,
      providerModels,
    })
    const effortId = h.effortIdOf(AGENT_A)
    const s1 = await h.sessions.create({
      agentId: AGENT_A,
      projectPath: h.repoDir,
      provider: { providerId: 'p-test', protocol: 'anthropic', model: 'prov-a' },
      prompt: [{ type: 'text', text: 'turn 1 on prov-a' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(s1.id).status).toBe('ready'))

    // Even if optionsStore has a stale remembered effort for prov-no-reason, switching to it must
    // strip effort and never send setConfigOption(effort).
    h.setConfigCalls.length = 0
    await h.sessions.setProvider(s1.id, {
      providerId: 'p-test',
      protocol: 'anthropic',
      model: 'prov-no-reason',
    })
    expect(h.setConfigCalls.some((call) => call.id === effortId)).toBe(false)
    const snap = await h.sessions.open(s1.id)
    expect(snap.session.config.find((o) => o.category === 'thought_level')).toBeUndefined()
  })
})
