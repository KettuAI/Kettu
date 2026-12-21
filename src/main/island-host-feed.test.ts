import { describe, expect, it, vi } from 'vitest'
import type {
  AgentOptions,
  AgentStatus,
  HostEvent,
  HostParams,
  HostResult,
  SessionSummary,
} from '@shared/agent-host'
import type { ThreadEntry } from '@shared/thread'
import type { StepState, TaskStepSummary, TaskSummary } from '@shared/workflow'
import { IslandBridge, type HelperProcess } from './island/bridge'
import { HostFeed, type HostRequest, type IslandHostMethod } from './island/host-feed'
import { ISLAND_PROTOCOL, type MainToIsland } from './island/protocol'
import { buildView, type HostState } from './island/view'

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0)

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

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

function makeSession(
  overrides: Partial<SessionSummary> & Pick<SessionSummary, 'id' | 'agentId'>,
): SessionSummary {
  return {
    projectPath: '/Users/dev/work/kettu',
    scratch: false,
    title: overrides.id,
    status: 'running',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'dev',
    pr: null,
    cache: null,
    model: 'gemini-4-neon',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    turnStartedAt: NOW - 10_000,
    plan: null,
    activity: null,
    phase: 'thinking',
    ...overrides,
  }
}

function makeStep(
  id: string,
  name: string,
  state: StepState,
  sessionId: string | null = null,
): TaskStepSummary {
  return {
    id,
    name,
    state,
    rounds: 1,
    agentId: null,
    sessionId,
    startedAt: NOW - 10_000,
    endedAt: null,
  }
}

function makeTask(overrides: Partial<TaskSummary> & Pick<TaskSummary, 'id'>): TaskSummary {
  return {
    projectPath: '/Users/dev/work/kettu',
    title: `Task ${overrides.id}`,
    workflowId: 'wf-1',
    workflowName: 'Review Flow',
    status: 'running',
    end: null,
    steps: [makeStep('step-1', 'Review', 'running')],
    at: 1,
    needsYou: false,
    needKinds: [],
    error: false,
    running: true,
    branch: null,
    worktreePath: null,
    agents: ['claude-code'],
    pinnedAt: null,
    archivedAt: null,
    unread: false,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
    ...overrides,
  }
}

function makeAgent(
  overrides: Partial<AgentStatus> & Pick<AgentStatus, 'id' | 'harnessId' | 'name'>,
): AgentStatus {
  return {
    harnessName: overrides.name,
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: overrides.harnessId,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: true,
      context: false,
      liveContext: false,
      account: true,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

function makeOptions(agentId: AgentOptions['agentId'], modelName: string): AgentOptions {
  return {
    agentId,
    config: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        value: 'm1',
        choices: [{ value: 'm1', name: modelName }],
      },
    ],
    levels: {},
    remembered: {},
    observedAt: NOW,
  }
}

function hostStateOf(feed: HostFeed, key = 'local'): HostState {
  return {
    key,
    host: null,
    sessions: feed.sessions,
    agents: feed.agents,
    options: feed.options,
    requests: feed.requests,
    tasks: feed.tasks,
    botNames: feed.botNames,
  }
}

function viewSummary(feed: HostFeed): { rows: string[]; requests: string[] } {
  const built = buildView([hostStateOf(feed)], NOW)
  return {
    rows: built.view.rows.map((row) => row.key),
    requests: built.view.requests.map((req) => req.key),
  }
}

function makeToolPermissionEntry(entryId: string, requestId: string, title: string): ThreadEntry {
  return {
    id: entryId,
    kind: 'tool',
    toolKind: 'execute',
    title,
    rawInput: 'pnpm test',
    status: 'pending',
    locations: [],
    content: [],
    permission: {
      requestId,
      options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
    permissionResult: null,
  }
}

describe('HostFeed load() live event buffering and replay', () => {
  it('preserves live session.removed and task.changed review alerts arriving while slower list RPCs are pending (#7485)', async () => {
    const s1 = makeSession({ id: 's1', agentId: 'claude-code', status: 'running' })
    const t1Initial = makeTask({
      id: 't1',
      title: 'PR Review',
      status: 'running',
      needsYou: false,
      needKinds: [],
      steps: [makeStep('st1', 'Review', 'running')],
    })
    const t1NeedsReview = makeTask({
      id: 't1',
      title: 'PR Review',
      status: 'running',
      needsYou: true,
      needKinds: ['review'],
      steps: [makeStep('st1', 'Review', 'needs_you')],
      updatedAt: NOW,
    })

    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()
    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      switch (method) {
        case 'sessions.list':
          return [s1] as HostResult<M>
        case 'agents.list':
          return [] as unknown as HostResult<M>
        case 'agents.options':
          return [] as unknown as HostResult<M>
        case 'tasks.list':
          return [t1Initial] as HostResult<M>
        case 'bots.list':
          return (await botsDeferred.promise) as unknown as HostResult<M>
        default:
          throw new Error(`Unexpected RPC: ${method}`)
      }
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    const loadPromise = feed.load()
    await flushMicrotasks()

    feed.event({ type: 'session.removed', sessionId: 's1' })
    feed.event({ type: 'task.changed', task: t1NeedsReview as never })

    expect(viewSummary(feed)).toEqual({
      rows: [],
      requests: ['task:local/t1'],
    })

    botsDeferred.resolve({ bots: [] })
    await loadPromise

    expect(viewSummary(feed)).toEqual({
      rows: [],
      requests: ['task:local/t1'],
    })
    expect(feed.sessions.has('s1')).toBe(false)
    expect(feed.tasks.get('t1')?.asksYou).toBe(true)

    // Subsequent unrelated event must leave both the removed session and the review alert intact.
    feed.event({ type: 'bot.changed', bot: { id: 'bot-1', name: 'Triage Bot' } as never })
    expect(viewSummary(feed)).toEqual({
      rows: [],
      requests: ['task:local/t1'],
    })
    expect(feed.botNames.get('bot-1')).toBe('Triage Bot')
  })

  it('prevents superseded load() generations from overwriting newer state or leaking buffered events across generations', async () => {
    const s1 = makeSession({ id: 's1', agentId: 'claude-code' })
    const s2 = makeSession({ id: 's2', agentId: 'codex' })
    const sOldEvent = makeSession({ id: 's-old-event', agentId: 'claude-code' })
    const sNewEvent = makeSession({ id: 's-new-event', agentId: 'codex' })

    const load1Bots = deferred<{ bots: { id: string; name: string }[] }>()
    const load2Bots = deferred<{ bots: { id: string; name: string }[] }>()
    let loadCount = 0

    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      if (method === 'sessions.list') {
        loadCount++
        return (loadCount === 1 ? [s1] : [s2]) as HostResult<M>
      }
      if (method === 'agents.list' || method === 'agents.options' || method === 'tasks.list') {
        return [] as unknown as HostResult<M>
      }
      if (method === 'bots.list') {
        const current = loadCount
        return (await (current === 1
          ? load1Bots.promise
          : load2Bots.promise)) as unknown as HostResult<M>
      }
      throw new Error(`Unexpected RPC: ${method}`)
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    const p1 = feed.load()
    await flushMicrotasks()
    // Event during generation 1 must NOT leak into generation 2's replay buffer.
    feed.event({ type: 'session.summary', summary: sOldEvent })

    const p2 = feed.load()
    await flushMicrotasks()
    // Event during generation 2 must replay on top of generation 2's snapshot.
    feed.event({ type: 'session.summary', summary: sNewEvent })

    // Generation 2 settles first.
    load2Bots.resolve({ bots: [{ id: 'b2', name: 'Second' }] })
    await p2

    expect([...feed.sessions.keys()].sort()).toEqual(['s-new-event', 's2'])
    expect(feed.sessions.has('s-old-event')).toBe(false)
    expect(feed.botNames.get('b2')).toBe('Second')

    // Generation 1 settles late and must be completely ignored.
    load1Bots.resolve({ bots: [{ id: 'b1', name: 'Stale' }] })
    await p1

    expect([...feed.sessions.keys()].sort()).toEqual(['s-new-event', 's2'])
    expect(feed.sessions.has('s1')).toBe(false)
    expect(feed.botNames.has('b1')).toBe(false)
    expect(feed.botNames.get('b2')).toBe('Second')
  })

  it('keeps newer load() event buffer intact when an older superseded load() settles or rejects first', async () => {
    const s2 = makeSession({ id: 's2', agentId: 'codex' })
    const load1Sessions = deferred<SessionSummary[]>()
    const load2Bots = deferred<{ bots: { id: string; name: string }[] }>()
    let sessionCalls = 0
    let botCalls = 0

    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      if (method === 'sessions.list') {
        sessionCalls++
        return (sessionCalls === 1 ? await load1Sessions.promise : [s2]) as HostResult<M>
      }
      if (method === 'agents.list' || method === 'agents.options' || method === 'tasks.list') {
        return [] as unknown as HostResult<M>
      }
      if (method === 'bots.list') {
        botCalls++
        return (botCalls === 1 ? { bots: [] } : await load2Bots.promise) as unknown as HostResult<M>
      }
      throw new Error(`Unexpected RPC: ${method}`)
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    const p1 = feed.load()
    const p2 = feed.load()
    await flushMicrotasks()

    // Older load1 rejects while load2 is still pending.
    load1Sessions.reject(new Error('superseded failure'))
    await expect(p1).rejects.toThrow('superseded failure')

    // Events arriving for load2 after load1 rejected must still be buffered and replayed.
    feed.event({ type: 'session.removed', sessionId: 's2' })
    load2Bots.resolve({ bots: [] })
    await p2

    expect(feed.sessions.size).toBe(0)
  })

  it('clears pending buffers and ignores late load() results after clear() teardown', async () => {
    const s1 = makeSession({ id: 's1', agentId: 'claude-code' })
    const t1 = makeTask({
      id: 't1',
      needsYou: true,
      needKinds: ['review'],
      steps: [makeStep('st1', 'Review', 'needs_you')],
    })
    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()

    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      switch (method) {
        case 'sessions.list':
          return [s1] as HostResult<M>
        case 'agents.list':
          return [] as unknown as HostResult<M>
        case 'agents.options':
          return [] as unknown as HostResult<M>
        case 'tasks.list':
          return [t1] as HostResult<M>
        case 'bots.list':
          return (await botsDeferred.promise) as unknown as HostResult<M>
        default:
          throw new Error(`Unexpected RPC: ${method}`)
      }
    }

    const changed = vi.fn()
    const feed = new HostFeed({
      request,
      changed,
      warn: () => {},
    })

    const loadPromise = feed.load()
    await flushMicrotasks()
    feed.event({ type: 'task.changed', task: t1 as never })
    expect(feed.tasks.has('t1')).toBe(true)

    feed.clear()
    expect(feed.sessions.size).toBe(0)
    expect(feed.tasks.size).toBe(0)
    const changedAfterClear = changed.mock.calls.length

    botsDeferred.resolve({ bots: [{ id: 'b1', name: 'Ghost' }] })
    await loadPromise

    expect(feed.sessions.size).toBe(0)
    expect(feed.tasks.size).toBe(0)
    expect(feed.botNames.size).toBe(0)
    expect(changed.mock.calls.length).toBe(changedAfterClear)
  })

  it('clears pending buffer on required RPC failure and replays live events when optional RPCs fail', async () => {
    const sLive = makeSession({ id: 's-live', agentId: 'claude-code' })
    const sNext = makeSession({ id: 's-next', agentId: 'codex' })
    const tLive = makeTask({
      id: 't-live',
      needsYou: true,
      needKinds: ['review'],
      steps: [makeStep('st1', 'Review', 'needs_you')],
    })

    const failSessions = deferred<SessionSummary[]>()
    const optionalLoadBots = deferred<{ bots: { id: string; name: string }[] }>()
    let phase: 'fail-required' | 'fail-optional' = 'fail-required'

    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      if (phase === 'fail-required') {
        if (method === 'sessions.list') return (await failSessions.promise) as HostResult<M>
        if (method === 'bots.list') return { bots: [] } as unknown as HostResult<M>
        return [] as unknown as HostResult<M>
      }
      if (method === 'sessions.list') return [sNext] as HostResult<M>
      if (method === 'agents.list' || method === 'agents.options') {
        return [] as unknown as HostResult<M>
      }
      if (method === 'tasks.list') throw new Error('tasks unsupported')
      if (method === 'bots.list') {
        return (await optionalLoadBots.promise) as unknown as HostResult<M>
      }
      throw new Error(`Unexpected RPC: ${method}`)
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    const failedLoad = feed.load()
    await flushMicrotasks()
    feed.event({ type: 'session.summary', summary: sLive })
    failSessions.reject(new Error('network down'))
    await expect(failedLoad).rejects.toThrow('network down')
    // Live event remains visible until cleared or reloaded, and failed load's buffer was released.
    expect(feed.sessions.has('s-live')).toBe(true)

    // Subsequent load where optional tasks.list and bots.list reject still replays its own live events.
    phase = 'fail-optional'
    const secondLoad = feed.load()
    await flushMicrotasks()
    feed.event({ type: 'task.changed', task: tLive as never })
    feed.event({ type: 'bot.changed', bot: { id: 'b-live', name: 'Live Bot' } as never })
    optionalLoadBots.reject(new Error('bots unsupported'))
    await secondLoad

    expect([...feed.sessions.keys()]).toEqual(['s-next'])
    expect(feed.tasks.get('t-live')?.asksYou).toBe(true)
    expect(feed.botNames.get('b-live')).toBe('Live Bot')
  })

  it('replays all incremental event types in exact arrival order on top of snapshots', async () => {
    const s1Old = makeSession({ id: 's1', agentId: 'claude-code', title: 'Old Title' })
    const s1New = makeSession({ id: 's1', agentId: 'claude-code', title: 'Updated Title' })
    const s2Added = makeSession({ id: 's2', agentId: 'codex', title: 'Brand New' })
    const s3Recreated = makeSession({ id: 's3', agentId: 'codex', title: 'Recreated' })

    const agent1Old = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      name: 'Claude Old',
    })
    const agent1New = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      name: 'Claude New',
    })
    const agent2 = makeAgent({ id: 'codex', harnessId: 'codex', name: 'Codex' })
    const agent3 = makeAgent({ id: 'antigravity', harnessId: 'antigravity', name: 'Antigravity' })

    const taskRemovedInFlight = makeTask({ id: 't-remove', title: 'To Remove' })
    const taskResynced = makeTask({
      id: 't-resync',
      title: 'Stale Snapshot Task',
      needsYou: false,
      needKinds: [],
      steps: [makeStep('st1', 'Review', 'running')],
    })
    const taskResyncedLatest = makeTask({
      id: 't-resync',
      title: 'Latest Task',
      needsYou: true,
      needKinds: ['review'],
      steps: [makeStep('st1', 'Review', 'needs_you')],
      updatedAt: NOW,
    })

    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()
    const request: HostRequest = async <M extends IslandHostMethod>(method: M) => {
      switch (method) {
        case 'sessions.list':
          return [
            s1Old,
            makeSession({ id: 's3', agentId: 'codex', title: 'Old S3' }),
          ] as HostResult<M>
        case 'agents.list':
          return [agent1Old, agent2, agent3] as HostResult<M>
        case 'agents.options':
          return [
            makeOptions('claude-code', 'Old Model'),
            makeOptions('codex', 'Codex Model'),
            makeOptions('antigravity', 'Old Agy Model'),
          ] as HostResult<M>
        case 'tasks.list':
          return [taskRemovedInFlight, taskResynced] as HostResult<M>
        case 'bots.list':
          return (await botsDeferred.promise) as unknown as HostResult<M>
        default:
          throw new Error(`Unexpected RPC: ${method}`)
      }
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    // Seed pre-existing resync state matching the latest task/bot values to verify equality
    // short-circuits during live apply do NOT prevent buffering for replay over stale snapshots.
    feed.event({ type: 'task.changed', task: taskResyncedLatest as never })
    feed.event({ type: 'bot.changed', bot: { id: 'b-keep', name: 'Latest Bot Name' } as never })

    const loadPromise = feed.load()
    await flushMicrotasks()

    // Unhandled events must be ignored cleanly.
    feed.event({ type: 'usage.changed' })

    // Session updates, additions, and remove-then-recreate ordering.
    feed.event({ type: 'session.summary', summary: s1New })
    feed.event({ type: 'session.summary', summary: s2Added })
    feed.event({ type: 'session.removed', sessionId: 's3' })
    feed.event({ type: 'session.summary', summary: s3Recreated })

    // Agent status/options updates, removal, and remove-then-re-add ordering (options stay cleared).
    feed.event({ type: 'agent.status', status: agent1New })
    feed.event({ type: 'agent.options', options: makeOptions('claude-code', 'New Model') })
    feed.event({ type: 'agent.removed', agentId: 'codex' })
    feed.event({ type: 'agent.removed', agentId: 'antigravity' })
    feed.event({ type: 'agent.status', status: agent3 })

    // Task removal (even though t-remove is not in feed.tasks yet) and same-as-live task update.
    feed.event({ type: 'task.removed', taskId: 't-remove' })
    feed.event({ type: 'task.changed', task: taskResyncedLatest as never })

    // Bot removal (even though b-remove is not in feed.botNames yet), rename chain, and same-as-live update.
    feed.event({ type: 'bot.removed', botId: 'b-remove' })
    feed.event({ type: 'bot.changed', bot: { id: 'b-rename', name: 'First' } as never })
    feed.event({ type: 'bot.changed', bot: { id: 'b-rename', name: 'Second' } as never })
    feed.event({ type: 'bot.changed', bot: { id: 'b-keep', name: 'Latest Bot Name' } as never })

    botsDeferred.resolve({
      bots: [
        { id: 'b-remove', name: 'Should Vanish' },
        { id: 'b-rename', name: 'Initial' },
        { id: 'b-keep', name: 'Stale Bot Name' },
      ],
    })
    await loadPromise

    expect(feed.sessions.get('s1')?.title).toBe('Updated Title')
    expect(feed.sessions.get('s2')?.title).toBe('Brand New')
    expect(feed.sessions.get('s3')?.title).toBe('Recreated')

    expect(feed.agents.get('claude-code')?.name).toBe('Claude New')
    expect(feed.options.get('claude-code')?.config[0]?.choices?.[0]?.name).toBe('New Model')
    expect(feed.agents.has('codex')).toBe(false)
    expect(feed.options.has('codex')).toBe(false)
    expect(feed.agents.get('antigravity')?.name).toBe('Antigravity')
    expect(feed.options.has('antigravity')).toBe(false)

    expect(feed.tasks.has('t-remove')).toBe(false)
    expect(feed.tasks.get('t-resync')?.title).toBe('Latest Task')
    expect(feed.tasks.get('t-resync')?.asksYou).toBe(true)

    expect(feed.botNames.has('b-remove')).toBe(false)
    expect(feed.botNames.get('b-rename')).toBe('Second')
    expect(feed.botNames.get('b-keep')).toBe('Latest Bot Name')
  })

  it('skips sessions.requests for sessions removed during load() and ignores stale in-flight request reads', async () => {
    const sRemoved = makeSession({
      id: 's-removed',
      agentId: 'claude-code',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
    })
    const sWaiting = makeSession({
      id: 's-waiting',
      agentId: 'codex',
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
    })

    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()
    const reqReads: { sessionId: string; deferred: Deferred<HostResult<'sessions.requests'>> }[] =
      []

    const request: HostRequest = async <M extends IslandHostMethod>(
      method: M,
      params: HostParams<M>,
    ) => {
      switch (method) {
        case 'sessions.list':
          return [sRemoved] as HostResult<M>
        case 'agents.list':
        case 'agents.options':
        case 'tasks.list':
          return [] as unknown as HostResult<M>
        case 'bots.list':
          return (await botsDeferred.promise) as unknown as HostResult<M>
        case 'sessions.requests': {
          const d = deferred<HostResult<'sessions.requests'>>()
          reqReads.push({
            sessionId: (params as HostParams<'sessions.requests'>).sessionId,
            deferred: d,
          })
          return (await d.promise) as HostResult<M>
        }
        default:
          throw new Error(`Unexpected RPC: ${method}`)
      }
    }

    const feed = new HostFeed({
      request,
      changed: () => {},
      warn: () => {},
    })

    const loadPromise = feed.load()
    await flushMicrotasks()

    // s-removed is removed before load completes; s-waiting arrives with a pending permission.
    feed.event({ type: 'session.removed', sessionId: 's-removed' })
    feed.event({ type: 'session.summary', summary: sWaiting })
    expect(reqReads.map((r) => r.sessionId)).toEqual(['s-waiting'])

    // Finish load while the interim sessions.requests for s-waiting is still in flight.
    botsDeferred.resolve({ bots: [] })
    await loadPromise

    // Removed session must never trigger sessions.requests; surviving s-waiting gets a fresh read.
    expect(reqReads.map((r) => r.sessionId)).toEqual(['s-waiting', 's-waiting'])

    // Fresh read resolves first, then older stale pre-replay read resolves late.
    reqReads[1]!.deferred.resolve({
      entries: [makeToolPermissionEntry('e-fresh', 'req-fresh', 'Fresh Command')],
      askedAt: { 'e-fresh': NOW },
    })
    await flushMicrotasks()
    expect(feed.requests.get('s-waiting')?.requests.map((r) => r.entryId)).toEqual(['e-fresh'])

    reqReads[0]!.deferred.resolve({
      entries: [makeToolPermissionEntry('e-stale', 'req-stale', 'Stale Command')],
      askedAt: { 'e-stale': NOW - 5_000 },
    })
    await flushMicrotasks()
    expect(feed.requests.get('s-waiting')?.requests.map((r) => r.entryId)).toEqual(['e-fresh'])
  })

  it('sends converged view without resurrected rows or vanished task alerts through IslandBridge', async () => {
    const s1 = makeSession({ id: 's1', agentId: 'claude-code', status: 'running' })
    const t1Initial = makeTask({
      id: 't1',
      title: 'Release Review',
      status: 'running',
      needsYou: false,
      needKinds: [],
      steps: [makeStep('st1', 'Review', 'running')],
    })
    const t1Review = makeTask({
      id: 't1',
      title: 'Release Review',
      status: 'running',
      needsYou: true,
      needKinds: ['review'],
      steps: [makeStep('st1', 'Review', 'needs_you')],
      updatedAt: NOW,
    })

    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()
    let localEventListener: ((event: HostEvent) => void) | null = null
    let localCloseListener: (() => void) | null = null
    const sent: MainToIsland[] = []
    const stdoutListeners: ((chunk: Uint8Array) => void)[] = []

    const fakeHelper: HelperProcess = {
      write: (line) => {
        sent.push(JSON.parse(line.trim()) as MainToIsland)
      },
      unread: () => 0,
      onStdout: (cb) => {
        stdoutListeners.push(cb)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.85',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: (onEvent, onClose) => {
        localEventListener = onEvent
        localCloseListener = onClose
        return {
          request: async <M extends IslandHostMethod>(method: M) => {
            switch (method) {
              case 'sessions.list':
                return [s1] as HostResult<M>
              case 'agents.list':
              case 'agents.options':
                return [] as unknown as HostResult<M>
              case 'tasks.list':
                return [t1Initial] as HostResult<M>
              case 'bots.list':
                return (await botsDeferred.promise) as unknown as HostResult<M>
              default:
                throw new Error(`Unexpected RPC: ${method}`)
            }
          },
          close: () => {
            localCloseListener?.()
          },
        }
      },
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
    })

    bridge.firstWindowShown()
    await flushMicrotasks()
    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.85' })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)
    await flushMicrotasks()

    expect(localEventListener).not.toBeNull()
    localEventListener!({ type: 'session.removed', sessionId: 's1' })
    localEventListener!({ type: 'task.changed', task: t1Review as never })

    botsDeferred.resolve({ bots: [] })
    await flushMicrotasks(6)

    const views = sent.filter((msg): msg is Extract<MainToIsland, { type: 'view' }> => {
      return msg.type === 'view'
    })
    const finalView = views.at(-1)
    expect(finalView).toBeDefined()
    expect(finalView?.rows).toEqual([])
    expect(finalView?.requests.map((r) => r.key)).toEqual(['task:local/t1'])

    bridge.quit()
  })

  it('does not send a stale view when local host disconnects while load() is still pending', async () => {
    const s1 = makeSession({ id: 's1', agentId: 'claude-code', status: 'running' })
    const botsDeferred = deferred<{ bots: { id: string; name: string }[] }>()
    let localCloseListener: (() => void) | null = null
    const sent: MainToIsland[] = []
    const stdoutListeners: ((chunk: Uint8Array) => void)[] = []

    const fakeHelper: HelperProcess = {
      write: (line) => {
        sent.push(JSON.parse(line.trim()) as MainToIsland)
      },
      unread: () => 0,
      onStdout: (cb) => {
        stdoutListeners.push(cb)
      },
      onStderr: () => {},
      onExit: () => {},
      kill: () => {},
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.85',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => fakeHelper,
      connectLocal: (_onEvent, onClose) => {
        localCloseListener = onClose
        return {
          request: async <M extends IslandHostMethod>(method: M) => {
            switch (method) {
              case 'sessions.list':
                return [s1] as HostResult<M>
              case 'agents.list':
              case 'agents.options':
              case 'tasks.list':
                return [] as unknown as HostResult<M>
              case 'bots.list':
                return (await botsDeferred.promise) as unknown as HostResult<M>
              default:
                throw new Error(`Unexpected RPC: ${method}`)
            }
          },
          close: () => {
            localCloseListener?.()
          },
        }
      },
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
    })

    bridge.firstWindowShown()
    await flushMicrotasks()
    const readyChunk = new TextEncoder().encode(
      `${JSON.stringify({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.85' })}\n`,
    )
    for (const listener of stdoutListeners) listener(readyChunk)
    await flushMicrotasks()

    const viewsBeforeDisconnect = sent.filter((m) => m.type === 'view').length
    bridge.localHostDown()
    botsDeferred.resolve({ bots: [] })
    await flushMicrotasks(6)

    const viewsAfterDisconnect = sent.filter((m) => m.type === 'view')
    expect(viewsAfterDisconnect).toHaveLength(viewsBeforeDisconnect)
    expect(viewsAfterDisconnect.at(-1)?.rows).toEqual([])

    bridge.quit()
  })

  it('ignores session.removed and agent.removed for untracked ids without triggering changed', () => {
    const changed = vi.fn()
    const feed = new HostFeed({
      request: async () => [] as never,
      changed,
      warn: () => {},
    })

    feed.event({ type: 'session.removed', sessionId: 'unknown-session' })
    feed.event({ type: 'agent.removed', agentId: 'claude-code' })
    expect(changed).not.toHaveBeenCalled()

    feed.event({
      type: 'session.summary',
      summary: makeSession({ id: 's1', agentId: 'claude-code' }),
    })
    expect(changed).toHaveBeenCalledTimes(1)

    feed.event({ type: 'session.removed', sessionId: 's1' })
    expect(changed).toHaveBeenCalledTimes(2)

    feed.event({ type: 'session.removed', sessionId: 's1' })
    expect(changed).toHaveBeenCalledTimes(2)
  })
})
