import {
  agent,
  methods,
  type AgentContext,
  type PermissionOption as AcpPermissionOption,
} from '@agentclientprotocol/sdk/unstable'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, PatchBatch, StopReason } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { restoreOmpConfig } from '../acp/omp-access'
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
import { setLocale } from '../i18n'
import type { OutsideReader } from '../outside-sessions'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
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
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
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
    onPatches?: (batch: PatchBatch, ports: readonly string[]) => void
  } = {},
) {
  const ensureReadyCalls: AgentId[] = []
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
    name: (agentId: AgentId) =>
      agentId === 'codex' ? 'Codex' : agentId === 'omp' ? 'OMP' : 'Claude Code',
    status: (agentId: AgentId) => ({
      id: agentId,
      state: 'ready',
      capabilities: makeRuntime(agentId).init.capabilities,
      limits: [],
    }),
    runtime: (agentId: AgentId) => (agentId in runtimes ? makeRuntime(agentId) : null),
    ensureReady: async (agentId: AgentId) => {
      ensureReadyCalls.push(agentId)
      return makeRuntime(agentId)
    },
    runningConfig: () => ({ folder: '/home/ada/.claude', chosen: null }),
    environmentConfig: () => '/home/ada/.claude',
    signedIn: () => {},
    authRequired: () => {},
    sessionsChanged: () => {},
    whileOpening: <T>(_agentId: AgentId, p: Promise<T>) => p,
    restoreConfig: (agentId: AgentId, config: ConfigOption[], record?: unknown) =>
      agentId === 'claude-code'
        ? restoreClaudeConfig(config, record)
        : agentId === 'omp'
          ? restoreOmpConfig(config, record)
          : config,
    hasContext: () => false,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const events = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'patches'
          ? (batch: PatchBatch, ports: readonly string[]) => extra.onPatches?.(batch, ports)
          : () => {},
    },
  ) as SessionEvents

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
        startedSessions: { working: 5, reports: 10, unarchived: null },
      }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
    portOpen: () => true,
    threads: extra.threads ?? null,
    ...(extra.outside ? { outside: extra.outside } : {}),
    ...(extra.timings ? { timings: extra.timings } : {}),
  })
  managers.push(sessions)
  return { sessions, file, ensureReadyCalls }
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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })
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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude1.promptConfigs).toHaveLength(1), { timeout: 10_000 })
    await first.sessions.close(created.id)
    first.sessions.shutdown()
    await first.sessions.flush()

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
    await vi.waitFor(() => expect(claude2.promptConfigs).toHaveLength(1), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })
    await sessions.close(created.id)

    outsideWritten = true
    claude.setCalls.length = 0

    await sessions.sendFromTool(
      created.id,
      'Resume automatically',
      { sessionId: 'caller-1', title: 'Caller' },
      false,
    )
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })
    await sessions.close(created.id)

    // Stored thread row lost its session config (EMPTY_SESSION), leaving only synthetic __ultracode after fill().
    threads.setEmptySessionConfig(true)
    claude.setCalls.length = 0

    await sessions.prompt(created.id, [{ type: 'text', text: 'User follow-up' }])
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })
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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(2), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(codex.promptConfigs).toHaveLength(1), { timeout: 10_000 })
    await sessions.close(created.id)

    // Force reconnect() path on wake by hiding stored thread.
    threads.setHideStored(true)
    await sessions.sendFromTool(
      created.id,
      'Continue codex task',
      { sessionId: 'caller-1', title: 'Caller' },
      false,
    )
    await vi.waitFor(() => expect(codex.promptConfigs).toHaveLength(2), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })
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
    const childStarted = deferred<void>()
    const childDone = deferred<void>()
    let promptSeq = 0
    const claude = createFakeConnection(claudeDefaults)
    const basePrompt = claude.connection.prompt.bind(claude.connection)
    claude.connection.prompt = async (sessionId, blocks, sent, opts) => {
      promptSeq += 1
      if (promptSeq === 2) {
        childStarted.resolve()
        await childDone.promise
      }
      return basePrompt(sessionId, blocks, sent, opts)
    }
    const threads = createMemoryThreadStore()
    const { sessions } = buildManager(
      { 'claude-code': { connection: claude.connection } },
      {
        threads: threads.store,
        timings: { releaseHiddenMs: 50, releaseShownMs: 50, releaseUnusedMs: 50 },
      },
    )
    await sessions.load()

    const parent = await sessions.create({
      agentId: 'claude-code',
      projectPath: repo,
      options: { mode: 'auto', model: 'opus', effort: 'high' },
      prompt: [{ type: 'text', text: 'Coordinate the work' }],
    })
    await vi.waitFor(
      () => {
        expect(claude.promptConfigs).toHaveLength(1)
        expect(sessions.summary(parent.id).status).toBe('ready')
      },
      { timeout: 10_000 },
    )

    // Start a child session that reports back when finished.
    const childId = await sessions.startFromTool(parent.id, {
      prompt: 'Do the sub-task',
      agentId: 'claude-code',
      options: { model: 'opus', effort: 'high' },
      report: true,
    })
    await childStarted.promise

    // Wait for the idle parent to be released in the background while the child is still running.
    await vi.waitFor(() => expect(sessions.summary(parent.id).status).toBe('closed'), {
      timeout: 10_000,
    })
    expect(sessions.summary(childId).status).toBe('running')

    // Let the child finish so deliverReport() wakes the closed parent.
    childDone.resolve()
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(3), { timeout: 10_000 })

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
    await vi.waitFor(() => expect(claude.promptConfigs).toHaveLength(1), { timeout: 10_000 })

    expect(optionValue(claude.promptConfigs[0]!.config, 'mode')).toBe('auto')
    expect(optionValue(claude.promptConfigs[0]!.config, 'model')).toBe('opus')
    expect(optionValue(claude.promptConfigs[0]!.config, 'effort')).toBe('xhigh')
    expect(optionValue(claude.promptConfigs[0]!.config, 'fast')).toBe(true)
  })
})

function legacyOmpStoredConfig(mode: string = 'default'): ConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: mode,
      choices: [
        { value: 'default', name: 'Default', description: 'Standard ACP headless mode' },
        {
          value: 'plan',
          name: 'Plan',
          description:
            'Read-only planning mode that drafts a plan to a markdown file before any code changes',
        },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'anthropic/claude-sonnet-4-5',
      choices: [
        { value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        { value: 'openai/gpt-5.2', name: 'GPT-5.2' },
      ],
    },
    {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      value: 'auto',
      choices: [
        { value: 'off', name: 'Off' },
        { value: 'auto', name: 'Auto' },
      ],
    },
  ]
}

async function createInProcessOmpConnection(
  opts: {
    initialMode?: string
    permissionCommand?: string
  } = {},
) {
  const OMP_ACP_OPTIONS: AcpPermissionOption[] = [
    { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    { optionId: 'reject_always', name: 'Always reject', kind: 'reject_always' },
  ]
  let currentMode = opts.initialMode ?? 'default'
  let currentModel = 'anthropic/claude-sonnet-4-5'
  const setModes: { sessionId: string; modeId: string }[] = []
  const resumeCalls: string[] = []
  const permissionOutcomes: unknown[] = []
  let agentCtx: AgentContext | null = null

  const rawConfig = () => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: currentMode,
      options: [
        { value: 'default', name: 'Default', description: 'Standard ACP headless mode' },
        {
          value: 'plan',
          name: 'Plan',
          description:
            'Read-only planning mode that drafts a plan to a markdown file before any code changes',
        },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      currentValue: currentModel,
      options: [
        { value: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
        { value: 'openai/gpt-5.2', name: 'GPT-5.2' },
      ],
    },
    {
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level' as const,
      type: 'select' as const,
      currentValue: 'auto',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'auto', name: 'Auto' },
      ],
    },
  ]

  const app = agent({ name: 'omp-closed-test' })
    .onRequest(methods.agent.initialize, (ctx) => {
      agentCtx = ctx.client
      return {
        protocolVersion: 1,
        agentInfo: { name: 'omp', title: 'omp', version: '19.4.9' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
        },
      }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      agentCtx = ctx.client
      resumeCalls.push(ctx.params.sessionId)
      return { configOptions: rawConfig() }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      agentCtx = ctx.client
      return { configOptions: rawConfig() }
    })
    .onRequest(methods.agent.session.setMode, (ctx) => {
      setModes.push({ sessionId: ctx.params.sessionId, modeId: ctx.params.modeId })
      currentMode = ctx.params.modeId
      return {}
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => {
      if (ctx.params.configId === 'model' && typeof ctx.params.value === 'string') {
        currentModel = ctx.params.value
      }
      return { configOptions: rawConfig() }
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      if (opts.permissionCommand) {
        const res = await agentCtx!.request(methods.client.session.requestPermission, {
          sessionId: ctx.params.sessionId,
          toolCall: {
            toolCallId: 'omp-tc-1',
            title: opts.permissionCommand,
            kind: 'execute',
            rawInput: { command: opts.permissionCommand },
          },
          options: OMP_ACP_OPTIONS,
        })
        permissionOutcomes.push(res)
      }
      await agentCtx!.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'OMP reply' },
        },
      })
      return { stopReason: 'end_turn' as const }
    })

  const connection = AcpConnection.connect(inProcessTransport(app), {
    agentId: 'omp',
    name: 'OMP',
    platform: 'darwin',
    home: '/Users/tester',
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
  })
  await connection.initialize('0.1.61')
  return { connection, setModes, resumeCalls, permissionOutcomes }
}

describe('closed OMP historical sessions (#4917)', () => {
  it('cold-restores legacy 2-option English OMP sessions into 4 localized modes and refreshes on zh-CN <-> en switch without attaching', async () => {
    const omp = await createInProcessOmpConnection()
    const threads = createMemoryThreadStore()
    const patched: PatchBatch[] = []
    const file = sessionsFile(dir, () => {})
    file.save({
      version: 1,
      sessions: [
        {
          id: 'omp-legacy-default',
          agentId: 'omp',
          acpSessionId: 'omp-acp-1',
          projectPath: repo,
          title: 'Legacy OMP session',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          config: { mode: 'default', model: 'anthropic/claude-sonnet-4-5', thinking: 'auto' },
        },
        {
          id: 'omp-legacy-plan',
          agentId: 'omp',
          acpSessionId: 'omp-acp-2',
          projectPath: repo,
          title: 'Legacy OMP plan session',
          createdAt: 2,
          updatedAt: 2,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          config: { mode: 'plan', model: 'anthropic/claude-sonnet-4-5', thinking: 'auto' },
        },
      ],
    })
    await file.flush()

    for (const [id, acpSessionId, mode] of [
      ['omp-legacy-default', 'omp-acp-1', 'default'],
      ['omp-legacy-plan', 'omp-acp-2', 'plan'],
    ] as const) {
      await threads.store.write(id, {
        head: { agentId: 'omp', acpSessionId },
        session: {
          title: id,
          config: legacyOmpStoredConfig(mode),
          commands: [],
          usage: null,
          subagent: null,
          context: null,
          sideChat: null,
          speed: null,
          lastRequest: null,
        },
        entries: [
          {
            pos: 0,
            entry: {
              kind: 'user',
              id: 'e:1',
              content: [{ type: 'text', text: 'Previous question' }],
              at: 1,
            },
          },
          {
            pos: 1,
            entry: {
              kind: 'agent',
              id: 'e:2',
              markdown: 'Previous answer',
              attachments: [],
              streaming: false,
            },
          },
        ],
      })
    }

    try {
      setLocale('zh-CN')
      const { sessions, ensureReadyCalls } = buildManager(
        { omp: { connection: omp.connection } },
        {
          threads: threads.store,
          onPatches: (batch) => patched.push(batch),
        },
      )
      await sessions.load()

      const snapDefault = await sessions.open('omp-legacy-default')
      expect(snapDefault.session.status).toBe('closed')
      expect(ensureReadyCalls).toEqual([])
      expect(omp.resumeCalls).toEqual([])
      expect(snapDefault.session.config[0]).toMatchObject({
        id: 'mode',
        name: '权限模式',
        value: 'default',
        choices: [
          { value: 'default', name: '默认' },
          { value: 'auto', name: '自动' },
          { value: 'plan', name: '计划' },
          { value: 'full-access', name: '完全访问' },
        ],
      })
      expect(optionValue(snapDefault.session.config, 'model')).toBe('anthropic/claude-sonnet-4-5')

      const snapPlan = await sessions.open('omp-legacy-plan')
      expect(snapPlan.session.status).toBe('closed')
      expect(snapPlan.session.config[0]).toMatchObject({
        id: 'mode',
        value: 'plan',
        choices: [
          { value: 'default', name: '默认' },
          { value: 'auto', name: '自动' },
          { value: 'plan', name: '计划' },
          { value: 'full-access', name: '完全访问' },
        ],
      })

      // Watching a closed session and switching UI language pushes freshly localized mode options without attaching.
      sessions.watch('omp-legacy-default', 'port-1')
      setLocale('en')
      sessions.localeChanged()
      await vi.waitFor(
        () =>
          expect(
            patched.some(
              (batch) =>
                batch.sessionId === 'omp-legacy-default' &&
                batch.patches.some(
                  (patch) =>
                    patch.op === 'session.update' &&
                    patch.changes.config?.[0]?.choices?.map((c) => c.name).join(',') ===
                      'Default,Auto,Plan,Full access',
                ),
            ),
          ).toBe(true),
        { timeout: 10_000 },
      )

      const snapEn = await sessions.open('omp-legacy-default')
      expect(snapEn.session.config[0]).toMatchObject({
        id: 'mode',
        name: 'Permission mode',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
          { value: 'full-access', name: 'Full access' },
        ],
      })
      expect(ensureReadyCalls).toEqual([])
      expect(omp.resumeCalls).toEqual([])
    } finally {
      setLocale('en')
      omp.connection.close()
    }
  })

  it('switches closed OMP session modes without attaching, persists across restart, refreshes locale, and enforces the chosen mode on attach', async () => {
    const omp1 = await createInProcessOmpConnection({ permissionCommand: 'rm -rf dist' })
    const omp2 = await createInProcessOmpConnection({ permissionCommand: 'git status' })
    const threads = createMemoryThreadStore()
    const file = sessionsFile(dir, () => {})
    file.save({
      version: 1,
      sessions: [
        {
          id: 'omp-full',
          agentId: 'omp',
          acpSessionId: 'omp-acp-full',
          projectPath: repo,
          title: 'OMP full-access test',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          config: { mode: 'default', model: 'anthropic/claude-sonnet-4-5', thinking: 'auto' },
        },
        {
          id: 'omp-auto',
          agentId: 'omp',
          acpSessionId: 'omp-acp-auto',
          projectPath: repo,
          title: 'OMP auto test',
          createdAt: 2,
          updatedAt: 2,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          config: { mode: 'default', model: 'anthropic/claude-sonnet-4-5', thinking: 'auto' },
        },
        {
          id: 'omp-plan',
          agentId: 'omp',
          acpSessionId: 'omp-acp-plan',
          projectPath: repo,
          title: 'OMP plan test',
          createdAt: 3,
          updatedAt: 3,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
          config: { mode: 'default', model: 'anthropic/claude-sonnet-4-5', thinking: 'auto' },
        },
      ],
    })
    await file.flush()

    for (const [id, acpSessionId] of [
      ['omp-full', 'omp-acp-full'],
      ['omp-auto', 'omp-acp-auto'],
      ['omp-plan', 'omp-acp-plan'],
    ] as const) {
      await threads.store.write(id, {
        head: { agentId: 'omp', acpSessionId },
        session: {
          title: id,
          config: legacyOmpStoredConfig('default'),
          commands: [],
          usage: null,
          subagent: null,
          context: null,
          sideChat: null,
          speed: null,
          lastRequest: null,
        },
        entries: [
          {
            pos: 0,
            entry: { kind: 'user', id: 'e:1', content: [{ type: 'text', text: 'Hi' }], at: 1 },
          },
          {
            pos: 1,
            entry: {
              kind: 'agent',
              id: 'e:2',
              markdown: 'Hello',
              attachments: [],
              streaming: false,
            },
          },
        ],
      })
    }

    try {
      setLocale('zh-CN')
      const first = buildManager(
        { omp: { connection: omp1.connection } },
        { threads: threads.store },
      )
      await first.sessions.load()

      // 1. Switch closed sessions to auto, full-access, and plan before sending any message: zero attach calls.
      await first.sessions.setConfigOption('omp-full', 'mode', 'auto')
      expect(first.ensureReadyCalls).toEqual([])
      expect(omp1.resumeCalls).toEqual([])
      expect(optionValue(threads.stored.get('omp-full')!.session.config, 'mode')).toBe('auto')

      // Switching UI language while the closed session is in memory refreshes labels without losing value.
      setLocale('en')
      first.sessions.localeChanged()
      const midSnap = await first.sessions.open('omp-full')
      expect(midSnap.session.status).toBe('closed')
      expect(midSnap.session.config[0]).toMatchObject({
        id: 'mode',
        value: 'auto',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
          { value: 'plan', name: 'Plan' },
          { value: 'full-access', name: 'Full access' },
        ],
      })

      setLocale('zh-CN')
      await first.sessions.setConfigOption('omp-full', 'mode', 'full-access')
      await first.sessions.setConfigOption('omp-auto', 'mode', 'auto')
      await first.sessions.setConfigOption('omp-plan', 'mode', 'plan')
      expect(first.ensureReadyCalls).toEqual([])
      expect(omp1.resumeCalls).toEqual([])
      expect(optionValue(threads.stored.get('omp-full')!.session.config, 'mode')).toBe(
        'full-access',
      )
      expect(optionValue(threads.stored.get('omp-auto')!.session.config, 'mode')).toBe('auto')
      expect(optionValue(threads.stored.get('omp-plan')!.session.config, 'mode')).toBe('plan')

      first.sessions.shutdown()
      await first.sessions.flush()

      // 2. Restart host and reopen: persisted modes survive cold restart without attaching.
      const second = buildManager(
        { omp: { connection: omp1.connection } },
        { threads: threads.store },
      )
      await second.sessions.load()

      const reopenedFull = await second.sessions.open('omp-full')
      expect(reopenedFull.session.status).toBe('closed')
      expect(reopenedFull.session.config[0]).toMatchObject({
        id: 'mode',
        value: 'full-access',
        choices: [
          { value: 'default', name: '默认' },
          { value: 'auto', name: '自动' },
          { value: 'plan', name: '计划' },
          { value: 'full-access', name: '完全访问' },
        ],
      })
      expect(second.ensureReadyCalls).toEqual([])

      // 3. Sending a prompt attaches OMP and enforces full-access (auto-approves destructive rm -rf dist).
      await second.sessions.prompt('omp-full', [{ type: 'text', text: 'Clean dist' }])
      await vi.waitFor(() => expect(omp1.permissionOutcomes).toHaveLength(1), { timeout: 10_000 })
      expect(omp1.permissionOutcomes[0]).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })
      expect(second.ensureReadyCalls).toEqual(['omp'])
      expect(omp1.resumeCalls).toEqual(['omp-acp-full'])
      const afterFull = await second.sessions.open('omp-full')
      expect(optionValue(afterFull.session.config, 'mode')).toBe('full-access')

      // 4. Sending a prompt on the plan session attaches OMP and sends upstream session/set_mode('plan').
      await second.sessions.prompt('omp-plan', [{ type: 'text', text: 'Draft a plan' }])
      await vi.waitFor(
        () => expect(omp1.setModes).toContainEqual({ sessionId: 'omp-acp-plan', modeId: 'plan' }),
        { timeout: 10_000 },
      )
      const afterPlan = await second.sessions.open('omp-plan')
      expect(optionValue(afterPlan.session.config, 'mode')).toBe('plan')

      second.sessions.shutdown()
      await second.sessions.flush()

      // 5. Sending a prompt on the auto session attaches OMP and enforces auto mode (auto-allows safe git status).
      const third = buildManager(
        { omp: { connection: omp2.connection } },
        { threads: threads.store },
      )
      await third.sessions.load()
      await third.sessions.prompt('omp-auto', [{ type: 'text', text: 'Check git status' }])
      await vi.waitFor(() => expect(omp2.permissionOutcomes).toHaveLength(1), { timeout: 10_000 })
      expect(omp2.permissionOutcomes[0]).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow_once' },
      })
      const afterAuto = await third.sessions.open('omp-auto')
      expect(optionValue(afterAuto.session.config, 'mode')).toBe('auto')
    } finally {
      setLocale('en')
      omp1.connection.close()
      omp2.connection.close()
    }
  })
})
