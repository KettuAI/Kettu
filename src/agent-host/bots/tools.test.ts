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
import { CONTROL_WAIT_MS } from '@shared/control'
import {
  BOT_TOOLS,
  botToolsForRole,
  BotTools,
  CREATE_BOT,
  DELETE_BOT,
  HANDOFF_TO_BOT,
  isBotToolAllowedForRole,
  LIST_BOTS,
  REQUEST_BOT_TARGET_ACCESS,
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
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
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    grants: [],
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
      avatar: draft.avatar ?? { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: draft.agentId,
      model: draft.model ?? null,
      effort: draft.effort ?? null,
      grants: draft.grants ?? [],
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
      ...(changes.grants !== undefined ? { grants: changes.grants } : {}),
      ...(changes.limits !== undefined ? { limits: { ...current.limits, ...changes.limits } } : {}),
      ...(changes.roleMarkdown !== undefined ? { roleMarkdown: changes.roleMarkdown } : {}),
      updatedAt: current.updatedAt + 1000,
    }
    return current
  })

  const deleteSpy = vi.fn(async () => undefined)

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
    workOf: async () => [],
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
  it('keeps ownerPermissionMode out of MCP schemas and documents flat argument shapes and grants', () => {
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
    expect(updateTool.description).toContain('flat top-level arguments')
    expect(createProps).toContain('grants')
    expect(updateProps).toContain('grants')
    for (const removed of ['scope', 'web', 'authorizedHosts', 'targetMode', 'targets']) {
      expect(createProps).not.toContain(removed)
    }
  })

  it('refuses unknown keys (including nested limits and ownerPermissionMode) without showing a confirmation card', async () => {
    const h = createHarness()

    // Exact reproduction payload from #3628: nested limits.
    const repro = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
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

  it('refuses invalid field types instead of silently falling back', async () => {
    const h = createHarness()

    const removed = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      scope: 'commands',
      authorizedHosts: [],
    })
    expect(removed.isError).toBe(true)
    expect(resultText(removed)).toContain('Unknown argument(s) for update_bot')

    const invalidCases: Array<{ args: Record<string, unknown>; expected: string }> = [
      {
        args: { bot: '@dev', maxConcurrent: '4' },
        expected: 'maxConcurrent must be null or an integer',
      },
      {
        args: { bot: '@dev', maxConcurrent: 1.5 },
        expected: 'maxConcurrent must be null or an integer',
      },
      {
        args: { bot: '@dev', maxConcurrent: 0 },
        expected: 'maxConcurrent must be null or an integer',
      },
      {
        args: { bot: '@dev', maxConcurrent: 25 },
        expected: 'maxConcurrent must be null or an integer',
      },
      { args: { bot: '@dev', maxDaily: '100' }, expected: 'maxDaily must be null or an integer' },
      { args: { bot: '@dev', maxDaily: 999 }, expected: 'maxDaily must be null or an integer' },
      {
        args: { bot: '@dev', timeLimitMinutes: 45 },
        expected: 'timeLimitMinutes must be null or one of',
      },
      {
        args: { bot: '@dev', timeLimitMinutes: '120' },
        expected: 'timeLimitMinutes must be null or one of',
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
      { args: { bot: '@dev', grants: '/repo' }, expected: 'grants must be an array' },
      {
        args: { bot: '@dev', grants: [{ kind: 'project', hostId: null, path: '/r', level: 'x' }] },
        expected: 'Each grant must be',
      },
      {
        args: { bot: '@dev', grants: [{ kind: 'ssh', serverId: 's1', level: 'full' }] },
        expected: 'Each grant must be',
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

    const badDelete = await h.tools.call(h.caller, DELETE_BOT, {
      bot: '@dev',
      keepSessions: true,
    })
    expect(badDelete.isError).toBe(true)
    expect(resultText(badDelete)).toContain('Unknown argument(s) for delete_bot')

    expect(h.asks).toHaveLength(0)
    expect(h.updateSpy).not.toHaveBeenCalled()
    expect(h.createSpy).not.toHaveBeenCalled()
    expect(h.deleteSpy).not.toHaveBeenCalled()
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
      avatarPreset: 'fox',
      avatarPalette: 'fox',
      grants: [],
      maxConcurrent: DEFAULT_BOT_LIMITS.maxConcurrent,
      maxDaily: DEFAULT_BOT_LIMITS.maxDaily,
      timeLimitMinutes: DEFAULT_BOT_LIMITS.timeLimitMinutes,
      roleMarkdown: '# Dev Bot\nOwn repository tasks.',
    })
    expect(identicalFields.isError).toBe(true)
    expect(resultText(identicalFields)).toContain('No effective changes')

    expect(h.asks).toHaveLength(0)
    expect(h.updateSpy).not.toHaveBeenCalled()
  })

  it('shows a confirmation card and applies valid flat update_bot and create_bot calls', async () => {
    const h = createHarness()

    const grants = [
      { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' },
      { kind: 'ssh', serverId: 'prod-1', level: 'read' },
    ]
    // Valid flat update_bot (including an unchanged name alongside real grant/limit changes).
    const updatePromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      name: 'Dev Bot',
      grants,
      maxConcurrent: 5,
      maxDaily: 120,
      timeLimitMinutes: 120,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]?.action).toBe('update')
    expect(h.asks[0]?.bot.grants).toEqual(grants)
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
      grants,
      limits: {
        maxConcurrent: 5,
        maxDaily: 120,
        timeLimitMinutes: 120,
        maxUnattendedRounds: DEFAULT_BOT_LIMITS.maxUnattendedRounds,
      },
    })
    expect(h.getBot().grants).toEqual(grants)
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
      grants: [{ kind: 'computer', hostId: null, level: 'write' }],
      maxConcurrent: 2,
      maxDaily: 40,
      timeLimitMinutes: 30,
      avatarPreset: 'penguin',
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
      grants: [{ kind: 'computer', hostId: null, level: 'write' }],
      limits: { maxConcurrent: 2, maxDaily: 40, timeLimitMinutes: 30 },
      avatar: { kind: 'preset', preset: 'penguin', palette: 'amber' },
    })

    // update_bot 支持传 null 将限额清空为无限制。
    const clearPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@ci',
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(4)
    expect(h.asks[3]?.bot.limits).toEqual({
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    })
    h.resolveCard({ decision: 'confirm' })
    const clearRes = await clearPromise
    expect(clearRes.isError).toBeUndefined()
    expect(h.getBot().limits).toEqual({
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    })
  })
})

describe('request_bot_target_access post-turn survival and late-answer handoff (#3825)', () => {
  function createTargetHarness() {
    const bot = makeBotView({ mainSessionId: 'main-1' })
    const asks: BotTargetAccessAsk[] = []
    const applied: Array<{
      decision: 'allow_once' | 'allow_permanent'
      oneDispatch?: boolean
      projectMode: string
      projectPaths: string[]
      level?: string
    }> = []
    const told: Array<{ sessionId: string; text: string }> = []
    let resolveCard: ((answer: BotTargetAccessAnswer) => void) | null = null

    const tools = new BotTools({
      list: async () => ({ bots: [bot], requests: [], channels: [] }),
      get: async () => bot,
      findByHandle: () => bot,
      create: async () => bot,
      update: async () => bot,
      delete: async () => undefined,
      inspectTargetAccess: async ({ hostId, projectPath, reason, level }) => ({
        kind: 'ask',
        card: {
          botId: bot.id,
          botName: bot.name,
          botHandle: bot.handle,
          hostId,
          hostName: hostId ?? 'win11',
          platform: 'win32',
          online: true,
          alreadyAuthorizedHost: false,
          requestedProjectPath: projectPath ?? null,
          requestedProjectName: projectPath ? 'app' : null,
          availableProjects: [{ path: 'C:\\repo\\app', name: 'app' }],
          existingProjects: [],
          reason,
          level: level ?? 'read',
        },
      }),
      applyTargetAccessGrant: async (params) => {
        applied.push({
          decision: params.decision,
          oneDispatch: params.oneDispatch,
          projectMode: params.projectMode,
          projectPaths: params.projectPaths,
          level: params.level,
        })
        return {
          host: {
            hostId: params.hostId,
            name: params.hostId ?? 'win11',
            platform: 'win32',
            online: true,
            self: params.hostId === null,
            projects: [{ path: 'C:\\repo\\app', name: 'app' }],
            agents: [],
            load: null,
          },
          projectMode: params.projectMode,
          unlockedProjects: [{ path: 'C:\\repo\\app', name: 'app' }],
          level: params.level ?? 'read',
        }
      },
      workOf: async () => [],
      handoff: async () => ({ botSessionId: 'main-1', entryId: 'e1' }),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => (sid === 'main-1' ? bot.id : null),
      sessionAgent: () => 'codex',
      agents: () => [makeAgent('codex')],
      ask: () => null,
      settle: () => {},
      askTargetAccess: (_sessionId, ask) => {
        asks.push(ask)
        const answer = new Promise<BotTargetAccessAnswer>((resolve) => {
          resolveCard = resolve
        })
        return { entryId: `target-${asks.length}`, answer }
      },
      tell: (sessionId, text) => {
        told.push({ sessionId, text })
      },
    })

    return {
      tools,
      asks,
      applied,
      told,
      caller: { sessionId: 'main-1', project: 'C:\\bots\\dev' },
      answer: (given: BotTargetAccessAnswer) => {
        const fn = resolveCard
        resolveCard = null
        fn?.(given)
      },
    }
  }

  it('keeps the card alive past turnEnded, tells the session once answered, and lets later targets ask cleanly', async () => {
    vi.useFakeTimers()
    try {
      const h = createTargetHarness()
      const firstCall = h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'write',
        reason: 'Access win11 workspace',
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
      const waited = await firstCall
      expect(waited.isError).toBeUndefined()
      expect((waited.structuredContent as { outcome?: string }).outcome).toBe('waiting')
      expect(h.asks).toHaveLength(1)

      // Agent finishes its turn while waiting for the user; card stays open.
      h.tools.turnEnded('main-1')
      expect(h.told).toEqual([])

      // User answers the card after the turn ended -> grant applies and session is told.
      h.answer({
        decision: 'allow_permanent',
        projectMode: 'selected_projects',
        projectPaths: ['C:\\repo\\app'],
        level: 'write',
      })
      await vi.waitFor(() => expect(h.told).toHaveLength(1))
      expect(h.applied).toHaveLength(1)
      expect(h.applied[0]).toMatchObject({ decision: 'allow_permanent', level: 'write' })
      expect(h.told[0]!.sessionId).toBe('main-1')
      expect(h.told[0]!.text).toContain('win11')

      // Calling again with the same args during the woken turn returns the outcome without a duplicate card.
      const repeated = await h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'write',
        reason: 'Access win11 workspace',
      })
      expect((repeated.structuredContent as { outcome?: string }).outcome).toBe('allow_permanent')
      expect(h.asks).toHaveLength(1)

      // Requesting a different target after the earlier card settled is NOT blocked by the settled job.
      const otherHost = h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: 'host-linux',
        level: 'read',
        reason: 'Inspect Linux logs',
      })
      await vi.waitFor(() => expect(h.asks).toHaveLength(2))
      h.answer({ decision: 'decline' })
      const declined = await otherHost
      expect((declined.structuredContent as { outcome?: string }).outcome).toBe('decline')
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists a session temporary grant (not oneDispatch-only) when a dispatch grant card is answered allow_once after turn end, and stays silent on session close', async () => {
    vi.useFakeTimers()
    try {
      const h = createTargetHarness()
      const dispatchCall = h.tools.requestForDispatch(h.caller, {
        hostId: null,
        projectPath: 'C:\\repo\\app',
        level: 'commands',
        reason: 'Start "Fix bug"',
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
      expect(await dispatchCall).toMatchObject({ kind: 'not_granted', waiting: true })

      h.tools.turnEnded('main-1')
      h.answer({
        decision: 'allow_once',
        projectMode: 'selected_projects',
        projectPaths: ['C:\\repo\\app'],
        level: 'commands',
      })
      await vi.waitFor(() => expect(h.told).toHaveLength(1))
      // Late answer must store a session-scoped grant (oneDispatch omitted) so the woken retry works.
      expect(h.applied[0]?.oneDispatch).toBeUndefined()

      // Ending the woken turn clears the told job, and a card closed with `ended` never calls tell.
      h.tools.turnEnded('main-1')
      const nextCall = h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'read',
        reason: 'Re-check access',
      })
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
      await nextCall
      h.tools.turnEnded('main-1')
      h.answer({ decision: 'ended' })
      await vi.advanceTimersByTimeAsync(0)
      expect(h.told).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Bot peer handoff and on-request Bot creation (#3905)', () => {
  it('exposes handoff_to_bot in Bot main chat and hides create_bot from work, routine and subagent sessions', () => {
    const mainNames = botToolsForRole({ origin: 'bot_main', isDerived: false }).map((t) => t.name)
    expect(mainNames).toContain(HANDOFF_TO_BOT)
    expect(mainNames).toContain(CREATE_BOT)

    const workNames = botToolsForRole({ origin: 'bot_work', isDerived: false }).map((t) => t.name)
    expect(workNames).not.toContain(CREATE_BOT)
    expect(workNames).toContain(HANDOFF_TO_BOT)

    expect(isBotToolAllowedForRole(CREATE_BOT, { origin: 'routine', isDerived: false })).toBe(false)
    expect(isBotToolAllowedForRole(CREATE_BOT, { origin: 'subagent', isDerived: true })).toBe(false)
    expect(isBotToolAllowedForRole(CREATE_BOT, { origin: 'user', isDerived: false })).toBe(true)
    expect(isBotToolAllowedForRole(HANDOFF_TO_BOT, { origin: 'bot_main', isDerived: false })).toBe(
      true,
    )
  })

  it('refuses self-handoff when a Bot tries to hand off work to itself', async () => {
    const devBot = makeBotView({ id: 'bot-dev-1', handle: 'dev', name: 'Dev' })
    const handoffSpy = vi.fn()
    const deps: BotToolsDeps = {
      list: async () => ({ bots: [devBot], requests: [], channels: [] }),
      get: async () => devBot,
      findByHandle: (h) => (h === 'dev' ? devBot : null),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      workOf: async () => [],
      handoff: handoffSpy,
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => devBot.id,
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code')],
      ask: () => null,
      settle: () => {},
    }
    const tools = new BotTools(deps)
    const res = await tools.call({ sessionId: 'main-dev', project: '/tmp/ws' }, HANDOFF_TO_BOT, {
      bot: 'dev',
      text: 'Do this for me',
    })
    expect(res.isError).toBe(true)
    expect(resultText(res)).toContain('cannot hand off work to itself')
    expect(handoffSpy).not.toHaveBeenCalled()
  })

  it('blocks create_bot when the turn was not started by the user', async () => {
    const devBot = makeBotView()
    const askSpy = vi.fn()
    const deps: BotToolsDeps = {
      list: async () => ({ bots: [devBot], requests: [], channels: [] }),
      get: async () => devBot,
      findByHandle: () => null,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => devBot.id,
      canCreateBot: () => false,
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code')],
      ask: askSpy,
      settle: () => {},
    }
    const tools = new BotTools(deps)
    const res = await tools.call({ sessionId: 'main-dev', project: '/tmp/ws' }, CREATE_BOT, {
      name: 'Docs',
      handle: 'docs',
      roleMarkdown: 'Keep docs updated.',
    })
    expect(res.isError).toBe(true)
    expect(resultText(res)).toContain("user's own message")
    expect(askSpy).not.toHaveBeenCalled()
  })

  it('attaches proposer info and widerGrantIndices on create_bot and settles Edit first without duplicate create', async () => {
    const devBot = makeBotView({ id: 'bot-dev-1', name: 'Dev', handle: 'dev' })
    const editedBot = makeBotView({ id: 'bot-edited-99', name: 'Docs Edited', handle: 'docs' })
    const asks: BotAsk[] = []
    const settled: Array<{ entryId: string; outcome: unknown }> = []
    let resolveCard: ((answer: BotAnswer) => void) | null = null
    const createSpy = vi.fn()
    const deps: BotToolsDeps = {
      list: async () => ({ bots: [devBot], requests: [], channels: [] }),
      get: async (id) => {
        if (id === editedBot.id) return editedBot
        return devBot
      },
      findByHandle: () => null,
      create: createSpy,
      update: vi.fn(),
      delete: vi.fn(),
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => devBot.id,
      canCreateBot: () => true,
      createProposer: async (_sessionId, grants) => ({
        grants: grants.map((g) => ({ ...g, name: g.kind === 'project' ? 'website' : undefined })),
        proposer: {
          botId: devBot.id,
          botName: devBot.name,
          avatar: devBot.avatar,
          widerGrantIndices: [0],
          createdBy: {
            kind: 'bot',
            at: 1_700_000_000_000,
            botId: devBot.id,
            botName: devBot.name,
            request: 'Make a Docs Bot',
          },
        },
      }),
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code')],
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: 'card-create-1',
          answer: new Promise<BotAnswer>((resolve) => {
            resolveCard = resolve
          }),
        }
      },
      settle: (_sid, entryId, outcome) => {
        settled.push({ entryId, outcome })
      },
    }

    const tools = new BotTools(deps)
    const pending = tools.call({ sessionId: 'main-dev', project: '/tmp/ws' }, CREATE_BOT, {
      name: 'Docs',
      handle: 'docs',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/website', level: 'write' }],
      roleMarkdown: 'Keep docs accurate.',
    })
    await vi.waitFor(() => expect(asks).toHaveLength(1))
    expect(asks[0]!.proposer).toMatchObject({
      botId: devBot.id,
      botName: 'Dev',
      widerGrantIndices: [0],
      createdBy: { kind: 'bot', botId: devBot.id, request: 'Make a Docs Bot' },
    })

    // User clicked "Edit first" and saved via New Bot page -> createdBotId passed back.
    resolveCard!({ decision: 'confirm', createdBotId: editedBot.id })
    const result = await pending
    expect(result.isError).toBeUndefined()
    expect(createSpy).not.toHaveBeenCalled()
    expect(settled).toEqual([
      {
        entryId: 'card-create-1',
        outcome: { kind: 'done', botId: editedBot.id, botName: 'Docs Edited' },
      },
    ])
  })
})

describe('request_bot_target_access 权限等级比对与升级流程 (#4272)', () => {
  function createUpgradeHarness(options: {
    botGrants?: BotView['grants']
    inspectedLevel?: 'read' | 'write' | 'commands' | 'full'
  }) {
    const bot = makeBotView({
      mainSessionId: 'main-1',
      grants: options.botGrants ?? [],
    })
    const host = {
      hostId: null as string | null,
      name: 'win11',
      platform: 'win32' as const,
      online: true,
      self: true,
      projects: [
        { path: 'C:\\repo\\app', name: 'app' },
        { path: 'C:\\repo\\api', name: 'api' },
      ],
      agents: [],
      load: null,
    }
    const asks: BotTargetAccessAsk[] = []
    const applied: Array<{
      decision: 'allow_once' | 'allow_permanent'
      projectMode: string
      projectPaths: string[]
      level?: string
    }> = []
    let nextAnswer: BotTargetAccessAnswer = { decision: 'decline' }

    const tools = new BotTools({
      list: async () => ({ bots: [bot], requests: [], channels: [] }),
      get: async () => bot,
      findByHandle: () => bot,
      create: async () => bot,
      update: async () => bot,
      delete: async () => undefined,
      inspectTargetAccess: async () => ({
        kind: 'already_authorized',
        host,
        projects: host.projects,
        ...(options.inspectedLevel ? { level: options.inspectedLevel } : {}),
      }),
      applyTargetAccessGrant: async (params) => {
        applied.push({
          decision: params.decision,
          projectMode: params.projectMode,
          projectPaths: params.projectPaths,
          level: params.level,
        })
        return {
          host,
          projectMode: params.projectMode,
          unlockedProjects:
            params.projectMode === 'all_projects'
              ? host.projects
              : host.projects.filter((p) => params.projectPaths.includes(p.path)),
          level: params.level ?? 'read',
        }
      },
      workOf: async () => [],
      handoff: async () => ({ botSessionId: 'main-1', entryId: 'e1' }),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: (sid) => (sid === 'main-1' ? bot.id : null),
      sessionAgent: () => 'codex',
      agents: () => [makeAgent('codex')],
      ask: () => null,
      settle: () => {},
      askTargetAccess: (_sessionId, ask) => {
        asks.push(ask)
        return { entryId: `upgrade-${asks.length}`, answer: Promise.resolve(nextAnswer) }
      },
    })

    return {
      tools,
      asks,
      applied,
      caller: { sessionId: 'main-1', project: 'C:\\bots\\dev' },
      setAnswer: (answer: BotTargetAccessAnswer) => {
        nextAnswer = answer
      },
    }
  }

  it('当已有授权等级低于请求等级时（read -> full 与 commands -> full），应弹出升级卡片并在批准后升级保存', async () => {
    for (const currentLevel of ['read', 'commands'] as const) {
      const h = createUpgradeHarness({
        botGrants: [{ kind: 'computer', hostId: null, hostName: 'win11', level: currentLevel }],
        inspectedLevel: currentLevel,
      })
      h.setAnswer({
        decision: 'allow_permanent',
        projectMode: 'all_projects',
        projectPaths: [],
        level: 'full',
      })

      const res = await h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
        hostId: null,
        level: 'full',
        reason: '需要完整权限执行构建和派活',
      })

      expect(res.isError).toBeUndefined()
      expect(h.asks).toHaveLength(1)
      expect(h.asks[0]).toMatchObject({
        hostId: null,
        alreadyAuthorizedHost: true,
        level: 'full',
        existingProjects: [],
      })
      expect(h.applied).toEqual([
        {
          decision: 'allow_permanent',
          projectMode: 'all_projects',
          projectPaths: [],
          level: 'full',
        },
      ])
      expect(res.structuredContent).toMatchObject({
        outcome: 'allow_permanent',
        level: 'full',
      })
    }
  })

  it('当 inspectTargetAccess 返回 already_authorized 但省略 level 字段且 Bot 仅持有低等级永久授权时，仍会兜底触发升级卡片', async () => {
    const h = createUpgradeHarness({
      botGrants: [
        { kind: 'project', hostId: null, path: 'C:\\repo\\app', name: 'app', level: 'read' },
      ],
    })
    h.setAnswer({
      decision: 'allow_permanent',
      projectMode: 'selected_projects',
      projectPaths: ['C:\\repo\\app'],
      level: 'full',
    })

    const res = await h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
      hostId: null,
      projectPath: 'C:\\repo\\app',
      level: 'full',
      reason: '需要将项目授权从只读升级为完整权限',
    })

    expect(res.isError).toBeUndefined()
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]).toMatchObject({
      requestedProjectPath: 'C:\\repo\\app',
      requestedProjectName: 'app',
      level: 'full',
      existingProjects: [],
    })
    expect(h.applied).toHaveLength(1)
    expect(h.applied[0]).toMatchObject({
      decision: 'allow_permanent',
      projectPaths: ['C:\\repo\\app'],
      level: 'full',
    })
    expect(res.structuredContent).toMatchObject({
      outcome: 'allow_permanent',
      level: 'full',
    })
  })

  it('当已有授权等级已满足请求等级时，直接返回 already_authorized 且不弹出授权卡片', async () => {
    const h = createUpgradeHarness({
      botGrants: [{ kind: 'computer', hostId: null, hostName: 'win11', level: 'full' }],
      inspectedLevel: 'full',
    })

    const res = await h.tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
      hostId: null,
      level: 'commands',
      reason: '确认是否具备命令执行权限',
    })

    expect(res.isError).toBeUndefined()
    expect(h.asks).toHaveLength(0)
    expect(h.applied).toHaveLength(0)
    expect(res.structuredContent).toMatchObject({
      outcome: 'already_authorized',
      hostId: null,
      level: 'full',
    })
    expect(resultText(res)).toContain('at level full')
  })
})
