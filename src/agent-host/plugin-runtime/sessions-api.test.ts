import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { historyPage, threadTurns, type RenderedTurn } from '../carried-context'
import type { ToolSession } from '../session-tools/types'
import type { PluginSessionFilter } from '../sessions/plugin-sessions'
import { PluginSessionInfos } from './session-info'
import {
  PLUGIN_DAILY_START_LIMIT,
  PLUGIN_DAILY_START_WINDOW_MS,
  PLUGIN_WORKING_LIMIT,
  sessionCalls,
  type PluginSessionsDeps,
} from './sessions-api'
import { TOOLS_PAGE_CHARS } from './tool-text'

const paged = (all: RenderedTurn[], before: number | undefined, limit: number) => ({
  turns: historyPage(all, before, limit),
  total: all.length,
})

const CONTEXT = { pluginId: 'p0123456789ab', permissions: [] }

function summary(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Title of ${id}`,
    projectPath: '/repo',
    agentId: 'claude-code',
    status: 'ready',
    phase: null,
    parentId: null,
    origin: 'user',
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    ...extra,
  } as SessionSummary
}

function started(id: string, extra: Partial<ToolSession> = {}): ToolSession {
  return {
    id,
    title: id,
    agentId: 'claude-code',
    status: 'ready',
    updatedAt: 0,
    createdAt: Date.now(),
    parentId: null,
    startedBy: `plugin:${CONTEXT.pluginId}`,
    archived: false,
    projectPath: '/repo',
    ...extra,
  }
}

const AGENT = {
  id: 'claude-code',
  name: 'Claude Code',
  harnessId: 'claude-code',
  state: 'ready',
  hidden: false,
} as unknown as AgentStatus

function api({
  shown,
  permissions = [],
  ...overrides
}: Partial<PluginSessionsDeps> & {
  shown?: Partial<SessionSummary>
  permissions?: string[]
} = {}) {
  const known = [
    summary('a'),
    summary('archived', { archivedAt: 5 }),
    summary('scheduled', { origin: 'routine' }),
    summary('elsewhere', { projectPath: '/other' }),
  ]
  // As the session manager filters them; whom plugins may know of is its own test.
  const list = vi.fn((filter: PluginSessionFilter) =>
    known.filter(
      (item) =>
        filter.origins.has(item.origin) &&
        (filter.archived || item.archivedAt === null) &&
        (filter.parentId === undefined || item.parentId === filter.parentId) &&
        (filter.folders === undefined || filter.folders.includes(item.projectPath)),
    ),
  )
  const deps = {
    list,
    get: vi.fn((id: string) => (id === 'ghost' ? null : { ...summary(id), ...shown })),
    infos: new PluginSessionInfos({
      refs: {
        of: async (folders) =>
          folders.map((folder) => ({
            projectKey: folder ? `key:${folder.slice(1)}` : null,
            projectName: folder ? folder.slice(1) : null,
          })),
      },
      mode: () => 'default',
    }),
    projectFolders: vi.fn(async (key: string) => (key === 'key:other' ? ['/other'] : [])),
    turns: vi.fn(async (_id: string, before: number | undefined, limit: number) =>
      paged(
        [1, 2, 3].map((number) => ({
          number,
          agentId: 'claude-code' as AgentId,
          user: `question ${number}`,
          assistant: `answer ${number}`,
        })),
        before,
        limit,
      ),
    ),
    startedBy: vi.fn((): ToolSession[] => []),
    agents: vi.fn(() => [AGENT]),
    defaultAgent: vi.fn((): AgentId | null => 'claude-code'),
    project: vi.fn((path: string) => {
      if (path !== '/repo') throw new Error(`${path} is not a project of the user's`)
      return path
    }),
    start: vi.fn(async () => 'new'),
    send: vi.fn(async () => ({ delivered: 'queued' as const })),
    now: () => Date.now(),
    ...overrides,
  }
  const calls = sessionCalls(deps as unknown as PluginSessionsDeps)
  const run = async (name: string, ...args: unknown[]) =>
    calls[name]!.run({ ...CONTEXT, permissions }, args)
  return { deps, list, calls, run }
}

describe('sessions.list', () => {
  it('lists what the sidebar lists, and nothing that was said in it', async () => {
    const { run } = api()
    const { sessions } = (await run('sessions.list')) as { sessions: Record<string, unknown>[] }
    expect(sessions.map((item) => item.id)).toEqual(['a', 'elsewhere'])
    expect(sessions[0]).toEqual({
      id: 'a',
      title: 'Title of a',
      projectKey: 'key:repo',
      projectName: 'repo',
      project: '/repo',
      agent: 'claude-code',
      state: 'ready',
      doing: null,
      parentId: null,
      createdAt: 1,
      updatedAt: 2,
      archived: false,
      origin: 'user',
      model: null,
      effort: null,
      mode: 'default',
      branch: null,
      pullRequests: [],
      attention: 'none',
      waiting: 0,
      activity: null,
      plan: null,
      background: null,
      turnStartedAt: null,
      lastTurn: null,
    })
  })

  it('takes its filters and a limit, and nothing else', async () => {
    const { run, list } = api()
    const ids = async (options: unknown) =>
      ((await run('sessions.list', options)) as { sessions: { id: string }[] }).sessions.map(
        (item) => item.id,
      )
    expect(await ids({ project: '/other' })).toEqual(['elsewhere'])
    expect(await ids({ projectKey: 'key:other' })).toEqual(['elsewhere'])
    expect(await ids({ projectKey: 'key:gone' })).toEqual([])
    expect(await ids({ includeArchived: true })).toEqual(['a', 'archived', 'elsewhere'])
    expect(await ids({ limit: 1 })).toEqual(['a'])
    expect(await ids({ origins: ['routine'] })).toEqual(['scheduled'])

    await run('sessions.list', { includeSubagents: true })
    expect([...list.mock.lastCall![0].origins]).toEqual(['user', 'subagent'])
    // What a session started may be of any kind.
    await run('sessions.list', { parentId: 'a' })
    expect(list.mock.lastCall![0]).toMatchObject({ parentId: 'a' })
    expect(list.mock.lastCall![0].origins.has('task')).toBe(true)

    for (const bad of [
      { limit: 0 },
      { limit: 'x' },
      { includeArchived: 1 },
      { text: 'q' },
      { origins: [] },
      { origins: ['nobody'] },
      { origins: 'user' },
      { parentId: '' },
      { projectKey: 5 },
      { project: '/repo', projectKey: 'key:repo' },
      [],
    ]) {
      await expect(run('sessions.list', bad), JSON.stringify(bad)).rejects.toThrow()
    }
  })

  it('shows what was written in a session, and where its folder is, only by permission', async () => {
    const shown: Partial<SessionSummary> = {
      status: 'running',
      activity: {
        entryId: 't1',
        toolKind: 'execute',
        title: 'curl https://secret.example',
        detail: 'the detail',
        startedAt: 7,
      },
      plan: {
        done: 1,
        total: 3,
        current: { index: 1, text: 'Rotate the leaked key', status: 'in_progress' },
      },
    } as Partial<SessionSummary>
    const seen = async (permissions: string[]) => {
      const { deps } = api({ shown, permissions })
      return deps.infos.one(deps.get('a')!, permissions)
    }
    const summaryOnly = await seen(['sessions.summary'])
    expect(summaryOnly.activity).toEqual({ entry: 't1', kind: 'execute', startedAt: 7 })
    expect(summaryOnly.plan).toEqual({ done: 1, total: 3, current: 2 })
    expect(JSON.stringify(summaryOnly)).not.toMatch(/secret|detail|leaked/)
    expect(summaryOnly).not.toHaveProperty('projectPath')

    const content = await seen(['sessions.summary', 'sessions.content'])
    expect(content.activity).toMatchObject({ title: 'curl https://secret.example' })
    expect(content.plan).toMatchObject({ step: 'Rotate the leaked key' })
    expect(content).not.toHaveProperty('projectPath')
    expect(await seen(['sessions.summary', 'projects.paths'])).toHaveProperty(
      'projectPath',
      '/repo',
    )
  })
})

describe('sessions.read', () => {
  it('reads the latest turns first and says where the earlier ones are', async () => {
    const { run } = api()
    expect(await run('sessions.read', { id: 'a', limit: 2 })).toEqual({
      total: 3,
      turns: [
        { number: 2, agent: 'claude-code', user: 'question 2', assistant: 'answer 2' },
        { number: 3, agent: 'claude-code', user: 'question 3', assistant: 'answer 3' },
      ],
      moreBefore: 2,
    })
  })

  it('refuses a session Kettu does not list', async () => {
    const { run, deps } = api()
    await expect(run('sessions.read', { id: 'ghost' })).rejects.toThrow('No session ghost')
    expect(deps.turns).not.toHaveBeenCalled()
  })

  it('keeps the final agent reply when tool output in a turn exceeds 24 KB', async () => {
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u1', content: [{ type: 'text', text: 'Run diagnostics' }] },
    ]
    for (let i = 1; i <= 120; i++) {
      entries.push({
        kind: 'tool',
        id: `t${i}`,
        title: `Inspect ${i}`,
        toolKind: 'read',
        status: 'completed',
        content: [{ type: 'markdown', markdown: `LOG-${i}: ${'v'.repeat(280)}` }],
        locations: [],
        permission: null,
        permissionResult: null,
      })
    }
    const conclusion = 'DIAGNOSTIC CONCLUSION: All health checks passed.'
    entries.push({
      kind: 'agent',
      id: 'a1',
      markdown: conclusion,
      attachments: [],
      streaming: false,
    })

    const { run } = api({
      turns: vi.fn(async (_id: string, before: number | undefined, limit: number) =>
        paged(
          threadTurns(entries, 'claude-code', () => 'Claude Code'),
          before,
          limit,
        ),
      ),
    })
    const out = (await run('sessions.read', { id: 'a', limit: 1 })) as {
      turns: { assistant: string }[]
    }
    expect(out.turns).toHaveLength(1)
    expect(Buffer.byteLength(out.turns[0]!.assistant, 'utf8')).toBeLessThanOrEqual(24 * 1024)
    expect(out.turns[0]!.assistant).toContain(conclusion)
    expect(out.turns[0]!.assistant).toContain('[... earlier steps omitted ...]')
  })

  const tool = (id: string, output: string): ThreadEntry => ({
    kind: 'tool',
    id,
    title: `Run ${id}`,
    toolKind: 'execute',
    status: 'completed',
    rawInput: `command of ${id}`,
    content: [{ type: 'markdown', markdown: output }],
    locations: [],
    permission: null,
    permissionResult: null,
  })
  const withTools = (perTurn: ThreadEntry[][]) =>
    api({
      turns: vi.fn(async (_id: string, before: number | undefined, limit: number) =>
        paged(
          perTurn.map((tools, index) => ({
            number: index + 1,
            agentId: 'claude-code' as AgentId,
            user: `question ${index + 1}`,
            assistant: `answer ${index + 1}`,
            tools: tools as RenderedTurn['tools'],
          })),
          before,
          limit,
        ),
      ),
    })
  type Page = {
    turns: { number: number; tools: Record<string, unknown>[]; toolsOmitted?: number }[]
    moreBefore: number | null
  }

  it('adds the tool calls when asked, each output cut to the size asked for', async () => {
    const { run } = withTools([[tool('t1', `start${'x'.repeat(5_000)}end`)]])
    expect(await run('sessions.read', { id: 'a' })).not.toHaveProperty('turns.0.tools')
    const page = (await run('sessions.read', { id: 'a', tools: true, toolOutput: 100 })) as Page
    const [call] = page.turns[0]!.tools
    expect(call).toMatchObject({
      id: 't1',
      title: 'Run t1',
      kind: 'execute',
      status: 'completed',
      input: 'command of t1',
      outputChars: 5_008,
    })
    // No output at all still says what ran.
    const bare = (await run('sessions.read', { id: 'a', tools: true, toolOutput: 0 })) as Page
    expect(bare.turns[0]!.tools[0]).toMatchObject({ input: 'command of t1', outputChars: 5_008 })
    expect(call!.output).toMatch(/^start.*\n\[4908 characters left out\]\n.*end$/)
    for (const bad of [{ toolOutput: 100 }, { tools: 'yes' }, { tools: true, toolOutput: 1e6 }]) {
      await expect(run('sessions.read', { id: 'a', ...bad })).rejects.toThrow()
    }
  })

  it('never gives a page too large to cross, and says where the rest is', async () => {
    const big = 'y'.repeat(60_000)
    const { run } = withTools(
      [1, 2, 3].map((n) => Array.from({ length: 5 }, (_, i) => tool(`t${n}-${i}`, big))),
    )
    const read = async (before?: number) =>
      (await run('sessions.read', {
        id: 'a',
        limit: 3,
        tools: true,
        toolOutput: 64_000,
        ...(before === undefined ? {} : { before }),
      })) as Page
    const latest = await read()
    expect(latest.turns.map((turn) => turn.number)).toEqual([2, 3])
    expect(latest.moreBefore).toBe(2)
    expect((await read(2)).turns.map((turn) => turn.number)).toEqual([1])

    // One turn too large by itself still comes, shortened, and says what it lost.
    const { run: huge } = withTools([
      Array.from({ length: 6_000 }, (_, i) => tool(`t${i}`, 'z'.repeat(400))),
    ])
    const page = (await huge('sessions.read', { id: 'a', tools: true })) as Page
    expect(JSON.stringify(page).length).toBeLessThan(TOOLS_PAGE_CHARS + 1_000)
    expect(page.turns[0]!.toolsOmitted).toBeGreaterThan(0)
    expect(page.turns[0]!.tools.at(-1)).toMatchObject({ id: 't5999' })
  })
})

describe('sessions.start', () => {
  it('starts through the host as the plugin, in a project the user has', async () => {
    const { run, deps } = api()
    const result = await run('sessions.start', {
      prompt: 'Review it',
      project: '/repo',
      mode: 'auto',
      title: 'Review',
    })
    expect(deps.start).toHaveBeenCalledWith(CONTEXT.pluginId, {
      prompt: 'Review it',
      projectPath: '/repo',
      agentId: 'claude-code',
      mode: 'auto',
      title: 'Review',
    })
    expect(result).toMatchObject({ id: 'new' })
  })

  it('refuses a mode wider than Auto, a plan and a mode the agent lacks', async () => {
    const { run, deps } = api()
    for (const mode of ['bypassPermissions', 'plan', 'agent-full-access', '', 5, 'nonsense']) {
      await expect(run('sessions.start', { prompt: 'x', mode }), String(mode)).rejects.toThrow()
    }
    expect(deps.start).not.toHaveBeenCalled()
  })

  it('refuses a folder that is not a project of the user, before starting anything', async () => {
    const { run, deps } = api()
    await expect(run('sessions.start', { prompt: 'x', project: '/etc' })).rejects.toThrow(
      "not a project of the user's",
    )
    expect(deps.start).not.toHaveBeenCalled()
  })

  it('refuses an agent that cannot start, and a start with no agent to use', async () => {
    const { run, deps } = api({
      agents: vi.fn(() => [{ ...AGENT, state: 'not-installed' } as unknown as AgentStatus]),
    })
    await expect(run('sessions.start', { prompt: 'x' })).rejects.toThrow('not installed')
    await expect(run('sessions.start', { prompt: 'x', agent: 'nope' })).rejects.toThrow()
    expect(deps.start).not.toHaveBeenCalled()
    const none = api({ defaultAgent: vi.fn(() => null) })
    await expect(none.run('sessions.start', { prompt: 'x' })).rejects.toThrow('default agent')
  })

  it('stops at the working concurrency limit (3) and rolling 24-hour daily cap (10) per plugin', async () => {
    const now = 1_700_000_000_000
    const busy = api({
      now: () => now,
      startedBy: vi.fn(() =>
        Array.from({ length: PLUGIN_WORKING_LIMIT }, (_, index) =>
          started(`w${index}`, { status: 'running', createdAt: now - 1_000 }),
        ),
      ),
    })
    await expect(busy.run('sessions.start', { prompt: 'x' })).rejects.toThrow('sessions working')
    expect(busy.deps.startedBy).toHaveBeenCalledWith(`plugin:${CONTEXT.pluginId}`)
    expect(busy.deps.start).not.toHaveBeenCalled()

    // Persisted sessions created within the last 24h count toward the daily limit of 10.
    const atCap = api({
      now: () => now,
      startedBy: vi.fn(() =>
        Array.from({ length: PLUGIN_DAILY_START_LIMIT }, (_, index) =>
          started(`d${index}`, { createdAt: now - (index + 1) * 60_000 }),
        ),
      ),
    })
    await expect(atCap.run('sessions.start', { prompt: 'x' })).rejects.toThrow(
      /10 sessions.*24 hours/,
    )
    expect(atCap.deps.start).not.toHaveBeenCalled()

    // Sessions older than 24 hours fall outside the rolling window and allow new starts.
    const expired = api({
      now: () => now,
      startedBy: vi.fn(() =>
        Array.from({ length: PLUGIN_DAILY_START_LIMIT + 5 }, (_, index) =>
          started(`old${index}`, { createdAt: now - PLUGIN_DAILY_START_WINDOW_MS - index * 1_000 }),
        ),
      ),
    })
    await expect(expired.run('sessions.start', { prompt: 'x' })).resolves.toMatchObject({
      id: 'new',
    })
    expect(expired.deps.start).toHaveBeenCalledTimes(1)
  })

  it('tracks rolling 24h starts in memory across deletions, releases failed starts, and isolates per plugin', async () => {
    let clock = 1_700_000_000_000
    let seq = 0
    let shouldFail = false
    const { calls, deps } = api({
      now: () => clock,
      startedBy: vi.fn(() => []),
      start: vi.fn(async () => {
        if (shouldFail) throw new Error('agent offline')
        return `s${++seq}`
      }),
    })
    const startAs = (pluginId: string) =>
      calls['sessions.start']!.run({ pluginId, permissions: [] }, [{ prompt: 'x' }])

    // A failed start releases its reserved slot and does not burn daily quota.
    shouldFail = true
    await expect(startAs(CONTEXT.pluginId)).rejects.toThrow('agent offline')
    shouldFail = false

    for (let i = 0; i < PLUGIN_DAILY_START_LIMIT; i++) {
      await expect(startAs(CONTEXT.pluginId)).resolves.toMatchObject({ id: `s${i + 1}` })
      clock += 1_000
    }
    // 11th start within 24h is rejected even when startedBy() returns [] (e.g. deleted sessions).
    await expect(startAs(CONTEXT.pluginId)).rejects.toThrow(/10 sessions.*24 hours/)

    // A different plugin still has its own independent 24h allowance.
    await expect(startAs('pffffffffffff')).resolves.toMatchObject({
      id: `s${PLUGIN_DAILY_START_LIMIT + 1}`,
    })

    // Once the earliest start rolls past 24 hours, the original plugin can start again.
    clock = 1_700_000_000_000 + PLUGIN_DAILY_START_WINDOW_MS + 1
    await expect(startAs(CONTEXT.pluginId)).resolves.toMatchObject({
      id: `s${PLUGIN_DAILY_START_LIMIT + 2}`,
    })
    expect(deps.start).toHaveBeenCalledTimes(PLUGIN_DAILY_START_LIMIT + 3)
  })

  it('prevents concurrent bursts of sessions.start from exceeding the working cap and releases failed slots', async () => {
    const now = 1_700_000_000_000
    const pending: Array<{
      pluginId: string
      resolve: (id: string) => void
      reject: (error: Error) => void
    }> = []
    const { calls, deps } = api({
      now: () => now,
      startedBy: vi.fn(() => []),
      start: vi.fn(
        (pluginId: string) =>
          new Promise<string>((resolve, reject) => {
            pending.push({ pluginId, resolve, reject })
          }),
      ),
    })
    const startAs = (pluginId: string) =>
      calls['sessions.start']!.run({ pluginId, permissions: [] }, [{ prompt: 'burst' }])

    // Fire 4 simultaneous starts before any created session appears in startedBy().
    const burst = Array.from({ length: PLUGIN_WORKING_LIMIT + 1 }, () => startAs(CONTEXT.pluginId))
    expect(pending).toHaveLength(PLUGIN_WORKING_LIMIT)
    await expect(burst[PLUGIN_WORKING_LIMIT]).rejects.toThrow('sessions working')

    // Another plugin keeps its own independent working concurrency cap.
    const otherPlugin = startAs('pffffffffffff')
    expect(pending).toHaveLength(PLUGIN_WORKING_LIMIT + 1)

    // Failing one pending start releases its working slot so a replacement call is admitted.
    pending[0]!.reject(new Error('agent offline'))
    await expect(burst[0]).rejects.toThrow('agent offline')

    const replacement = startAs(CONTEXT.pluginId)
    expect(pending).toHaveLength(PLUGIN_WORKING_LIMIT + 2)

    // Still at the working cap of 3 (burst[1], burst[2], replacement) while those remain pending.
    await expect(startAs(CONTEXT.pluginId)).rejects.toThrow('sessions working')

    pending[1]!.resolve('s1')
    pending[2]!.resolve('s2')
    pending[3]!.resolve('other-1')
    pending[4]!.resolve('s3')

    await expect(burst[1]).resolves.toMatchObject({ id: 's1' })
    await expect(burst[2]).resolves.toMatchObject({ id: 's2' })
    await expect(otherPlugin).resolves.toMatchObject({ id: 'other-1' })
    await expect(replacement).resolves.toMatchObject({ id: 's3' })
    expect(deps.start).toHaveBeenCalledTimes(PLUGIN_WORKING_LIMIT + 2)

    // Existing working sessions combine with in-flight reservations toward the cap of 3.
    const existingPending: Array<(id: string) => void> = []
    const combined = api({
      now: () => now,
      startedBy: vi.fn(() =>
        Array.from({ length: PLUGIN_WORKING_LIMIT - 1 }, (_, index) =>
          started(`w${index}`, { status: 'running', createdAt: now - 1_000 }),
        ),
      ),
      start: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            existingPending.push(resolve)
          }),
      ),
    })
    const first = combined.run('sessions.start', { prompt: 'one' })
    const second = combined.run('sessions.start', { prompt: 'two' })
    expect(existingPending).toHaveLength(1)
    await expect(second).rejects.toThrow('sessions working')
    existingPending[0]!('s-last')
    await expect(first).resolves.toMatchObject({ id: 's-last' })
  })

  it('prevents concurrent bursts of sessions.start from exceeding the daily cap', async () => {
    const now = 1_700_000_000_000
    let seq = 0
    const remainingDaily = 2
    const { run, deps } = api({
      now: () => now,
      startedBy: vi.fn(() =>
        Array.from({ length: PLUGIN_DAILY_START_LIMIT - remainingDaily }, (_, index) =>
          started(`done${index}`, { status: 'ready', createdAt: now - (index + 1) * 60_000 }),
        ),
      ),
      start: vi.fn(async () => {
        await Promise.resolve()
        return `c${++seq}`
      }),
    })
    const results = await Promise.allSettled(
      Array.from({ length: PLUGIN_WORKING_LIMIT }, () =>
        run('sessions.start', { prompt: 'burst' }),
      ),
    )
    const ok = results.filter((r) => r.status === 'fulfilled')
    const failed = results.filter((r) => r.status === 'rejected')
    expect(ok).toHaveLength(remainingDaily)
    expect(failed).toHaveLength(PLUGIN_WORKING_LIMIT - remainingDaily)
    for (const rejection of failed) {
      expect((rejection.reason as Error).message).toMatch(/10 sessions.*24 hours/)
    }
    expect(deps.start).toHaveBeenCalledTimes(remainingDaily)
  })

  it('takes no option it does not know and no blank prompt', async () => {
    const { run, deps } = api()
    for (const bad of [
      {},
      { prompt: ' ' },
      { prompt: 'x', model: 'm' },
      { prompt: 'x', title: '' },
    ]) {
      await expect(run('sessions.start', bad)).rejects.toThrow()
    }
    expect(deps.start).not.toHaveBeenCalled()
  })
})

describe('sessions.send', () => {
  it('sends as the plugin, which the host holds to the sessions it started', async () => {
    const { run, deps } = api()
    expect(await run('sessions.send', { id: 'a', text: 'go on' })).toEqual({
      id: 'a',
      delivered: 'queued',
    })
    expect(deps.send).toHaveBeenCalledWith(CONTEXT.pluginId, 'a', 'go on')
    await expect(run('sessions.send', { id: 'a' })).rejects.toThrow()
    await expect(run('sessions.send', { id: 'a', text: 'x', now: true })).rejects.toThrow()
  })
})
