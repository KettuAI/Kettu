import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, SessionSummary } from '@shared/agent-host'
import type { PluginActivityFact } from '@shared/plugin-activity'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { historyPage, threadTurns, type RenderedTurn } from '../carried-context'
import type { ToolSession } from '../session-tools/types'
import type { PluginSessionFilter } from '../sessions/plugin-sessions'
import { PluginSessionInfos } from './session-info'
import {
  PLUGIN_START_WINDOW_MS,
  SessionStarts,
  type PluginStartLimits,
  type SessionStartsDeps,
} from './session-starts'
import { sessionCalls, type PluginSessionsDeps } from './sessions-api'
import { TOOLS_PAGE_CHARS } from './tool-text'

const paged = (all: RenderedTurn[], before: number | undefined, limit: number) => ({
  turns: historyPage(all, before, limit),
  total: all.length,
})

const CONTEXT = { pluginId: 'p0123456789ab', permissions: [] as string[] }
const NO_LIMIT: PluginStartLimits = { atOnce: null, perDay: null }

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
  counted = {},
  ...overrides
}: Partial<PluginSessionsDeps> & {
  shown?: Partial<SessionSummary>
  permissions?: string[]
  counted?: Partial<SessionStartsDeps>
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
    refs: { name: (folder: string) => folder.slice(1) },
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
    agents: vi.fn(() => [AGENT]),
    defaultAgent: vi.fn((): AgentId | null => 'claude-code'),
    project: vi.fn((path: string) => {
      if (path !== '/repo') throw new Error(`${path} is not a project of the user's`)
      return path
    }),
    start: vi.fn(async () => 'new'),
    send: vi.fn(async () => ({ delivered: 'queued' as const })),
    fork: vi.fn(async () => 'forked'),
    limits: vi.fn((): PluginStartLimits => NO_LIMIT),
    widestMode: vi.fn(() => 'default' as const),
    ...overrides,
  }
  const starts = new SessionStarts({
    startedBy: vi.fn((): ToolSession[] => []),
    elsewhere: () => [],
    limits: deps.limits,
    now: () => Date.now(),
    ...counted,
  })
  const calls = sessionCalls({ starts, ...deps } as unknown as PluginSessionsDeps)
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

  it('leaves the project of a session in the activity, never its title', async () => {
    const { calls } = api({ shown: { title: 'A secret plan' } })
    const facts: PluginActivityFact[] = []
    const context = {
      ...CONTEXT,
      permissions: ['sessions.start', 'sessions.control'],
      record: (fact: PluginActivityFact) => void facts.push(fact),
    }
    await calls['sessions.start']!.run(context, [{ prompt: 'x', title: 'A secret plan' }])
    await calls['sessions.send']!.run(context, [{ id: 'a', text: 'x' }])
    await calls['sessions.fork']!.run(context, [{ id: 'a' }])
    expect(facts).toEqual(Array(3).fill({ kind: 'session', target: 'repo' }))
  })

  it('takes any mode the agent works in, which the host holds to what the user allows', async () => {
    const { run, deps } = api()
    await run('sessions.start', { prompt: 'x', mode: 'full-access' })
    expect(deps.start).toHaveBeenCalledWith(
      CONTEXT.pluginId,
      expect.objectContaining({ mode: 'bypassPermissions' }),
    )
    vi.mocked(deps.start).mockClear()
    for (const mode of ['plan', '', 5, 'nonsense']) {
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

  const NOW = 1_700_000_000_000
  const working = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      started(`w${i}`, { status: 'running', createdAt: NOW - 1_000 }),
    )

  it('has no limit until the user sets one', async () => {
    const { run, deps } = api({ counted: { now: () => NOW, startedBy: () => working(40) } })
    for (let i = 0; i < 40; i++) await run('sessions.start', { prompt: 'x' })
    expect(deps.start).toHaveBeenCalledTimes(40)
    expect(await run('sessions.limits')).toMatchObject({
      atOnce: null,
      perDay: null,
      widestMode: 'default',
      working: 40,
    })
  })

  it('stops at the limits the user set, at once and in 24 hours', async () => {
    const atOnce = api({
      counted: { now: () => NOW, startedBy: () => working(2) },
      limits: vi.fn(() => ({ atOnce: 2, perDay: null })),
    })
    await expect(atOnce.run('sessions.start', { prompt: 'x' })).rejects.toThrow('working at once')
    await expect(atOnce.run('sessions.fork', { id: 'a' })).rejects.toThrow('working at once')
    expect(atOnce.deps.start).not.toHaveBeenCalled()
    expect(atOnce.deps.fork).not.toHaveBeenCalled()

    // One on another computer of the user's works as well.
    const elsewhere = api({
      counted: { elsewhere: (startedBy) => [{ startedBy, status: 'running' }] },
      limits: vi.fn(() => ({ atOnce: 1, perDay: null })),
    })
    await expect(elsewhere.run('sessions.start', { prompt: 'x' })).rejects.toThrow(
      'working at once',
    )

    // A session that is gone still counts for the day, a start that failed does not, and another
    // plugin has a day of its own.
    let clock = NOW
    let fails = true
    const { calls } = api({
      counted: { now: () => clock },
      limits: vi.fn(() => ({ atOnce: null, perDay: 2 })),
      start: vi.fn(async () => {
        if (fails) throw new Error('agent offline')
        return `s${clock++}`
      }),
    })
    const startAs = async (pluginId: string) =>
      calls['sessions.start']!.run({ pluginId, permissions: [] }, [{ prompt: 'x' }])
    await expect(startAs('p1')).rejects.toThrow('agent offline')
    fails = false
    await startAs('p1')
    await startAs('p1')
    await expect(startAs('p1')).rejects.toThrow('24 hours')
    await startAs('p2')
    clock = NOW + PLUGIN_START_WINDOW_MS + 5
    await startAs('p1')
  })

  it('holds calls made side by side to the limit together', async () => {
    const release: ((id: string) => void)[] = []
    const { run } = api({
      counted: { now: () => NOW },
      limits: vi.fn(() => ({ atOnce: 2, perDay: null })),
      start: vi.fn(() => new Promise<string>((resolve) => release.push(resolve))),
    })
    const burst = [1, 2, 3].map(() => run('sessions.start', { prompt: 'x' }))
    await expect(burst[2]).rejects.toThrow('working at once')
    release.forEach((resolve, i) => resolve(`s${i}`))
    await expect(Promise.all(burst.slice(0, 2))).resolves.toHaveLength(2)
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
  it('reaches any session only for a plugin that may control them', async () => {
    const { run, calls, deps } = api()
    expect(await run('sessions.send', { id: 'a', text: 'go on' })).toEqual({
      id: 'a',
      delivered: 'queued',
    })
    expect(deps.send).toHaveBeenCalledWith(CONTEXT.pluginId, 'a', 'go on', {
      any: false,
      now: false,
    })
    await calls['sessions.send']!.run({ ...CONTEXT, permissions: ['sessions.control'] }, [
      { id: 'a', text: 'go on', now: true },
    ])
    expect(deps.send).toHaveBeenLastCalledWith(CONTEXT.pluginId, 'a', 'go on', {
      any: true,
      now: true,
    })
    await expect(run('sessions.send', { id: 'a' })).rejects.toThrow()
    await expect(run('sessions.send', { id: 'a', text: 'x', now: 'yes' })).rejects.toThrow()
  })
})
