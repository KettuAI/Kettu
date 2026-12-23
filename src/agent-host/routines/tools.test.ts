import { gateFor } from '../permission-gates'
import { describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { encodeProviderModelChoice, type AgentProvidersConfig } from '@shared/agent-providers'
import { pluginCallerId } from '@shared/plugin-caller'
import type { ModelProvider } from '@shared/providers'
import type { RoutineRun, RoutineView } from '@shared/routines'
import { mergeProviderToolOptions } from '../providers/tool-options'
import { offered } from '../started-options'
import {
  CREATE_ROUTINE,
  DELETE_ROUTINE,
  LIST_ROUTINES,
  RUN_ROUTINE,
  RoutineTools,
  UPDATE_ROUTINE,
  type RoutineAnswer,
  type RoutineAsk,
  type RoutineBotInfo,
} from './tools'

function makeAgent(
  id: 'claude-code' | 'codex' | 'opencode' | 'pi',
  overrides: Partial<AgentStatus> = {},
): AgentStatus {
  const names: Record<typeof id, string> = {
    'claude-code': 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    pi: 'Pi',
  }
  return {
    id,
    name: names[id],
    installed: true,
    registered: true,
    disabled: false,
    state: 'ready',
    capabilities: { mcpHttp: true },
    ...overrides,
  } as unknown as AgentStatus
}

function makeRoutine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: 'r-0123456789ab',
    name: 'Daily Check',
    prompt: 'Check status',
    agentId: 'claude-code',
    projectPath: '/repo/app',
    options: [],
    trigger: {
      kind: 'schedule',
      schedule: { kind: 'every', minutes: 60, from: 1_700_000_000_000 },
    },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
    keptRunSessions: 100,
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    checkedThrough: 1_700_000_000_000,
    state: 'on',
    pause: null,
    unseen: { failed: 0, ended: 0 },
    runs: 0,
    nextRunAt: 1_700_003_600_000,
    activeRun: null,
    lastRun: null,
    sessions: 2,
    ...overrides,
  }
}

describe('RoutineTools directApply vs Strict permissions', () => {
  it('applies create, update, and run directly with receipt when directApply is true, while delete_routine always asks', async () => {
    let routine = makeRoutine()
    let direct = true
    const asks: RoutineAsk[] = []
    const receipts: Array<{ action: string; kind: string }> = []
    let resolveAsk: ((answer: RoutineAnswer) => void) | null = null

    const createSpy = vi.fn(async () => routine)
    const updateSpy = vi.fn(async (_id: string, changes: { name?: string }) => {
      routine = { ...routine, ...(changes.name ? { name: changes.name } : {}) }
      return routine
    })
    const deleteSpy = vi.fn(async () => undefined)
    const runSpy = vi.fn(async () => ({ id: 'run-1', status: 'running' }) as RoutineRun)

    const tools = new RoutineTools({
      list: async () => ({ routines: [routine], problem: null }),
      create: createSpy,
      update: updateSpy,
      delete: deleteSpy,
      runNow: runSpy,
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: () => '/repo/app',
      project: async (p) => p,
      directApply: () => direct,
      recordApplied: (_sid, ask, outcome) => {
        receipts.push({ action: ask.action, kind: outcome.kind })
        return `receipt-${receipts.length}`
      },
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `card-${asks.length}`,
          answer: new Promise<RoutineAnswer>((resolve) => {
            resolveAsk = resolve
          }),
        }
      },
      settle: () => {},
      now: () => 1_700_000_000_000,
    })

    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // 1. create, update, and run apply directly without asking.
    const created = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Daily Check',
      prompt: 'Check status',
      schedule: { kind: 'every', minutes: 60 },
    })
    expect(created.isError).toBeUndefined()
    expect(createSpy).toHaveBeenCalledTimes(1)

    const updated = await tools.call(caller, UPDATE_ROUTINE, {
      routine: 'r-0123456789ab',
      name: 'Morning Check',
    })
    expect(updated.isError).toBeUndefined()
    expect(updateSpy).toHaveBeenCalledTimes(1)

    const ran = await tools.call(caller, RUN_ROUTINE, { routine: 'r-0123456789ab' })
    expect(ran.isError).toBeUndefined()
    expect(runSpy).toHaveBeenCalledTimes(1)
    expect(asks).toHaveLength(0)
    expect(receipts).toEqual([
      { action: 'create', kind: 'done' },
      { action: 'update', kind: 'done' },
      { action: 'run', kind: 'done' },
    ])

    // 2. delete_routine ALWAYS opens a confirmation card even when directApply is true.
    const pendingDelete = tools.call(caller, DELETE_ROUTINE, { routine: 'r-0123456789ab' })
    await new Promise((r) => setTimeout(r, 10))
    expect(asks).toHaveLength(1)
    expect(asks[0]!.action).toBe('delete')
    expect(deleteSpy).not.toHaveBeenCalled()
    resolveAsk!({ decision: 'decline' })
    await pendingDelete

    // 3. Turning Strict permissions on restores confirmation cards for create_routine.
    direct = false
    const pendingCreate = tools.call(caller, CREATE_ROUTINE, {
      name: 'Strict Check',
      prompt: 'Check status',
      schedule: { kind: 'every', minutes: 60 },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(asks).toHaveLength(2)
    expect(asks[1]!.action).toBe('create')
    resolveAsk!({ decision: 'decline' })
    await pendingCreate
  })
})

describe('RoutineTools for a caller without a session', () => {
  const setUp = () => {
    const routine = makeRoutine()
    const deps = {
      create: vi.fn(async () => routine),
      update: vi.fn(async () => routine),
      delete: vi.fn(async () => undefined),
      runNow: vi.fn(async () => ({ id: 'run-1', status: 'running' }) as RoutineRun),
      holdOf: vi.fn((): null => {
        throw new Error('This session no longer exists')
      }),
    }
    const tools = new RoutineTools({
      ...deps,
      list: async () => ({ routines: [routine], problem: null }),
      agents: () => [makeAgent('claude-code')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: () => '/repo/app',
      project: async (p) => p,
      gate: () => 'allow',
      ask: () => null,
      settle: () => {},
      now: () => 1_700_000_000_000,
    })
    return { tools, deps }
  }
  const routine = 'r-0123456789ab'
  const CALLS = [
    [
      CREATE_ROUTINE,
      { prompt: 'Check status', schedule: { kind: 'every', minutes: 60 } },
      'create',
      [expect.anything(), null],
    ],
    [
      UPDATE_ROUTINE,
      { routine, name: 'Morning Check' },
      'update',
      [routine, { name: 'Morning Check' }, null],
    ],
    [DELETE_ROUTINE, { routine }, 'delete', [routine]],
    [RUN_ROUTINE, { routine }, 'runNow', [routine, null]],
  ] as const

  it.each(CALLS)('lets a plugin call %s, held to nothing', async (name, input, does, given) => {
    const { tools, deps } = setUp()
    const caller = { sessionId: pluginCallerId('p0123456789ab', 1), project: '/repo/app' }
    const answer = await tools.call(caller, name, input)
    expect(answer.isError, JSON.stringify(answer.content)).toBeUndefined()
    expect(deps[does]).toHaveBeenCalledExactlyOnceWith(...given)
    expect(deps.holdOf).not.toHaveBeenCalled()
  })

  it.each(CALLS)('refuses %s from a session that is gone', async (name, input, does) => {
    const { tools, deps } = setUp()
    const caller = { sessionId: 'gone-session', project: '/repo/app' }
    await expect(tools.call(caller, name, input)).rejects.toThrow('This session no longer exists')
    expect(deps[does]).not.toHaveBeenCalled()
  })
})

describe('RoutineTools Bot binding, filtering, and Bot-chat defaults (#6588)', () => {
  const opsBot: RoutineBotInfo = {
    id: 'bot-ops',
    handle: 'ops',
    name: 'Ops Coordinator',
    agentId: 'codex',
    model: 'gpt-5-codex',
    effort: 'high',
  }
  const secretBot: RoutineBotInfo = {
    id: 'bot-secret',
    handle: 'secret',
    name: 'Private Bot',
    agentId: 'claude-code',
    model: null,
    effort: null,
  }

  function buildTools(options?: {
    initial?: RoutineView[]
    sessionBot?: (sessionId: string) => string | null
    sessionProject?: (sessionId: string) => string | null
    canSeeBot?: (sessionId: string, botId: string) => boolean
    directApply?: boolean
  }) {
    const store = new Map<string, RoutineView>((options?.initial ?? []).map((r) => [r.id, r]))
    const asks: RoutineAsk[] = []
    let seq = 1
    const tools = new RoutineTools({
      list: async () => ({ routines: [...store.values()], problem: null }),
      create: async (draft) => {
        const id = `r-00000000000${seq++}`
        const created = makeRoutine({
          ...draft,
          id,
          name: draft.name || draft.prompt.slice(0, 60),
          botId: draft.botId ?? undefined,
          inheritBotAgent: draft.inheritBotAgent,
        })
        store.set(id, created)
        return created
      },
      update: async (id, changes) => {
        const cur = store.get(id)!
        const next: RoutineView = { ...cur, ...changes }
        if (changes.botId === null) {
          delete next.botId
          delete next.inheritBotAgent
        }
        if (changes.inheritBotAgent === false) delete next.inheritBotAgent
        store.set(id, next)
        return next
      },
      delete: async (id) => {
        store.delete(id)
      },
      runNow: async () => ({ id: 'run-1', status: 'running' }) as RoutineRun,
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: options?.sessionProject ?? (() => null),
      sessionBot: options?.sessionBot,
      listBots: () => [opsBot, secretBot],
      canSeeBot: options?.canSeeBot,
      project: async (p) => p,
      directApply: () => options?.directApply ?? true,
      recordApplied: (_sid, ask) => {
        asks.push(ask)
        return `rcpt-${asks.length}`
      },
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `card-${asks.length}`,
          answer: Promise.resolve<RoutineAnswer>({ decision: 'confirm' }),
        }
      },
      settle: () => {},
      now: () => 1_700_000_000_000,
    })
    return { tools, store, asks }
  }

  it('lists Bot ownership in text and structured output and filters by bot id, @handle, or null', async () => {
    const botRoutine = makeRoutine({
      id: 'r-111111111111',
      name: 'Ops Sweep',
      botId: 'bot-ops',
      inheritBotAgent: true,
      agentId: 'codex',
      projectPath: null,
    })
    const standalone = makeRoutine({
      id: 'r-222222222222',
      name: 'Standalone Audit',
      projectPath: '/repo/app',
    })
    const privateRoutine = makeRoutine({
      id: 'r-333333333333',
      name: 'Secret Sweep',
      botId: 'bot-secret',
      projectPath: null,
    })
    const { tools } = buildTools({
      initial: [botRoutine, standalone, privateRoutine],
      canSeeBot: (_sid, bid) => bid !== 'bot-secret',
    })
    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // Unfiltered omits invisible private Bot routine and displays owning Bot details.
    const all = await tools.call(caller, LIST_ROUTINES, {})
    expect(all.isError).toBeUndefined()
    const allText = (all.content[0] as { text: string }).text
    expect(allText).toContain('Ops Coordinator (@ops, id=bot-ops)')
    expect(allText).toContain('Bot workspace (Ops Coordinator)')
    expect(allText).not.toContain('Secret Sweep')
    const allItems = (all.structuredContent as { routines: Array<Record<string, unknown>> })
      .routines
    expect(allItems).toHaveLength(2)
    expect(allItems[0]).toMatchObject({
      id: 'r-111111111111',
      botId: 'bot-ops',
      bot: { id: 'bot-ops', handle: 'ops', name: 'Ops Coordinator' },
      inheritBotAgent: true,
    })

    // Filter by @handle and by id.
    const byHandle = await tools.call(caller, LIST_ROUTINES, { bot: '@ops' })
    expect(
      (byHandle.structuredContent as { routines: Array<{ id: string }> }).routines.map((r) => r.id),
    ).toEqual(['r-111111111111'])

    const byId = await tools.call(caller, LIST_ROUTINES, { bot: 'bot-ops' })
    expect(
      (byId.structuredContent as { routines: Array<{ id: string }> }).routines.map((r) => r.id),
    ).toEqual(['r-111111111111'])

    // Filter by null returns standalone only.
    const standaloneOnly = await tools.call(caller, LIST_ROUTINES, { bot: null })
    expect(
      (standaloneOnly.structuredContent as { routines: Array<{ id: string }> }).routines.map(
        (r) => r.id,
      ),
    ).toEqual(['r-222222222222'])

    // Filtering by private or unknown Bot fails cleanly.
    const denied = await tools.call(caller, LIST_ROUTINES, { bot: '@secret' })
    expect(denied.isError).toBe(true)
  })

  it('defaults create_routine to the current Bot in a Bot chat, shows Bot on confirmation card, and supports update_routine binding/unbinding', async () => {
    const { tools, store, asks } = buildTools({
      sessionBot: (sid) => (sid === 'bot-chat-1' ? 'bot-ops' : null),
      directApply: false,
    })

    // 1. Inside a Bot chat with bot omitted -> defaults to current Bot, inherits agent/model/effort, card displays Bot.
    const createdInBot = await tools.call(
      { sessionId: 'bot-chat-1', project: '' },
      CREATE_ROUTINE,
      {
        name: 'Issue Triage',
        prompt: 'Triage new issues',
        schedule: { kind: 'every', minutes: 60 },
        allowSubsessions: true,
      },
    )
    expect(createdInBot.isError).toBeUndefined()
    expect(asks[0]?.routine).toMatchObject({
      name: 'Issue Triage',
      botId: 'bot-ops',
      botName: 'Ops Coordinator',
      botHandle: 'ops',
      agentId: 'codex',
      model: 'gpt-5-codex',
      effort: 'high',
      projectPath: null,
      allowSubsessions: true,
    })
    const createdId = (createdInBot.structuredContent as { routine: string }).routine
    expect(store.get(createdId)).toMatchObject({
      botId: 'bot-ops',
      inheritBotAgent: true,
      agentId: 'codex',
      options: [],
    })

    // 2. Inside a Bot chat with bot: null -> creates standalone routine.
    const standaloneRes = await tools.call(
      { sessionId: 'bot-chat-1', project: '' },
      CREATE_ROUTINE,
      {
        name: 'Personal Note',
        prompt: 'Write daily summary',
        schedule: { kind: 'every', minutes: 120 },
        bot: null,
      },
    )
    expect(standaloneRes.isError).toBeUndefined()
    const standaloneId = (standaloneRes.structuredContent as { routine: string }).routine
    expect(store.get(standaloneId)?.botId).toBeUndefined()
    expect(asks[1]?.routine.botId).toBeUndefined()

    // 3. Invalid Bot on create is refused before opening any card.
    const badBot = await tools.call({ sessionId: 'sess-1', project: '/repo/app' }, CREATE_ROUTINE, {
      prompt: 'Check',
      schedule: { kind: 'every', minutes: 60 },
      bot: '@missing',
    })
    expect(badBot.isError).toBe(true)

    // 4. update_routine can unbind a Bot routine with bot: null and re-bind via @handle.
    const unboundRes = await tools.call({ sessionId: 'bot-chat-1', project: '' }, UPDATE_ROUTINE, {
      routine: createdId,
      bot: null,
    })
    expect(unboundRes.isError).toBeUndefined()
    expect(store.get(createdId)?.botId).toBeUndefined()
    expect(store.get(createdId)?.inheritBotAgent).toBeUndefined()
    expect(asks[2]?.before?.botId).toBe('bot-ops')
    expect(asks[2]?.routine.botId).toBeUndefined()

    const reboundRes = await tools.call(
      { sessionId: 'sess-1', project: '/repo/app' },
      UPDATE_ROUTINE,
      { routine: createdId, bot: '@ops' },
    )
    expect(reboundRes.isError).toBeUndefined()
    expect(store.get(createdId)?.botId).toBe('bot-ops')
    expect(store.get(createdId)?.inheritBotAgent).toBe(true)
    expect(asks[3]?.routine).toMatchObject({ botId: 'bot-ops', botHandle: 'ops' })

    // 5. Explicit agent/model update clears inheritBotAgent.
    const overrideRes = await tools.call(
      { sessionId: 'sess-1', project: '/repo/app' },
      UPDATE_ROUTINE,
      { routine: createdId, agent: 'claude-code' },
    )
    expect(overrideRes.isError).toBeUndefined()
    expect(store.get(createdId)?.agentId).toBe('claude-code')
    expect(store.get(createdId)?.inheritBotAgent).toBeUndefined()
  })

  it.each(['full', 'auto'] as const)(
    'applies delete_routine directly without a card in %s',
    async (tier) => {
      const existing = makeRoutine({ id: 'r-0123456789cd', name: 'Cleanup Job' })
      const deleted: string[] = []
      const ask = vi.fn(() => ({
        entryId: 'should-not-ask',
        answer: Promise.resolve<RoutineAnswer>({ decision: 'decline' }),
      }))
      const recordApplied = vi.fn(() => 'rec-delete-1')
      const tools = new RoutineTools({
        list: async () => ({ routines: [existing], problem: null }),
        create: async () => existing,
        update: async () => existing,
        delete: async (id) => {
          deleted.push(id)
        },
        runNow: async () => ({ id: 'run-1' }) as unknown as RoutineRun,
        agents: () => [makeAgent('claude-code')],
        agentOptions: () => null,
        optionsStale: async () => false,
        readOptions: async () => {},
        sessionAgent: () => 'claude-code',
        sessionProject: () => '/repo/app',
        project: async (p) => p,
        ask,
        settle: () => {},
        directApply: () => false,
        gate: (_sessionId, action) => gateFor(tier, action),
        recordApplied,
      })

      const res = await tools.call({ sessionId: 'full-1', project: '/repo/app' }, DELETE_ROUTINE, {
        routine: 'r-0123456789cd',
      })
      expect(res.isError).toBeUndefined()
      expect(ask).not.toHaveBeenCalled()
      expect(deleted).toEqual(['r-0123456789cd'])
      expect(recordApplied).toHaveBeenCalledTimes(1)
    },
  )

  it('still asks before delete_routine in Ask even when other changes apply directly', async () => {
    const existing = makeRoutine({ id: 'r-0123456789cd', name: 'Cleanup Job' })
    const deleted: string[] = []
    const ask = vi.fn(() => ({
      entryId: 'ask-delete-1',
      answer: Promise.resolve<RoutineAnswer>({ decision: 'decline' }),
    }))
    const tools = new RoutineTools({
      list: async () => ({ routines: [existing], problem: null }),
      create: async () => existing,
      update: async () => existing,
      delete: async (id) => {
        deleted.push(id)
      },
      runNow: async () => ({ id: 'run-1' }) as unknown as RoutineRun,
      agents: () => [makeAgent('claude-code')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: () => '/repo/app',
      project: async (p) => p,
      ask,
      settle: () => {},
      directApply: () => true,
      gate: (_sessionId, action) => gateFor('ask', action),
      recordApplied: vi.fn(() => null),
    })
    await tools.call({ sessionId: 'ask-1', project: '/repo/app' }, DELETE_ROUTINE, {
      routine: 'r-0123456789cd',
    })
    expect(ask).toHaveBeenCalledTimes(1)
    expect(deleted).toEqual([])
  })

  it('supports reportPolicy on create_routine, update_routine, and list_routines (#7835)', async () => {
    const { tools, store, asks } = buildTools({
      sessionBot: (sid) => (sid === 'bot-chat-1' ? 'bot-ops' : null),
      directApply: false,
    })
    const caller = { sessionId: 'bot-chat-1', project: '' }

    // 1. Create with reportPolicy: 'never'.
    const createdNever = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Silent Note Sync',
      prompt: 'Sync notes quietly',
      schedule: { kind: 'every', minutes: 60 },
      reportPolicy: 'never',
    })
    expect(createdNever.isError).toBeUndefined()
    const neverId = (createdNever.structuredContent as { routine: string; reportPolicy: string })
      .routine
    expect(createdNever.structuredContent).toMatchObject({ reportPolicy: 'never' })
    expect(store.get(neverId)?.reportPolicy).toBe('never')
    expect(asks[0]?.routine.reportPolicy).toBe('never')

    // 2. Create without reportPolicy defaults to 'always' in structured output & list_routines.
    const createdDefault = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Default Check',
      prompt: 'Check metrics',
      schedule: { kind: 'every', minutes: 60 },
    })
    expect(createdDefault.isError).toBeUndefined()
    const defaultId = (createdDefault.structuredContent as { routine: string }).routine
    expect(createdDefault.structuredContent).toMatchObject({ reportPolicy: 'always' })

    // 3. list_routines reports effective policy for all routines and highlights non-default ones.
    const listed = await tools.call(caller, LIST_ROUTINES, {})
    expect(listed.isError).toBeUndefined()
    const listText = (listed.content[0] as { text: string }).text
    expect(listText).toContain('report never')
    const listedItems = (listed.structuredContent as { routines: Array<Record<string, unknown>> })
      .routines
    expect(listedItems.find((r) => r.id === neverId)?.reportPolicy).toBe('never')
    expect(listedItems.find((r) => r.id === defaultId)?.reportPolicy).toBe('always')

    // 4. Updating default routine with reportPolicy: 'always' is a no-op.
    const noop = await tools.call(caller, UPDATE_ROUTINE, {
      routine: defaultId,
      reportPolicy: 'always',
    })
    expect(noop.isError).toBeUndefined()
    expect(noop.structuredContent).toMatchObject({ changed: false })

    // 5. Updating reportPolicy transitions cleanly ('never' -> 'on_error' -> 'always').
    const toOnError = await tools.call(caller, UPDATE_ROUTINE, {
      routine: neverId,
      reportPolicy: 'on_error',
    })
    expect(toOnError.isError).toBeUndefined()
    expect(toOnError.structuredContent).toMatchObject({
      changed: ['reportPolicy'],
      reportPolicy: 'on_error',
    })
    expect(store.get(neverId)?.reportPolicy).toBe('on_error')
    expect(asks.at(-1)?.before?.reportPolicy).toBe('never')
    expect(asks.at(-1)?.routine.reportPolicy).toBe('on_error')

    const toAlways = await tools.call(caller, UPDATE_ROUTINE, {
      routine: neverId,
      reportPolicy: 'always',
    })
    expect(toAlways.isError).toBeUndefined()
    expect(toAlways.structuredContent).toMatchObject({
      changed: ['reportPolicy'],
      reportPolicy: 'always',
    })
    expect(store.get(neverId)?.reportPolicy).toBe('always')

    // 6. Invalid reportPolicy is refused before opening any confirmation card.
    const asksBeforeInvalid = asks.length
    const badCreate = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Invalid Policy',
      prompt: 'Check',
      schedule: { kind: 'every', minutes: 60 },
      reportPolicy: 'sometimes',
    })
    expect(badCreate.isError).toBe(true)
    const badUpdate = await tools.call(caller, UPDATE_ROUTINE, {
      routine: defaultId,
      reportPolicy: 'quiet',
    })
    expect(badUpdate.isError).toBe(true)
    expect(asks).toHaveLength(asksBeforeInvalid)
  })

  it('enforces Bot grant ceiling on create_routine/update_routine and reports effective permissionMode in list_routines (#6948)', async () => {
    const grants: Record<string, 'read' | 'write' | 'commands' | 'full' | null> = {
      '/repo/full': 'full',
      '/repo/cmd': 'commands',
      '/repo/write': 'write',
      '/repo/read': 'read',
      '/repo/ungranted': null,
    }
    const store = new Map<string, RoutineView>()
    const asks: RoutineAsk[] = []
    let seq = 1
    const tools = new RoutineTools({
      list: async () => ({ routines: [...store.values()], problem: null }),
      create: async (draft) => {
        const id = `r-69480000000${seq++}`
        const created = makeRoutine({
          ...draft,
          id,
          name: draft.name || draft.prompt.slice(0, 60),
          botId: draft.botId ?? undefined,
          inheritBotAgent: draft.inheritBotAgent,
          permissionMode: draft.permissionMode ?? undefined,
        })
        store.set(id, created)
        return created
      },
      update: async (id, changes) => {
        const cur = store.get(id)!
        const next: RoutineView = { ...cur, ...changes }
        if (changes.permissionMode === null) delete next.permissionMode
        if (changes.botId === null) delete next.botId
        store.set(id, next)
        return next
      },
      delete: async (id) => {
        store.delete(id)
      },
      runNow: async () => ({ id: 'run-1', status: 'running' }) as RoutineRun,
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      agentOptions: () => null,
      optionsStale: async () => false,
      readOptions: async () => {},
      sessionAgent: () => 'claude-code',
      sessionProject: () => null,
      sessionBot: (sid) => (sid === 'bot-chat-1' ? 'bot-ops' : null),
      listBots: () => [opsBot],
      botRoutineGrantLevel: (_botId, projectPath) =>
        projectPath === null ? 'full' : (grants[projectPath] ?? null),
      project: async (p) => p,
      directApply: () => true,
      recordApplied: (_sid, ask) => {
        asks.push(ask)
        return `rcpt-${asks.length}`
      },
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `card-${asks.length}`,
          answer: Promise.resolve<RoutineAnswer>({ decision: 'confirm' }),
        }
      },
      settle: () => {},
      now: () => 1_700_000_000_000,
    })

    const caller = { sessionId: 'bot-chat-1', project: '' }

    // 1. Bot workspace (project: null) allows permissionMode: full-access.
    const wsRes = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Workspace Full',
      prompt: 'Call external MCP',
      schedule: { kind: 'every', minutes: 60 },
      project: null,
      permissionMode: 'full-access',
    })
    expect(wsRes.isError).toBeUndefined()
    const wsId = (wsRes.structuredContent as { routine: string }).routine
    expect(store.get(wsId)?.permissionMode).toBe('full-access')

    // 2. Full-grant project allows permissionMode: full-access.
    const fullProjRes = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Full Project',
      prompt: 'Run nightly build',
      schedule: { kind: 'every', minutes: 60 },
      project: '/repo/full',
      permissionMode: 'full-access',
    })
    expect(fullProjRes.isError).toBeUndefined()
    const fullProjId = (fullProjRes.structuredContent as { routine: string }).routine

    // 3. Lower-grant and ungranted projects refuse full-access on create_routine.
    const writeBlocked = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Write Escalate',
      prompt: 'Try escalate',
      schedule: { kind: 'every', minutes: 60 },
      project: '/repo/write',
      permissionMode: 'full-access',
    })
    expect(writeBlocked.isError).toBe(true)
    expect((writeBlocked.content[0] as { text: string }).text).toContain('accept-edits')

    const readBlocked = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Read Escalate',
      prompt: 'Try escalate',
      schedule: { kind: 'every', minutes: 60 },
      project: '/repo/read',
      permissionMode: 'accept-edits',
    })
    expect(readBlocked.isError).toBe(true)
    expect((readBlocked.content[0] as { text: string }).text).toContain('ask')

    const ungrantedBlocked = await tools.call(caller, CREATE_ROUTINE, {
      name: 'No Grant',
      prompt: 'Try escalate',
      schedule: { kind: 'every', minutes: 60 },
      project: '/repo/ungranted',
      permissionMode: 'full-access',
    })
    expect(ungrantedBlocked.isError).toBe(true)
    expect((ungrantedBlocked.content[0] as { text: string }).text).toContain('no grant')

    // 4. update_routine refuses moving a full-access Bot routine onto a narrower-grant project without lowering mode.
    const moveBlocked = await tools.call(caller, UPDATE_ROUTINE, {
      routine: fullProjId,
      project: '/repo/write',
    })
    expect(moveBlocked.isError).toBe(true)
    expect((moveBlocked.content[0] as { text: string }).text).toContain('accept-edits')

    // Moving while simultaneously lowering permissionMode to the allowed ceiling succeeds.
    const moveAllowed = await tools.call(caller, UPDATE_ROUTINE, {
      routine: fullProjId,
      project: '/repo/write',
      permissionMode: 'accept-edits',
    })
    expect(moveAllowed.isError).toBeUndefined()
    expect(store.get(fullProjId)?.permissionMode).toBe('accept-edits')

    // 5. If a Bot's grant is downgraded later, list_routines reflects the effective capped mode instead of claiming full-access.
    store.set(
      'r-694899999999',
      makeRoutine({
        id: 'r-694899999999',
        name: 'Stale Full',
        botId: 'bot-ops',
        projectPath: '/repo/write',
        permissionMode: 'full-access',
      }),
    )
    const listed = await tools.call(caller, LIST_ROUTINES, {})
    expect(listed.isError).toBeUndefined()
    const listText = (listed.content[0] as { text: string }).text
    expect(listText).toContain(
      'mode accept-edits (configured full-access, capped by Bot write grant)',
    )
    const items = (listed.structuredContent as { routines: Array<Record<string, unknown>> })
      .routines
    expect(items.find((r) => r.id === wsId)?.permissionMode).toBe('full-access')
    expect(items.find((r) => r.id === 'r-694899999999')).toMatchObject({
      permissionMode: 'accept-edits',
      configuredPermissionMode: 'full-access',
      botGrantLevel: 'write',
    })
  })
})

describe('RoutineTools Model API kettu-provider:* model validation (#8363)', () => {
  const gatewayProvider: ModelProvider = {
    id: 'magpie',
    name: 'Magpie',
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    endpoints: {
      chat: 'http://127.0.0.1:4100/v1',
      responses: 'http://127.0.0.1:4100/v1',
      anthropic: 'http://127.0.0.1:4100/anthropic',
    },
    authKind: 'bearer',
    headers: {},
    isLocal: true,
    key: { set: true, last4: '0000' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'workbuddy/deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        contextWindow: 128_000,
        reasoning: true,
        reasoningLevels: ['low', 'medium', 'high'],
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'workbuddy/plain-fast',
        name: 'Plain Fast',
        contextWindow: 128_000,
        reasoning: false,
        price: null,
        enabled: true,
        source: 'custom',
      },
      {
        id: 'workbuddy/disabled-model',
        name: 'Disabled Model',
        contextWindow: 128_000,
        reasoning: false,
        price: null,
        enabled: false,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 5, error: null },
    createdAt: 1,
    updatedAt: 1,
  }

  const unboundProvider: ModelProvider = {
    ...gatewayProvider,
    id: 'other-gw',
    name: 'Other Gateway',
    models: [
      {
        id: 'other/model-1',
        name: 'Other Model 1',
        contextWindow: 128_000,
        reasoning: true,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
  }

  const flashChoice = encodeProviderModelChoice('magpie', 'workbuddy/deepseek-v4.1-flash')
  const plainChoice = encodeProviderModelChoice('magpie', 'workbuddy/plain-fast')
  const disabledChoice = encodeProviderModelChoice('magpie', 'workbuddy/disabled-model')
  const unboundChoice = encodeProviderModelChoice('other-gw', 'other/model-1')

  const nativeOpenCode: AgentOptions = {
    agentId: 'opencode',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'opencode/big-pickle',
        choices: [
          { value: 'opencode/big-pickle', name: 'opencode/big-pickle' },
          { value: 'deepseek/deepseek-v4-pro', name: 'deepseek/deepseek-v4-pro' },
        ],
      },
    ],
    levels: {},
    noLevels: ['opencode/big-pickle'],
    remembered: { model: 'opencode/big-pickle' },
    observedAt: 100,
  }

  const nativeClaude: AgentOptions = {
    agentId: 'claude-code',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'sonnet',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'opus', name: 'Opus' },
          { value: 'sonnet', name: 'Sonnet' },
          { value: 'haiku', name: 'Haiku' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ],
    levels: {
      sonnet: {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    },
    noLevels: ['haiku'],
    remembered: { model: 'sonnet', effort: 'high' },
    observedAt: 100,
  }

  const nativePi: AgentOptions = {
    agentId: 'pi',
    config: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'magpie/workbuddy/deepseek-v4.1-flash',
        choices: [
          {
            value: 'magpie/workbuddy/deepseek-v4.1-flash',
            name: 'magpie/workbuddy/deepseek-v4.1-flash',
            modelId: 'workbuddy/deepseek-v4.1-flash',
          },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        value: 'medium',
        choices: [
          { value: 'off', name: 'Thinking: off' },
          { value: 'low', name: 'Thinking: low' },
          { value: 'medium', name: 'Thinking: medium' },
          { value: 'high', name: 'Thinking: high' },
        ],
      },
    ],
    levels: {},
    remembered: { model: 'magpie/workbuddy/deepseek-v4.1-flash', thought_level: 'medium' },
    observedAt: 100,
  }

  function buildProviderTools(params?: {
    rawOptions?: Partial<Record<'opencode' | 'claude-code' | 'pi' | 'codex', AgentOptions | null>>
    providerConfigs?: Partial<
      Record<'opencode' | 'claude-code' | 'pi' | 'codex', AgentProvidersConfig>
    >
    agentStatuses?: AgentStatus[]
    readOptions?: (agentId: string) => Promise<void>
    optionsStale?: (agentId: string) => Promise<boolean>
    initial?: RoutineView[]
  }) {
    const rawMap: Partial<Record<string, AgentOptions | null>> = {
      opencode: nativeOpenCode,
      'claude-code': nativeClaude,
      pi: nativePi,
      ...(params?.rawOptions ?? {}),
    }
    const configs: Partial<Record<string, AgentProvidersConfig>> = {
      opencode: { bindings: [{ providerId: gatewayProvider.id }] },
      'claude-code': { bindings: [{ providerId: gatewayProvider.id }] },
      pi: { bindings: [{ providerId: gatewayProvider.id }] },
      ...(params?.providerConfigs ?? {}),
    }
    const statuses = params?.agentStatuses ?? [
      makeAgent('opencode'),
      makeAgent('claude-code'),
      makeAgent('pi'),
    ]
    const store = new Map<string, RoutineView>((params?.initial ?? []).map((r) => [r.id, r]))
    const asks: RoutineAsk[] = []
    let seq = 1
    const readOptions = vi.fn(params?.readOptions ?? (async () => {}))
    const optionsStale = vi.fn(params?.optionsStale ?? (async () => false))

    const mergedOptions = (agentId: 'opencode' | 'claude-code' | 'pi' | 'codex') => {
      const status = statuses.find((s) => s.id === agentId)
      return mergeProviderToolOptions({
        agentId,
        cached: rawMap[agentId] ?? null,
        config: configs[agentId] ?? { bindings: [] },
        providers: [gatewayProvider, unboundProvider],
        officialSignedOut: status?.signIn === 'required',
      })
    }

    const tools = new RoutineTools({
      list: async () => ({ routines: [...store.values()], problem: null }),
      create: async (draft) => {
        const id = `r-83630000000${seq++}`
        const created = makeRoutine({
          ...draft,
          id,
          name: draft.name || draft.prompt.slice(0, 60),
        })
        store.set(id, created)
        return created
      },
      update: async (id, changes) => {
        const cur = store.get(id)!
        const next: RoutineView = { ...cur, ...changes }
        store.set(id, next)
        return next
      },
      delete: async (id) => {
        store.delete(id)
      },
      runNow: async () => ({ id: 'run-1', status: 'running' }) as RoutineRun,
      agents: () => statuses,
      agentOptions: (agentId) => mergedOptions(agentId as 'opencode' | 'claude-code' | 'pi'),
      hasRawOptions: (agentId) => (rawMap[agentId] ?? null) !== null,
      optionsStale,
      readOptions,
      sessionAgent: () => 'claude-code',
      sessionProject: () => '/repo/app',
      project: async (p) => p,
      directApply: () => true,
      recordApplied: (_sid, ask) => {
        asks.push(ask)
        return `rcpt-${asks.length}`
      },
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `card-${asks.length}`,
          answer: Promise.resolve<RoutineAnswer>({ decision: 'confirm' }),
        }
      },
      settle: () => {},
      now: () => 1_700_000_000_000,
    })

    return { tools, store, asks, readOptions, optionsStale, mergedOptions, rawMap }
  }

  it('accepts kettu-provider:* model IDs and matching efforts from list_agents in create_routine and update_routine across opencode, claude-code, and pi', async () => {
    const { tools, store, asks, mergedOptions } = buildProviderTools()
    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // Sanity check: list_agents (`offered(mergedOptions)`) exposes the same encoded IDs.
    expect(offered(mergedOptions('opencode')).models?.map((m) => m.id)).toContain(flashChoice)
    expect(offered(mergedOptions('claude-code')).models?.map((m) => m.id)).toContain(flashChoice)
    expect(offered(mergedOptions('pi')).models?.map((m) => m.id)).toContain(flashChoice)

    // 1. create_routine on opencode with kettu-provider:* reasoning model + effort.
    const createdOc = await tools.call(caller, CREATE_ROUTINE, {
      name: 'OpenCode Gateway Check',
      prompt: 'Inspect status',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'opencode',
      model: flashChoice,
      effort: 'high',
    })
    expect(createdOc.isError).toBeUndefined()
    const ocId = (createdOc.structuredContent as { routine: string }).routine
    expect(store.get(ocId)).toMatchObject({
      agentId: 'opencode',
      options: [
        { id: 'model', value: flashChoice },
        { id: 'effort', value: 'high' },
      ],
    })
    expect(asks[0]?.routine).toMatchObject({
      agentId: 'opencode',
      model: 'Magpie · DeepSeek V4.1 Flash',
      effort: 'High',
    })

    // 2. create_routine on claude-code with kettu-provider:* model + effort.
    const createdClaude = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Claude Gateway Check',
      prompt: 'Inspect status',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'claude-code',
      model: flashChoice,
      effort: 'medium',
    })
    expect(createdClaude.isError).toBeUndefined()
    const claudeId = (createdClaude.structuredContent as { routine: string }).routine
    expect(store.get(claudeId)).toMatchObject({
      agentId: 'claude-code',
      options: [
        { id: 'model', value: flashChoice },
        { id: 'effort', value: 'medium' },
      ],
    })

    // 3. create_routine on pi with canonical kettu-provider:* ID (alongside local models.json entry).
    const createdPi = await tools.call(caller, CREATE_ROUTINE, {
      name: 'Pi Gateway Check',
      prompt: 'Inspect status',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'pi',
      model: flashChoice,
      effort: 'high',
    })
    expect(createdPi.isError).toBeUndefined()
    const piId = (createdPi.structuredContent as { routine: string }).routine
    expect(store.get(piId)).toMatchObject({
      agentId: 'pi',
      options: [
        { id: 'model', value: flashChoice },
        { id: 'thought_level', value: 'high' },
      ],
    })

    // 4. list_routines displays merged provider model names and efforts cleanly.
    const listed = await tools.call(caller, LIST_ROUTINES, {})
    expect(listed.isError).toBeUndefined()
    const listedRoutines = (
      listed.structuredContent as { routines: Array<Record<string, unknown>> }
    ).routines
    expect(listedRoutines.find((r) => r.id === ocId)).toMatchObject({
      agent: 'opencode',
      model: 'Magpie · DeepSeek V4.1 Flash',
      effort: 'High',
    })
    expect(listedRoutines.find((r) => r.id === piId)).toMatchObject({
      agent: 'pi',
      model: 'Magpie · DeepSeek V4.1 Flash',
      effort: 'High',
    })
  })

  it('supports update_routine switching agent+model together, native <-> kettu-provider:*, and effort-only updates', async () => {
    const existing = makeRoutine({
      id: 'r-8363aaaaaaaa',
      agentId: 'claude-code',
      options: [
        { id: 'model', value: 'sonnet' },
        { id: 'effort', value: 'max' },
      ],
    })
    const { tools, store } = buildProviderTools({ initial: [existing] })
    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // 1. Switch same agent (claude-code) from native sonnet (effort: max) to kettu-provider:*
    //    (levels: low/medium/high) -> steps carried effort down cleanly from max to high.
    const toProvider = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      model: flashChoice,
    })
    expect(toProvider.isError).toBeUndefined()
    expect(store.get(existing.id)?.options).toEqual([
      { id: 'model', value: flashChoice },
      { id: 'effort', value: 'high' },
    ])

    // 2. Effort-only update while already on a kettu-provider:* model.
    const effortOnly = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      effort: 'low',
    })
    expect(effortOnly.isError).toBeUndefined()
    expect(store.get(existing.id)?.options).toEqual([
      { id: 'model', value: flashChoice },
      { id: 'effort', value: 'low' },
    ])

    // 3. Switch to non-reasoning kettu-provider:* model -> drops incompatible effort.
    const toPlain = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      model: plainChoice,
    })
    expect(toPlain.isError).toBeUndefined()
    expect(store.get(existing.id)?.options).toEqual([{ id: 'model', value: plainChoice }])

    // 4. Switch agent + kettu-provider:* model together (claude-code -> opencode).
    const switchToOc = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      agent: 'opencode',
      model: flashChoice,
      effort: 'high',
    })
    expect(switchToOc.isError).toBeUndefined()
    expect(store.get(existing.id)).toMatchObject({
      agentId: 'opencode',
      options: [
        { id: 'model', value: flashChoice },
        { id: 'effort', value: 'high' },
      ],
    })

    // 5. Switch agent + kettu-provider:* model together (opencode -> pi, using pi's thought_level).
    const switchToPi = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      agent: 'pi',
      model: flashChoice,
      effort: 'medium',
    })
    expect(switchToPi.isError).toBeUndefined()
    expect(store.get(existing.id)).toMatchObject({
      agentId: 'pi',
      options: [
        { id: 'model', value: flashChoice },
        { id: 'thought_level', value: 'medium' },
      ],
    })

    // 6. Switch from kettu-provider:* back to a native model on opencode (native has no levels -> drops effort).
    const backToNative = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      agent: 'opencode',
      model: 'opencode/big-pickle',
    })
    expect(backToNative.isError).toBeUndefined()
    expect(store.get(existing.id)).toMatchObject({
      agentId: 'opencode',
      options: [{ id: 'model', value: 'opencode/big-pickle' }],
    })
  })

  it('rejects disabled, unbound, or unknown kettu-provider:* models and unsupported efforts with merged model choices', async () => {
    const existing = makeRoutine({
      id: 'r-8363bbbbbbbb',
      agentId: 'opencode',
      options: [{ id: 'model', value: 'opencode/big-pickle' }],
    })
    const { tools } = buildProviderTools({ initial: [existing] })
    const caller = { sessionId: 'sess-1', project: '/repo/app' }

    // 1. Disabled model in a bound provider is rejected and error lists merged native + enabled provider models.
    const disabledRes = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      agent: 'opencode',
      model: disabledChoice,
    })
    expect(disabledRes.isError).toBe(true)
    const disabledErr = (disabledRes.content[0] as { text: string }).text
    expect(disabledErr).toContain(`OpenCode has no model ${disabledChoice}`)
    expect(disabledErr).toContain('opencode/big-pickle')
    expect(disabledErr).toContain(flashChoice)
    expect(disabledErr).toContain(plainChoice)
    expect(disabledErr).not.toContain(`Its models: ${disabledChoice}`)

    // 2. Model from a provider not bound to this agent is rejected.
    const unboundRes = await tools.call(caller, CREATE_ROUTINE, {
      prompt: 'Check',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'claude-code',
      model: unboundChoice,
    })
    expect(unboundRes.isError).toBe(true)
    const unboundErr = (unboundRes.content[0] as { text: string }).text
    expect(unboundErr).toContain(`Claude Code has no model ${unboundChoice}`)
    expect(unboundErr).toContain('sonnet')
    expect(unboundErr).toContain(flashChoice)

    // 3. Passing effort for a non-reasoning kettu-provider:* model is rejected.
    const badEffort = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      model: plainChoice,
      effort: 'high',
    })
    expect(badEffort.isError).toBe(true)
    expect((badEffort.content[0] as { text: string }).text).toContain('offers no choice of effort')

    // 4. Passing an out-of-range effort for a reasoning kettu-provider:* model is rejected with its efforts.
    const wrongEffort = await tools.call(caller, UPDATE_ROUTINE, {
      routine: existing.id,
      model: flashChoice,
      effort: 'xhigh',
    })
    expect(wrongEffort.isError).toBe(true)
    const wrongEffortErr = (wrongEffort.content[0] as { text: string }).text
    expect(wrongEffortErr).toContain('has no effort xhigh')
    expect(wrongEffortErr).toContain('low, medium, high')
  })

  it('skips official probes when officialDisabled/signIn required and probes native options when raw cache is empty', async () => {
    // 1. officialDisabled + no native cache: accepts kettu-provider:* without calling readOptions or optionsStale.
    const disabledHarness = buildProviderTools({
      rawOptions: { pi: null },
      providerConfigs: {
        pi: { bindings: [{ providerId: gatewayProvider.id }], officialDisabled: true },
      },
      agentStatuses: [makeAgent('pi', { officialDisabled: true, signIn: 'required' })],
    })
    const caller = { sessionId: 'sess-1', project: '/repo/app' }
    const createdDisabled = await disabledHarness.tools.call(caller, CREATE_ROUTINE, {
      prompt: 'Check provider-only Pi',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'pi',
      model: flashChoice,
      effort: 'high',
    })
    expect(createdDisabled.isError).toBeUndefined()
    expect(disabledHarness.readOptions).not.toHaveBeenCalled()
    expect(disabledHarness.optionsStale).not.toHaveBeenCalled()

    // 2. Official enabled + custom provider bound + no raw native cache yet: probes readOptions so
    //    native models load instead of prematurely trusting non-null merged provider options.
    const probeHarness = buildProviderTools({
      rawOptions: { 'claude-code': null },
      readOptions: async (agentId) => {
        if (agentId === 'claude-code') probeHarness.rawMap['claude-code'] = nativeClaude
      },
    })
    const createdNative = await probeHarness.tools.call(caller, CREATE_ROUTINE, {
      prompt: 'Check native Claude',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'claude-code',
      model: 'sonnet',
    })
    expect(createdNative.isError).toBeUndefined()
    expect(probeHarness.readOptions).toHaveBeenCalledWith('claude-code')

    // 3. Official enabled + raw probe throws while merged provider options exist: kettu-provider:* still succeeds.
    const fallbackHarness = buildProviderTools({
      rawOptions: { opencode: null },
      readOptions: async () => {
        throw new Error('official login required')
      },
    })
    const createdFallback = await fallbackHarness.tools.call(caller, CREATE_ROUTINE, {
      prompt: 'Check OpenCode fallback',
      schedule: { kind: 'every', minutes: 60 },
      agent: 'opencode',
      model: flashChoice,
      effort: 'high',
    })
    expect(createdFallback.isError).toBeUndefined()
    expect(fallbackHarness.readOptions).toHaveBeenCalledWith('opencode')
  })
})
