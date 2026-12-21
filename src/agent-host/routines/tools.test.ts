import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { RoutineRun, RoutineView } from '@shared/routines'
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

function makeAgent(id: 'claude-code' | 'codex'): AgentStatus {
  return {
    id,
    name: id === 'claude-code' ? 'Claude Code' : 'Codex',
    installed: true,
    registered: true,
    disabled: false,
    state: 'ready',
    capabilities: { mcpHttp: true },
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

  it('applies delete_routine directly without confirmation card in Full access', async () => {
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
      fullAccess: () => true,
      recordApplied,
    })

    const res = await tools.call({ sessionId: 'full-1', project: '/repo/app' }, DELETE_ROUTINE, {
      routine: 'r-0123456789cd',
    })
    expect(res.isError).toBeUndefined()
    expect(ask).not.toHaveBeenCalled()
    expect(deleted).toEqual(['r-0123456789cd'])
    expect(recordApplied).toHaveBeenCalledTimes(1)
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
