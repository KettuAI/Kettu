import { gateFor } from '../permission-gates'
import { describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentStatus } from '@shared/agent-host'
import { resolveBotAgentSwitchSelection } from './agent-switch'
import {
  BOT_CHAT_TITLE_CHARS,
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
import { REPORT_DELIVERY } from './delivery'
import { ATTACH_REPLY_FILES } from './reply-file-tools'
import {
  BOT_AUTO_ALLOW_TOOLS,
  BOT_TOOLS,
  botToolsForRole,
  BotTools,
  CREATE_BOT,
  DELETE_BOT,
  GET_BOT,
  HANDOFF_TO_BOT,
  isBotToolAllowedForRole,
  LIST_BOT_CHANNEL_TARGETS,
  LIST_BOTS,
  MAX_BOT_CHANNEL_SENDS_PER_TURN,
  MAX_OPEN_BOT_CHATS_PER_TURN,
  OPEN_BOT_CHAT,
  OPEN_BOT_CHAT_BRIEF_CHARS,
  READ_BOT_WORK,
  REQUEST_BOT_TARGET_ACCESS,
  SEND_BOT_CHANNEL_MESSAGE,
  UNREGISTER_PROJECT,
  UPDATE_BOT,
  type BotAnswer,
  type BotAsk,
  type BotTargetAccessAnswer,
  type BotTargetAccessAsk,
  type BotToolsDeps,
} from './tools'
import { BOT_CHANNEL_SEND_MAX_BODY_CHARS } from './channels/manager'
import type { ChannelPairedTarget } from './channels/types'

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
    deps,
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
      {
        args: { bot: '@dev', grants: [{ kind: 'ssh', serverId: 's1', level: 'read' }] },
        expected: 'level "exec"',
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

    const badCreateSshRead = await h.tools.call(h.caller, CREATE_BOT, {
      name: 'New Bot',
      grants: [{ kind: 'ssh', serverId: 'prod-1', level: 'read' }],
    })
    expect(badCreateSshRead.isError).toBe(true)
    expect(resultText(badCreateSshRead)).toContain('level "exec"')

    // Full access / auto-apply mode also refuses SSH level "read" instead of silently upgrading.
    const autoTools = new BotTools({ ...h.deps, canAutoApplyBotChange: () => true })
    const badAutoCreate = await autoTools.call(h.caller, CREATE_BOT, {
      name: 'Auto Bot',
      grants: [{ kind: 'ssh', serverId: 'prod-1', level: 'read' }],
    })
    expect(badAutoCreate.isError).toBe(true)
    expect(resultText(badAutoCreate)).toContain('level "exec"')

    const badAutoUpdate = await autoTools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      grants: [{ kind: 'ssh', serverId: 'prod-1', level: 'read' }],
    })
    expect(badAutoUpdate.isError).toBe(true)
    expect(resultText(badAutoUpdate)).toContain('level "exec"')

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
      { kind: 'ssh', serverId: 'prod-1', level: 'exec' },
    ]
    // Saved as read or write (full), and a granted server as full access.
    const saved = [
      { kind: 'project', hostId: null, path: '/Users/dev/app', level: 'full' },
      { kind: 'ssh', serverId: 'prod-1', level: 'exec' },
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
    expect(h.asks[0]?.bot.grants).toEqual(saved)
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
      grants: saved,
      limits: {
        maxConcurrent: 5,
        maxDaily: 120,
        timeLimitMinutes: 120,
        maxUnattendedRounds: DEFAULT_BOT_LIMITS.maxUnattendedRounds,
      },
    })
    expect(h.getBot().grants).toEqual(saved)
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
      grants: [{ kind: 'computer', hostId: null, level: 'full' }],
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
    expect(isBotToolAllowedForRole(CREATE_BOT, { origin: 'task', isDerived: false })).toBe(false)
    expect(isBotToolAllowedForRole(CREATE_BOT, { origin: 'user', isDerived: false })).toBe(true)
    expect(isBotToolAllowedForRole(HANDOFF_TO_BOT, { origin: 'bot_main', isDerived: false })).toBe(
      true,
    )

    // Derived and child user sessions expose only create_bot (never update_bot/delete_bot/handoff_to_bot).
    const derivedUserNames = botToolsForRole({ origin: 'user', isDerived: true }).map((t) => t.name)
    expect(derivedUserNames).toEqual([CREATE_BOT])
    const subsessionUserNames = botToolsForRole({
      origin: 'user',
      isDerived: false,
      isSubsession: true,
    }).map((t) => t.name)
    expect(subsessionUserNames).toEqual([CREATE_BOT])
    for (const blocked of [UPDATE_BOT, DELETE_BOT, HANDOFF_TO_BOT, LIST_BOTS, GET_BOT]) {
      expect(isBotToolAllowedForRole(blocked, { origin: 'user', isDerived: true })).toBe(false)
      expect(
        isBotToolAllowedForRole(blocked, { origin: 'user', isDerived: false, isSubsession: true }),
      ).toBe(false)
    }
  })

  it("lets a Routine's session list Bots and hand off only in a turn of the user's own (#10232)", () => {
    const names = (role: object) =>
      botToolsForRole({ origin: 'routine', isDerived: false, ...role }).map((tool) => tool.name)
    expect(names({ routineOwnerTurn: true })).toEqual([LIST_BOTS, HANDOFF_TO_BOT])
    expect(names({ routineOwnerTurn: false })).toEqual([])
    expect(names({})).toEqual([])
    expect(names({ routineOwnerTurn: true, isDerived: true })).toEqual([])
    expect(names({ routineOwnerTurn: true, isSubsession: true })).toEqual([])
    for (const origin of ['subagent', 'task'] as const) {
      expect(botToolsForRole({ origin, isDerived: false, routineOwnerTurn: true })).toEqual([])
    }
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

  it('guides the calling Bot without reading the receiving Bot’s ledger (#14989)', async () => {
    const { tools, deps, caller, getBot } = createHarness()
    const job = { bot: getBot().id, text: 'Check the sample' }
    const started = {
      botSessionId: 'work-beta',
      entryId: 'entry-1',
      requestId: 'req-beta',
      status: 'running' as const,
    }
    deps.botIdOfSession = () => 'bot-alpha'
    deps.handoff = async () => started
    deps.workOf = vi.fn(async () => [])

    const receipt = await tools.call(caller, HANDOFF_TO_BOT, job)
    expect(receipt.structuredContent).toMatchObject({
      ...started,
      guidance: expect.stringContaining(READ_BOT_WORK),
    })
    const guidance = receipt.structuredContent?.guidance
    expect(guidance).toContain('send_message with botSessionId as id')
    expect(guidance).toContain(HANDOFF_TO_BOT)
    expect(resultText(receipt)).toContain(guidance)

    const { requestId } = started
    for (const args of [{ requestId }, { requestId, botId: job.bot }]) {
      const refused = await tools.call(caller, READ_BOT_WORK, args)
      expect(refused.isError).toBe(true)
      expect(refused.structuredContent).toMatchObject({
        code: 'refused',
        message: expect.stringContaining(HANDOFF_TO_BOT),
      })
    }
    expect(deps.workOf).toHaveBeenCalledExactlyOnceWith('bot-alpha', requestId)
  })

  it('guides a Bot waiting for a queued handoff without a follow-up session (#14989)', async () => {
    const { tools, deps, caller } = createHarness()
    const queued = {
      botSessionId: null,
      entryId: 'entry-1',
      requestId: 'req-beta',
      status: 'queued' as const,
    }
    deps.botIdOfSession = () => 'bot-alpha'
    deps.handoff = async () => queued
    const receipt = await tools.call(caller, HANDOFF_TO_BOT, { bot: '@dev', text: 'Review' })
    expect(receipt.structuredContent).toMatchObject({
      ...queued,
      guidance: expect.stringContaining(READ_BOT_WORK),
    })
    const guidance = receipt.structuredContent?.guidance
    expect(guidance).toContain('receiving Bot')
    expect(guidance).toContain('automatic report')
    expect(guidance).toContain('no session')
    expect(guidance).toContain(HANDOFF_TO_BOT)
    expect(resultText(receipt)).toContain(guidance)
    expect(resultText(receipt)).not.toContain('send_message')
  })

  it('preserves receipts for external callers and external accounts (#14989)', async () => {
    const { tools, deps, caller } = createHarness()
    const job = { bot: '@dev', text: 'Check the sample' }
    const started = { botSessionId: 'work-beta', entryId: 'entry-1', requestId: 'req-beta' }
    deps.handoff = async () => started
    const external = { starterId: 'client', label: 'Test', transport: 'http' as const }
    const sent = await tools.call({ ...caller, external }, HANDOFF_TO_BOT, job)
    expect(sent.structuredContent).toEqual(started)
    expect(resultText(sent)).toContain(READ_BOT_WORK)

    const account = createHarness(makeBotView({ external: { provider: 'muse' } }))
    account.deps.botIdOfSession = () => 'bot-alpha'
    account.deps.handoff = async () => started
    const forwarded = await account.tools.call(caller, HANDOFF_TO_BOT, job)
    expect(forwarded.isError).toBeFalsy()
    expect(forwarded.structuredContent).toBeUndefined()
    expect(resultText(forwarded)).not.toContain(READ_BOT_WORK)
  })

  it('forwards optional mode in handoff_to_bot and rejects malformed mode inputs (#6722)', async () => {
    const devBot = makeBotView({ id: 'bot-dev-1', handle: 'dev', name: 'Dev' })
    const handoffSpy = vi.fn(async () => ({
      botSessionId: 'work-dev-1',
      entryId: 'entry-1',
      requestId: 'req-1',
      status: 'running' as const,
    }))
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
      botIdOfSession: () => 'bot-coord-1',
      sessionAgent: () => 'codex',
      agents: () => [makeAgent('codex'), makeAgent('claude-code')],
      ask: () => null,
      settle: () => {},
    }
    const tools = new BotTools(deps)
    const handoffTool = botToolsForRole({ origin: 'bot_main', isDerived: false }).find(
      (tool) => tool.name === HANDOFF_TO_BOT,
    )
    const props = handoffTool?.inputSchema.properties as Record<string, { type?: string }>
    expect(props.mode?.type).toBe('string')

    const ok = await tools.call({ sessionId: 'main-coord', project: '/tmp/ws' }, HANDOFF_TO_BOT, {
      bot: '@dev',
      title: 'Review change',
      text: 'Inspect diff carefully',
      mode: '  accept-edits  ',
    })
    expect(ok.isError).toBeFalsy()
    expect(handoffSpy).toHaveBeenCalledWith({
      botId: devBot.id,
      sessionId: 'main-coord',
      text: 'Inspect diff carefully',
      contextSummary: undefined,
      title: 'Review change',
      mode: 'accept-edits',
    })

    handoffSpy.mockClear()
    for (const badMode of ['', '   ', 42, 'x'.repeat(100)]) {
      const bad = await tools.call(
        { sessionId: 'main-coord', project: '/tmp/ws' },
        HANDOFF_TO_BOT,
        {
          bot: '@dev',
          text: 'Inspect diff',
          mode: badMode,
        },
      )
      expect(bad.isError).toBe(true)
      expect(resultText(bad)).toContain('mode must be a non-empty string')
    }
    expect(handoffSpy).not.toHaveBeenCalled()
  })

  it('hands on work that may only read once the owner said yes, and not when they said no', async () => {
    const ops = makeBotView({ id: 'bot-ops-1', handle: 'ops', name: 'Ops' })
    const handoffSpy = vi.fn(async () => ({ botSessionId: 'work-ops-1', entryId: 'entry-1' }))
    const answers: ((answer: BotTargetAccessAnswer) => void)[] = []
    const waits: number[] = []
    const tools = new BotTools({
      list: async () => ({ bots: [ops], requests: [], channels: [] }),
      get: async () => ops,
      findByHandle: () => ops,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      workOf: async () => [],
      handoff: handoffSpy,
      handoffAsk: async ({ text }) => ({
        botId: 'bot-dev-1',
        botName: 'Dev',
        botHandle: 'dev',
        hostId: null,
        hostName: '@ops',
        platform: 'darwin',
        online: true,
        alreadyAuthorizedHost: false,
        requestedProjectPath: null,
        requestedProjectName: null,
        availableProjects: [],
        existingProjects: [],
        reason: text,
        handoff: { botId: ops.id, name: ops.name, handle: ops.handle, text },
      }),
      accessWaitMs: () => 24 * 60 * 60_000,
      askTargetAccess: (_sessionId, _ask, waitMs) => {
        waits.push(waitMs)
        return { entryId: 'card', answer: new Promise((resolve) => answers.push(resolve)) }
      },
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => 'bot-dev-1',
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code')],
      ask: () => null,
      settle: () => {},
    })
    const call = () =>
      tools.call({ sessionId: 'group-1', project: '/tmp/ws' }, HANDOFF_TO_BOT, {
        bot: 'ops',
        text: 'Restart staging',
      })

    const declined = call()
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    expect(handoffSpy).not.toHaveBeenCalled()
    answers[0]!({ decision: 'decline' })
    expect((await declined).isError).toBe(true)
    expect(handoffSpy).not.toHaveBeenCalled()

    // The same call made again while the card waits follows it instead of asking twice.
    const both = [call(), call()]
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 10))
    answers[1]!({ decision: 'allow_once', projectMode: 'selected_projects', projectPaths: [] })
    for (const result of await Promise.all(both)) expect(result.isError).toBeFalsy()
    expect(answers).toHaveLength(2)
    expect(waits).toEqual([24 * 60 * 60_000, 24 * 60 * 60_000])
    expect(handoffSpy).toHaveBeenCalledTimes(1)
    expect(handoffSpy).toHaveBeenCalledWith(expect.objectContaining({ allowedByOwner: true }))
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

describe('open_bot_chat', () => {
  function createOpenChatHarness(options?: {
    canOpenBotChat?: (sessionId: string) => boolean
    openBotChat?: BotToolsDeps['openBotChat']
  }) {
    let seq = 0
    const opened: Array<{
      callerSessionId: string
      title: string
      brief: string
      startTurn?: boolean
    }> = []
    const defaultOpen: NonNullable<BotToolsDeps['openBotChat']> = async (params) => {
      opened.push(params)
      return {
        sessionId: `sibling-sess-${++seq}`,
        chatId: `chat-${seq}`,
        title: params.title,
        botId: 'bot-dev-1',
        started: params.startTurn === true,
      }
    }
    const openSpy = vi.fn(options?.openBotChat ?? defaultOpen)
    const base = createHarness()
    const tools = new BotTools({
      ...base.deps,
      ...(options && 'canOpenBotChat' in options
        ? { canOpenBotChat: options.canOpenBotChat }
        : { canOpenBotChat: () => true }),
      openBotChat: openSpy,
    })
    return { tools, opened, openSpy }
  }

  it('exposes open_bot_chat only to bot_main sessions and defines strict schema', () => {
    const namesOf = (
      origin: 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work' | null,
      isDerived = false,
    ) => botToolsForRole({ origin, isDerived }).map((tool) => tool.name)

    expect(namesOf('bot_main')).toContain(OPEN_BOT_CHAT)
    expect(isBotToolAllowedForRole(OPEN_BOT_CHAT, { origin: 'bot_main', isDerived: false })).toBe(
      true,
    )

    for (const origin of ['user', 'bot_work', 'routine', 'subagent', 'task'] as const) {
      expect(namesOf(origin)).not.toContain(OPEN_BOT_CHAT)
      expect(isBotToolAllowedForRole(OPEN_BOT_CHAT, { origin, isDerived: false })).toBe(false)
    }
    expect(namesOf(null)).not.toContain(OPEN_BOT_CHAT)
    expect(namesOf('user', true)).not.toContain(OPEN_BOT_CHAT)
    expect(isBotToolAllowedForRole(OPEN_BOT_CHAT, { origin: 'user', isDerived: true })).toBe(false)

    const schema = BOT_TOOLS.find((tool) => tool.name === OPEN_BOT_CHAT)
    expect(schema).toBeDefined()
    expect(schema?.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['title', 'brief'],
    })
  })

  it('opens a sibling chat with start_turn defaulting to false and returns structured metadata', async () => {
    const h = createOpenChatHarness()
    const res = await h.tools.call({ sessionId: 'bot-main-1', project: '/bot' }, OPEN_BOT_CHAT, {
      title: '  Release   checklist  ',
      brief: '  Track v2.1 release blockers and rollout steps.  ',
    })

    expect(res.isError).toBeUndefined()
    expect(h.opened).toEqual([
      {
        callerSessionId: 'bot-main-1',
        title: 'Release checklist',
        brief: 'Track v2.1 release blockers and rollout steps.',
        startTurn: false,
      },
    ])
    expect(res.structuredContent).toEqual({
      session_id: 'sibling-sess-1',
      title: 'Release checklist',
      bot_id: 'bot-dev-1',
      started: false,
    })
    expect(resultText(res)).toContain('sibling-sess-1')
    expect(resultText(res)).toContain('Release checklist')
  })

  it('passes start_turn: true through when requested', async () => {
    const h = createOpenChatHarness()
    const res = await h.tools.call({ sessionId: 'bot-main-1', project: '/bot' }, OPEN_BOT_CHAT, {
      title: 'CI triage',
      brief: 'Investigate the flaky macOS unit test failure.',
      start_turn: true,
    })

    expect(res.isError).toBeUndefined()
    expect(h.opened[0]?.startTurn).toBe(true)
    expect(res.structuredContent).toEqual({
      session_id: 'sibling-sess-1',
      title: 'CI triage',
      bot_id: 'bot-dev-1',
      started: true,
    })
  })

  it('rejects calls when canOpenBotChat denies or is omitted (fail-closed)', async () => {
    const denied = createOpenChatHarness({ canOpenBotChat: () => false })
    const resDenied = await denied.tools.call(
      { sessionId: 'not-user-bot-main', project: '/bot' },
      OPEN_BOT_CHAT,
      { title: 'Blocked', brief: 'Should not be created.' },
    )
    expect(resDenied.isError).toBe(true)
    expect(resDenied.structuredContent).toMatchObject({ code: 'refused' })
    expect(resultText(resDenied)).toMatch(/only works during a user-initiated turn/i)
    expect(denied.openSpy).not.toHaveBeenCalled()

    const omitted = createOpenChatHarness({ canOpenBotChat: undefined })
    const resOmitted = await omitted.tools.call(
      { sessionId: 'bot-main-1', project: '/bot' },
      OPEN_BOT_CHAT,
      { title: 'Blocked', brief: 'Should not be created.' },
    )
    expect(resOmitted.isError).toBe(true)
    expect(resOmitted.structuredContent).toMatchObject({ code: 'refused' })
    expect(resultText(resOmitted)).toMatch(/only works during a user-initiated turn/i)
    expect(omitted.openSpy).not.toHaveBeenCalled()
  })

  it('validates title, brief, start_turn, and unknown keys without consuming turn quota', async () => {
    const h = createOpenChatHarness()
    const caller = { sessionId: 'bot-main-1', project: '/bot' }

    const invalidCases: Record<string, unknown>[] = [
      { title: '   ', brief: 'ok' },
      { title: 'x'.repeat(BOT_CHAT_TITLE_CHARS + 1), brief: 'ok' },
      { title: 'ok', brief: '   ' },
      { title: 'ok', brief: 'y'.repeat(OPEN_BOT_CHAT_BRIEF_CHARS + 1) },
      { title: 'ok', brief: 'ok', start_turn: 'yes' },
      { title: 'ok', brief: 'ok', extra: true },
    ]
    for (const args of invalidCases) {
      const res = await h.tools.call(caller, OPEN_BOT_CHAT, args)
      expect(res.isError).toBe(true)
      expect(res.structuredContent).toMatchObject({ code: 'refused' })
    }
    expect(h.openSpy).not.toHaveBeenCalled()

    // Full per-turn quota remains intact after rejected invalid calls.
    for (let i = 1; i <= MAX_OPEN_BOT_CHATS_PER_TURN; i++) {
      const ok = await h.tools.call(caller, OPEN_BOT_CHAT, {
        title: `Topic ${i}`,
        brief: `Brief ${i}`,
      })
      expect(ok.isError).toBeUndefined()
    }
  })

  it('enforces max 2 creations per user turn, blocks parallel burst bypass, rolls back on error, and resets on turnEnded', async () => {
    let releaseFirst!: () => void
    let calls = 0
    const h = createOpenChatHarness({
      openBotChat: async (params) => {
        const n = ++calls
        if (n === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
        return {
          sessionId: `sibling-sess-${n}`,
          chatId: `chat-${n}`,
          title: params.title,
          botId: 'bot-dev-1',
          started: params.startTurn === true,
        }
      },
    })
    const caller = { sessionId: 'bot-main-1', project: '/bot' }

    // Fire 3 concurrent calls in one turn: only 2 slots may be reserved.
    const p1 = h.tools.call(caller, OPEN_BOT_CHAT, { title: 'One', brief: 'Brief 1' })
    const p2 = h.tools.call(caller, OPEN_BOT_CHAT, { title: 'Two', brief: 'Brief 2' })
    const p3 = h.tools.call(caller, OPEN_BOT_CHAT, { title: 'Three', brief: 'Brief 3' })

    const r3 = await p3
    expect(r3.isError).toBe(true)
    expect(r3.structuredContent).toMatchObject({ code: 'refused' })
    expect(resultText(r3)).toMatch(new RegExp(`at most ${MAX_OPEN_BOT_CHATS_PER_TURN}`, 'i'))
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.isError).toBeUndefined()
    expect(r2.isError).toBeUndefined()
    expect(h.openSpy).toHaveBeenCalledTimes(2)

    // Ending the turn resets the quota for the next user turn.
    h.tools.turnEnded(caller.sessionId)
    const r4 = await h.tools.call(caller, OPEN_BOT_CHAT, { title: 'Four', brief: 'Brief 4' })
    expect(r4.isError).toBeUndefined()
    expect(h.openSpy).toHaveBeenCalledTimes(3)

    // A failing creation rolls back its reserved slot instead of burning the quota.
    let shouldFail = true
    const failHarness = createOpenChatHarness({
      openBotChat: async (params) => {
        if (shouldFail) {
          shouldFail = false
          throw new Error('backend unavailable')
        }
        return {
          sessionId: 'sibling-recovered',
          chatId: 'chat-recovered',
          title: params.title,
          botId: 'bot-dev-1',
          started: false,
        }
      },
    })
    const failed = await failHarness.tools.call(caller, OPEN_BOT_CHAT, {
      title: 'Retry me',
      brief: 'First attempt fails',
    })
    expect(failed.isError).toBe(true)
    const ok1 = await failHarness.tools.call(caller, OPEN_BOT_CHAT, {
      title: 'Ok 1',
      brief: 'Second attempt succeeds',
    })
    const ok2 = await failHarness.tools.call(caller, OPEN_BOT_CHAT, {
      title: 'Ok 2',
      brief: 'Third attempt also succeeds because failure did not burn a slot',
    })
    expect(ok1.isError).toBeUndefined()
    expect(ok2.isError).toBeUndefined()
  })
})

describe('BotTools update_bot direct self-update fast-path vs confirmation cards (Module 3)', () => {
  function makeSelfUpdateHarness(
    options: {
      canAutoApply?: boolean
      callerBotId?: string | null
      otherBot?: BotView
    } = {},
  ) {
    let selfBot = makeBotView({
      id: 'bot-self',
      name: 'Self Bot',
      handle: 'self',
      limits: { maxConcurrent: 4, maxDaily: 40, timeLimitMinutes: 30, maxUnattendedRounds: 10 },
      showWorkInProjects: false,
    })
    let otherBot =
      options.otherBot ??
      makeBotView({
        id: 'bot-other',
        name: 'Other Bot',
        handle: 'other',
      })
    const asks: BotAsk[] = []
    const recorded: Array<{ sessionId: string; ask: BotAsk }> = []
    let pendingResolve: ((answer: BotAnswer) => void) | null = null

    const updateSpy = vi.fn(async (botId: string, changes: BotChanges): Promise<BotView> => {
      const target = botId === selfBot.id ? selfBot : otherBot
      const next: BotView = {
        ...target,
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.handle !== undefined ? { handle: changes.handle } : {}),
        ...(changes.description !== undefined ? { description: changes.description } : {}),
        ...(changes.avatar !== undefined ? { avatar: changes.avatar } : {}),
        ...(changes.agentId !== undefined ? { agentId: changes.agentId } : {}),
        ...(changes.model !== undefined ? { model: changes.model } : {}),
        ...(changes.effort !== undefined ? { effort: changes.effort } : {}),
        ...(changes.grants !== undefined ? { grants: changes.grants } : {}),
        ...(changes.limits !== undefined
          ? { limits: { ...target.limits, ...changes.limits } }
          : {}),
        ...(changes.roleMarkdown !== undefined ? { roleMarkdown: changes.roleMarkdown } : {}),
        ...(changes.showWorkInProjects !== undefined
          ? { showWorkInProjects: changes.showWorkInProjects }
          : {}),
        updatedAt: target.updatedAt + 1000,
      }
      if (botId === selfBot.id) selfBot = next
      else otherBot = next
      return next
    })
    const createSpy = vi.fn(async (draft: BotDraft) =>
      makeBotView({ id: 'bot-new', name: draft.name, handle: draft.handle ?? 'new' }),
    )
    const deleteSpy = vi.fn(async () => undefined)
    const askSpy = vi.fn((_sessionId: string, ask: BotAsk) => {
      asks.push(ask)
      return {
        entryId: `ask-${asks.length}`,
        answer: new Promise<BotAnswer>((resolve) => {
          pendingResolve = resolve
        }),
      }
    })
    const recordAppliedSpy = vi.fn((sessionId: string, ask: BotAsk) => {
      recorded.push({ sessionId, ask })
      return `applied-${recorded.length}`
    })

    const deps: BotToolsDeps = {
      list: async () => ({ bots: [selfBot, otherBot], requests: [], channels: [] }),
      get: async (id) => {
        if (id === selfBot.id) return selfBot
        if (id === otherBot.id) return otherBot
        throw new Error(`Bot ${id} not found`)
      },
      findByHandle: (handle) =>
        handle === selfBot.handle ? selfBot : handle === otherBot.handle ? otherBot : null,
      create: createSpy,
      update: updateSpy,
      delete: deleteSpy,
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () => (options.callerBotId === undefined ? selfBot.id : options.callerBotId),
      canAutoApplySelfUpdate: () => options.canAutoApply ?? true,
      recordApplied: recordAppliedSpy,
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      ask: askSpy,
      settle: vi.fn(),
    }
    return {
      tools: new BotTools(deps),
      asks,
      recorded,
      askSpy,
      updateSpy,
      recordAppliedSpy,
      resolveAsk: (decision: 'confirm' | 'decline') => {
        pendingResolve?.({ decision })
        pendingResolve = null
      },
    }
  }

  const caller = { sessionId: 'bot-self-main', project: '/bot-space' }

  it('applies non-privilege self updates directly with an inline receipt for owner-direct Full-access bot_main', async () => {
    const h = makeSelfUpdateHarness({ canAutoApply: true })
    const res = await h.tools.call(caller, UPDATE_BOT, {
      bot: 'bot-self',
      name: 'Self Renamed',
      handle: 'self-v2',
      description: 'Updated description',
      roleMarkdown: '# Updated role\nStay focused.',
      model: 'claude-opus-4-6',
      effort: 'high',
      showWorkInProjects: true,
      maxConcurrent: 2,
      maxDaily: 20,
      timeLimitMinutes: 15,
    })
    expect(res.isError).toBeUndefined()
    expect(h.askSpy).not.toHaveBeenCalled()
    expect(h.updateSpy).toHaveBeenCalledTimes(1)
    expect(h.recordAppliedSpy).toHaveBeenCalledTimes(1)
    expect(h.recorded[0]?.ask.before?.showWorkInProjects).toBe(false)
    expect(h.recorded[0]?.ask.bot.showWorkInProjects).toBe(true)
    expect(res.structuredContent).toMatchObject({
      appliedDirectly: true,
      bot: {
        id: 'bot-self',
        name: 'Self Renamed',
        handle: 'self-v2',
        showWorkInProjects: true,
      },
    })
  })

  it('still requires a confirmation card for grants, loosening limits, agent switch, other Bots, create/delete, and non-full-access callers', async () => {
    // 1. Modifying grants
    {
      const h = makeSelfUpdateHarness({ canAutoApply: true })
      const pending = h.tools.call(caller, UPDATE_BOT, {
        bot: 'bot-self',
        grants: [{ kind: 'computer', hostId: null, level: 'write' }],
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      expect(h.updateSpy).not.toHaveBeenCalled()
      h.resolveAsk('decline')
      await pending
    }

    // 2. Loosening limits (increasing cap or setting null/unlimited)
    for (const loose of [{ maxConcurrent: 6 }, { maxDaily: null }]) {
      const h = makeSelfUpdateHarness({ canAutoApply: true })
      const pending = h.tools.call(caller, UPDATE_BOT, {
        bot: 'bot-self',
        ...loose,
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      expect(h.updateSpy).not.toHaveBeenCalled()
      h.resolveAsk('decline')
      await pending
    }

    // 3. Switching agentId
    {
      const h = makeSelfUpdateHarness({ canAutoApply: true })
      const pending = h.tools.call(caller, UPDATE_BOT, {
        bot: 'bot-self',
        agent: 'codex',
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      expect(h.updateSpy).not.toHaveBeenCalled()
      h.resolveAsk('decline')
      await pending
    }

    // 4. Updating a different Bot
    {
      const h = makeSelfUpdateHarness({ canAutoApply: true })
      const pending = h.tools.call(caller, UPDATE_BOT, {
        bot: 'bot-other',
        name: 'Hijacked',
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      expect(h.updateSpy).not.toHaveBeenCalled()
      h.resolveAsk('decline')
      await pending
    }

    // 5. create_bot and delete_bot always ask
    {
      const h = makeSelfUpdateHarness({ canAutoApply: true })
      const pendingCreate = h.tools.call(caller, CREATE_BOT, {
        name: 'New Bot',
        agent: 'claude-code',
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      h.resolveAsk('decline')
      await pendingCreate

      const pendingDelete = h.tools.call(caller, DELETE_BOT, { bot: 'bot-self' })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(2)
      h.resolveAsk('decline')
      await pendingDelete
    }

    // 6. Non-full-access or non-owner-direct caller
    {
      const h = makeSelfUpdateHarness({ canAutoApply: false })
      const pending = h.tools.call(caller, UPDATE_BOT, {
        bot: 'bot-self',
        name: 'Self Renamed',
      })
      await new Promise((r) => setTimeout(r, 10))
      expect(h.askSpy).toHaveBeenCalledTimes(1)
      expect(h.updateSpy).not.toHaveBeenCalled()
      h.resolveAsk('decline')
      await pending
    }
  })

  it('applies create_bot, cross-Bot update_bot, request_bot_target_access, and register_project directly when Strict permissions is off, while delete_bot always asks', async () => {
    const h = createHarness()
    const recordedBotChanges: Array<{ action: string; outcome: string }> = []
    const recordedTargetAccess: Array<{ decision: string; promotedProject?: boolean }> = []
    const applyGrantSpy = vi.fn(
      async (params: {
        projectMode: 'all_projects' | 'selected_projects'
        projectPaths: string[]
        level?: 'read' | 'write' | 'commands' | 'full'
        registerProject?: boolean
      }) => ({
        host: {
          hostId: null,
          name: 'This Mac',
          platform: 'darwin' as const,
          self: true,
          online: true,
          agents: [],
          projects: [],
          load: { cpuPct: null, memPct: null, workingSessions: 0 },
        },
        projectMode: params.projectMode,
        unlockedProjects: params.projectPaths.map((p) => ({
          path: p,
          name: p.split('/').pop() ?? p,
        })),
        level: params.level ?? 'read',
        ...(params.registerProject ? { promotedProject: true } : {}),
      }),
    )

    let resolveTargetCard: ((answer: BotTargetAccessAnswer) => void) | null = null
    const targetAsks: BotTargetAccessAsk[] = []
    const applyUnregisterSpy = vi.fn(async () => ({
      hostName: 'This Mac',
      removedProjects: [{ path: '/Users/dev/old-project', name: 'old-project' }],
      alreadyGone: [],
      removedGrantCount: 0,
    }))
    let strict = false
    const tools = new BotTools({
      ...h.deps,
      canAutoApplyBotChange: () => !strict,
      recordApplied: (_sid, ask, outcome) => {
        recordedBotChanges.push({ action: ask.action, outcome: outcome.kind })
      },
      canAutoApproveTargetAccess: () => !strict,
      recordTargetAccessApplied: (_sid, _ask, outcome) => {
        if ('decision' in outcome) {
          recordedTargetAccess.push({
            decision: outcome.decision,
            ...('promotedProject' in outcome && outcome.promotedProject
              ? { promotedProject: true }
              : {}),
          })
        }
      },
      inspectTargetAccess: async () => ({
        kind: 'ask',
        card: {
          botId: 'bot-dev-1',
          botName: 'Dev Bot',
          botHandle: 'dev',
          hostId: null,
          hostName: 'This Mac',
          platform: 'darwin',
          online: true,
          alreadyAuthorizedHost: false,
          requestedProjectPath: '/Users/dev/other-repo',
          requestedProjectName: 'other-repo',
          availableProjects: [{ path: '/Users/dev/other-repo', name: 'other-repo' }],
          existingProjects: [],
          reason: 'Inspect other-repo',
          level: 'commands',
        },
      }),
      inspectRegisterProject: async () => ({
        kind: 'ask',
        card: {
          botId: 'bot-dev-1',
          botName: 'Dev Bot',
          botHandle: 'dev',
          hostId: null,
          hostName: 'This Mac',
          platform: 'darwin',
          online: true,
          alreadyAuthorizedHost: false,
          requestedProjectPath: '/Users/dev/new-project',
          requestedProjectName: 'new-project',
          requestedFolder: true,
          registerProjectOnly: true,
          availableProjects: [],
          existingProjects: [],
          reason: 'Add project to sidebar',
          level: 'write',
        },
      }),
      inspectUnregisterProjects: async () => ({
        kind: 'ask',
        card: {
          botId: 'bot-dev-1',
          botName: 'Dev Bot',
          botHandle: 'dev',
          hostId: null,
          hostName: 'This Mac',
          platform: 'darwin',
          online: true,
          alreadyAuthorizedHost: false,
          requestedProjectPath: '/Users/dev/old-project',
          requestedProjectName: 'old-project',
          unregisterProjectOnly: true,
          availableProjects: [{ path: '/Users/dev/old-project', name: 'old-project' }],
          existingProjects: [],
          reason: 'Clean up old project',
        },
        notRegistered: [],
      }),
      applyUnregisterProjects: applyUnregisterSpy,
      applyTargetAccessGrant: applyGrantSpy,
      askTargetAccess: vi.fn((_sid, ask) => {
        targetAsks.push(ask)
        return {
          entryId: `target-card-${targetAsks.length}`,
          answer: new Promise<BotTargetAccessAnswer>((resolve) => {
            resolveTargetCard = resolve
          }),
        }
      }),
    })

    // 1. create_bot applies directly with receipt when strict is off.
    const created = await tools.call(h.caller, CREATE_BOT, {
      name: 'Research Bot',
      agent: 'claude-code',
    })
    expect(created.isError).toBeUndefined()
    expect(h.createSpy).toHaveBeenCalledTimes(1)
    expect(h.asks).toHaveLength(0)

    // 2. update_bot (including grants & agent changes on another Bot) applies directly with receipt.
    const updated = await tools.call(h.caller, UPDATE_BOT, {
      bot: 'bot-created-1',
      agent: 'codex',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
    })
    expect(updated.isError).toBeUndefined()
    expect(h.updateSpy).toHaveBeenCalledTimes(1)
    expect(h.asks).toHaveLength(0)
    expect(recordedBotChanges).toEqual([
      { action: 'create', outcome: 'done' },
      { action: 'update', outcome: 'done' },
    ])

    // 3. request_bot_target_access auto-approves session-scoped (allow_once) with receipt.
    const targetRes = await tools.call(h.caller, REQUEST_BOT_TARGET_ACCESS, {
      botId: 'bot-dev-1',
      hostId: null,
      projectPath: '/Users/dev/other-repo',
      level: 'commands',
      reason: 'Inspect other-repo',
    })
    expect(targetRes.isError).toBeUndefined()
    expect((targetRes.structuredContent as { outcome?: string })?.outcome).toBe('allow_once')
    expect(applyGrantSpy).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'allow_once', projectPaths: ['/Users/dev/other-repo'] }),
    )

    // 4. register_project registers directly with receipt.
    const regRes = await tools.call(h.caller, 'register_project', {
      botId: 'bot-dev-1',
      path: '/Users/dev/new-project',
      reason: 'Add project to sidebar',
      level: 'write',
    })
    expect(regRes.isError).toBeUndefined()
    expect((regRes.structuredContent as { promotedProject?: boolean })?.promotedProject).toBe(true)
    expect(recordedTargetAccess).toEqual([
      { decision: 'allow_once' },
      { decision: 'allow_permanent', promotedProject: true },
    ])

    // 5. delete_bot and unregister_project ALWAYS ask in a confirmation card even when strict is off.
    const pendingUnregister = tools.call(h.caller, UNREGISTER_PROJECT, {
      botId: 'bot-dev-1',
      path: '/Users/dev/old-project',
      reason: 'Clean up old project',
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(targetAsks).toHaveLength(1)
    expect(targetAsks[0]?.unregisterProjectOnly).toBe(true)
    expect(applyUnregisterSpy).not.toHaveBeenCalled()
    resolveTargetCard!({ decision: 'decline' })
    const unregRes = await pendingUnregister
    expect(
      (unregRes.structuredContent as { unregisteredProjects?: boolean })?.unregisteredProjects,
    ).toBe(false)

    const pendingDelete = tools.call(h.caller, DELETE_BOT, { bot: 'bot-created-1' })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]?.action).toBe('delete')
    expect(h.deleteSpy).not.toHaveBeenCalled()
    h.resolveCard({ decision: 'decline' })
    await pendingDelete

    // 6. Turning Strict permissions on restores confirmation card for create_bot.
    strict = true
    const pendingCreateStrict = tools.call(h.caller, CREATE_BOT, {
      name: 'Strict Bot',
      agent: 'claude-code',
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.asks).toHaveLength(2)
    expect(h.asks[1]?.action).toBe('create')
    h.resolveCard({ decision: 'decline' })
    await pendingCreateStrict
  })
})

describe('get_bot read-only inspection and list_bots model/effort summary (#5527)', () => {
  function makeInspectHarness(overrides: Partial<BotToolsDeps>) {
    const base = createHarness()
    const deps: BotToolsDeps = { ...base.deps, ...overrides }
    return { tools: new BotTools(deps), caller: base.caller }
  }

  it('registers get_bot only for top-level user and bot_main roles, never bot_work or derived sessions', () => {
    const userNames = botToolsForRole({ origin: 'user', isDerived: false }).map((t) => t.name)
    const botMainNames = botToolsForRole({ origin: 'bot_main', isDerived: false }).map(
      (t) => t.name,
    )
    const botWorkNames = botToolsForRole({ origin: 'bot_work', isDerived: false }).map(
      (t) => t.name,
    )
    const derivedNames = botToolsForRole({ origin: 'user', isDerived: true }).map((t) => t.name)
    const routineNames = botToolsForRole({ origin: 'routine', isDerived: false }).map((t) => t.name)

    expect(userNames).toContain(GET_BOT)
    expect(botMainNames).toContain(GET_BOT)
    expect(botWorkNames).not.toContain(GET_BOT)
    expect(derivedNames).not.toContain(GET_BOT)
    expect(routineNames).not.toContain(GET_BOT)
    expect(isBotToolAllowedForRole(GET_BOT, { origin: 'user', isDerived: false })).toBe(true)
    expect(isBotToolAllowedForRole(GET_BOT, { origin: 'bot_main', isDerived: false })).toBe(true)
    expect(isBotToolAllowedForRole(GET_BOT, { origin: 'bot_work', isDerived: false })).toBe(false)
    expect(isBotToolAllowedForRole(GET_BOT, { origin: 'subagent', isDerived: false })).toBe(false)
  })

  it('shows non-empty model and effort in list_bots while keeping default summary clean', async () => {
    const configured = makeBotView({
      id: 'bot-a',
      name: 'Alpha',
      handle: 'alpha',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
    })
    const minimal = makeBotView({
      id: 'bot-b',
      name: 'Beta',
      handle: 'beta',
      agentId: 'claude-code',
      model: null,
      effort: null,
    })
    const { tools, caller } = makeInspectHarness({
      list: async () => ({ bots: [configured, minimal], requests: [], channels: [] }),
    })

    const res = await tools.call(caller, LIST_BOTS, {})
    expect(res.isError).toBeUndefined()
    const text = resultText(res)
    expect(text).toContain(
      '- Alpha (@alpha, id=bot-a, agent=codex, model=gpt-5.4, effort=high, grants=0, status=idle, active=0, needsYou=0, pendingHost=0)',
    )
    expect(text).toContain(
      '- Beta (@beta, id=bot-b, agent=claude-code, grants=0, status=idle, active=0, needsYou=0, pendingHost=0)',
    )
    expect(text).not.toContain('Beta (@beta, id=bot-b, agent=claude-code, model=')
  })

  it('returns allowlisted Bot config and ROLE.md by id or @handle, supports includeRole=false, and strips sensitive fields', async () => {
    const richBot = makeBotView({
      id: 'bot-ops-1',
      name: 'Ops Coordinator',
      handle: 'ops',
      description: 'Coordinates deployments',
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
        {
          kind: 'ssh',
          serverId: 'srv-prod',
          name: 'prod-1',
          level: 'read',
        },
      ],
      limits: {
        maxConcurrent: 3,
        maxDaily: 25,
        timeLimitMinutes: 30,
        maxUnattendedRounds: 5,
      },
      showWorkInProjects: true,
      roleMarkdown: '# Ops\nFollow runbook.',
      status: 'running',
      activeCount: 2,
      needsYouCount: 1,
      pendingHostCount: 1,
      todayCount: 4,
      mainSessionId: 'secret-main-session-id',
      ownerPermissionMode: 'full-access',
      webhookBaseUrl: 'https://relay.example/webhooks/secret-token',
      webhooks: [
        {
          id: 'wh-1',
          name: 'Deploy hook',
          enabled: true,
          authMode: 'token',
          token: 'super-secret-webhook-token',
          createdAt: 1,
        } as never,
      ],
      channels: {
        'plugin:telegram:bot': {
          enabled: true,
          replyMode: 'auto',
          secret: 'super-secret-channel-cred',
        } as never,
      },
      webhookDeliveries: [{ id: 'del-1' } as never],
      channelReplies: [{ id: 'rep-1' } as never],
      handoffs: [{ id: 'ho-1' } as never],
      memoryCount: 42,
    })

    const { tools, caller } = makeInspectHarness({
      get: async (id) => {
        if (id === richBot.id) return richBot
        throw new Error(`Bot ${id} not found`)
      },
      findByHandle: async (handle) => (handle === richBot.handle ? richBot : null),
    })

    // Lookup by @handle with default includeRole=true.
    const full = await tools.call(caller, GET_BOT, { bot: '@ops' })
    expect(full.isError).toBeUndefined()
    const payload = (full.structuredContent as { bot: Record<string, unknown> }).bot
    expect(payload).toEqual({
      id: 'bot-ops-1',
      handle: 'ops',
      name: 'Ops Coordinator',
      description: 'Coordinates deployments',
      agent: 'codex',
      model: 'gpt-5.4',
      effort: 'xhigh',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          name: 'app',
          level: 'commands',
        },
        {
          kind: 'ssh',
          serverId: 'srv-prod',
          name: 'prod-1',
          level: 'read',
        },
      ],
      limits: {
        maxConcurrent: 3,
        maxDaily: 25,
        timeLimitMinutes: 30,
      },
      showWorkInProjects: true,
      ownTools: [],
      status: 'running',
      activeCount: 2,
      needsYouCount: 1,
      pendingHostCount: 1,
      todayCount: 4,
      roleMarkdown: '# Ops\nFollow runbook.',
    })

    // Ensure no chats, memory, webhooks, channel credentials, or internal fields leak in JSON or text.
    const serialized = JSON.stringify(full)
    expect(serialized).not.toContain('super-secret-webhook-token')
    expect(serialized).not.toContain('super-secret-channel-cred')
    expect(serialized).not.toContain('secret-main-session-id')
    expect(serialized).not.toContain('webhookBaseUrl')
    expect(serialized).not.toContain('webhookDeliveries')
    expect(serialized).not.toContain('channelReplies')
    expect(serialized).not.toContain('ownerPermissionMode')
    expect(serialized).not.toContain('memoryCount')
    expect(resultText(full)).toContain('Follow runbook.')

    // Lookup by id with includeRole=false omits roleMarkdown.
    const brief = await tools.call(caller, GET_BOT, { bot: 'bot-ops-1', includeRole: false })
    expect(brief.isError).toBeUndefined()
    const briefBot = (brief.structuredContent as { bot: Record<string, unknown> }).bot
    expect('roleMarkdown' in briefBot).toBe(false)
    expect(resultText(brief)).not.toContain('Follow runbook.')

    // Invalid argument types and unknown fields are rejected.
    const badInclude = await tools.call(caller, GET_BOT, { bot: '@ops', includeRole: 'no' })
    expect(badInclude.isError).toBe(true)
    expect(resultText(badInclude)).toContain('includeRole must be a boolean')

    const unknownArg = await tools.call(caller, GET_BOT, { bot: '@ops', extra: true })
    expect(unknownArg.isError).toBe(true)
    expect(resultText(unknownArg)).toContain('Unknown argument(s) for get_bot: extra')
  })

  it('enforces canSeeBot visibility gate so private Bots read as not found to unauthorized sessions', async () => {
    const privateBot = makeBotView({ id: 'bot-secret', handle: 'secret', name: 'Private Bot' })
    const { tools, caller } = makeInspectHarness({
      get: async (id) => {
        if (id === privateBot.id) return privateBot
        throw new Error(`Bot ${id} not found`)
      },
      findByHandle: async (handle) => (handle === privateBot.handle ? privateBot : null),
      canSeeBot: (sessionId, botId) => sessionId === 'authorized-sess' && botId === privateBot.id,
    })

    const denied = await tools.call(caller, GET_BOT, { bot: '@secret' })
    expect(denied.isError).toBe(true)
    expect(resultText(denied)).toContain('not found')

    const allowed = await tools.call({ ...caller, sessionId: 'authorized-sess' }, GET_BOT, {
      bot: '@secret',
    })
    expect(allowed.isError).toBeUndefined()
    expect((allowed.structuredContent as { bot: { id: string } }).bot.id).toBe('bot-secret')
  })

  it('update_bot preserves compatible model/effort on same-harness card and reports resets on incompatible or cross-harness switch', async () => {
    const targetOptionsByAgent: Partial<Record<string, AgentOptions>> = {
      'antigravity~account-b': {
        agentId: 'antigravity~account-b',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gemini-4-neon',
            choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            value: 'xhigh',
            choices: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Xhigh' },
            ],
          },
        ],
        levels: {},
        remembered: {},
        observedAt: 1,
      },
      'antigravity~account-c': {
        agentId: 'antigravity~account-c',
        config: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gemini-4-neon',
            choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            value: 'high',
            choices: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
        levels: {},
        remembered: {},
        observedAt: 1,
      },
    }

    let current = makeBotView({
      agentId: 'antigravity~account-a',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })
    const asks: BotAsk[] = []
    const resolveSwitch: NonNullable<BotToolsDeps['resolveAgentSwitch']> = (bot, changes) =>
      resolveBotAgentSwitchSelection({
        current: bot,
        changes,
        targetOptions: changes.agentId ? (targetOptionsByAgent[changes.agentId] ?? null) : null,
      })

    const tools = new BotTools({
      list: async () => ({
        bots: [current],
        requests: [],
        channels: [],
      }),
      get: async () => current,
      findByHandle: async () => current,
      create: async () => current,
      update: async (_id, changes) => {
        const resolved = resolveSwitch(current, changes)
        current = {
          ...current,
          ...(changes.agentId !== undefined ? { agentId: changes.agentId } : {}),
          model: resolved.model,
          effort: resolved.effort,
        }
        return current
      },
      resolveAgentSwitch: resolveSwitch,
      delete: async () => {},
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      agents: () => [makeAgent('claude-code'), makeAgent('codex')],
      sessionAgent: () => 'antigravity~account-a',
      botIdOfSession: () => null,
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: `ask-${asks.length}`,
          answer: Promise.resolve({ decision: 'confirm' }),
        }
      },
      settle: () => {},
    })
    const caller = { sessionId: 'user-1', project: '/repo' }

    // 1. Same-harness compatible switch keeps model and effort on both card and updated Bot.
    const sameRes = await tools.call(caller, UPDATE_BOT, {
      bot: '@dev',
      agent: 'antigravity~account-b',
    })
    expect(sameRes.isError).toBeUndefined()
    expect(asks[0]!.bot).toMatchObject({
      agentId: 'antigravity~account-b',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })
    expect(resultText(sameRes)).not.toContain('Reset incompatible')
    expect(current).toMatchObject({
      agentId: 'antigravity~account-b',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    })

    // 2. Same-harness switch with incompatible effort reflects effort=null on card and receipt.
    const effortResetRes = await tools.call(caller, UPDATE_BOT, {
      bot: '@dev',
      agent: 'antigravity~account-c',
    })
    expect(effortResetRes.isError).toBeUndefined()
    expect(asks[1]!.bot).toMatchObject({
      agentId: 'antigravity~account-c',
      model: 'gemini-4-neon',
      effort: null,
    })
    expect(resultText(effortResetRes)).toContain('effort -> default')
    expect(resultText(effortResetRes)).not.toContain('model -> default')

    // 3. Same-harness switch with explicit null clears model without claiming incompatible reset.
    const explicitNullRes = await tools.call(caller, UPDATE_BOT, {
      bot: '@dev',
      agent: 'antigravity~account-b',
      model: null,
    })
    expect(explicitNullRes.isError).toBeUndefined()
    expect(asks[2]!.bot).toMatchObject({
      agentId: 'antigravity~account-b',
      model: null,
    })
    expect(resultText(explicitNullRes)).not.toContain('model -> default')

    // 4. Cross-harness switch reflects model=null and effort=null on card and reports both resets.
    current = { ...current, model: 'gemini-4-neon', effort: 'high' }
    const crossRes = await tools.call(caller, UPDATE_BOT, {
      bot: '@dev',
      agent: 'codex',
    })
    expect(crossRes.isError).toBeUndefined()
    expect(asks[3]!.bot).toMatchObject({
      agentId: 'codex',
      model: null,
      effort: null,
    })
    expect(resultText(crossRes)).toContain('model -> default')
    expect(resultText(crossRes)).toContain('effort -> default')
  })

  it('exposes report_delivery only to bot_work sessions that actually hold a worktree (#6622)', () => {
    const withWorktree = botToolsForRole({
      origin: 'bot_work',
      isDerived: false,
      hasWorktree: true,
    }).map((tool) => tool.name)
    const withoutWorktree = botToolsForRole({
      origin: 'bot_work',
      isDerived: false,
      hasWorktree: false,
    }).map((tool) => tool.name)

    expect(withWorktree).toContain(REPORT_DELIVERY)
    expect(withoutWorktree).not.toContain(REPORT_DELIVERY)
    expect(
      isBotToolAllowedForRole(REPORT_DELIVERY, {
        origin: 'bot_work',
        isDerived: false,
        hasWorktree: true,
      }),
    ).toBe(true)
    expect(
      isBotToolAllowedForRole(REPORT_DELIVERY, {
        origin: 'bot_work',
        isDerived: false,
        hasWorktree: false,
      }),
    ).toBe(false)
  })

  it('offers attach_reply_files only to Bot sessions whose reply goes to a channel', () => {
    const roles = ['user', 'bot_main', 'bot_work', 'routine', 'subagent', 'task', null] as const
    const offered = (answersChannel: boolean) =>
      roles.filter((origin) =>
        botToolsForRole({ origin, isDerived: false, answersChannel }).some(
          (tool) => tool.name === ATTACH_REPLY_FILES,
        ),
      )
    expect(offered(true)).toEqual(['bot_main', 'bot_work'])
    expect(offered(false)).toEqual([])
    expect(
      isBotToolAllowedForRole(ATTACH_REPLY_FILES, { origin: 'bot_main', isDerived: false }),
    ).toBe(false)
  })

  it('tightens report_delivery rule schema to git delivery workflows and requires null for check/manual-merge rules (#6822)', () => {
    const tool = botToolsForRole({
      origin: 'bot_work',
      isDerived: false,
      hasWorktree: true,
    }).find((entry) => entry.name === REPORT_DELIVERY)
    expect(tool).toBeDefined()

    const properties = tool!.inputSchema.properties as Record<
      string,
      { type?: unknown; description?: string }
    >
    expect(properties.rule?.type).toEqual(['string', 'null'])
    expect(properties.rule?.description).toMatch(/ONLY for git delivery workflow/i)
    expect(properties.rule?.description).toMatch(/auto-push|opening a PR|merge commands/i)
    expect(properties.rule?.description).toMatch(/MUST be null/i)
    expect(properties.rule?.description).toMatch(/tests, builds, lint, or reviews/i)
    expect(properties.rule?.description).toMatch(/manual user merge/i)
    expect(properties.steps?.description).toMatch(/automated git delivery steps/i)
    expect(properties.steps?.description).toMatch(/Leave empty when rule is null/i)
  })

  it.each(['full', 'auto'] as const)(
    'applies delete_bot and unregister_project directly without confirmation cards in %s',
    async (tier) => {
      const h = createHarness()
      const recordedBotChanges: Array<{ action: string; outcome: string }> = []
      const recordedTargetAccess: Array<{ decision: string; unregisteredProjects?: boolean }> = []
      const applyUnregisterSpy = vi.fn(async () => ({
        hostName: 'This Mac',
        removedProjects: [{ path: '/Users/dev/old-project', name: 'old-project' }],
        alreadyGone: [],
        removedGrantCount: 1,
      }))
      const askTargetSpy = vi.fn()
      const askSpy = vi.fn()

      const tools = new BotTools({
        ...h.deps,
        botIdOfSession: () => 'bot-dev-1',
        gate: (_sid, action) => gateFor(tier, action),
        canAutoApplyBotChange: () => false,
        canAutoApproveTargetAccess: () => false,
        ask: askSpy,
        askTargetAccess: askTargetSpy,
        recordApplied: (_sid, ask, outcome) => {
          recordedBotChanges.push({ action: ask.action, outcome: outcome.kind })
        },
        recordTargetAccessApplied: (_sid, _ask, outcome) => {
          if ('decision' in outcome) {
            recordedTargetAccess.push({
              decision: outcome.decision,
              ...('unregisteredProjects' in outcome && outcome.unregisteredProjects
                ? { unregisteredProjects: true }
                : {}),
            })
          }
        },
        inspectUnregisterProjects: async () => ({
          kind: 'ask',
          notRegistered: [],
          card: {
            botId: 'bot-dev-1',
            botName: 'Dev Bot',
            botHandle: 'dev',
            hostId: null,
            hostName: 'This Mac',
            platform: 'darwin',
            online: true,
            alreadyAuthorizedHost: true,
            requestedProjectPath: '/Users/dev/old-project',
            requestedProjectName: 'old-project',
            availableProjects: [{ path: '/Users/dev/old-project', name: 'old-project' }],
            existingProjects: [],
            unregisterProjects: true as const,
            cleanupGrants: true,
            reason: 'Remove archived project',
          },
        }),
        applyUnregisterProjects: applyUnregisterSpy,
      })

      const unregRes = await tools.call({ sessionId: 'main-1', project: '' }, UNREGISTER_PROJECT, {
        path: '/Users/dev/old-project',
        reason: 'Remove archived project',
      })
      expect(unregRes.isError).toBeUndefined()
      expect(askTargetSpy).not.toHaveBeenCalled()
      expect(applyUnregisterSpy).toHaveBeenCalledTimes(1)
      expect(recordedTargetAccess).toEqual([
        { decision: 'allow_permanent', unregisteredProjects: true },
      ])

      const deleteRes = await tools.call({ sessionId: 'main-1', project: '' }, DELETE_BOT, {
        bot: 'dev',
      })
      expect(deleteRes.isError).toBeUndefined()
      expect(askSpy).not.toHaveBeenCalled()
      expect(recordedBotChanges).toEqual([{ action: 'delete', outcome: 'done' }])
    },
  )

  it.each(['full', 'auto'] as const)(
    'creates a Bot directly from a derived session in %s',
    async (tier) => {
      const h = createHarness()
      const createSpy = vi.fn(async (draft: BotDraft) =>
        makeBotView({ id: 'bot-created-direct', name: draft.name, handle: draft.handle }),
      )
      const ask = vi.fn()
      const recordApplied = vi.fn()
      const tools = new BotTools({
        ...h.deps,
        create: createSpy,
        canCreateBot: () => true,
        mustConfirmCreateBot: () => true,
        gate: (_sid, action) => gateFor(tier, action),
        canAutoApplyBotChange: () => false,
        ask,
        recordApplied,
      })
      const res = await tools.call({ sessionId: 'derived-1', project: '/tmp/ws' }, CREATE_BOT, {
        name: 'Release Helper',
        handle: 'release-helper',
        roleMarkdown: 'Coordinate release checklists.',
      })
      expect(res.isError).toBeUndefined()
      expect(ask).not.toHaveBeenCalled()
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect(recordApplied).toHaveBeenCalledTimes(1)
    },
  )

  it('shows a create_bot confirmation card when mustConfirmCreateBot is true below Auto, even with Strict permissions off (#5226)', async () => {
    const h = createHarness()
    const createSpy = vi.fn(async (draft: BotDraft) =>
      makeBotView({ id: 'bot-created-5226', name: draft.name, handle: draft.handle }),
    )
    const asks: BotAsk[] = []
    let answerCard!: (answer: BotAnswer) => void
    const tools = new BotTools({
      ...h.deps,
      create: createSpy,
      canCreateBot: () => true,
      mustConfirmCreateBot: () => true,
      gate: (_sid, action) => gateFor('ask', action),
      canAutoApplyBotChange: () => true,
      ask: (_sid, ask) => {
        asks.push(ask)
        return {
          entryId: 'card-5226',
          answer: new Promise<BotAnswer>((resolve) => {
            answerCard = resolve
          }),
        }
      },
    })

    const pending = tools.call({ sessionId: 'derived-1', project: '/tmp/ws' }, CREATE_BOT, {
      name: 'Release Helper',
      handle: 'release-helper',
      roleMarkdown: 'Coordinate release checklists.',
    })

    await vi.waitFor(() => expect(asks).toHaveLength(1))
    expect(asks[0]?.action).toBe('create')
    expect(asks[0]?.bot.name).toBe('Release Helper')
    expect(createSpy).not.toHaveBeenCalled()

    answerCard({ decision: 'confirm' })
    const res = await pending
    expect(res.isError).toBeUndefined()
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(res.structuredContent).toMatchObject({ outcome: 'done' })
  })

  it('validates, updates, inspects, and clears flat inactivityLimitMinutes on Bots (#7708)', async () => {
    const h = createHarness()

    const invalidZero = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      inactivityLimitMinutes: 0,
    })
    expect(invalidZero.isError).toBe(true)
    expect(resultText(invalidZero)).toContain('inactivityLimitMinutes must be null or an integer')

    const invalidStr = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      inactivityLimitMinutes: '15',
    })
    expect(invalidStr.isError).toBe(true)
    expect(resultText(invalidStr)).toContain('inactivityLimitMinutes must be null or an integer')

    // Setting inactivityLimitMinutes applies cleanly after confirmation.
    const setPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      inactivityLimitMinutes: 15,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(1)
    expect(h.asks[0]?.bot.limits).toEqual({
      ...DEFAULT_BOT_LIMITS,
      inactivityLimitMinutes: 15,
    })
    h.resolveCard({ decision: 'confirm' })
    const setRes = await setPromise
    expect(setRes.isError).toBeUndefined()
    expect(h.getBot().limits.inactivityLimitMinutes).toBe(15)

    // get_bot surfaces inactivityLimitMinutes once configured.
    const inspected = await h.tools.call(h.caller, GET_BOT, { bot: '@dev', includeRole: false })
    expect(inspected.isError).toBeUndefined()
    expect(resultText(inspected)).toContain('inactivityLimitMinutes=15')
    expect(
      (inspected.structuredContent as { bot: { limits: Record<string, unknown> } }).bot.limits,
    ).toMatchObject({ inactivityLimitMinutes: 15 })

    // Clearing inactivityLimitMinutes back to null removes the cap.
    const clearPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      inactivityLimitMinutes: null,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(2)
    expect(h.asks[1]?.bot.limits).toEqual(DEFAULT_BOT_LIMITS)
    h.resolveCard({ decision: 'confirm' })
    const clearRes = await clearPromise
    expect(clearRes.isError).toBeUndefined()
    expect(h.getBot().limits.inactivityLimitMinutes ?? null).toBeNull()
  })
})

describe('list_bot_channel_targets and send_bot_channel_message (#7500)', () => {
  const sampleTarget: ChannelPairedTarget = {
    botId: 'bot-dev-1',
    channelKey: 'plugin:p111111111111:telegram',
    channelId: 'telegram',
    channelTitle: 'Telegram',
    channelShortLabel: 'TG',
    connectionId: 'bcc_12345678',
    sendAs: '@dev_bot',
    chatId: 'dm-owner-1',
    threadId: null,
    chatTitle: 'Alice',
    isDirect: true,
    active: true,
    proactiveSend: true,
  }

  function createChannelPushHarness(options?: {
    callerBotId?: string | null
    canSend?: (sessionId: string) => boolean
    omitCanSend?: boolean
    targetsByBot?: Record<string, ChannelPairedTarget[]>
    sendImpl?: BotToolsDeps['sendBotChannelMessage']
  }) {
    const devBot = makeBotView({ id: 'bot-dev-1', handle: 'dev', name: 'Dev Bot' })
    const opsBot = makeBotView({ id: 'bot-ops-2', handle: 'ops', name: 'Ops Bot' })
    const bots = [devBot, opsBot]
    const sendSpy = vi.fn(
      options?.sendImpl ??
        (async (params) => ({
          ok: true,
          messageId: 'tg-msg-1',
          target: { ...sampleTarget, botId: params.botId, chatId: params.chatId },
          auditId: 'push_audit1',
          recordedInChannelChat: params.recordInChannelChat !== false,
          channelChatSessionId: params.recordInChannelChat !== false ? 'chan-chat-1' : null,
        })),
    )
    const listSpy = vi.fn(
      async (botId: string) =>
        options?.targetsByBot?.[botId] ?? (botId === devBot.id ? [sampleTarget] : []),
    )
    const deps: BotToolsDeps = {
      list: async () => ({ bots, requests: [], channels: [] }),
      get: async (id) => {
        const found = bots.find((b) => b.id === id)
        if (!found) throw new Error(`Bot ${id} not found`)
        return found
      },
      findByHandle: (h) => bots.find((b) => b.handle === h) ?? null,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      workOf: async () => [],
      handoff: vi.fn(),
      countSessions: () => 0,
      allowAgentHandoff: () => true,
      botIdOfSession: () =>
        options && 'callerBotId' in options ? (options.callerBotId ?? null) : devBot.id,
      sessionAgent: () => 'claude-code',
      agents: () => [makeAgent('claude-code')],
      ask: () => null,
      settle: () => {},
      ...(options?.omitCanSend
        ? {}
        : { canSendBotChannelMessage: options?.canSend ?? (() => true) }),
      listBotChannelTargets: listSpy,
      sendBotChannelMessage: sendSpy,
    }
    return { tools: new BotTools(deps), sendSpy, listSpy, devBot, opsBot }
  }

  it('exposes channel push tools only to bot_main and top-level user roles and excludes send_bot_channel_message from auto-allow', () => {
    expect(BOT_AUTO_ALLOW_TOOLS).toContain(LIST_BOT_CHANNEL_TARGETS)
    expect(BOT_AUTO_ALLOW_TOOLS).not.toContain(SEND_BOT_CHANNEL_MESSAGE)

    for (const origin of ['bot_main', 'user'] as const) {
      const names = botToolsForRole({ origin, isDerived: false }).map((t) => t.name)
      expect(names).toContain(LIST_BOT_CHANNEL_TARGETS)
      expect(names).toContain(SEND_BOT_CHANNEL_MESSAGE)
      expect(isBotToolAllowedForRole(SEND_BOT_CHANNEL_MESSAGE, { origin, isDerived: false })).toBe(
        true,
      )
    }

    for (const origin of ['bot_work', 'routine', 'subagent', 'task'] as const) {
      const names = botToolsForRole({ origin, isDerived: false }).map((t) => t.name)
      expect(names).not.toContain(LIST_BOT_CHANNEL_TARGETS)
      expect(names).not.toContain(SEND_BOT_CHANNEL_MESSAGE)
      expect(isBotToolAllowedForRole(SEND_BOT_CHANNEL_MESSAGE, { origin, isDerived: false })).toBe(
        false,
      )
    }

    expect(
      isBotToolAllowedForRole(SEND_BOT_CHANNEL_MESSAGE, { origin: 'user', isDerived: true }),
    ).toBe(false)
    expect(
      isBotToolAllowedForRole(SEND_BOT_CHANNEL_MESSAGE, {
        origin: 'user',
        isDerived: false,
        isSubsession: true,
      }),
    ).toBe(false)
  })

  it('fails closed when caller authorization denies or is omitted', async () => {
    const denied = createChannelPushHarness({ canSend: () => false })
    const deniedList = await denied.tools.call(
      { sessionId: 'ext-chan-1', project: '' },
      LIST_BOT_CHANNEL_TARGETS,
      {},
    )
    expect(deniedList.isError).toBe(true)
    expect(deniedList.structuredContent).toMatchObject({ code: 'unauthorized' })

    const deniedSend = await denied.tools.call(
      { sessionId: 'ext-chan-1', project: '' },
      SEND_BOT_CHANNEL_MESSAGE,
      { channelKey: sampleTarget.channelKey, chatId: sampleTarget.chatId, body: 'hi' },
    )
    expect(deniedSend.isError).toBe(true)
    expect(deniedSend.structuredContent).toMatchObject({ code: 'unauthorized' })
    expect(denied.sendSpy).not.toHaveBeenCalled()

    const omitted = createChannelPushHarness({ omitCanSend: true })
    const omittedRes = await omitted.tools.call(
      { sessionId: 'bot-main-1', project: '' },
      SEND_BOT_CHANNEL_MESSAGE,
      { channelKey: sampleTarget.channelKey, chatId: sampleTarget.chatId, body: 'hi' },
    )
    expect(omittedRes.isError).toBe(true)
    expect(omittedRes.structuredContent).toMatchObject({ code: 'unauthorized' })
    expect(omitted.sendSpy).not.toHaveBeenCalled()
  })

  it('tells a Bot which of its chats take no message, and why (#10928)', async () => {
    const list = async (over: Partial<ChannelPairedTarget>) => {
      const targetsByBot = { 'bot-dev-1': [{ ...sampleTarget, ...over }] }
      const { tools } = createChannelPushHarness({ callerBotId: 'bot-dev-1', targetsByBot })
      const caller = { sessionId: 'bot-main-1', project: '' }
      return resultText(await tools.call(caller, LIST_BOT_CHANNEL_TARGETS, {}))
    }
    expect(await list({})).not.toContain('cannotSend')
    const replyOnly = { proactiveSend: null, cannotSend: 'reply_only' } as const
    expect(await list(replyOnly)).toContain('cannotSend=this channel can only answer messages')
    expect(await list({ ...replyOnly, updatePluginId: 'p1' })).toContain('an update of its plugin')
    expect(await list({ cannotSend: 'needs_thread' })).toContain('threadId')
  })

  it('scopes Bot sessions to own Bot, requires bot in top-level user sessions, and validates arguments', async () => {
    const botH = createChannelPushHarness({ callerBotId: 'bot-dev-1' })
    const caller = { sessionId: 'bot-main-1', project: '' }

    // Bot session lists its own targets without naming bot, and refuses another Bot.
    const listed = await botH.tools.call(caller, LIST_BOT_CHANNEL_TARGETS, {})
    expect(listed.isError).toBeUndefined()
    expect(resultText(listed)).toContain('dm-owner-1')
    expect(botH.listSpy).toHaveBeenCalledWith('bot-dev-1')

    const crossList = await botH.tools.call(caller, LIST_BOT_CHANNEL_TARGETS, { bot: '@ops' })
    expect(crossList.isError).toBe(true)
    expect(crossList.structuredContent).toMatchObject({ code: 'unauthorized' })

    const crossSend = await botH.tools.call(caller, SEND_BOT_CHANNEL_MESSAGE, {
      bot: '@ops',
      channelKey: sampleTarget.channelKey,
      chatId: sampleTarget.chatId,
      body: 'Spoofed',
    })
    expect(crossSend.isError).toBe(true)
    expect(crossSend.structuredContent).toMatchObject({ code: 'unauthorized' })
    expect(botH.sendSpy).not.toHaveBeenCalled()

    // Invalid payloads are refused before hitting sendBotChannelMessage.
    for (const badArgs of [
      { channelKey: 'bad\nkey', chatId: 'dm-1', body: 'hi' },
      { channelKey: sampleTarget.channelKey, chatId: 'bad\rid', body: 'hi' },
      { channelKey: sampleTarget.channelKey, chatId: 'dm-1', body: '   ' },
      {
        channelKey: sampleTarget.channelKey,
        chatId: 'dm-1',
        body: 'x'.repeat(BOT_CHANNEL_SEND_MAX_BODY_CHARS + 1),
      },
      { channelKey: sampleTarget.channelKey, chatId: 'dm-1', body: 'hi', extra: 1 },
    ]) {
      const res = await botH.tools.call(caller, SEND_BOT_CHANNEL_MESSAGE, badArgs)
      expect(res.isError).toBe(true)
    }
    expect(botH.sendSpy).not.toHaveBeenCalled()

    // Top-level Owner user session requires bot for send_bot_channel_message and accepts @handle.
    const userH = createChannelPushHarness({ callerBotId: null })
    const userCaller = { sessionId: 'user-top-1', project: '/repo' }
    const missingBot = await userH.tools.call(userCaller, SEND_BOT_CHANNEL_MESSAGE, {
      channelKey: sampleTarget.channelKey,
      chatId: sampleTarget.chatId,
      body: 'Owner push',
    })
    expect(missingBot.isError).toBe(true)
    expect(resultText(missingBot)).toMatch(/bot \(id or @handle\) is required/i)

    const userSend = await userH.tools.call(userCaller, SEND_BOT_CHANNEL_MESSAGE, {
      bot: '@dev',
      channelKey: sampleTarget.channelKey,
      chatId: sampleTarget.chatId,
      title: 'Status',
      body: 'All services healthy.',
    })
    expect(userSend.isError).toBeUndefined()
    expect(userSend.structuredContent).toMatchObject({
      ok: true,
      botId: 'bot-dev-1',
      messageId: 'tg-msg-1',
      recordedInChannelChat: true,
    })
  })

  it('enforces per-turn burst cap including concurrent calls, resets on turnEnded, and refunds unsupported responses', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = createChannelPushHarness({
      sendImpl: async (params) => {
        if (params.body.startsWith('slow')) await gate
        if (params.body === 'unsupported-plugin') {
          return {
            ok: false,
            messageId: null,
            unsupported: true,
            code: 'unsupported',
            error: 'Plugin does not support botChannel.send',
            recordedInChannelChat: false,
            channelChatSessionId: null,
          }
        }
        return {
          ok: true,
          messageId: `id-${params.body}`,
          target: sampleTarget,
          auditId: 'push_1',
          recordedInChannelChat: false,
          channelChatSessionId: null,
        }
      },
    })
    const caller = { sessionId: 'bot-main-rate', project: '' }

    // Unsupported responses do not burn the per-turn quota.
    const unsup = await h.tools.call(caller, SEND_BOT_CHANNEL_MESSAGE, {
      channelKey: sampleTarget.channelKey,
      chatId: sampleTarget.chatId,
      body: 'unsupported-plugin',
    })
    expect(unsup.isError).toBe(true)
    expect(unsup.structuredContent).toMatchObject({
      ok: false,
      code: 'unsupported',
      unsupported: true,
    })

    // Fire MAX + 1 parallel sends in one turn: exactly MAX succeed and the extra one is rate-limited.
    const calls = Array.from({ length: MAX_BOT_CHANNEL_SENDS_PER_TURN + 1 }, (_, i) =>
      h.tools.call(caller, SEND_BOT_CHANNEL_MESSAGE, {
        channelKey: sampleTarget.channelKey,
        chatId: sampleTarget.chatId,
        body: `slow-${i}`,
      }),
    )
    release()
    const results = await Promise.all(calls)
    for (let i = 0; i < MAX_BOT_CHANNEL_SENDS_PER_TURN; i++) {
      expect(results[i]?.isError).toBeUndefined()
    }
    const overflow = results[MAX_BOT_CHANNEL_SENDS_PER_TURN]!
    expect(overflow.isError).toBe(true)
    expect(overflow.structuredContent).toMatchObject({ ok: false, code: 'rate_limited' })

    // Ending the turn resets the per-turn quota.
    h.tools.turnEnded(caller.sessionId)
    const nextTurn = await h.tools.call(caller, SEND_BOT_CHANNEL_MESSAGE, {
      channelKey: sampleTarget.channelKey,
      chatId: sampleTarget.chatId,
      body: 'next-turn',
    })
    expect(nextTurn.isError).toBeUndefined()
  })
})

describe('update_bot partial updates, get_bot grant round-trip, and unified grant schema', () => {
  it('separates place and ssh grant schemas so local project grants never require or declare serverId', () => {
    const updateTool = BOT_TOOLS.find((t) => t.name === UPDATE_BOT)!
    const createTool = BOT_TOOLS.find((t) => t.name === CREATE_BOT)!

    for (const tool of [createTool, updateTool]) {
      const grantsProp = (tool.inputSchema.properties as Record<string, Record<string, unknown>>)
        .grants
      const items = grantsProp.items as {
        anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>
      }
      expect(Array.isArray(items.anyOf)).toBe(true)
      const byKind = new Map(
        (items.anyOf ?? []).map((variant) => [
          ((variant.properties?.kind as { enum?: string[] })?.enum ?? [])[0],
          variant,
        ]),
      )
      expect([...byKind.keys()].sort()).toEqual(['computer', 'folder', 'project', 'ssh'])

      for (const kind of ['project', 'folder', 'computer']) {
        const variant = byKind.get(kind)!
        expect(Object.keys(variant.properties ?? {})).not.toContain('serverId')
        expect(variant.required ?? []).not.toContain('serverId')
      }
      expect(byKind.get('project')?.required).toEqual(['kind', 'hostId', 'path', 'level'])
      expect(byKind.get('folder')?.required).toEqual(['kind', 'hostId', 'path', 'level'])
      expect(byKind.get('computer')?.required).toEqual(['kind', 'hostId', 'level'])
      expect(byKind.get('ssh')?.required).toEqual(['kind', 'serverId', 'level'])
      expect(Object.keys(byKind.get('ssh')?.properties ?? {})).not.toContain('hostId')
      expect(Object.keys(byKind.get('ssh')?.properties ?? {})).not.toContain('path')
    }
  })

  it('supports partial roleMarkdown updates, get_bot grant round-trips (including empty cross-variant placeholders), and preserves confirmation for grant elevations', async () => {
    const h = createHarness()
    const seed = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      grants: [
        { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'full' },
        { kind: 'ssh', serverId: 'prod-1', name: 'Prod', level: 'exec' },
      ],
    })
    // Wait for confirmation card on the initial grant setup.
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(1)
    h.resolveCard({ decision: 'confirm' })
    const seeded = await seed
    expect(seeded.isError).toBeUndefined()
    // Also attach a user-approved mcp_tool grant directly on the bot state to test get_bot round-trip.
    h.getBot().grants = [
      ...h.getBot().grants,
      { kind: 'mcp_tool', server: 'github', tool: 'list_issues' },
    ]

    // 1. Partial update with only bot + roleMarkdown keeps existing grants untouched.
    const partialPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      roleMarkdown: '# Dev Bot\nUpdated role only.',
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(2)
    expect(h.asks[1]?.action).toBe('role_edit')
    h.resolveCard({ decision: 'confirm' })
    const partialRes = await partialPromise
    expect(partialRes.isError).toBeUndefined()
    expect(h.updateSpy.mock.calls.at(-1)?.[1]).toEqual({
      roleMarkdown: '# Dev Bot\nUpdated role only.',
    })
    expect(h.getBot().grants).toEqual([
      { kind: 'project', hostId: null, path: '/Users/dev/app', name: 'app', level: 'full' },
      { kind: 'ssh', serverId: 'prod-1', name: 'Prod', level: 'exec' },
      { kind: 'mcp_tool', server: 'github', tool: 'list_issues' },
    ])

    // 2. Round-tripping grants returned by get_bot verbatim passes validation with no grant diff.
    const inspected = await h.tools.call(h.caller, GET_BOT, { bot: '@dev' })
    expect(inspected.isError).toBeUndefined()
    const inspectedGrants = (
      inspected.structuredContent as { bot: { grants: Record<string, unknown>[] } }
    ).bot.grants

    const roundTripPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      roleMarkdown: '# Dev Bot\nRole updated alongside get_bot grants.',
      grants: inspectedGrants,
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(3)
    expect(h.asks[2]?.action).toBe('role_edit')
    h.resolveCard({ decision: 'confirm' })
    const roundTripRes = await roundTripPromise
    expect(roundTripRes.isError).toBeUndefined()
    expect(h.updateSpy.mock.calls.at(-1)?.[1]).toEqual({
      roleMarkdown: '# Dev Bot\nRole updated alongside get_bot grants.',
    })

    // 3. Strict/flattened clients that send empty serverId/display fields on local project grants still succeed.
    const flatRoundTripPromise = h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      roleMarkdown: '# Dev Bot\nRole updated with strict-schema empty placeholders.',
      grants: [
        {
          kind: 'project',
          hostId: null,
          hostName: '',
          path: '/Users/dev/app',
          name: 'app',
          serverId: '',
          level: 'full',
        },
        {
          kind: 'ssh',
          hostId: null,
          hostName: '',
          path: '',
          serverId: 'prod-1',
          name: 'Prod',
          level: 'exec',
        },
      ],
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(4)
    expect(h.asks[3]?.action).toBe('role_edit')
    h.resolveCard({ decision: 'confirm' })
    const flatRoundTripRes = await flatRoundTripPromise
    expect(flatRoundTripRes.isError).toBeUndefined()

    // 4. Non-empty cross-variant serverId on a local project grant and newly proposed mcp_tool grants are still refused.
    const badCrossVariant = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      grants: [
        {
          kind: 'project',
          hostId: null,
          path: '/Users/dev/app',
          serverId: 'prod-1',
          level: 'full',
        },
      ],
    })
    expect(badCrossVariant.isError).toBe(true)

    const badNewMcp = await h.tools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      grants: [...inspectedGrants, { kind: 'mcp_tool', server: 'github', tool: 'delete_repo' }],
    })
    expect(badNewMcp.isError).toBe(true)

    // 5. Adding or elevating a grant still requires confirmation (never auto-applied via self-update).
    const botSelfTools = new BotTools({
      ...h.deps,
      botIdOfSession: () => h.getBot().id,
      canAutoApplySelfUpdate: () => true,
    })
    const selfRole = await botSelfTools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      roleMarkdown: '# Dev Bot\nDirect non-privilege self role edit.',
    })
    expect(selfRole.isError).toBeUndefined()
    expect((selfRole.structuredContent as { appliedDirectly?: boolean }).appliedDirectly).toBe(true)
    expect(h.getBot().grants).toHaveLength(3)

    const selfElevatePromise = botSelfTools.call(h.caller, UPDATE_BOT, {
      bot: '@dev',
      roleMarkdown: '# Dev Bot\nRole edit with new project grant.',
      grants: [
        ...inspectedGrants,
        { kind: 'project', hostId: null, path: '/Users/dev/other', level: 'full' },
      ],
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.asks).toHaveLength(5)
    expect(h.asks[4]?.action).toBe('update')
    h.resolveCard({ decision: 'decline' })
    const selfElevateRes = await selfElevatePromise
    expect((selfElevateRes.structuredContent as { outcome?: string }).outcome).toBe('decline')
    expect(h.getBot().grants).toHaveLength(3)
  })
})

describe('bot avatar tool docs and get_bot summary (#8514, #9929)', () => {
  it('documents UI upload/pack selection and summarizes pack and image avatars', async () => {
    for (const name of [CREATE_BOT, UPDATE_BOT]) {
      const tool = BOT_TOOLS.find((t) => t.name === name)!
      expect(tool.description).toMatch(/custom image.*avatar pack.*Kettu UI/i)
      const props = tool.inputSchema.properties as Record<string, { description?: string }>
      expect(props.avatarPreset?.description).toMatch(/custom image.*avatar pack/i)
      expect(props.avatarPalette?.description).toMatch(/custom image.*avatar pack/i)
    }
    const base = { kind: 'pack' as const, packId: 'p', avatarId: 'a', file: 'avatar-idle.webp' }
    const cases: Array<[BotView['avatar'], string]> = [
      [{ ...base, mode: 'tinted', palette: 'amber' }, 'Avatar: pack(p/a)/amber'],
      [{ ...base, mode: 'fullBleed' }, 'Avatar: pack(p/a)'],
      [{ kind: 'image', file: 'avatar.webp' }, 'Avatar: image(avatar.webp)'],
    ]
    for (const [avatar, expected] of cases) {
      const h = createHarness(makeBotView({ id: 'bot-av', handle: 'av', avatar }))
      const res = await new BotTools(h.deps).call(h.caller, GET_BOT, { bot: '@av' })
      expect(res.isError).toBeUndefined()
      const text = resultText(res)
      expect(text.split('\n')).toContain(expected)
      if (avatar.kind === 'pack') expect(text).not.toContain('image(avatar-idle.webp)')
    }
  })
})
