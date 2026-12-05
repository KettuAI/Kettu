import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { restoreConfig as restoreClaudeConfig } from '../claude/stored-config'
import {
  AgentRequestError,
  type AgentConnection,
  type PromptBlock,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { OutsideReader } from '../outside-sessions'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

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

function claudeDefaults(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask before edits' },
        { value: 'acceptEdits', name: 'Accept edits' },
        { value: 'plan', name: 'Plan' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Default (recommended)', modelId: 'claude-sonnet-5-5' },
        { value: 'opus', name: 'Opus', modelId: 'claude-opus-5-5[1m]' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    },
    {
      id: 'fast',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      value: false,
    },
    {
      id: '__ultracode',
      name: 'Ultracode',
      category: 'other',
      type: 'boolean',
      value: 'default',
      defaultValue: false,
    },
  ]
}

function codexDefaults(): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [
        { value: 'default', name: 'Ask before edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'full-access', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gpt-5',
      choices: [
        { value: 'gpt-5', name: 'GPT-5' },
        { value: 'gpt-5-codex', name: 'GPT-5 Codex' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'service_tier',
      name: 'Speed',
      category: 'model_config',
      type: 'select',
      value: 'standard',
      choices: [
        { value: 'standard', name: 'Standard' },
        { value: 'fast', name: 'Fast' },
      ],
    },
  ]
}

interface RecordedCall {
  sessionId: string
  optionId: string
  value: string | boolean
}

function createFakeConnection(
  makeDefaults: () => ConfigOption[],
  hooks: {
    onCloseSession?: (sessionId: string) => Promise<void>
    onResume?: (sessionId: string, options: SessionOptions) => Promise<SessionSetup | null>
    onLoad?: (
      sessionId: string,
      options: SessionOptions,
      target: SessionTarget | undefined,
    ) => Promise<SessionSetup | null>
    refuseOption?: (optionId: string, value: string | boolean) => boolean
  } = {},
) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const activeConfigs = new Map<string, ConfigOption[]>()
  const setCalls: RecordedCall[] = []
  const promptConfigs: { sessionId: string; text: string; config: ConfigOption[] }[] = []
  const resumeCalls: { sessionId: string; options: SessionOptions }[] = []
  const loadCalls: { sessionId: string; options: SessionOptions }[] = []

  const clone = (config: readonly ConfigOption[]): ConfigOption[] =>
    config.map((option) => ({ ...option }))

  const openFresh = (sessionId: string): ConfigOption[] => {
    const config = makeDefaults()
    activeConfigs.set(sessionId, config)
    return clone(config)
  }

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
      const sessionId = `acp-${++seq}`
      return { sessionId, config: openFresh(sessionId) }
    },
    async resumeSession(sessionId: string, _cwd: string, options: SessionOptions = {}) {
      resumeCalls.push({ sessionId, options })
      const override = await hooks.onResume?.(sessionId, options)
      if (override) {
        activeConfigs.set(sessionId, clone(override.config))
        return override
      }
      return { config: openFresh(sessionId) }
    },
    async loadSession(sessionId: string, _cwd: string, options: SessionOptions = {}) {
      loadCalls.push({ sessionId, options })
      const target = targets.get(sessionId)
      const override = await hooks.onLoad?.(sessionId, options, target)
      if (override) {
        activeConfigs.set(sessionId, clone(override.config))
        return override
      }
      if (target) {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'user',
                id: 'r:1',
                content: [{ type: 'text', text: 'Initial task' }],
                at: 1,
              },
            },
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'r:2',
                markdown: 'Done with initial task.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      }
      return { config: openFresh(sessionId) }
    },
    async closeSession(sessionId: string) {
      activeConfigs.delete(sessionId)
      await hooks.onCloseSession?.(sessionId)
    },
    async setConfigOption(sessionId: string, optionId: string, value: string | boolean) {
      setCalls.push({ sessionId, optionId, value })
      if (hooks.refuseOption?.(optionId, value)) {
        throw new AgentRequestError('agent_error', `Refused ${optionId}=${String(value)}`)
      }
      const current = activeConfigs.get(sessionId) ?? openFresh(sessionId)
      const next = current.map((option) => (option.id === optionId ? { ...option, value } : option))
      activeConfigs.set(sessionId, next)
      return clone(next)
    },
    async prompt(
      sessionId: string,
      blocks: readonly PromptBlock[],
    ): Promise<{ stopReason: StopReason }> {
      const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
      const current = clone(activeConfigs.get(sessionId) ?? [])
      promptConfigs.push({ sessionId, text, config: current })
      const target = targets.get(sessionId)
      target?.apply({
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: target.context().nextId(),
              markdown: 'Reply',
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

  return {
    connection,
    setCalls,
    promptConfigs,
    resumeCalls,
    loadCalls,
    activeConfigs,
  }
}

function createMemoryThreadStore() {
  const stored = new Map<string, StoredThread>()
  let hideStored = false
  let emptySessionConfig = false

  const store = {
    async load(sessionId: string): Promise<StoredThread | null> {
      if (hideStored) return null
      const thread = stored.get(sessionId)
      if (!thread) return null
      if (emptySessionConfig) {
        return { ...thread, session: { ...thread.session, config: [] } }
      }
      return thread
    },
    async page(sessionId: string): Promise<ThreadPage | null> {
      const thread = await store.load(sessionId)
      if (!thread) return null
      return {
        head: thread.head,
        session: thread.session,
        entries: thread.entries.map((item) => item.entry),
        from: 0,
        older: null,
        plan: null,
      }
    },
    async write(sessionId: string, change: ThreadWrite): Promise<void> {
      const existing = stored.get(sessionId)
      const byPos = new Map<number, StoredThread['entries'][number]>()
      if (existing && !change.replace) {
        for (const item of existing.entries) byPos.set(item.pos, item)
      }
      for (const item of change.entries) byPos.set(item.pos, item)
      const entries = [...byPos.values()].sort((a, b) => a.pos - b.pos)
      stored.set(sessionId, {
        head: change.head,
        session: change.session ??
          existing?.session ?? {
            title: null,
            config: [],
            commands: [],
            usage: null,
            subagent: null,
            context: null,
            sideChat: null,
            speed: null,
            lastRequest: null,
          },
        entries,
        setAside: change.setAside ?? existing?.setAside ?? [],
      })
    },
    async remove(sessionIds: readonly string[]): Promise<void> {
      for (const id of sessionIds) stored.delete(id)
    },
    async origins() {
      return []
    },
    async putOrigin() {},
    async tail() {
      return null
    },
    async entry() {
      return null
    },
  } as unknown as ThreadStore

  return {
    store,
    stored,
    setHideStored(value: boolean) {
      hideStored = value
    },
    setEmptySessionConfig(value: boolean) {
      emptySessionConfig = value
    },
  }
}

function optionValue(config: readonly ConfigOption[], id: string): string | boolean | undefined {
  return config.find((option) => option.id === id)?.value
}

let dir = ''
let repo = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-wake-config-'))
  repo = path.join(dir, 'repo')
  await mkdir(repo, { recursive: true })
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) mgr.shutdown()
  await rm(dir, { recursive: true, force: true })
})

function buildManager(
  runtimes: Partial<
    Record<
      AgentId,
      {
        connection: AgentConnection
        capabilities?: Partial<{
          loadSession: boolean
          resumeSession: boolean
          closeSession: boolean
        }>
      }
    >
  >,
  extra: {
    threads?: ThreadStore | null
    outside?: OutsideReader
    timings?: Partial<NonNullable<ConstructorParameters<typeof SessionManager>[0]['timings']>>
  } = {},
) {
  const log = () => {}
  const diagnostics = new Diagnostics()
  const projects = {
    list: () => [],
    resolveDirectory: async (folder: string) => folder,
    add: async () => {},
  } as unknown as Projects
  const file = sessionsFile(dir, log)
  const returned = returnedFile(dir, log)
  const scratch = {
    contains: () => false,
    create: async () => repo,
    removeIfEmpty: async () => {},
  } as unknown as ScratchFolders

  const makeRuntime = (agentId: AgentId) => {
    const entry = runtimes[agentId]
    if (!entry) throw new Error(`Unexpected agent ${agentId}`)
    return {
      agentId,
      connection: entry.connection,
      init: {
        capabilities: {
          loadSession: entry.capabilities?.loadSession ?? true,
          resumeSession: entry.capabilities?.resumeSession ?? true,
          closeSession: entry.capabilities?.closeSession ?? true,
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
    restoreConfig: (agentId: AgentId, config: ConfigOption[], record?: unknown) =>
      agentId === 'claude-code' ? restoreClaudeConfig(config, record) : config,
    hasContext: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const events = new Proxy({}, { get: () => () => {} }) as SessionEvents

  const sessions = new SessionManager({
    file,
    returned,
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
        startedSessions: { working: 5, daily: 100, reports: 10 },
      }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
    portOpen: () => true,
    threads: extra.threads ?? null,
    ...(extra.outside ? { outside: extra.outside } : {}),
    ...(extra.timings ? { timings: extra.timings } : {}),
  })
  managers.push(sessions)
  return { sessions, file }
}

describe('waking a closed session preserves mode, model, and effort', () => {
  it('preserves Claude Code Auto mode, model, effort, and fast mode when closed and woken by send_message', async () => {
    const claude = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high', fast: true },
      prompt: [{ type: 'text', text: 'Start the hand-off' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))
    expect(optionValue(claude.promptConfigs[0]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[0]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[0]!.config, 'effort')).toBe('high')
    expect(optionValue(claude.promptConfigs[0]!.config, 'fast')).toBe(true)

    await sessions.close(created.id)
    claude.setCalls.length = 0

    await sessions.sendFromTool(
      created.id,
      'Please edit the file now',
      { sessionId: 'other-session', title: 'Coordinator' },
      false,
    )
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2))

    expect(optionValue(claude.promptConfigs[1]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[1]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[1]!.config, 'effort')).toBe('high')
    expect(optionValue(claude.promptConfigs[1]!.config, 'fast')).toBe(true)
    expect(claude.setCalls.map((call) => [call.optionId, call.value])).toEqual([
      ['model', 'opus'],
      ['fast', true],
      ['effort', 'high'],
      ['mode', 'auto'],
    ])

    const snap = await sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('auto')
    expect(optionValue(snap.session.config, 'model')).toBe('opus')
    expect(optionValue(snap.session.config, 'effort')).toBe('high')
    expect(optionValue(snap.session.config, 'fast')).toBe(true)
  })

  it('restores Auto mode, model, and effort on reconnect when threads.db has no readable thread or after host restart', async () => {
    const claude1 = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    const first = buildManager(
      { 'claude-code': { connection: claude1.connection } },
      { threads: threads.store },
    )
    await first.sessions.load()

    const created = await first.sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'xhigh' },
      prompt: [{ type: 'text', text: 'First turn' }],
    })
    await vi.waitFor(() => expect(claude1.promptConfigs).toHaveLength(1))
    await first.sessions.close(created.id)
    await first.file.flush()
    first.sessions.shutdown()

    // Simulate a fresh host launch where threads.db has no row for the session so revive() takes reconnect().
    const claude2 = createFakeConnection(claudeDefaults)
    threads.setHideStored(true)
    const second = buildManager(
      { 'claude-code': { connection: claude2.connection } },
      { threads: threads.store },
    )
    await second.sessions.load()

    await second.sessions.sendFromTool(
      created.id,
      'Continue the hand-off after restart',
      { sessionId: 'other-session', title: 'Coordinator' },
      false,
    )
    await vi.waitFor(() => expect(claude2.promptConfigs).toHaveLength(1))

    expect(claude2.loadCalls).toHaveLength(1)
    expect(optionValue(claude2.promptConfigs[0]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude2.promptConfigs[0]!.config, 'model')).toBe('opus')
    expect(optionValue(claude2.promptConfigs[0]!.config, 'effort')).toBe('xhigh')

    const snap = await second.sessions.open(created.id)
    expect(optionValue(snap.session.config, 'mode')).toBe('auto')
    expect(optionValue(snap.session.config, 'model')).toBe('opus')
    expect(optionValue(snap.session.config, 'effort')).toBe('xhigh')
  })

  it('restores saved mode, model, and effort when reconnect runs after an outside write', async () => {
    const claude = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    let outsideWritten = false
    const outside: OutsideReader = {
      lastRequest: async () => null,
      holder: async () => null,
      tail: async () => (outsideWritten ? { uuid: 'outside-uuid-1', outside: true } : null),
    }
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store, outside },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'Start work' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))
    await sessions.close(created.id)

    outsideWritten = true
    claude.setCalls.length = 0

    await sessions.sendFromTool(
      created.id,
      'Resume automatically',
      { sessionId: 'caller-1', title: 'Caller' },
      false,
    )
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2))

    expect(claude.loadCalls).toHaveLength(1)
    expect(optionValue(claude.promptConfigs[1]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[1]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[1]!.config, 'effort')).toBe('high')
  })

  it('restores persisted record config when stored thread has empty config (synthetic ultracode only)', async () => {
    const claude = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'First turn' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))
    await sessions.close(created.id)

    // Stored thread row lost its session config (EMPTY_SESSION), leaving only synthetic __ultracode after fill().
    threads.setEmptySessionConfig(true)
    claude.setCalls.length = 0

    await sessions.prompt(created.id, [{ type: 'text', text: 'User follow-up' }])
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2))

    expect(optionValue(claude.promptConfigs[1]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[1]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[1]!.config, 'effort')).toBe('high')
  })

  it('preserves mode, model, and effort when retry() reconnects after a failed load', async () => {
    let failOnce = true
    const claude = createFakeConnection(claudeDefaults, {
      onLoad: async () => {
        if (failOnce) {
          failOnce = false
          throw new AgentRequestError('agent_error', 'Temporary load failure')
        }
        return null
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'Initial prompt' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))
    await sessions.close(created.id)

    threads.setHideStored(true)
    const failedSnap = await sessions.open(created.id)
    expect(failedSnap.session.status).toBe('failed')

    await sessions.retry(created.id)
    const recovered = await sessions.open(created.id)
    expect(recovered.session.status).toBe('ready')
    expect(optionValue(recovered.session.config, 'mode')).toBe('auto')
    expect(optionValue(recovered.session.config, 'model')).toBe('opus')
    expect(optionValue(recovered.session.config, 'effort')).toBe('high')
  })

  it('waits for an in-flight close() before reviving on send_message and keeps saved settings', async () => {
    const closeGate = deferred<void>()
    const closeStarted = deferred<void>()
    const claude = createFakeConnection(claudeDefaults, {
      onCloseSession: async () => {
        closeStarted.resolve()
        await closeGate.promise
      },
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'First turn' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))

    const closing = sessions.close(created.id)
    await closeStarted.promise

    const waking = sessions.sendFromTool(
      created.id,
      'Wake while closing',
      { sessionId: 'other-session', title: 'Other' },
      false,
    )

    closeGate.resolve()
    await closing
    await waking
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2))

    expect(optionValue(claude.promptConfigs[1]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[1]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[1]!.config, 'effort')).toBe('high')
  })

  it('preserves Codex mode, model, effort, and speed across close/reconnect and clears saved config on agent switch', async () => {
    const codex = createFakeConnection(codexDefaults)
    const claude = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      {
        codex: { connection: codex.connection },
        'claude-code': { connection: claude.connection },
      },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'codex',
      projectPath: repo,
      options: {
        mode: 'auto',
        model: 'gpt-5-codex',
        reasoning_effort: 'high',
        service_tier: 'fast',
      },
      prompt: [{ type: 'text', text: 'Start codex task' }],
    })
    await vi.waitFor(() => expect(codex.promptConfigs).toHaveLength(1))
    await sessions.close(created.id)

    // Force reconnect() path on wake by hiding stored thread.
    threads.setHideStored(true)
    await sessions.sendFromTool(
      created.id,
      'Continue codex task',
      { sessionId: 'caller-1', title: 'Caller' },
      false,
    )
    await vi.waitFor(() => expect(codex.promptConfigs).toHaveLength(2))

    expect(optionValue(codex.promptConfigs[1]!.config, 'mode')).toBe('auto')
    expect(optionValue(codex.promptConfigs[1]!.config, 'model')).toBe('gpt-5-codex')
    expect(optionValue(codex.promptConfigs[1]!.config, 'reasoning_effort')).toBe('high')
    expect(optionValue(codex.promptConfigs[1]!.config, 'service_tier')).toBe('fast')

    // Handing the session over to Claude Code must not leak Codex's saved config values.
    threads.setHideStored(false)
    await sessions.switchAgent({
      sessionId: created.id,
      agentId: 'claude-code',
      content: [{ type: 'text', text: 'Take over on Claude' }],
      options: { mode: 'acceptEdits', model: 'opus', effort: 'high' },
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))

    expect(optionValue(claude.promptConfigs[0]!.config, 'mode')).toBe('acceptEdits')
    expect(optionValue(claude.promptConfigs[0]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[0]!.config, 'effort')).toBe('high')
    expect(claude.setCalls.some((call) => call.optionId === 'service_tier')).toBe(false)
    expect(claude.setCalls.some((call) => call.optionId === 'reasoning_effort')).toBe(false)
  })

  it('posts a warning notice if reconnect cannot restore the saved permission mode', async () => {
    let refuseAuto = false
    const claude = createFakeConnection(claudeDefaults, {
      refuseOption: (optionId, value) => refuseAuto && optionId === 'mode' && value === 'auto',
    })
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const created = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'Start work' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))
    await sessions.close(created.id)

    threads.setHideStored(true)
    refuseAuto = true
    const reopened = await sessions.open(created.id)
    expect(optionValue(reopened.session.config, 'mode')).toBe('default')
    expect(optionValue(reopened.session.config, 'model')).toBe('opus')
    expect(optionValue(reopened.session.config, 'effort')).toBe('high')
    expect(
      reopened.entries.some((entry) => entry.kind === 'notice' && entry.severity === 'warning'),
    ).toBe(true)
  })

  it('preserves parent Auto mode, model, and effort when idle-released and woken by a child completion report', async () => {
    const childDone = deferred<void>()
    let promptSeq = 0
    const claude = createFakeConnection(claudeDefaults)
    const basePrompt = claude.connection.prompt.bind(claude.connection)
    claude.connection.prompt = async (sessionId, blocks, sent, opts) => {
      promptSeq += 1
      if (promptSeq === 2) {
        await childDone.promise
      }
      return basePrompt(sessionId, blocks, sent, opts)
    }
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      {
        threads: threads.store,
        timings: { releaseHiddenMs: 25, releaseShownMs: 25, releaseUnusedMs: 25 },
      },
    )
    await sessions.load()

    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'Coordinate the work' }],
    })
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))

    // Start a child session that reports back when finished.
    const childId = await sessions.startFromTool(parent.id, {
      prompt: 'Do the sub-task',
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
      report: true,
    })

    // Wait for the idle parent to be released in the background while the child is still running.
    await vi.waitFor(() => expect(sessions.summary(parent.id).status).toBe('closed'))
    expect(sessions.summary(childId).status).toBe('running')

    // Let the child finish so deliverReport() wakes the closed parent.
    childDone.resolve()
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(3))

    const wokenPrompt = claude.promptConfigs[2]!
    expect(optionValue(wokenPrompt.config, 'mode')).toBe('auto')
    expect(optionValue(wokenPrompt.config, 'model')).toBe('opus')
    expect(optionValue(wokenPrompt.config, 'effort')).toBe('high')
  })

  it('keeps imported outside values without carrying Full access, then preserves settled settings on later wakes', async () => {
    const claude = createFakeConnection(claudeDefaults)
    const threads = createMemoryThreadStore()
    const file = sessionsFile(dir, () => {})
    file.save({
      version: 1,
      sessions: [
        {
          id: 'imported-1',
          agentId: 'claude-code',
          acpSessionId: 'cli-outside-1',
          projectPath: repo,
          title: 'Imported CLI session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          imported: true,
          outside: {
            model: 'claude-opus-5-5[1m]',
            effort: 'xhigh',
            fast: true,
            mode: 'bypassPermissions',
          },
        },
      ],
    })
    await file.flush()

    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      { threads: threads.store },
    )
    await sessions.load()

    const firstOpen = await sessions.open('imported-1')
    expect(optionValue(firstOpen.session.config, 'mode')).toBe('default')
    expect(optionValue(firstOpen.session.config, 'model')).toBe('opus')
    expect(optionValue(firstOpen.session.config, 'effort')).toBe('xhigh')
    expect(optionValue(firstOpen.session.config, 'fast')).toBe(true)
    expect(firstOpen.entries.some((entry) => entry.kind === 'notice')).toBe(true)

    await sessions.setConfigOption('imported-1', 'mode', 'auto')
    await sessions.close('imported-1')
    threads.setHideStored(true)

    await sessions.sendFromTool(
      'imported-1',
      'Wake imported session',
      { sessionId: 'other', title: 'Other' },
      false,
    )
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1))

    expect(optionValue(claude.promptConfigs[0]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[0]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[0]!.config, 'effort')).toBe('xhigh')
    expect(optionValue(claude.promptConfigs[0]!.config, 'fast')).toBe(true)
  })
})
