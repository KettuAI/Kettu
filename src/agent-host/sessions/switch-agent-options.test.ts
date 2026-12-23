// Regression tests for preserving thinking effort and permission mode across `sessions.switchAgent`
// (preview config parity, one-shot `fullAccess: true` attach, cancel mid-attach, same-harness and
// `botModeChosen` fallbacks, unprompted takeover mode recreation, and scope/maxRank fail-closed caps).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type Bot, type BotGrantLevel } from '@shared/bots'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, PatchBatch, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { pathKey } from '../paths'
import type { Projects } from '../projects'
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

const AGY_SLOT_A = 'antigravity~slot-a' as AgentId
const AGY_SLOT_B = 'antigravity~slot-b' as AgentId
const CLAUDE_ID = 'claude-code' as AgentId

function agyModeOption(value: string): ConfigOption {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
      { value: 'dangerously-skip-permissions', name: 'Full access' },
    ],
  }
}

function agyModelOption(value: string): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: [
      { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  }
}

function agyThoughtOption(model: string, value: string): ConfigOption {
  const choices =
    model === 'gemini-4-neon'
      ? [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra' },
        ]
      : [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ]
  return {
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    value,
    choices,
  }
}

function agyConfig(model = 'gemini-4-neon', thought = 'high', mode = 'default'): ConfigOption[] {
  return [agyModeOption(mode), agyModelOption(model), agyThoughtOption(model, thought)]
}

function claudeConfig(mode = 'default', effort = 'high'): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-sonnet-4-6',
      choices: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    },
    {
      id: 'effort',
      name: 'Effort',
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
}

function optionValue(config: readonly ConfigOption[], id: string): string | boolean | undefined {
  return config.find((o) => o.id === id)?.value
}

function makeBot(agentId: AgentId): Bot {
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
  }
}

interface SwitchHarnessOptions {
  dir?: string
  repoDir?: string
  settings?: Partial<HostSettings>
  defaultModelByAgent?: Partial<Record<AgentId, string>>
  offersFullAccess?: (agentId: AgentId) => boolean
  botChatLevel?: () => BotGrantLevel | null
  botChatCeiling?: () => BotGrantLevel
  onNewSession?: (agentId: AgentId, attach: SessionOptions) => Promise<void> | void
}

async function createSwitchHarness(opts: SwitchHarnessOptions = {}) {
  const dir = opts.dir ?? (await makeTempDir('kettu-switch-opts-'))
  const repoDir = opts.repoDir ?? path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const sessionConfigs = new Map<string, ConfigOption[]>()
  const newSessionCalls: { agentId: AgentId; acpId: string; fullAccess?: boolean }[] = []
  const resumeSessionCalls: { agentId: AgentId; acpId: string; fullAccess?: boolean }[] = []
  const setConfigCalls: { agentId: AgentId; acpId: string; id: string; value: string | boolean }[] =
    []
  const closedAcpSessions: { agentId: AgentId; acpId: string }[] = []
  const promptSnapshots: { agentId: AgentId; acpId: string; config: ConfigOption[] }[] = []
  const sessionConfigPatches: { sessionId: string; config: ConfigOption[] }[] = []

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
    const isClaude = agentId === CLAUDE_ID
    const defaultModel = opts.defaultModelByAgent?.[agentId] ?? 'gemini-4-neon'
    const allowFull = opts.offersFullAccess ? opts.offersFullAccess(agentId) : true

    const connection: Partial<AgentConnection> = {
      isClosed: false,
      offersFullAccess: () => allowFull,
      newSession: async (_cwd, attach = {}) => {
        await opts.onNewSession?.(agentId, attach)
        const acpId = `acp-${agentId}-${++acpSeq}`
        const modeVal =
          attach.fullAccess && allowFull
            ? isClaude
              ? 'bypassPermissions'
              : 'dangerously-skip-permissions'
            : 'default'
        const cfg = isClaude ? claudeConfig(modeVal) : agyConfig(defaultModel, 'high', modeVal)
        sessionConfigs.set(acpId, structuredClone(cfg))
        newSessionCalls.push({ agentId, acpId, fullAccess: attach.fullAccess })
        return { sessionId: acpId, config: structuredClone(cfg) }
      },
      resumeSession: async (acpId, _cwd, attach = {}) => {
        resumeSessionCalls.push({ agentId, acpId, fullAccess: attach.fullAccess })
        const existing =
          sessionConfigs.get(acpId) ??
          (isClaude ? claudeConfig('default') : agyConfig(defaultModel, 'high', 'default'))
        const next =
          attach.fullAccess && allowFull
            ? existing.map((o) =>
                o.category === 'mode'
                  ? {
                      ...o,
                      value: isClaude ? 'bypassPermissions' : 'dangerously-skip-permissions',
                    }
                  : o,
              )
            : existing
        sessionConfigs.set(acpId, structuredClone(next))
        return { sessionId: acpId, config: structuredClone(next) }
      },
      setConfigOption: async (acpId, id, value) => {
        setConfigCalls.push({ agentId, acpId, id, value })
        const prev = sessionConfigs.get(acpId) ?? []
        let next = prev.map((opt) => (opt.id === id ? { ...opt, value } : opt))
        if (!isClaude && id === 'model' && typeof value === 'string') {
          const curThought = next.find((opt) => opt.id === 'thought_level')
          const curThoughtVal = typeof curThought?.value === 'string' ? curThought.value : 'high'
          const updatedThought = agyThoughtOption(
            value,
            value === 'gemini-4-neon' ? curThoughtVal : 'high',
          )
          next = next.map((opt) => (opt.id === 'thought_level' ? updatedThought : opt))
        }
        sessionConfigs.set(acpId, structuredClone(next))
        return structuredClone(next)
      },
      prompt: async (acpId): Promise<PromptResult> => {
        const cfg = structuredClone(sessionConfigs.get(acpId) ?? [])
        promptSnapshots.push({ agentId, acpId, config: cfg })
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
      closeSession: async (acpId) => {
        closedAcpSessions.push({ agentId, acpId })
      },
    }

    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    [AGY_SLOT_A, runtimeFor(AGY_SLOT_A)],
    [AGY_SLOT_B, runtimeFor(AGY_SLOT_B)],
    [CLAUDE_ID, runtimeFor(CLAUDE_ID)],
  ])

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()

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

  const events = new Proxy(
    {
      patches: (batch: PatchBatch) => {
        for (const patch of batch.patches) {
          if (patch.op === 'session.update' && Array.isArray(patch.changes.config)) {
            sessionConfigPatches.push({
              sessionId: batch.sessionId,
              config: structuredClone(patch.changes.config),
            })
          }
        }
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target]
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const statusFor = (id: AgentId): AgentStatus =>
    ({
      id,
      harnessId: id === CLAUDE_ID ? 'claude-code' : 'antigravity',
      name: id,
      state: 'ready',
      cli: null,
      adapter: 'installed',
      registered: true,
      disabled: false,
      capabilities: { steering: false, context: false, rewind: false },
      version: '1.5.32',
      signedIn: true,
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
      statuses: () => [AGY_SLOT_A, AGY_SLOT_B, CLAUDE_ID].map(statusFor),
    } as unknown as AgentManager,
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
    events,
    ...(opts.botChatLevel ? { botChatLevel: opts.botChatLevel } : {}),
    ...(opts.botChatCeiling ? { botChatCeiling: opts.botChatCeiling } : {}),
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    sessions,
    optionsStore,
    newSessionCalls,
    resumeSessionCalls,
    setConfigCalls,
    closedAcpSessions,
    promptSnapshots,
    sessionConfigPatches,
  }
}

describe('the model and level the next session starts with (#8054)', () => {
  const prompt = (text: string) => [{ type: 'text' as const, text }]

  it('goes on with what the user switched an account to', async () => {
    const h = await createSwitchHarness()
    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { model: 'gemini-4-neon', thought_level: 'xhigh' },
      prompt: prompt('one'),
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.sessions.isOwnSession(created.id)).toBe(true)

    // The level comes along from the account before, and only the model is chosen.
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: AGY_SLOT_B,
      content: prompt('two'),
      options: { model: 'gemini-4-neon' },
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    expect(h.optionsStore.rememberedOf(AGY_SLOT_B)).toMatchObject({
      model: 'gemini-4-neon',
      thought_level: 'xhigh',
    })
  })

  it('leaves out only a model that is no longer offered', async () => {
    const h = await createSwitchHarness()
    h.optionsStore.started(AGY_SLOT_A, agyConfig())
    const option = (id: string) => agyConfig().find((o) => o.id === id)!
    h.optionsStore.chose(AGY_SLOT_A, option('model'), 'gemini-gone', agyConfig())
    h.optionsStore.chose(AGY_SLOT_A, option('thought_level'), 'low', agyConfig())
    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      prompt: prompt('one'),
    })
    // The message waits for the user to agree to the other model, as it does for any lost value.
    const { config, queuePaused } = (await h.sessions.open(created.id)).session
    expect(queuePaused).toBe(true)
    expect(optionValue(config, 'model')).toBe('gemini-4-neon')
    expect(optionValue(config, 'thought_level')).toBe('low')
  })

  it("gives way to the project's own default when that changed since", async () => {
    const h = await createSwitchHarness()
    const before = agyConfig('gemini-4-neon', 'medium')
    h.optionsStore.started(AGY_SLOT_A, before, pathKey(h.repoDir, process.platform))
    h.optionsStore.chose(AGY_SLOT_A, before[2]!, 'low', before)
    // The harness's agent now starts sessions of this folder at `high`.
    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      prompt: prompt('one'),
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    const { config } = (await h.sessions.open(created.id)).session
    expect(optionValue(config, 'thought_level')).toBe('high')
  })

  it('is not changed by a chat with a Bot', async () => {
    const h = await createSwitchHarness()
    const before = agyConfig()
    h.optionsStore.started(AGY_SLOT_A, before)
    h.optionsStore.chose(AGY_SLOT_A, before[2]!, 'medium', before)
    const bot = makeBot(AGY_SLOT_A)
    const { sessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })
    await h.sessions.setConfigOption(sessionId, 'thought_level', 'xhigh')
    expect(h.sessions.isOwnSession(sessionId)).toBe(false)
    expect(h.optionsStore.rememberedOf(AGY_SLOT_A).thought_level).toBe('medium')
  })

  it('is not changed by a sub-session', async () => {
    const h = await createSwitchHarness()
    const parent = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { model: 'gemini-4-neon', thought_level: 'medium' },
      prompt: prompt('one'),
    })
    await vi.waitFor(() => expect(h.sessions.summary(parent.id).status).toBe('ready'))
    const child = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      parentId: parent.id,
      options: { thought_level: 'low' },
      prompt: prompt('two'),
    })
    await vi.waitFor(() => expect(h.sessions.summary(child.id).status).toBe('ready'))
    await h.sessions.setConfigOption(child.id, 'thought_level', 'xhigh')
    expect(h.sessions.isOwnSession(child.id)).toBe(false)
    expect(h.optionsStore.rememberedOf(AGY_SLOT_A).thought_level).toBe('medium')
  })
})

describe('sessions.switchAgent option preservation (#7037)', () => {
  it('preserves remembered thought_level and mode immediately on handOver and opens takeover with fullAccess: true in one shot', async () => {
    const slotBGate = deferred<void>()
    const h = await createSwitchHarness({
      defaultModelByAgent: { [AGY_SLOT_B]: 'gemini-3-flash' },
      onNewSession: async (agentId) => {
        if (agentId === AGY_SLOT_B) await slotBGate.promise
      },
    })

    // Seed slot-b factory cache with gemini-3-flash / high / default, per-model levels for
    // gemini-4-neon (offering xhigh), and remembered xhigh + Full access.
    const slotBFactory = agyConfig('gemini-3-flash', 'high', 'default')
    h.optionsStore.started(AGY_SLOT_B, slotBFactory, undefined, {
      'gemini-4-neon': agyThoughtOption('gemini-4-neon', 'high'),
    })
    h.optionsStore.chose(
      AGY_SLOT_B,
      slotBFactory.find((o) => o.id === 'model')!,
      'gemini-4-neon',
      slotBFactory,
    )
    h.optionsStore.chose(
      AGY_SLOT_B,
      agyThoughtOption('gemini-4-neon', 'high'),
      'xhigh',
      agyConfig('gemini-4-neon', 'xhigh', 'default'),
    )
    h.optionsStore.chose(
      AGY_SLOT_B,
      slotBFactory.find((o) => o.id === 'mode')!,
      'dangerously-skip-permissions',
      agyConfig('gemini-4-neon', 'xhigh', 'dangerously-skip-permissions'),
    )

    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: {
        model: 'gemini-4-neon',
        thought_level: 'xhigh',
        mode: 'dangerously-skip-permissions',
      },
      prompt: [{ type: 'text', text: 'Turn 1 on slot A' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    h.sessions.watch(created.id, 'port-1')
    h.sessionConfigPatches.length = 0
    h.setConfigCalls.length = 0

    // Switch to slot-b sending only the model pick (just like composer switchNow()).
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 on slot B' }],
      options: { model: 'gemini-4-neon' },
    })

    // Immediately after handOver (while slot-b newSession is still blocked), UI config must already
    // show Gemini 4 Neon / Extra / Full access with zero snap-back to high / default.
    const midSnap = await h.sessions.open(created.id)
    expect(optionValue(midSnap.session.config, 'model')).toBe('gemini-4-neon')
    expect(optionValue(midSnap.session.config, 'thought_level')).toBe('xhigh')
    expect(optionValue(midSnap.session.config, 'mode')).toBe('dangerously-skip-permissions')
    expect(
      h.sessionConfigPatches.some(
        (patch) =>
          optionValue(patch.config, 'thought_level') === 'high' ||
          optionValue(patch.config, 'mode') === 'default',
      ),
    ).toBe(false)

    // Let slot-b finish attaching: it must open directly with fullAccess: true and set model -> xhigh
    // without restarting or calling session/resume.
    slotBGate.resolve()
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const slotBNewCalls = h.newSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)
    expect(slotBNewCalls).toHaveLength(1)
    expect(slotBNewCalls[0]!.fullAccess).toBe(true)
    expect(h.resumeSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)).toHaveLength(0)

    const slotBSetCalls = h.setConfigCalls.filter((c) => c.agentId === AGY_SLOT_B)
    expect(slotBSetCalls.map((c) => [c.id, c.value])).toEqual([
      ['model', 'gemini-4-neon'],
      ['thought_level', 'xhigh'],
    ])

    const prompt2 = h.promptSnapshots[1]!
    expect(prompt2.agentId).toBe(AGY_SLOT_B)
    expect(optionValue(prompt2.config, 'model')).toBe('gemini-4-neon')
    expect(optionValue(prompt2.config, 'thought_level')).toBe('xhigh')
    expect(optionValue(prompt2.config, 'mode')).toBe('dangerously-skip-permissions')
  })

  it('keeps remembered thought_level and mode intact when cancelled mid-attach before restoreAttachedConfig', async () => {
    let blockFirstSlotB = true
    const firstSlotBStarted = deferred<void>()
    const firstSlotBRelease = deferred<void>()
    const h = await createSwitchHarness({
      onNewSession: async (agentId) => {
        if (agentId === AGY_SLOT_B && blockFirstSlotB) {
          blockFirstSlotB = false
          firstSlotBStarted.resolve()
          await firstSlotBRelease.promise
        }
      },
    })

    const slotBFactory = agyConfig('gemini-4-neon', 'high', 'default')
    h.optionsStore.started(AGY_SLOT_B, slotBFactory)
    h.optionsStore.chose(AGY_SLOT_B, slotBFactory[2]!, 'xhigh', agyConfig('gemini-4-neon', 'xhigh'))
    h.optionsStore.chose(
      AGY_SLOT_B,
      slotBFactory[0]!,
      'dangerously-skip-permissions',
      agyConfig('gemini-4-neon', 'xhigh', 'dangerously-skip-permissions'),
    )

    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { thought_level: 'xhigh', mode: 'dangerously-skip-permissions' },
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 cancelled during attach' }],
    })
    await firstSlotBStarted.promise

    await h.sessions.cancel(created.id)
    firstSlotBRelease.resolve()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Even after cancelling before attach finished, config remains at Extra / Full access.
    const afterCancel = await h.sessions.open(created.id)
    expect(afterCancel.session.acpSessionId).toBe('')
    expect(optionValue(afterCancel.session.config, 'thought_level')).toBe('xhigh')
    expect(optionValue(afterCancel.session.config, 'mode')).toBe('dangerously-skip-permissions')

    // Sending again works immediately with fullAccess: true and xhigh without re-picking options.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'Turn 2 retry' }])
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    const prompt2 = h.promptSnapshots[1]!
    expect(prompt2.agentId).toBe(AGY_SLOT_B)
    expect(optionValue(prompt2.config, 'thought_level')).toBe('xhigh')
    expect(optionValue(prompt2.config, 'mode')).toBe('dangerously-skip-permissions')
  })

  it('carries over same-harness mode and thought_level in bot_main (botModeChosen: true) when target account has empty remembered', async () => {
    const h = await createSwitchHarness({
      botChatLevel: () => 'full',
      botChatCeiling: () => 'full',
    })

    // slot-b has factory cache only (empty remembered, no startMode).
    h.optionsStore.started(AGY_SLOT_B, agyConfig('gemini-4-neon', 'high', 'default'))

    const bot = makeBot(AGY_SLOT_A)
    const { sessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'commands',
    })
    // User explicitly switches to Full access and Extra thinking (sets record.botModeChosen = true).
    await h.sessions.setConfigOption(sessionId, 'mode', 'dangerously-skip-permissions')
    await h.sessions.setConfigOption(sessionId, 'thought_level', 'xhigh')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Turn 1 on slot A' }])
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))

    // Switch to brand-new same-harness account slot-b with no remembered values.
    await h.sessions.switchAgent({
      sessionId,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 on fresh slot B' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))

    const slotBNewCalls = h.newSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)
    expect(slotBNewCalls).toHaveLength(1)
    expect(slotBNewCalls[0]!.fullAccess).toBe(true)

    const prompt2 = h.promptSnapshots[1]!
    expect(prompt2.agentId).toBe(AGY_SLOT_B)
    expect(optionValue(prompt2.config, 'mode')).toBe('dangerously-skip-permissions')
    expect(optionValue(prompt2.config, 'thought_level')).toBe('xhigh')

    // Fallback carryover must not overwrite slot-b's global remembered store.
    expect(h.optionsStore.rememberedOf(AGY_SLOT_B).mode).toBeUndefined()
    expect(h.optionsStore.rememberedOf(AGY_SLOT_B).thought_level).toBeUndefined()
  })

  it('falls back to Bot chat level on cross-harness bot_main switch when botModeChosen is true and target has no remembered mode', async () => {
    const h = await createSwitchHarness({
      botChatLevel: () => 'full',
      botChatCeiling: () => 'full',
    })
    h.optionsStore.started(AGY_SLOT_B, agyConfig('gemini-4-neon', 'high', 'default'))

    const bot = makeBot(CLAUDE_ID)
    const { sessionId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: bot.name,
      level: 'full',
    })
    await h.sessions.setConfigOption(sessionId, 'mode', 'bypassPermissions')
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Turn 1 on Claude' }])
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(1))
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 on fresh Antigravity' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))

    expect(h.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).toBe(true)
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('dangerously-skip-permissions')
  })

  it('respects precedence: explicit pick > startMode > remembered > same-harness fallback', async () => {
    const h = await createSwitchHarness({
      settings: {
        startModes: { [AGY_SLOT_B]: 'accept-edits' },
      },
    })
    h.optionsStore.started(AGY_SLOT_B, agyConfig('gemini-4-neon', 'high', 'default'))

    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { thought_level: 'xhigh', mode: 'dangerously-skip-permissions' },
      prompt: [{ type: 'text', text: 'Turn 1 on slot A' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // startMode (accept-edits) beats same-harness fallback (Full access), while thought_level (xhigh)
    // still carries over because slot-b has no remembered thought_level.
    await h.sessions.switchAgent({
      sessionId: created.id,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 with startMode' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    expect(h.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).not.toBe(true)
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('accept-edits')
    expect(optionValue(h.promptSnapshots[1]!.config, 'thought_level')).toBe('xhigh')
  })

  it('recreates an unprompted fresh takeover Antigravity session via session/new instead of session/resume when toggling Full access', async () => {
    const h = await createSwitchHarness()
    h.optionsStore.started(AGY_SLOT_B, agyConfig('gemini-4-neon', 'high', 'default'))

    const created = await h.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: h.repoDir,
      options: { mode: 'default' },
      prompt: [{ type: 'text', text: 'Turn 1 on Claude' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Switch to slot-b without sending a prompt yet (via switchAgentFromTool without text), leaving
    // a fresh unprompted takeover carry (fromTurn: 1) on a thread that already has Turn 1.
    await h.sessions.switchAgentFromTool(created.id, {
      agentId: AGY_SLOT_B,
      options: { mode: 'default' },
    })

    // The effort is kept without opening the session (#10157); the mode opens it with session/new.
    await h.sessions.setConfigOption(created.id, 'thought_level', 'xhigh')
    expect(h.newSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)).toHaveLength(0)
    await h.sessions.setConfigOption(created.id, 'mode', 'accept-edits')
    const firstSlotBNew = h.newSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)
    expect(firstSlotBNew).toHaveLength(1)
    expect(firstSlotBNew[0]!.fullAccess).not.toBe(true)

    h.setConfigCalls.length = 0
    // Now switch into Full access before sending the first prompt to slot-b: must recreate cleanly
    // with session/new (fullAccess: true), close the old unprompted session, and never call resumeSession
    // or setConfigOption('mode', ...).
    await h.sessions.setConfigOption(created.id, 'mode', 'dangerously-skip-permissions')

    const slotBNewAfter = h.newSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)
    expect(slotBNewAfter).toHaveLength(2)
    expect(slotBNewAfter[1]!.fullAccess).toBe(true)
    expect(h.resumeSessionCalls.filter((c) => c.agentId === AGY_SLOT_B)).toHaveLength(0)
    expect(h.setConfigCalls.some((c) => c.agentId === AGY_SLOT_B && c.id === 'mode')).toBe(false)
    expect(
      h.closedAcpSessions.some(
        (c) => c.agentId === AGY_SLOT_B && c.acpId === firstSlotBNew[0]!.acpId,
      ),
    ).toBe(true)

    const snap = await h.sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('dangerously-skip-permissions')
    expect(optionValue(snap.session.config, 'thought_level')).toBe('xhigh')
  })

  it('never passes fullAccess: true when carry.maxRank or offersFullAccess forbids it', async () => {
    const h = await createSwitchHarness({
      offersFullAccess: (id) => id !== AGY_SLOT_B,
    })
    const slotBFactory = agyConfig('gemini-4-neon', 'high', 'default')
    h.optionsStore.started(AGY_SLOT_B, slotBFactory)
    h.optionsStore.chose(
      AGY_SLOT_B,
      slotBFactory[0]!,
      'dangerously-skip-permissions',
      agyConfig('gemini-4-neon', 'high', 'dangerously-skip-permissions'),
    )

    const created = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { mode: 'dangerously-skip-permissions' },
      prompt: [{ type: 'text', text: 'Turn 1' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await h.sessions.switchAgentFromTool(created.id, {
      agentId: AGY_SLOT_B,
      maxRank: 2,
      text: 'Turn 2 clamped',
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))

    expect(h.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).not.toBe(true)
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('accept-edits')
  })

  it('persists fallbackValues across SessionManager reload when cancelled before first takeover turn', async () => {
    const firstSlotBStarted = deferred<void>()
    const firstSlotBRelease = deferred<void>()
    const h1 = await createSwitchHarness({
      onNewSession: async (agentId) => {
        if (agentId === AGY_SLOT_B) {
          firstSlotBStarted.resolve()
          await firstSlotBRelease.promise
        }
      },
    })
    h1.optionsStore.started(AGY_SLOT_B, agyConfig('gemini-4-neon', 'high', 'default'))

    const created = await h1.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h1.repoDir,
      options: { thought_level: 'xhigh', mode: 'dangerously-skip-permissions' },
      prompt: [{ type: 'text', text: 'Turn 1 on slot A' }],
    })
    await vi.waitFor(() => expect(h1.sessions.summary(created.id).status).toBe('ready'))

    await h1.sessions.switchAgent({
      sessionId: created.id,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 cancelled' }],
    })
    await firstSlotBStarted.promise
    await h1.sessions.cancel(created.id)
    firstSlotBRelease.resolve()
    await vi.waitFor(() => expect(h1.sessions.summary(created.id).status).toBe('ready'))

    h1.sessions.shutdown()
    await h1.sessions.flush()

    // Reload a fresh SessionManager against the same state directory (slot-b still has empty remembered).
    const h2 = await createSwitchHarness({ dir: h1.dir, repoDir: h1.repoDir })
    await h2.sessions.queue(created.id, [{ type: 'text', text: 'Turn 2 after restart' }])
    await vi.waitFor(() => expect(h2.promptSnapshots).toHaveLength(1))

    expect(h2.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).toBe(true)
    expect(optionValue(h2.promptSnapshots[0]!.config, 'mode')).toBe('dangerously-skip-permissions')
    expect(optionValue(h2.promptSnapshots[0]!.config, 'thought_level')).toBe('xhigh')
  })

  it('prefers target remembered values over same-harness source values and preserves bot_main channel ceilings', async () => {
    const h = await createSwitchHarness({
      botChatLevel: () => 'write',
      botChatCeiling: () => 'write',
    })
    const slotBFactory = agyConfig('gemini-4-neon', 'high', 'default')
    h.optionsStore.started(AGY_SLOT_B, slotBFactory)
    h.optionsStore.chose(AGY_SLOT_B, slotBFactory[2]!, 'xhigh', agyConfig('gemini-4-neon', 'xhigh'))
    h.optionsStore.chose(
      AGY_SLOT_B,
      slotBFactory[0]!,
      'dangerously-skip-permissions',
      agyConfig('gemini-4-neon', 'xhigh', 'dangerously-skip-permissions'),
    )

    // 1. User session on slot-a (default / low) -> slot-b (remembered Full access / xhigh):
    // target's remembered values win over slot-a's lower fallback values.
    const userSession = await h.sessions.create({
      agentId: AGY_SLOT_A,
      projectPath: h.repoDir,
      options: { thought_level: 'low', mode: 'default' },
      prompt: [{ type: 'text', text: 'Turn 1 on slot A' }],
    })
    await vi.waitFor(() => expect(h.sessions.summary(userSession.id).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: userSession.id,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Turn 2 on slot B' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(2))
    expect(h.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).toBe(true)
    expect(optionValue(h.promptSnapshots[1]!.config, 'mode')).toBe('dangerously-skip-permissions')
    expect(optionValue(h.promptSnapshots[1]!.config, 'thought_level')).toBe('xhigh')

    // 2. External channel bot_main capped at `write`: switching to slot-b (whose global remembered
    // mode is Full access) must stay clamped at `accept-edits` and never pass fullAccess: true.
    h.newSessionCalls.length = 0
    const bot = makeBot(AGY_SLOT_A)
    const { sessionId: channelId } = await h.sessions.createBotMainSession({
      bot,
      workspaceDir: h.repoDir,
      workspaceScoped: true,
      title: 'Channel chat',
      level: 'write',
      outside: true,
    })
    await h.sessions.queue(channelId, [{ type: 'text', text: 'Channel turn 1' }])
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(channelId).status).toBe('ready'))

    await h.sessions.switchAgent({
      sessionId: channelId,
      agentId: AGY_SLOT_B,
      content: [{ type: 'text', text: 'Channel turn 2 on slot B' }],
    })
    await vi.waitFor(() => expect(h.promptSnapshots).toHaveLength(4))
    expect(h.newSessionCalls.find((c) => c.agentId === AGY_SLOT_B)?.fullAccess).not.toBe(true)
    expect(optionValue(h.promptSnapshots[3]!.config, 'mode')).toBe('accept-edits')
  })
})
