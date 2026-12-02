import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import {
  BOT_DESCRIPTION_CHARS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  DEFAULT_BOT_LIMITS,
  defaultBotAuthorizedHosts,
  type BotChanges,
  type BotDraft,
  type BotView,
} from '@shared/bots'
import {
  BOT_TOOLS,
  BotTools,
  CREATE_BOT,
  DELETE_BOT,
  DISPATCH_BOT_SESSION,
  LIST_BOTS,
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
  type BotToolsDeps,
} from './tools'

function makeAgent(id: 'claude-code' | 'codex'): AgentStatus {
  return {
    id,
    name: id === 'claude-code' ? 'Claude Code' : 'Codex',
    installed: true,
    registered: true,
    disabled: false,
    capabilities: { mcpHttp: true },
  } as unknown as AgentStatus
}

function makeBotView(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-dev-1',
    name: 'Dev Bot',
    handle: 'dev',
    description: 'Handles dev tasks',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    authorizedHosts: defaultBotAuthorizedHosts(),
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: false },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    roleMarkdown: '# Dev Bot\nOwn repository tasks.',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function createHarness(initialBot?: BotView) {
  let current = initialBot ?? makeBotView()
  const asks: BotAsk[] = []
  const settled: Array<{ entryId: string; kind: string }> = []
  let pendingResolve: ((answer: BotAnswer) => void) | null = null

  const createSpy = vi.fn(async (draft: BotDraft): Promise<BotView> => {
    current = makeBotView({
      id: 'bot-created-1',
      name: draft.name,
      handle: draft.handle ?? 'bot',
      description: draft.description ?? '',
      avatar: draft.avatar ?? { kind: 'preset', preset: 'architect', palette: 'fox' },
      agentId: draft.agentId,
      model: draft.model ?? null,
      effort: draft.effort ?? null,
      authorizedHosts: draft.authorizedHosts ?? defaultBotAuthorizedHosts(),
      unassignedTargetPolicy: draft.unassignedTargetPolicy ?? 'ask',
      targetMode: draft.targetMode ?? 'local',
      targets: draft.targets ?? [],
      scope: draft.scope ?? { level: 'edit', web: true },
      limits: { ...DEFAULT_BOT_LIMITS, ...draft.limits },
      roleMarkdown: draft.roleMarkdown ?? '',
    })
    return current
  })

  const updateSpy = vi.fn(async (_botId: string, changes: BotChanges): Promise<BotView> => {
    current = {
      ...current,
      ...(changes.name !== undefined ? { name: changes.name } : {}),
      ...(changes.handle !== undefined ? { handle: changes.handle } : {}),
      ...(changes.description !== undefined ? { description: changes.description } : {}),
      ...(changes.avatar !== undefined ? { avatar: changes.avatar } : {}),
      ...(changes.agentId !== undefined ? { agentId: changes.agentId } : {}),
      ...(changes.model !== undefined ? { model: changes.model } : {}),
      ...(changes.effort !== undefined ? { effort: changes.effort } : {}),
      ...(changes.authorizedHosts !== undefined
        ? { authorizedHosts: changes.authorizedHosts }
        : {}),
      ...(changes.unassignedTargetPolicy !== undefined
        ? { unassignedTargetPolicy: changes.unassignedTargetPolicy }
        : {}),
      ...(changes.targetMode !== undefined ? { targetMode: changes.targetMode } : {}),
      ...(changes.targets !== undefined ? { targets: changes.targets } : {}),
      ...(changes.scope !== undefined ? { scope: changes.scope } : {}),
      ...(changes.limits !== undefined ? { limits: { ...current.limits, ...changes.limits } } : {}),
      ...(changes.roleMarkdown !== undefined ? { roleMarkdown: changes.roleMarkdown } : {}),
      updatedAt: current.updatedAt + 1000,
    }
    return current
  })

  const deleteSpy = vi.fn(async () => undefined)
  const dispatchSpy = vi.fn()

  const deps: BotToolsDeps = {
    list: async () => ({ bots: [current], requests: [], channels: [] }),
    get: async (id) => {
      if (id === current.id) return current
      throw new Error(`Bot ${id} not found`)
    },
    findByHandle: (handle) => (handle === current.handle ? current : null),
    create: createSpy,
    update: updateSpy,
    delete: deleteSpy,
    listTargets: async () => [],
    dispatch: dispatchSpy,
    workOf: async () => [],
    sendToWorkSession: vi.fn(),
    archiveRequest: vi.fn(),
    handoff: vi.fn(),
    countSessions: () => 0,
    allowAgentHandoff: () => true,
    botIdOfSession: () => null,
    sessionAgent: () => 'claude-code',
    agents: () => [makeAgent('claude-code'), makeAgent('codex')],
    ask: (_sid, ask) => {
      asks.push(ask)
      const entryId = `card-${asks.length}`
      const answer = new Promise<BotAnswer>((resolve) => {
        pendingResolve = resolve
      })
      return { entryId, answer }
    },
    settle: (_sid, entryId, outcome) => {
      settled.push({ entryId, kind: outcome.kind })
    },
  }

  return {
    tools: new BotTools(deps),
    caller: { sessionId: 'sess-user-1', project: '/Users/dev/app' },
    asks,
    settled,
    createSpy,
    updateSpy,
    deleteSpy,
    dispatchSpy,
    getBot: () => current,
    resolveCard: (answer: BotAnswer) => {
      if (!pendingResolve) throw new Error('No pending confirmation card')
      const fn = pendingResolve
      pendingResolve = null
      fn(answer)
    },
  }
}

function resultText(result: Awaited<ReturnType<BotTools['call']>>): string {
  return (result.content[0] as { text: string }).text
}

describe('BotTools argument validation and no-op refusal (#3628)', () => {
  it('keeps ownerPermissionMode out of MCP schemas and documents flat argument shapes', () => {
    const createTool = BOT_TOOLS.find((t) => t.name === CREATE_BOT)!
    const updateTool = BOT_TOOLS.find((t) => t.name === UPDATE_BOT)!

    const createProps = Object.keys(
      (createTool.inputSchema as { properties: Record<string, unknown> }).properties,
    )
    const updateProps = Object.keys(
      (updateTool.inputSchema as { properties: Record<string, unknown> }).properties,
    )

    expect(createProps).not.toContain('ownerPermissionMode')
    expect(updateProps).not.toContain('ownerPermissionMode')
    expect(createTool.description).toContain('ownerPermissionMode')
    expect(updateTool.description).toContain('ownerPermissionMode')
    expect(updateTool.description).toContain('flat top-level arguments')
  })

  it('refuses unknown keys (including nested limits and ownerPermissionMode) without showing a confirmation card', async () => {
    const h = createHarness()

    // Exact reproduction payload from #3628: nested limits + object scope.
    const repro = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      scope: { level: 'commands', web: true },
      limits: { maxConcurrent: 3, maxDaily: 50, timeLimitMinutes: 120 },
    })
    expect(repro.isError).toBe(true)
    expect(resultText(repro)).toContain('Unknown argument(s) for update_bot: limits')
    expect(resultText(repro)).toContain('Accepted fields:')
    expect(resultText(repro)).toContain('maxConcurrent')
    expect(h.asks).toHaveLength(0)
    expect(h.updateSpy).not.toHaveBeenCalled()

    // Trying to set ownerPermissionMode via MCP is explicitly refused with boundary explanation.
    const ownerPerm = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      ownerPermissionMode: 'full-access',
    })
    expect(ownerPerm.isError).toBe(true)
    expect(resultText(ownerPerm)).toContain('ownerPermissionMode')
    expect(resultText(ownerPerm)).toContain('Bot editor')
    expect(h.asks).toHaveLength(0)

    // Unknown keys are also refused on create_bot and other Bot tools.
    const badCreate = await h.tools.call(h.caller, CREATE_BOT, {
      name: 'Ops Bot',
      limits: { maxConcurrent: 2 },
      avatar: { preset: 'owl' },
      agentId: 'codex',
    })
    expect(badCreate.isError).toBe(true)
    expect(resultText(badCreate)).toContain('limits')
    expect(resultText(badCreate)).toContain('avatar')
    expect(resultText(badCreate)).toContain('agentId')
    expect(h.asks).toHaveLength(0)
    expect(h.createSpy).not.toHaveBeenCalled()

    const badList = await h.tools.call(h.caller, LIST_BOTS, { unexpected: true })
    expect(badList.isError).toBe(true)
    expect(resultText(badList)).toContain('Unknown argument(s) for list_bots: unexpected')

    // Non-object arguments are rejected cleanly.
    const nonObj = await h.tools.call(h.caller, UPDATE_BOT, ['invalid'])
    expect(nonObj.isError).toBe(true)
    expect(resultText(nonObj)).toContain('must be a JSON object')
  })

  it('refuses object scope and invalid field types instead of silently falling back', async () => {
    const h = createHarness()

    const objectScope = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      scope: { level: 'commands', web: true },
    })
    expect(objectScope.isError).toBe(true)
    expect(resultText(objectScope)).toContain('flat string')
    expect(resultText(objectScope)).toContain('"web"')

    const invalidCases: Array<{ args: Record<string, unknown>; expected: string }> = [
      { args: { bot: '@dev', scope: 'full' }, expected: 'scope must be one of' },
      { args: { bot: '@dev', web: 'true' }, expected: 'web must be a boolean' },
      { args: { bot: '@dev', maxConcurrent: '4' }, expected: 'maxConcurrent must be an integer' },
      { args: { bot: '@dev', maxConcurrent: 1.5 }, expected: 'maxConcurrent must be an integer' },
      { args: { bot: '@dev', maxConcurrent: 0 }, expected: 'maxConcurrent must be an integer' },
      { args: { bot: '@dev', maxConcurrent: 25 }, expected: 'maxConcurrent must be an integer' },
      { args: { bot: '@dev', maxDaily: '100' }, expected: 'maxDaily must be an integer' },
      { args: { bot: '@dev', maxDaily: 999 }, expected: 'maxDaily must be an integer' },
      { args: { bot: '@dev', timeLimitMinutes: 45 }, expected: 'timeLimitMinutes must be one of' },
      {
        args: { bot: '@dev', timeLimitMinutes: '120' },
        expected: 'timeLimitMinutes must be one of',
      },
      { args: { bot: '@dev', name: 123 }, expected: 'name must be a non-empty string' },
      { args: { bot: '@dev', name: '   ' }, expected: 'name must be a non-empty string' },
      {
        args: { bot: '@dev', name: 'x'.repeat(BOT_NAME_CHARS + 1) },
        expected: `at most ${BOT_NAME_CHARS}`,
      },
      { args: { bot: '@dev', handle: 42 }, expected: 'handle must be a string' },
      { args: { bot: '@dev', handle: 'Bad Handle!' }, expected: 'handle must start with' },
      { args: { bot: '@dev', description: 99 }, expected: 'description must be a string' },
      {
        args: { bot: '@dev', description: 'd'.repeat(BOT_DESCRIPTION_CHARS + 1) },
        expected: `at most ${BOT_DESCRIPTION_CHARS}`,
      },
      { args: { bot: '@dev', agent: 'not-an-agent' }, expected: 'agent must be a valid agent id' },
      { args: { bot: '@dev', agent: 123 }, expected: 'agent must be a valid agent id' },
      { args: { bot: '@dev', model: 123 }, expected: 'model must be a string or null' },
      { args: { bot: '@dev', effort: false }, expected: 'effort must be a string or null' },
      { args: { bot: '@dev', avatarPreset: 'dragon' }, expected: 'avatarPreset must be one of' },
      { args: { bot: '@dev', avatarPalette: 'neon' }, expected: 'avatarPalette must be one of' },
      { args: { bot: '@dev', targetMode: 'everywhere' }, expected: 'targetMode must be one of' },
      {
        args: { bot: '@dev', unassignedTargetPolicy: 'allow' },
        expected: 'unassignedTargetPolicy must be one of',
      },
      { args: { bot: '@dev', targets: '/repo' }, expected: 'targets must be an array' },
      {
        args: { bot: '@dev', targets: [{ hostId: null, projectPath: '/repo', extra: 1 }] },
        expected: 'Each entry in targets',
      },
      {
        args: {
          bot: '@dev',
          authorizedHosts: [
            { hostId: null, projectMode: 'all_projects', projects: [], bogusKey: true },
          ],
        },
        expected: 'authorizedHosts must be an array',
      },
      { args: { bot: '@dev', roleMarkdown: 123 }, expected: 'roleMarkdown must be a string' },
      {
        args: { bot: '@dev', roleMarkdown: 'r'.repeat(BOT_ROLE_CHARS + 1) },
        expected: `at most ${BOT_ROLE_CHARS}`,
      },
    ]

    for (const { args, expected } of invalidCases) {
      const res = await h.tools.call(h.caller, UPDATE_BOT, args)
      expect(res.isError).toBe(true)
      expect(resultText(res)).toContain(expected)
    }

    // create_bot also refuses invalid field types instead of falling back to defaults.
    const badCreateScope = await h.tools.call(h.caller, CREATE_BOT, {
      name: 'New Bot',
      scope: { level: 'commands', web: true },
    })
    expect(badCreateScope.isError).toBe(true)
    expect(resultText(badCreateScope)).toContain('flat string')

    const badCreateAgent = await h.tools.call(h.caller, CREATE_BOT, {
      name: 'New Bot',
      agent: 'nonexistent-agent',
    })
    expect(badCreateAgent.isError).toBe(true)
    expect(resultText(badCreateAgent)).toContain('agent must be a valid agent id')

    const badCreateHandle = await h.tools.call(h.caller, CREATE_BOT, {
      name: 'New Bot',
      handle: '   ',
    })
    expect(badCreateHandle.isError).toBe(true)
    expect(resultText(badCreateHandle)).toContain('handle must start with')

    // dispatch_bot_session and delete_bot also reject mis-typed fields.
    const badDispatch = await h.tools.call(h.caller, DISPATCH_BOT_SESSION, {
      botId: 'bot-dev-1',
      projectPath: '/Users/dev/app',
      title: 'Task',
      prompt: 'Run check',
      scope: { level: 'commands', web: true },
    })
    expect(badDispatch.isError).toBe(true)
    expect(resultText(badDispatch)).toContain('flat string')

    const badDelete = await h.tools.call(h.caller, DELETE_BOT, {
      bot: '@dev',
      keepSessions: 'no',
    })
    expect(badDelete.isError).toBe(true)
    expect(resultText(badDelete)).toContain('keepSessions must be a boolean')

    expect(h.asks).toHaveLength(0)
    expect(h.updateSpy).not.toHaveBeenCalled()
    expect(h.createSpy).not.toHaveBeenCalled()
    expect(h.deleteSpy).not.toHaveBeenCalled()
    expect(h.dispatchSpy).not.toHaveBeenCalled()
  })

  it('refuses no-op update_bot calls without showing a confirmation card or returning done', async () => {
    const h = createHarness()

    const noFields = await h.tools.call(h.caller, UPDATE_BOT, { bot: '@dev' })
    expect(noFields.isError).toBe(true)
    expect(resultText(noFields)).toContain('No effective changes')

    const identicalFields = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      name: 'Dev Bot',
      handle: 'dev',
      description: 'Handles dev tasks',
      agent: 'claude-code',
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      avatarPreset: 'architect',
      avatarPalette: 'fox',
      authorizedHosts: defaultBotAuthorizedHosts(),
      unassignedTargetPolicy: 'ask',
      scope: 'edit',
      web: false,
      maxConcurrent: DEFAULT_BOT_LIMITS.maxConcurrent,
      maxDaily: DEFAULT_BOT_LIMITS.maxDaily,
      timeLimitMinutes: DEFAULT_BOT_LIMITS.timeLimitMinutes,
      roleMarkdown: '# Dev Bot\nOwn repository tasks.',
    })
    expect(identicalFields.isError).toBe(true)
    expect(resultText(identicalFields)).toContain('No effective changes')

    const identicalLegacyMode = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      targetMode: 'local',
      targets: [],
    })
    expect(identicalLegacyMode.isError).toBe(true)
    expect(resultText(identicalLegacyMode)).toContain('No effective changes')

    expect(h.asks).toHaveLength(0)
    expect(h.updateSpy).not.toHaveBeenCalled()
  })

  it('shows a confirmation card and applies valid flat update_bot and create_bot calls', async () => {
    const h = createHarness()

    // Valid flat update_bot (including an unchanged name alongside real scope/limit changes).
    const updatePromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      name: 'Dev Bot',
      scope: 'commands',
      web: true,
      maxConcurrent: 5,
      maxDaily: 120,
      timeLimitMinutes: 120,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]?.action).toBe('update')
    expect(h.asks[0]?.bot.scope).toEqual({ level: 'commands', web: true })
    expect(h.asks[0]?.bot.limits).toEqual({
      maxConcurrent: 5,
      maxDaily: 120,
      timeLimitMinutes: 120,
      maxUnattendedRounds: DEFAULT_BOT_LIMITS.maxUnattendedRounds,
    })

    h.resolveCard({ decision: 'confirm' })
    const updatedRes = await updatePromise
    expect(updatedRes.isError).toBeUndefined()
    expect((updatedRes.structuredContent as { outcome?: string }).outcome).toBe('done')
    expect(h.updateSpy).toHaveBeenCalledTimes(1)
    // Unchanged name was stripped from the change payload.
    expect(h.updateSpy.mock.calls[0]?.[1]).toEqual({
      scope: { level: 'commands', web: true },
      limits: {
        maxConcurrent: 5,
        maxDaily: 120,
        timeLimitMinutes: 120,
        maxUnattendedRounds: DEFAULT_BOT_LIMITS.maxUnattendedRounds,
      },
    })
    expect(h.getBot().scope).toEqual({ level: 'commands', web: true })
    expect(h.getBot().limits.timeLimitMinutes).toBe(120)

    // Updating only roleMarkdown (even with an unchanged name) produces a role_edit card.
    const rolePromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      name: 'Dev Bot',
      roleMarkdown: '# Updated Role',
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(2)
    expect(h.asks[1]?.action).toBe('role_edit')
    h.resolveCard({ decision: 'confirm' })
    const roleRes = await rolePromise
    expect(roleRes.isError).toBeUndefined()
    expect(h.getBot().roleMarkdown).toBe('# Updated Role')

    // Valid flat create_bot creates cleanly after confirmation.
    const createPromise = h.tools.call(h.caller, CREATE_BOT, {
      name: 'CI Watcher',
      handle: 'ci',
      agent: 'codex',
      scope: 'commands',
      web: true,
      maxConcurrent: 2,
      maxDaily: 40,
      timeLimitMinutes: 30,
      avatarPreset: 'sentinel',
      avatarPalette: 'amber',
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(3)
    expect(h.asks[2]?.action).toBe('create')
    h.resolveCard({ decision: 'confirm' })
    const createRes = await createPromise
    expect(createRes.isError).toBeUndefined()
    expect((createRes.structuredContent as { outcome?: string }).outcome).toBe('done')
    expect(h.createSpy).toHaveBeenCalledTimes(1)
    expect(h.createSpy.mock.calls[0]?.[0]).toMatchObject({
      name: 'CI Watcher',
      handle: 'ci',
      agentId: 'codex',
      scope: { level: 'commands', web: true },
      limits: { maxConcurrent: 2, maxDaily: 40, timeLimitMinutes: 30 },
      avatar: { kind: 'preset', preset: 'sentinel', palette: 'amber' },
    })
  })
})
