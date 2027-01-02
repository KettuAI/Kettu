// Host integration tests for per-agent quota-exhausted rules: relay across harnesses, session
// home preservation, waiting (known reset, error retryAt, 30-minute fallback), restart recovery,
// effort/mode bounds, legacy fallback, and single-session cancel/plan overrides.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { AT_LIMIT_FALLBACK_WAIT_MS } from '@shared/at-limit'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason, TakeoverEntry, ThreadEntry } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptResult,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import type { MapperEffect } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'
import { routableAccounts } from './at-limit-helpers'
import type { SessionEvents } from './deps'
import { WAITING_BACKGROUND_REPORT_MS } from './idle-reports'
import { CONTINUE_PROMPT } from './resume'

const tempDirs: string[] = []
const managers: SessionManager[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const CLAUDE_ID = 'claude-code' as const
const CLAUDE_ALT = 'claude-code~alt' as const
const CODEX_ID = 'codex' as const
const AGY_ID = 'antigravity' as const
const OPENCODE_ID = 'opencode' as const
const ZCODE_ID = 'zcode' as const

const BASE_NOW = Date.UTC(2026, 11, 27, 10, 0, 0)
const MIN = 60_000
const HOUR = 60 * MIN

function claudeConfig(overrides?: {
  model?: string
  effort?: string
  efforts?: string[]
  mode?: string
}): ConfigOption[] {
  const efforts = overrides?.efforts ?? ['low', 'medium', 'high']
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: overrides?.model ?? 'claude-opus-4-6',
      choices: [
        { value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
        { value: 'claude-sonnet-4-6', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: overrides?.effort ?? efforts[efforts.length - 1]!,
      choices: efforts.map((v) => ({ value: v, name: v })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: overrides?.mode ?? 'acceptEdits',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
  ]
}

function codexConfig(overrides?: {
  model?: string
  effort?: string
  mode?: string
}): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: overrides?.model ?? 'gpt-5.4',
      choices: [
        { value: 'gpt-5.4', name: 'GPT-5.4', modelId: 'gpt-5.4' },
        { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', modelId: 'gpt-5.3-codex' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: overrides?.effort ?? 'xhigh',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra high' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: overrides?.mode ?? 'workspace-write',
      choices: [
        { value: 'read-only', name: 'Ask' },
        { value: 'workspace-write', name: 'Accept edits' },
        { value: 'agent', name: 'Auto' },
        { value: 'agent-full-access', name: 'Full access' },
      ],
    },
  ]
}

function agyConfig(overrides?: {
  model?: string
  effort?: string
  efforts?: string[]
  mode?: string
}): ConfigOption[] {
  const efforts = overrides?.efforts ?? ['low', 'medium', 'high']
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: overrides?.model ?? 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', modelId: 'gemini-4-carbon' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: overrides?.effort ?? efforts[efforts.length - 1]!,
      choices: efforts.map((v) => ({ value: v, name: v })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: overrides?.mode ?? 'default',
      choices: [
        { value: 'default', name: 'Ask' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'dangerously-skip-permissions', name: 'Full access' },
      ],
    },
  ]
}

interface PromptRecord {
  agentId: AgentId
  acpId: string
  text: string
  options: Record<string, string | boolean>
}

interface PlanLimitNoticeRecord {
  sessionId: string
  agentId: AgentId
  level: string
  key: string
  title: string
  body: string
}

/** In place of a failure: the agent never answers the prompt. */
const NO_ANSWER = new Error('no answer')

async function createHarness(opts: {
  dir?: string
  initialNow?: number
  settings?: Partial<HostSettings>
  configs?: Partial<Record<AgentId, ConfigOption[]>>
  limits?: Partial<Record<AgentId, PlanLimit[]>>
  storedThreads?: Map<string, StoredThread>
  failNextPrompt?: Partial<Record<AgentId, Error[]>>
  replyBeforeFailing?: boolean
}) {
  const dir = opts.dir ?? (await makeTempDir('kettu-at-limit-'))
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let clock = opts.initialNow ?? BASE_NOW
  let seq = 0
  const storedThreads = opts.storedThreads ?? new Map<string, StoredThread>()
  const limitsByAgent = new Map<AgentId, PlanLimit[]>(
    Object.entries(opts.limits ?? {}) as [AgentId, PlanLimit[]][],
  )
  const failQueues = new Map<AgentId, Error[]>(
    Object.entries(opts.failNextPrompt ?? {}).map(([id, errs]) => [
      id as AgentId,
      [...(errs ?? [])],
    ]),
  )
  const prompts: PromptRecord[] = []
  const planLimitNotices: PlanLimitNoticeRecord[] = []
  const errorAttentions: Array<{ sessionId: string; title: string; body: string }> = []
  const activeConfigs = new Map<string, Record<string, string | boolean>>()
  const targets = new Map<string, SessionTarget>()

  const extraAgents: AgentId[] = (Object.keys(opts.configs ?? {}) as AgentId[]).filter(
    (id) => id !== CLAUDE_ID && id !== CLAUDE_ALT && id !== CODEX_ID && id !== AGY_ID,
  )
  const registeredAgents: AgentId[] = [CLAUDE_ID, CLAUDE_ALT, CODEX_ID, AGY_ID, ...extraAgents]

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  const defaultConfigs: Partial<Record<AgentId, ConfigOption[]>> = {
    [CLAUDE_ID]: opts.configs?.[CLAUDE_ID] ?? claudeConfig(),
    [CLAUDE_ALT]: opts.configs?.[CLAUDE_ALT] ?? claudeConfig(),
    [CODEX_ID]: opts.configs?.[CODEX_ID] ?? codexConfig(),
    [AGY_ID]: opts.configs?.[AGY_ID] ?? agyConfig(),
  }
  for (const id of extraAgents) {
    defaultConfigs[id] = opts.configs![id]!
  }
  for (const [id, cfg] of Object.entries(defaultConfigs) as [AgentId, ConfigOption[]][]) {
    optionsStore.started(id, cfg)
  }

  let settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [
      { id: CLAUDE_ALT, name: 'Claude Alt', configDir: path.join(dir, 'c-alt'), created: true },
    ],
    disabledAgents: [],
    agentOrder: [CLAUDE_ID, CLAUDE_ALT, CODEX_ID, AGY_ID],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    atLimit: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    usage: { fromComputer: false },
    sessionTitles: false,
    promptSuggestions: false,
    continueAfterLimit: true,
    autoSwitchAccountOnLimit: false,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: null,
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
    ...(opts.settings ?? {}),
  }

  const runtimes = new Map<
    AgentId,
    {
      init: { capabilities: { resumeSession: boolean; closeSession: boolean } }
      connection: AgentConnection
    }
  >()
  const names: Partial<Record<AgentId, string>> = {
    [CLAUDE_ID]: 'Claude Code',
    [CLAUDE_ALT]: 'Claude Alt',
    [CODEX_ID]: 'Codex',
    [AGY_ID]: 'Google Antigravity',
    [OPENCODE_ID]: 'OpenCode',
    [ZCODE_ID]: 'ZCode',
  }

  for (const agentId of registeredAgents) {
    const conn: Partial<AgentConnection> = {
      isClosed: false,
      hiddenSessions: false,
      unregister: () => {},
      closeSession: async () => {},
      reopen: () => {},
      newSession: async () => {
        const acpId = `${agentId}-acp-${++seq}`
        const cfg = structuredClone(defaultConfigs[agentId]!)
        activeConfigs.set(acpId, Object.fromEntries(cfg.map((o) => [o.id, o.value])))
        return {
          sessionId: acpId,
          config: cfg,
          commands: [],
          models: [],
        }
      },
      loadSession: async (acpId: string) => {
        const cfg = structuredClone(defaultConfigs[agentId]!)
        if (!activeConfigs.has(acpId)) {
          activeConfigs.set(acpId, Object.fromEntries(cfg.map((o) => [o.id, o.value])))
        }
        return {
          sessionId: acpId,
          config: cfg,
          commands: [],
          models: [],
        }
      },
      resumeSession: async (acpId: string) => {
        const cfg = structuredClone(defaultConfigs[agentId]!)
        if (!activeConfigs.has(acpId)) {
          activeConfigs.set(acpId, Object.fromEntries(cfg.map((o) => [o.id, o.value])))
        }
        return { config: cfg, commands: [] }
      },
      setConfigOption: async (acpId: string, optionId: string, value: string | boolean) => {
        const current = activeConfigs.get(acpId) ?? {}
        current[optionId] = value
        activeConfigs.set(acpId, current)
        return structuredClone(defaultConfigs[agentId]!).map((o) =>
          o.id in current ? { ...o, value: current[o.id]! } : o,
        )
      },
      register: (acpId: string, target: SessionTarget) => void targets.set(acpId, target),
      prompt: async (acpId: string, content) => {
        const text = content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        const currentOpts = { ...(activeConfigs.get(acpId) ?? {}) }
        prompts.push({ agentId, acpId, text, options: currentOpts })
        const err = failQueues.get(agentId)?.shift()
        if (err && opts.replyBeforeFailing) {
          const entry: ThreadEntry = {
            kind: 'agent',
            id: `reply-${prompts.length}`,
            markdown: 'Started',
            attachments: [],
            streaming: false,
          }
          targets.get(acpId)!.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
        }
        if (err === NO_ANSWER) return new Promise<PromptResult>(() => {})
        if (err) throw err
        return { stopReason: 'end_turn' as StopReason } as PromptResult
      },
    }
    runtimes.set(agentId, {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection: conn as AgentConnection,
    })
  }

  const statusFor = (id: AgentId): AgentStatus =>
    ({
      id,
      harnessId: id.includes('~') ? id.slice(0, id.indexOf('~')) : id,
      name: names[id] ?? id,
      state: 'ready',
      cli: null,
      adapter: 'installed',
      registered: true,
      disabled: false,
      capabilities: { steering: false, context: false, rewind: false },
      version: '1.0.0',
      signIn: 'signed-in',
      limits: limitsByAgent.get(id) ?? [],
    }) as unknown as AgentStatus

  const events: SessionEvents = {
    patches: () => {},
    summary: () => {},
    removed: () => {},
    ended: () => {},
    returned: () => {},
    viewers: () => {},
    attention: (sessionId, kind, title, body) => {
      if (kind === 'error') errorAttentions.push({ sessionId, title, body })
    },
    planLimitNotice: (notice) => {
      planLimitNotices.push(notice)
    },
    badge: () => {},
    waiting: () => {},
    seen: () => {},
    viewed: () => {},
    busy: () => {},
    subagentEnded: () => {},
    completed: () => {},
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => names[id] ?? id,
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
      status: (id: AgentId) => statusFor(id),
      statuses: () => registeredAgents.map(statusFor),
      refreshLimits: async () => {},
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
    threads: {
      load: async (id: string) => storedThreads.get(id) ?? null,
      write: async (id: string, write: ThreadWrite) => {
        const prev = storedThreads.get(id)
        const byPos = new Map<number, ThreadEntry>(
          (prev?.entries ?? []).map((item) => [item.pos, item.entry]),
        )
        if (write.replace) byPos.clear()
        if (write.cut !== undefined) {
          for (const pos of [...byPos.keys()]) {
            if (pos >= write.cut) byPos.delete(pos)
          }
        }
        for (const item of write.entries) byPos.set(item.pos, item.entry)
        const entries = [...byPos.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, entry]) => ({ pos, entry }))
        storedThreads.set(id, {
          head: write.head,
          session: write.session ?? prev!.session,
          entries,
          setAside: write.setAside ?? prev?.setAside ?? [],
        })
      },
      page: async (id: string) => {
        const stored = storedThreads.get(id)
        if (!stored) return null
        return {
          head: stored.head,
          session: stored.session,
          entries: stored.entries.map((item) => item.entry),
          from: stored.entries[0]?.pos ?? 0,
          older: null,
          plan: null,
        }
      },
      remove: async (ids: readonly string[]) => {
        for (const id of ids) storedThreads.delete(id)
      },
      putOrigin: async () => {},
      flush: async () => {},
      close: () => {},
    } as unknown as ThreadStore,
    reportsDir: path.join(dir, 'reports'),
    options: optionsStore,
    settings: () => settings,
    diagnostics: new Diagnostics(),
    git: () => null,
    now: () => clock,
    events,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    dir,
    repoDir,
    sessions,
    prompts,
    targets,
    planLimitNotices,
    errorAttentions,
    storedThreads,
    setLimits: (id: AgentId, limits: PlanLimit[]) => limitsByAgent.set(id, limits),
    failNext: (id: AgentId, ...errors: Error[]) => {
      const q = failQueues.get(id) ?? []
      q.push(...errors)
      failQueues.set(id, q)
    },
    updateSettings: (patch: Partial<HostSettings>) => {
      settings = { ...settings, ...patch }
    },
    advanceClock: (ms: number) => {
      clock += ms
    },
    now: () => clock,
    entriesOf: async (sessionId: string): Promise<ThreadEntry[]> => {
      const snap = await sessions.open(sessionId)
      return snap.entries
    },
  }
}

function reachedLimit(resetsAt: number | null): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 100,
    resetsAt,
    state: 'reached',
    observedAt: BASE_NOW,
  }
}

function okLimit(resetsAt: number): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 10,
    resetsAt,
    state: 'ok',
    observedAt: BASE_NOW,
  }
}

describe('the accounts a plugin may route to', () => {
  it('are of the same agent with the same model, whatever the steps name', () => {
    const account = (agentId: AgentId, modelValue: string) => ({
      agentId,
      name: agentId,
      canonicalModelId: modelValue,
      modelValue,
      modelName: modelValue,
      remainingPercent: null,
      options: {},
    })
    const same = account(CLAUDE_ALT, 'claude-opus-4-6')
    const steps = [
      account(CODEX_ID, 'gpt-5.4'),
      account(CODEX_ID, 'claude-opus-4-6'),
      account(CLAUDE_ALT, 'claude-sonnet-4-6'),
      same,
    ]
    const current = { agentId: CLAUDE_ID, model: 'claude-opus-4-6' }
    expect(routableAccounts(current, steps)).toEqual([same])
    expect(routableAccounts({ ...current, model: null }, steps)).toEqual([])
  })
})

describe('per-agent atLimit host behavior', () => {
  it('runs Claude wait and Codex swap side by side without interfering', async () => {
    vi.useFakeTimers()
    const h = await createHarness({
      settings: {
        atLimit: {
          [CLAUDE_ID]: { mode: 'wait', to: [] },
          [CODEX_ID]: {
            mode: 'swap',
            to: [{ agent: AGY_ID, model: 'gemini-4-neon' }],
          },
        },
      },
    })

    const claudeSession = await h.sessions.create({ agentId: CLAUDE_ID, projectPath: h.repoDir })
    const codexSession = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })

    const claudeResetsAt = BASE_NOW + 2 * HOUR
    h.setLimits(CLAUDE_ID, [reachedLimit(claudeResetsAt)])
    h.failNext(
      CLAUDE_ID,
      new AgentRequestError('agent_error', "You've hit your limit · resets 12pm"),
    )
    await h.sessions.prompt(claudeSession.id, [{ type: 'text', text: 'Work on Claude' }])
    await vi.advanceTimersByTimeAsync(0)

    expect(h.sessions.summary(claudeSession.id).agentId).toBe(CLAUDE_ID)
    expect(h.sessions.summary(claudeSession.id).lastTurn?.continuesAt).toBe(claudeResetsAt)

    h.setLimits(CODEX_ID, [reachedLimit(BASE_NOW + 3 * HOUR)])
    h.failNext(CODEX_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(codexSession.id, [{ type: 'text', text: 'Work on Codex' }])
    await vi.advanceTimersByTimeAsync(100)

    const afterCodex = h.sessions.summary(codexSession.id)
    expect(afterCodex.agentId).toBe(AGY_ID)
    expect(afterCodex.home?.agentId).toBe(CODEX_ID)

    // Single takeover entry with structured details, no duplicate info notice.
    const entries = await h.entriesOf(codexSession.id)
    const takeovers = entries.filter((e): e is TakeoverEntry => e.kind === 'takeover')
    expect(takeovers).toHaveLength(1)
    expect(takeovers[0]!.atLimit).toMatchObject({
      reason: 'limit',
      fromAgentId: CODEX_ID,
      toModel: 'gemini-4-neon',
      crossHarness: true,
    })
    const duplicateInfoNotice = entries.filter(
      (e) => e.kind === 'notice' && e.severity === 'info' && e.title.includes('Switched'),
    )
    expect(duplicateInfoNotice).toHaveLength(0)
  })

  it('follows home rule to step 2 even when step 1 own rule is wait, then returns to home after reset', async () => {
    vi.useFakeTimers()
    const h = await createHarness({
      configs: {
        [CODEX_ID]: codexConfig({ model: 'gpt-5.4', effort: 'xhigh', mode: 'workspace-write' }),
        [CLAUDE_ID]: claudeConfig({ effort: 'high', efforts: ['low', 'medium', 'high'] }),
        [AGY_ID]: agyConfig({ effort: 'medium', efforts: ['low', 'medium', 'high'] }),
      },
      settings: {
        atLimit: {
          [CODEX_ID]: {
            mode: 'swap',
            to: [
              { agent: CLAUDE_ID, model: 'claude-opus-4-6' },
              { agent: AGY_ID, model: 'gemini-4-neon' },
            ],
          },
          [CLAUDE_ID]: { mode: 'wait', to: [] },
        },
      },
    })

    const s = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })

    // 1. Codex runs out -> swaps to Claude (effort xhigh downgrades to high, mode workspace-write -> acceptEdits).
    h.setLimits(CODEX_ID, [reachedLimit(BASE_NOW + 2 * HOUR)])
    h.failNext(CODEX_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Build feature' }])
    await vi.advanceTimersByTimeAsync(100)

    expect(h.sessions.summary(s.id).agentId).toBe(CLAUDE_ID)
    expect(h.sessions.summary(s.id).home?.agentId).toBe(CODEX_ID)
    const claudePrompt = h.prompts.find((p) => p.agentId === CLAUDE_ID)!
    expect(claudePrompt.options.model).toBe('claude-opus-4-6')
    expect(claudePrompt.options.thought_level).toBe('high')
    expect(claudePrompt.options.mode).toBe('acceptEdits')

    // 2. Claude runs out while Codex is still exhausted -> follows Codex's rule to step 2 (Antigravity),
    // NOT Claude's own `wait` rule.
    h.setLimits(CLAUDE_ID, [reachedLimit(BASE_NOW + 4 * HOUR)])
    h.failNext(
      CLAUDE_ID,
      new AgentRequestError('agent_error', "You've hit your limit · resets 2pm"),
    )
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Next step' }])
    await vi.advanceTimersByTimeAsync(100)

    expect(h.sessions.summary(s.id).agentId).toBe(AGY_ID)
    expect(h.sessions.summary(s.id).home?.agentId).toBe(CODEX_ID)
    const agyEntries = await h.entriesOf(s.id)
    const secondTakeover = agyEntries
      .filter((e): e is TakeoverEntry => e.kind === 'takeover')
      .at(-1)!
    expect(secondTakeover.atLimit?.skipped).toEqual([
      expect.objectContaining({ agentId: CODEX_ID, reason: 'exhausted' }),
    ])

    // 3. Codex resets -> Antigravity runs out -> returns to home (Codex), restoring home model/effort/mode and clearing it.
    h.setLimits(CODEX_ID, [okLimit(BASE_NOW + 5 * HOUR)])
    h.setLimits(AGY_ID, [reachedLimit(BASE_NOW + 3 * HOUR)])
    h.failNext(AGY_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Finish up' }])
    await vi.advanceTimersByTimeAsync(100)

    expect(h.sessions.summary(s.id).agentId).toBe(CODEX_ID)
    expect(h.sessions.summary(s.id).home).toBeUndefined()
    const backHomePrompt = h.prompts.filter((p) => p.agentId === CODEX_ID).at(-1)!
    expect(backHomePrompt.options.model).toBe('gpt-5.4')
    expect(backHomePrompt.options.thought_level).toBe('xhigh')
    expect(backHomePrompt.options.mode).toBe('workspace-write')
  })

  it('waits for whichever step resets first when all are used up, then hands over to that step', async () => {
    vi.useFakeTimers()
    const codexReset = BASE_NOW + 4 * HOUR
    const claudeReset = BASE_NOW + HOUR
    const h = await createHarness({
      settings: {
        atLimit: {
          [CODEX_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
      limits: {
        [CLAUDE_ID]: [reachedLimit(claudeReset)],
      },
    })

    const s = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    h.setLimits(CODEX_ID, [reachedLimit(codexReset)])
    h.failNext(CODEX_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'All exhausted test' }])
    await vi.advanceTimersByTimeAsync(50)

    const waiting = h.sessions.summary(s.id)
    expect(waiting.agentId).toBe(CODEX_ID)
    expect(waiting.lastTurn?.continuesAt).toBe(claudeReset)
    expect(waiting.lastTurn?.continuesBy).toBe(CLAUDE_ID)

    // Claude resets first -> wake-up hands over to Claude and carries on.
    const delay = claudeReset - BASE_NOW + 30_000
    h.setLimits(CLAUDE_ID, [okLimit(claudeReset + 5 * HOUR)])
    h.advanceClock(delay)
    await vi.advanceTimersByTimeAsync(delay + 100)

    expect(h.sessions.summary(s.id).agentId).toBe(CLAUDE_ID)
    expect(h.sessions.summary(s.id).home?.agentId).toBe(CODEX_ID)
    expect(h.prompts.some((p) => p.agentId === CLAUDE_ID)).toBe(true)
  })

  it('retries every 30 minutes when no reset time is given, and uses error retryAt when present', async () => {
    vi.useFakeTimers()
    const h = await createHarness({
      settings: {
        atLimit: {
          [AGY_ID]: { mode: 'wait', to: [] },
          [CODEX_ID]: { mode: 'wait', to: [] },
        },
      },
    })

    // Case 1: no reset time and no retryAt -> 30 minutes fallback.
    const s30 = await h.sessions.create({ agentId: AGY_ID, projectPath: h.repoDir })
    h.failNext(AGY_ID, new AgentRequestError('agent_error', "You've hit your usage limit."))
    await h.sessions.prompt(s30.id, [{ type: 'text', text: 'No reset timestamp' }])
    await vi.advanceTimersByTimeAsync(50)

    expect(h.sessions.summary(s30.id).lastTurn?.failureReason).toBe('usage_limit')
    expect(h.sessions.summary(s30.id).lastTurn?.continuesAt).toBe(
      BASE_NOW + AT_LIMIT_FALLBACK_WAIT_MS,
    )

    h.advanceClock(AT_LIMIT_FALLBACK_WAIT_MS)
    await vi.advanceTimersByTimeAsync(AT_LIMIT_FALLBACK_WAIT_MS + 100)
    expect(h.prompts.filter((p) => p.agentId === AGY_ID)).toHaveLength(2)

    // Case 2: future retryAt parsed from error text on a failed usage_limit turn.
    const sRetry = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    const nowBefore = h.now()
    h.failNext(
      CODEX_ID,
      new AgentRequestError('agent_error', "You've hit your usage limit. Try again in 45 minutes."),
    )
    await h.sessions.prompt(sRetry.id, [{ type: 'text', text: 'Has retryAt in text' }])
    await vi.advanceTimersByTimeAsync(50)

    const retryTurn = h.sessions.summary(sRetry.id).lastTurn
    expect(retryTurn?.failureReason).toBe('usage_limit')
    expect(retryTurn?.continuesAt).toBe(nowBefore + 45 * MIN)
  })

  type Harness = Awaited<ReturnType<typeof createHarness>>
  const limitHit = () => new AgentRequestError('agent_error', 'You have reached your usage limit')
  /** What the caller, a Claude Code session, was told of the work it had asked for. */
  const told = (harnesses: readonly Harness[]) =>
    harnesses
      .flatMap(({ prompts }) => prompts)
      .filter(({ agentId }) => agentId === CLAUDE_ID)
      .flatMap(({ text }) => text.match(/(?<=you asked the ).+? for (?:failed|has ended)/g) ?? [])
  const askForReport = async (h: Harness) => {
    const caller = await h.sessions.create({ agentId: CLAUDE_ID, projectPath: h.repoDir })
    const child = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    const from = { sessionId: caller.id, title: 'Caller' }
    await h.sessions.sendFromTool(child.id, 'Write the report', from, false)
    await vi.advanceTimersByTimeAsync(500)
    return child.id
  }
  const passReset = async (h: Harness) => {
    h.setLimits(CODEX_ID, [okLimit(BASE_NOW + 6 * HOUR)])
    h.advanceClock(HOUR + MIN)
    await vi.advanceTimersByTimeAsync(HOUR + MIN)
  }

  type Stored = Pick<Parameters<typeof createHarness>[0], 'settings' | 'storedThreads'>
  const restart = async (h: Harness, stored: Stored) => {
    h.sessions.shutdown()
    await h.sessions.flush()
    return createHarness({ ...stored, dir: h.dir })
  }
  const resume = async (h: Harness, child: string) => {
    const update = { version: 1 as const, createdAt: BASE_NOW, fromVersion: '0.2.4' }
    const sessions = [{ sessionId: child, waitingForUser: false }]
    await h.sessions.reconcileInterruptedOnStartup({ ...update, sessions })
    await h.sessions.resumeInterrupted(child)
  }

  const wait = { mode: 'wait' as const, to: [] }
  const swap = { mode: 'swap' as const, to: [{ agent: AGY_ID, model: 'gemini-4-neon' }] }
  it.each([
    ['another agent', swap, 'Google Antigravity', null],
    ['the same agent once it reset', wait, 'Codex', null],
    ['the same agent with a restart of Kettu before it', wait, 'Codex', 'before'],
    ['the same agent with a restart of Kettu within it', wait, 'Codex', 'within'],
  ] as const)(
    'tells the caller how a turn cut off at a limit ended on %s',
    async (_, rule, name, restarts) => {
      vi.useFakeTimers()
      const stored = {
        settings: { atLimit: { [CODEX_ID]: rule } },
        storedThreads: new Map<string, StoredThread>(),
      }
      const first = await createHarness({
        ...stored,
        replyBeforeFailing: true,
        limits: { [CODEX_ID]: [reachedLimit(BASE_NOW + HOUR)] },
        failNextPrompt: { [CODEX_ID]: [limitHit()] },
      })
      const child = await askForReport(first)
      const hosts = [first]
      if (restarts === 'within') {
        first.failNext(CODEX_ID, NO_ANSWER)
        await passReset(first)
        expect(first.prompts.at(-1)?.text).toBe(CONTINUE_PROMPT)
      }
      if (restarts) hosts.push(await restart(first, stored))
      const last = hosts.at(-1)!
      if (restarts === 'within') await resume(last, child)
      else await passReset(last)
      await vi.waitFor(() =>
        expect(told(hosts)).toEqual([
          `Codex session ${child} for failed`,
          `${name} session ${child} for has ended`,
        ]),
      )
    },
  )

  it.each([
    ['ended', false],
    ['failed and then ended by itself', true],
  ])(
    'does not tell the caller again of a turn that %s when later work is carried on',
    async (_, fails) => {
      vi.useFakeTimers()
      const h = await createHarness({
        settings: { atLimit: { [CODEX_ID]: wait } },
        ...(fails ? { failNextPrompt: { [CODEX_ID]: [new Error('upstream stream error')] } } : {}),
      })
      const caller = await h.sessions.create({ agentId: CLAUDE_ID, projectPath: h.repoDir })
      const child = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
      await vi.advanceTimersByTimeAsync(0)
      const target = [...h.targets].find(([acpId]) => acpId.startsWith(CODEX_ID))![1]
      const agent = (...effects: MapperEffect[]) => target.apply({ patches: [], effects })
      const started: MapperEffect = { kind: 'agentTurn', phase: 'started' }
      if (fails) agent({ kind: 'backgroundRunning', running: true, listed: true })
      const from = { sessionId: caller.id, title: 'Caller' }
      await h.sessions.sendFromTool(child.id, 'Write the report', from, false)
      await vi.advanceTimersByTimeAsync(500)
      if (fails) {
        const result = { stopReason: 'end_turn' as const, tokens: null, models: [] }
        agent(started, { kind: 'backgroundRunning', running: false, listed: true })
        agent({ kind: 'agentTurn', phase: 'ended', result })
        await vi.advanceTimersByTimeAsync(500)
      }
      const ended = `Codex session ${child.id} for has ended`
      const before = fails ? [`Codex session ${child.id} for failed`, ended] : [ended]
      expect(told([h])).toEqual(before)

      // The agent wakes up by itself and hits the limit, which the caller does not hear of.
      h.setLimits(CODEX_ID, [reachedLimit(BASE_NOW + HOUR)])
      agent(started)
      agent({ kind: 'agentTurn', phase: 'failed', error: limitHit() })
      await passReset(h)

      expect(h.prompts.at(-1)).toMatchObject({ agentId: CODEX_ID, text: CONTINUE_PROMPT })
      expect(told([h])).toEqual(before)
    },
  )

  it('does not tell the caller again after a restart of what it heard during a wait', async () => {
    vi.useFakeTimers()
    const stored = {
      settings: { atLimit: { [CODEX_ID]: wait } },
      storedThreads: new Map<string, StoredThread>(),
    }
    const first = await createHarness({
      ...stored,
      replyBeforeFailing: true,
      limits: { [CODEX_ID]: [reachedLimit(BASE_NOW + HOUR)] },
      failNextPrompt: { [CODEX_ID]: [limitHit(), NO_ANSWER] },
    })
    const child = await askForReport(first)
    await passReset(first)
    const effects: MapperEffect[] = [{ kind: 'waitingBackground', waiting: true }]
    first.targets.get(first.prompts.at(-1)!.acpId)!.apply({ patches: [], effects })
    await vi.advanceTimersByTimeAsync(WAITING_BACKGROUND_REPORT_MS + 500)
    const heard = [`Codex session ${child} for failed`, `Codex session ${child} for has ended`]
    expect(told([first])).toEqual(heard)

    const last = await restart(first, stored)
    await resume(last, child)
    await vi.waitFor(() => expect(last.prompts).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(5000)
    expect(told([first, last])).toEqual(heard)
  })

  it('never continues or swaps on balance / out-of-credit failures', async () => {
    vi.useFakeTimers()
    const h = await createHarness({
      settings: {
        atLimit: {
          [CODEX_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })

    const s = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    h.failNext(
      CODEX_ID,
      new AgentRequestError('agent_error', 'Insufficient credits: your credit balance is too low'),
    )
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Check billing' }])
    await vi.advanceTimersByTimeAsync(100)

    expect(h.sessions.summary(s.id).agentId).toBe(CODEX_ID)
    expect(h.sessions.summary(s.id).lastTurn?.continuesAt).toBeUndefined()
    expect(h.prompts.filter((p) => p.agentId === CLAUDE_ID)).toHaveLength(0)
  })

  it('preserves waiting timer and relayed home across host restart', async () => {
    vi.useFakeTimers()
    const dir = await makeTempDir('kettu-at-limit-restart-')
    const storedThreads = new Map<string, StoredThread>()
    const resetAt = BASE_NOW + HOUR

    const first = await createHarness({
      dir,
      storedThreads,
      settings: {
        atLimit: {
          [CODEX_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })

    // Session A relays to Claude, then Claude also hits a limit while waiting on Codex's reset.
    const s = await first.sessions.create({ agentId: CODEX_ID, projectPath: first.repoDir })
    first.setLimits(CODEX_ID, [reachedLimit(resetAt)])
    first.failNext(
      CODEX_ID,
      new AgentRequestError('agent_error', 'You have reached your usage limit'),
    )
    await first.sessions.prompt(s.id, [{ type: 'text', text: 'Before restart' }])
    await vi.advanceTimersByTimeAsync(100)
    expect(first.sessions.summary(s.id).agentId).toBe(CLAUDE_ID)
    expect(first.sessions.summary(s.id).home?.agentId).toBe(CODEX_ID)

    first.setLimits(CLAUDE_ID, [reachedLimit(BASE_NOW + 4 * HOUR)])
    first.failNext(CLAUDE_ID, new AgentRequestError('agent_error', "You've hit your limit"))
    await first.sessions.prompt(s.id, [{ type: 'text', text: 'Second exhaustion' }])
    await vi.advanceTimersByTimeAsync(50)
    expect(first.sessions.summary(s.id).lastTurn?.continuesAt).toBe(resetAt)
    expect(first.sessions.summary(s.id).lastTurn?.continuesBy).toBe(CODEX_ID)

    first.sessions.shutdown()
    await first.sessions.flush()

    // Restart a fresh SessionManager from the same disk state.
    const second = await createHarness({
      dir,
      storedThreads,
      initialNow: BASE_NOW + 5 * MIN,
      settings: {
        atLimit: {
          [CODEX_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
      limits: {
        [CODEX_ID]: [okLimit(resetAt + 5 * HOUR)],
        [CLAUDE_ID]: [reachedLimit(BASE_NOW + 4 * HOUR)],
      },
    })

    expect(second.sessions.summary(s.id).agentId).toBe(CLAUDE_ID)
    expect(second.sessions.summary(s.id).home?.agentId).toBe(CODEX_ID)
    expect(second.sessions.summary(s.id).lastTurn?.continuesAt).toBe(resetAt)
    expect(second.sessions.summary(s.id).lastTurn?.continuesBy).toBe(CODEX_ID)

    const delay = resetAt - second.now() + 30_000
    second.advanceClock(delay)
    await vi.advanceTimersByTimeAsync(delay + 100)

    // Returned to home (Codex) after restart!
    expect(second.sessions.summary(s.id).agentId).toBe(CODEX_ID)
    expect(second.sessions.summary(s.id).home).toBeUndefined()
  })

  it('supports cancelContinue, planContinueNow, per-agent atLimitSettingChanged, and legacy fallback', async () => {
    vi.useFakeTimers()
    const resetAt = BASE_NOW + 2 * HOUR
    const h = await createHarness({
      settings: {
        atLimit: {},
        continueAfterLimit: false,
        autoSwitchAccountOnLimit: true,
      },
    })

    // Legacy fallback: autoSwitchAccountOnLimit true + Claude Alt exists -> swaps on limit,
    // and with continueAfterLimit false does not wait when all are used up.
    const sLegacy = await h.sessions.create({ agentId: CLAUDE_ID, projectPath: h.repoDir })
    h.setLimits(CLAUDE_ID, [reachedLimit(resetAt)])
    h.setLimits(CLAUDE_ALT, [reachedLimit(resetAt + HOUR)])
    h.failNext(CLAUDE_ID, new AgentRequestError('agent_error', "You've hit your limit"))
    await h.sessions.prompt(sLegacy.id, [{ type: 'text', text: 'Legacy stop when all out' }])
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sessions.summary(sLegacy.id).lastTurn?.continuesAt).toBeNull()

    // Single-session "continue at the reset" arms continuation without changing settings.
    await h.sessions.planContinueNow(sLegacy.id)
    expect(h.sessions.summary(sLegacy.id).lastTurn?.continuesAt).toBe(resetAt)

    // Single-session "don't continue" cancels it again.
    await h.sessions.cancelContinue(sLegacy.id)
    expect(h.sessions.summary(sLegacy.id).lastTurn?.continuesAt).toBeNull()

    // Per-agent setting change: stop drops planned continuation, wait plans again.
    const sRule = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    h.updateSettings({ atLimit: { [CODEX_ID]: { mode: 'wait', to: [] } } })
    h.setLimits(CODEX_ID, [reachedLimit(resetAt)])
    h.failNext(CODEX_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(sRule.id, [{ type: 'text', text: 'Rule change test' }])
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sessions.summary(sRule.id).lastTurn?.continuesAt).toBe(resetAt)

    h.updateSettings({ atLimit: { [CODEX_ID]: { mode: 'stop', to: [] } } })
    h.sessions.atLimitSettingChanged()
    expect(h.sessions.summary(sRule.id).lastTurn?.continuesAt).toBeNull()

    h.updateSettings({ atLimit: { [CODEX_ID]: { mode: 'wait', to: [] } } })
    h.sessions.atLimitSettingChanged()
    expect(h.sessions.summary(sRule.id).lastTurn?.continuesAt).toBe(resetAt)
  })

  it('plans only what still waits when a rule changes, and never starts sessions stopped long ago', async () => {
    vi.useFakeTimers()
    const h = await createHarness({
      settings: { atLimit: { [CODEX_ID]: { mode: 'stop', to: [] } } },
    })
    const old = await h.sessions.create({ agentId: CODEX_ID, projectPath: h.repoDir })
    h.setLimits(CODEX_ID, [reachedLimit(BASE_NOW + HOUR)])
    h.failNext(CODEX_ID, new AgentRequestError('agent_error', 'You have reached your usage limit'))
    await h.sessions.prompt(old.id, [{ type: 'text', text: 'Stopped for good' }])
    await vi.advanceTimersByTimeAsync(50)
    expect(h.sessions.summary(old.id).lastTurn?.continuesAt).toBeNull()

    h.advanceClock(48 * HOUR)
    h.setLimits(CODEX_ID, [])
    h.updateSettings({ atLimit: { [CODEX_ID]: { mode: 'wait', to: [] } } })
    h.sessions.atLimitSettingChanged()
    expect(h.sessions.summary(old.id).lastTurn?.continuesAt).toBeNull()

    // A try already planned keeps its time.
    const waiting = await h.sessions.create({ agentId: AGY_ID, projectPath: h.repoDir })
    h.failNext(AGY_ID, new AgentRequestError('agent_error', "You've hit your usage limit."))
    await h.sessions.prompt(waiting.id, [{ type: 'text', text: 'No reset known' }])
    await vi.advanceTimersByTimeAsync(50)
    const planned = h.sessions.summary(waiting.id).lastTurn?.continuesAt
    expect(planned).toBe(h.now() + AT_LIMIT_FALLBACK_WAIT_MS)
    h.advanceClock(20 * MIN)
    h.updateSettings({ atLimit: {} })
    h.sessions.atLimitSettingChanged()
    expect(h.sessions.summary(waiting.id).lastTurn?.continuesAt).toBe(planned)
  })

  it('keeps trying while no reset is known, and says so once', async () => {
    vi.useFakeTimers()
    const h = await createHarness({ settings: { atLimit: {} } })
    const s = await h.sessions.create({ agentId: AGY_ID, projectPath: h.repoDir })
    const failure = () => new AgentRequestError('agent_error', "You've hit your usage limit.")
    h.failNext(AGY_ID, failure(), failure())
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Overnight work' }])
    await vi.advanceTimersByTimeAsync(50)

    h.advanceClock(AT_LIMIT_FALLBACK_WAIT_MS)
    await vi.advanceTimersByTimeAsync(AT_LIMIT_FALLBACK_WAIT_MS + 100)
    expect(h.prompts).toHaveLength(2)
    expect(h.sessions.summary(s.id).lastTurn?.continuesAt).toBe(h.now() + AT_LIMIT_FALLBACK_WAIT_MS)
    expect(h.planLimitNotices).toHaveLength(1)

    // The reading still says used up without a reset: after a few looks it goes on trying.
    h.setLimits(AGY_ID, [reachedLimit(null)])
    h.advanceClock(AT_LIMIT_FALLBACK_WAIT_MS)
    await vi.advanceTimersByTimeAsync(AT_LIMIT_FALLBACK_WAIT_MS + 6 * MIN)
    expect(h.prompts).toHaveLength(2)
    expect(h.sessions.summary(s.id).lastTurn?.continuesAt).toBe(h.now() + AT_LIMIT_FALLBACK_WAIT_MS)
  })

  it('never widens permissions when switching from unranked OpenCode plan to Claude with bypassPermissions startMode (#13174 path 1)', async () => {
    vi.useFakeTimers()
    const openCodeCfg: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [{ value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' }],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'plan',
        choices: [
          { value: 'plan', name: 'Plan' },
          { value: 'build', name: 'Build' },
        ],
      },
    ]
    const h = await createHarness({
      configs: {
        [OPENCODE_ID]: openCodeCfg,
        [CLAUDE_ID]: claudeConfig({ mode: 'bypassPermissions' }),
      },
      settings: {
        agentOrder: [OPENCODE_ID, CLAUDE_ID],
        startModes: { [CLAUDE_ID]: 'bypassPermissions' },
        atLimit: {
          [OPENCODE_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })

    const s = await h.sessions.create({ agentId: OPENCODE_ID, projectPath: h.repoDir })
    h.setLimits(OPENCODE_ID, [reachedLimit(BASE_NOW + 2 * HOUR)])
    h.failNext(
      OPENCODE_ID,
      new AgentRequestError('agent_error', 'You have reached your usage limit'),
    )
    await h.sessions.prompt(s.id, [{ type: 'text', text: 'Plan only please' }])
    await vi.advanceTimersByTimeAsync(100)

    expect(h.sessions.summary(s.id).agentId).toBe(CLAUDE_ID)
    const claudePrompt = h.prompts.find((p) => p.agentId === CLAUDE_ID)!
    expect(claudePrompt).toBeDefined()
    expect(claudePrompt.options.mode).toBe('default')
  })

  it('carries maxRank through pre-send switch on sessions.create so unranked and ranked targets stay clamped (#13174 path 2)', async () => {
    vi.useFakeTimers()
    const openCodeCfg: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [{ value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' }],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'build',
        choices: [
          { value: 'build', name: 'Build' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ]
    const zcodeCfg: ConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'claude-opus-4-6',
        choices: [{ value: 'claude-opus-4-6', name: 'Opus 4.6', modelId: 'claude-opus-4-6' }],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'yolo',
        choices: [
          { value: 'default', name: 'Ask' },
          { value: 'yolo', name: 'YOLO' },
        ],
      },
    ]

    // Case A: Claude (exhausted, Ask mode) -> OpenCode (defaults to `build`) clamps to `plan`.
    const hOpenCode = await createHarness({
      configs: {
        [CLAUDE_ID]: claudeConfig({ mode: 'default' }),
        [OPENCODE_ID]: openCodeCfg,
      },
      limits: {
        [CLAUDE_ID]: [reachedLimit(BASE_NOW + 2 * HOUR)],
      },
      settings: {
        agentOrder: [CLAUDE_ID, OPENCODE_ID],
        atLimit: {
          [CLAUDE_ID]: {
            mode: 'swap',
            to: [{ agent: OPENCODE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })
    const sOpenCode = await hOpenCode.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: hOpenCode.repoDir,
      options: { mode: 'default' },
      prompt: [{ type: 'text', text: 'First turn from ask mode' }],
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(sOpenCode.agentId).toBe(OPENCODE_ID)
    expect(hOpenCode.prompts.find((p) => p.agentId === OPENCODE_ID)?.options.mode).toBe('plan')

    // Case B: Claude (exhausted, Ask mode) -> ZCode (defaults to `yolo`) clamps to `default`.
    const hZcode = await createHarness({
      configs: {
        [CLAUDE_ID]: claudeConfig({ mode: 'default' }),
        [ZCODE_ID]: zcodeCfg,
      },
      limits: {
        [CLAUDE_ID]: [reachedLimit(BASE_NOW + 2 * HOUR)],
      },
      settings: {
        agentOrder: [CLAUDE_ID, ZCODE_ID],
        atLimit: {
          [CLAUDE_ID]: {
            mode: 'swap',
            to: [{ agent: ZCODE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })
    const sZcode = await hZcode.sessions.create({
      agentId: CLAUDE_ID,
      projectPath: hZcode.repoDir,
      options: { mode: 'default' },
      prompt: [{ type: 'text', text: 'First turn from ask mode' }],
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(sZcode.agentId).toBe(ZCODE_ID)
    expect(hZcode.prompts.find((p) => p.agentId === ZCODE_ID)?.options.mode).toBe('default')

    // Case C: OpenCode (exhausted, plan mode) -> Claude (bypassPermissions startMode) clamps to `default`.
    const hFromOpenCode = await createHarness({
      configs: {
        [OPENCODE_ID]: openCodeCfg,
        [CLAUDE_ID]: claudeConfig({ mode: 'bypassPermissions' }),
      },
      limits: {
        [OPENCODE_ID]: [reachedLimit(BASE_NOW + 2 * HOUR)],
      },
      settings: {
        agentOrder: [OPENCODE_ID, CLAUDE_ID],
        startModes: { [CLAUDE_ID]: 'bypassPermissions' },
        atLimit: {
          [OPENCODE_ID]: {
            mode: 'swap',
            to: [{ agent: CLAUDE_ID, model: 'claude-opus-4-6' }],
          },
        },
      },
    })
    const sFromOpenCode = await hFromOpenCode.sessions.create({
      agentId: OPENCODE_ID,
      projectPath: hFromOpenCode.repoDir,
      options: { mode: 'plan' },
      prompt: [{ type: 'text', text: 'Plan only on pre-send switch' }],
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(sFromOpenCode.agentId).toBe(CLAUDE_ID)
    expect(hFromOpenCode.prompts.find((p) => p.agentId === CLAUDE_ID)?.options.mode).toBe('default')
  })
})
