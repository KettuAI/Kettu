import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  buildConfig,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  OPTION_IDS,
  type SessionChoices,
} from '../claude/config'
import type { ModelInfo } from '../claude/sdk'
import type { AgentConnection, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

const CLAUDE_MODELS: ModelInfo[] = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Default (recommended)',
    description: 'Opus 5.6 · Best for everyday, complex tasks',
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-6',
    displayName: 'Opus 5.6',
    description: 'For complex work',
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5-6',
    displayName: 'Sonnet 5.6',
    description: 'Everyday work',
  },
  {
    value: 'claude-sonnet-5-5',
    resolvedModel: 'claude-sonnet-5-5',
    displayName: 'Sonnet 5.5',
    description: '',
  },
  {
    value: 'claude-opus-4-6',
    resolvedModel: 'claude-opus-4-6',
    displayName: 'Opus 4.6',
    description: '',
  },
]

const CLAUDE_BARE_ALIAS_MODELS: ModelInfo[] = [
  {
    value: 'default',
    displayName: 'Default (recommended)',
    description: 'Sonnet',
  },
  {
    value: 'sonnet',
    displayName: 'Sonnet',
    description: 'Everyday work',
  },
]

const CLAUDE_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'] as const

interface RecordedSetCall {
  sessionId: string
  optionId: string
  value: string | boolean
}

interface RecordedPrompt {
  sessionId: string
  appliedEffort: string | null
  config: ConfigOption[]
}

function createFakeClaudeConnection(models: readonly ModelInfo[] = CLAUDE_MODELS) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const states = new Map<
    string,
    { choices: SessionChoices; appliedEffort: string | null; config: ConfigOption[] }
  >()
  const setCalls: RecordedSetCall[] = []
  const prompts: RecordedPrompt[] = []

  const rebuild = (choices: SessionChoices): ConfigOption[] =>
    buildConfig(models, choices, CLAUDE_MODES, false, {})

  const connection = {
    isClosed: false,
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    async newSession() {
      const sessionId = `claude-acp-${++seq}`
      const choices: SessionChoices = {
        mode: 'default',
        model: DEFAULT_MODEL,
        effort: DEFAULT_EFFORT,
        fast: false,
        ultracode: 'default',
      }
      const config = rebuild(choices)
      states.set(sessionId, { choices, appliedEffort: null, config })
      return { sessionId, config }
    },
    async closeSession(sessionId: string) {
      states.delete(sessionId)
    },
    async setConfigOption(sessionId: string, optionId: string, value: string | boolean) {
      setCalls.push({ sessionId, optionId, value })
      const state = states.get(sessionId)!
      if (optionId === OPTION_IDS.model && typeof value === 'string') {
        state.choices.model = value
      } else if (optionId === OPTION_IDS.effort && typeof value === 'string') {
        state.choices.effort = value
        state.appliedEffort = value === DEFAULT_EFFORT ? null : value
      } else if (optionId === OPTION_IDS.mode && typeof value === 'string') {
        state.choices.mode = value
      } else if (optionId === OPTION_IDS.fast && typeof value === 'boolean') {
        state.choices.fast = value
      }
      state.config = rebuild(state.choices)
      return state.config
    },
    async prompt(sessionId: string): Promise<{ stopReason: StopReason }> {
      const state = states.get(sessionId)!
      prompts.push({
        sessionId,
        appliedEffort: state.appliedEffort,
        config: state.config.map((option) => ({ ...option })),
      })
      const target = targets.get(sessionId)
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: target.context().nextId(),
              markdown: 'Done.',
              attachments: [],
              streaming: false,
            },
          },
        ],
        effects: [],
      })
      return { stopReason: 'end_turn' }
    },
    async steer() {
      return 'promptRequired' as const
    },
    async cancel() {},
  } as unknown as AgentConnection

  return { connection, setCalls, prompts }
}

function createFakeCodexConnection() {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const configs = new Map<string, ConfigOption[]>()
  const setCalls: RecordedSetCall[] = []
  const prompts: { sessionId: string; config: ConfigOption[] }[] = []

  const defaults = (): ConfigOption[] => [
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
      value: 'gpt-5',
      choices: [{ value: 'gpt-5', name: 'GPT-5' }],
    },
    {
      id: 'reasoning_effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]

  const connection = {
    isClosed: false,
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    async newSession() {
      const sessionId = `codex-acp-${++seq}`
      const config = defaults()
      configs.set(sessionId, config)
      return { sessionId, config }
    },
    async closeSession(sessionId: string) {
      configs.delete(sessionId)
    },
    async setConfigOption(sessionId: string, optionId: string, value: string | boolean) {
      setCalls.push({ sessionId, optionId, value })
      const next = (configs.get(sessionId) ?? defaults()).map((option) =>
        option.id === optionId ? { ...option, value } : option,
      )
      configs.set(sessionId, next)
      return next
    },
    async prompt(sessionId: string): Promise<{ stopReason: StopReason }> {
      prompts.push({ sessionId, config: configs.get(sessionId) ?? [] })
      return { stopReason: 'end_turn' }
    },
    async steer() {
      return 'promptRequired' as const
    },
    async cancel() {},
  } as unknown as AgentConnection

  return { connection, setCalls, prompts }
}

let dir = ''
let repo = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-claude-start-effort-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

function buildManager(runtimes: Partial<Record<AgentId, AgentConnection>>) {
  const log = () => {}
  const diagnostics = new Diagnostics()
  const projects = {
    list: () => [],
    resolveDirectory: async (folder: string) => folder,
    add: async () => {},
  } as unknown as Projects
  const scratch = {
    contains: () => false,
    create: async () => repo,
    removeIfEmpty: async () => {},
  } as unknown as ScratchFolders

  const makeRuntime = (agentId: AgentId) => {
    const connection = runtimes[agentId]
    if (!connection) throw new Error(`Unexpected agent ${agentId}`)
    return {
      agentId,
      connection,
      init: {
        capabilities: {
          loadSession: false,
          resumeSession: false,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          listSessions: false,
          steering: false,
          prompt: { image: false, audio: false, embeddedContext: false },
          ownTitles: null,
        },
      },
    }
  }

  const agents = {
    has: (agentId: AgentId) => agentId in runtimes,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: (agentId: AgentId) => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
    status: (agentId: AgentId) => ({
      id: agentId,
      state: 'ready',
      capabilities: makeRuntime(agentId).init.capabilities,
      limits: [],
    }),
    runtime: (agentId: AgentId) => (agentId in runtimes ? makeRuntime(agentId) : null),
    ensureReady: async (agentId: AgentId) => makeRuntime(agentId),
    runningConfig: () => ({ folder: '/home/ada/.claude', chosen: null }),
    environmentConfig: () => '/home/ada/.claude',
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    whileOpening: <T>(_agentId: AgentId, p: Promise<T>) => p,
    restoreConfig: (_agentId: AgentId, config: ConfigOption[]) => config,
    hasContext: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const events = new Proxy({}, { get: () => () => {} }) as SessionEvents

  const sessions = new SessionManager({
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    agents,
    projects,
    scratch,
    diagnostics,
    git: () => null,
    events,
    platform: 'darwin',
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
    portOpen: () => true,
    threads: null,
  })
  managers.push(sessions)
  return sessions
}

describe('Claude Code start_session effort application (#12600)', () => {
  it('applies explicit effort levels on Turn 1 for Claude 5.5 and 5.6 models, including levels matching the inferred default', async () => {
    const claude = createFakeClaudeConnection(CLAUDE_MODELS)
    const sessions = buildManager({ 'claude-code': claude.connection })
    await sessions.load()

    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
    })

    const cases: Array<{ model: string; effort: string; key?: 'effort' | 'thought_level' }> = [
      { model: 'sonnet', effort: 'high' },
      { model: 'opus', effort: 'xhigh' },
      { model: 'claude-sonnet-5-5', effort: 'max' },
      { model: 'sonnet', effort: 'medium' },
      { model: 'opus', effort: 'high', key: 'thought_level' },
    ]

    for (const [index, entry] of cases.entries()) {
      claude.setCalls.length = 0
      await sessions.startFromTool(parent.id, {
        agentId: 'claude-code',
        projectPath: repo,
        prompt: `Turn 1 for ${entry.model} at ${entry.effort}`,
        options: {
          model: entry.model,
          [entry.key ?? 'effort']: entry.effort,
        },
        report: false,
      })
      await vi.waitFor(() => expect(claude.prompts).toHaveLength(index + 1), { timeout: 10_000 })

      const prompt = claude.prompts[index]!
      expect(prompt.appliedEffort, `${entry.model}/${entry.effort}`).toBe(entry.effort)
      expect(
        claude.setCalls.some((call) => call.optionId === 'effort' && call.value === entry.effort),
        `${entry.model}/${entry.effort}`,
      ).toBe(true)
    }
  })

  it('still applies explicit start effort when activeOption.value equals an inferred high default', async () => {
    const claude = createFakeClaudeConnection(CLAUDE_BARE_ALIAS_MODELS)
    const sessions = buildManager({ 'claude-code': claude.connection })
    await sessions.load()

    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
    })

    // Bare `sonnet` alias infers DOCUMENTED_DEFAULT_EFFORT ('high'), yet Claude Code's fresh
    // session has not received `applyFlagSettings({ effortLevel: 'high' })` until setConfigOption runs.
    claude.setCalls.length = 0
    await sessions.startFromTool(parent.id, {
      agentId: 'claude-code',
      projectPath: repo,
      prompt: 'Run at explicit high',
      options: { model: 'sonnet', effort: 'high' },
      report: false,
    })
    await vi.waitFor(() => expect(claude.prompts).toHaveLength(1), { timeout: 10_000 })
    expect(claude.prompts[0]!.appliedEffort).toBe('high')
    expect(claude.setCalls).toContainEqual(
      expect.objectContaining({ optionId: 'effort', value: 'high' }),
    )
  })

  it('leaves Claude Code at its own default when start_session omits effort, and applies explicit effort on prepared adoption', async () => {
    const claude = createFakeClaudeConnection(CLAUDE_MODELS)
    const sessions = buildManager({ 'claude-code': claude.connection })
    await sessions.load()

    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
    })

    // Omitting effort must not force setConfigOption('effort', ...).
    claude.setCalls.length = 0
    await sessions.startFromTool(parent.id, {
      agentId: 'claude-code',
      projectPath: repo,
      prompt: 'Use model default effort',
      options: { model: 'sonnet' },
      report: false,
    })
    await vi.waitFor(() => expect(claude.prompts).toHaveLength(1), { timeout: 10_000 })
    expect(claude.prompts[0]!.appliedEffort).toBeNull()
    expect(claude.setCalls.some((call) => call.optionId === 'effort')).toBe(false)

    // Implicitly adopting a prepared Claude session with an explicit effort equal to its inferred
    // default ('medium' on Opus 5.6) still sends setConfigOption('effort', 'medium') before Turn 1.
    await sessions.prepare({ agentId: 'claude-code', projectPath: repo }, 'window-1')
    claude.setCalls.length = 0
    await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repo,
        options: { effort: 'medium' },
        prompt: [{ type: 'text', text: 'Prepared turn' }],
      },
      'window-1',
    )
    await vi.waitFor(() => expect(claude.prompts).toHaveLength(2), { timeout: 10_000 })
    expect(claude.prompts[1]!.appliedEffort).toBe('medium')
    expect(claude.setCalls).toContainEqual(
      expect.objectContaining({ optionId: 'effort', value: 'medium' }),
    )
  })

  it('does not send redundant reasoning_effort calls for non-Claude agents when already matching', async () => {
    const codex = createFakeCodexConnection()
    const sessions = buildManager({ codex: codex.connection })
    await sessions.load()

    await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      options: { reasoning_effort: 'high' },
      prompt: [{ type: 'text', text: 'Codex turn' }],
    })
    await vi.waitFor(() => expect(codex.prompts).toHaveLength(1), { timeout: 10_000 })
    expect(codex.setCalls.some((call) => call.optionId === 'reasoning_effort')).toBe(false)
  })
})
