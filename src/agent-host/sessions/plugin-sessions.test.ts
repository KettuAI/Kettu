import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { PLUGIN_MESSAGE_LIMIT_CHARS } from '@shared/plugin-host'
import type { ConfigOption, PlanItem, ThreadEntry, ToolEntry, TurnUsage } from '@shared/thread'
import type { AgentOptionsStore } from '../agent-options'
import type { RenderedTurn } from '../carried-context'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { planProgress } from './plan-progress'
import {
  addTurnTools,
  PluginSessions,
  turnUsageOf,
  type PluginSessionFilter,
  type PluginSessionsHost,
} from './plugin-sessions'

const record = (id: string, extra: Partial<SessionRecord> = {}): SessionRecord =>
  ({
    id,
    agentId: 'claude-code',
    projectPath: '/repo',
    title: id,
    parentId: null,
    origin: 'user',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }) as SessionRecord

const bot = (visibility: 'project' | 'bot_private') =>
  ({ botId: 'b', visibility }) as unknown as SessionRecord['bot']

const RECORDS = [
  record('mine', { updatedAt: 9 }),
  record('mine-sub', { parentId: 'mine', origin: 'subagent' }),
  record('mine-old', { updatedAt: 2 }),
  record('elsewhere', { projectPath: '/other' }),
  record('worktree', { projectPath: '/trees/1', projectOwner: '/repo' }),
  record('prepared'),
  record('bot-shown', { origin: 'bot_work', bot: bot('project') }),
  record('bot-private', { origin: 'bot_work', bot: bot('bot_private') }),
  // Whatever private work started is as private as it.
  record('bot-private-child', { parentId: 'bot-private', origin: 'user' }),
  record('bot-private-sub', { parentId: 'bot-private-child', origin: 'subagent' }),
  // Whose it was cannot be told any more.
  record('orphan-sub', { parentId: 'deleted', origin: 'subagent' }),
  record('orphan', { parentId: 'deleted' }),
]
const HIDDEN = ['prepared', 'bot-private', 'bot-private-child', 'bot-private-sub', 'orphan-sub']

function setup(entries: ThreadEntry[] = []) {
  const records = new Map(RECORDS.map((item) => [item.id, item]))
  const live = new Map<string, Live>()
  const run = (id: string, extra: Record<string, unknown> = {}): Live => {
    const made = {
      id,
      record: records.get(id) ?? record(id),
      thread: { session: { config: [] } },
      ...extra,
    } as unknown as Live
    live.set(id, made)
    return made
  }
  run('prepared', { prepared: true })
  const watch = {
    wants: vi.fn(() => true),
    wantsChanges: vi.fn(() => true),
    created: vi.fn(),
    changed: vi.fn(),
    output: vi.fn(),
    removed: vi.fn(),
  }
  const summary = vi.fn((id: string) => {
    const { title, origin, parentId, updatedAt } = records.get(id)!
    return { id, title, origin, parentId, updatedAt, archivedAt: null } as SessionSummary
  })
  const host: PluginSessionsHost = {
    deps: { platform: 'linux', plugins: { watch } } as unknown as SessionManagerDeps,
    records,
    live,
    summary,
    isArchived: (item) => item.id === 'mine-old',
    botWorkVisibilityOf: (item) => item.bot?.visibility ?? 'bot_private',
    findMessages: async () => ({ matches: [], capped: false }),
    historyEntries: async (id) => ({ record: records.get(id)!, entries }),
    readKind: async ({ agentId, acpSessionId }, kind) => ({
      head: { agentId, acpSessionId },
      entries: entries
        .map((entry, pos) => ({ pos, entry }))
        .filter((item) => item.entry.kind === kind)
        .reverse(),
    }),
  }
  return { sessions: new PluginSessions(host), host, records, run, watch, summary }
}

const all: PluginSessionFilter = {
  origins: new Set(['user', 'subagent', 'routine', 'task', 'bot_main', 'bot_work']),
  archived: true,
}

describe('the sessions plugins may know of', () => {
  it('leave out what a Bot does privately, all under it, and a session not begun', () => {
    const { sessions, summary } = setup()
    const shown = sessions.list(all).map((item) => item.id)
    expect(shown.sort()).toEqual(
      RECORDS.map((item) => item.id)
        .filter((id) => !HIDDEN.includes(id))
        .sort(),
    )
    for (const id of [...HIDDEN, 'nowhere']) {
      expect(sessions.knows(id), id).toBe(false)
      expect(sessions.get(id), id).toBeNull()
      expect(summary, id).not.toHaveBeenCalledWith(id)
    }
  })

  it('are filtered before any is worked out', () => {
    const { sessions, summary } = setup()
    const ids = (filter: Partial<PluginSessionFilter>) => {
      summary.mockClear()
      const found = sessions.list({ ...all, ...filter }).map((item) => item.id)
      expect(summary).toHaveBeenCalledTimes(found.length)
      return found
    }
    expect(ids({ parentId: 'mine' })).toEqual(['mine-sub'])
    expect(ids({ origins: new Set(['bot_work']) })).toEqual(['bot-shown'])
    // A session in a worktree is one of its project's.
    expect(ids({ origins: new Set(['user']), archived: false, folders: ['/repo/'] })).toEqual([
      'mine',
      'worktree',
      'orphan',
    ])
    expect(sessions.folders().sort()).toEqual(['/other', '/repo'])
  })

  it('are the only ones whose changes and output are told', () => {
    const { sessions, run, watch, records } = setup()
    const patch = { op: 'entry.appendText', id: 'a', text: 'x' } as const
    const tell = (id: string) => {
      const live = run(id, id === 'prepared' ? { prepared: true } : {})
      const now = { id, title: 'New' } as SessionSummary
      sessions.added(live)
      sessions.changed({ ...now, title: 'Old' }, now)
      sessions.patched(live, patch)
    }
    for (const id of HIDDEN) tell(id)
    // One not in the list of sessions yet is told of first as it enters it.
    records.delete('elsewhere')
    const early = run('elsewhere')
    sessions.changed({ id: 'elsewhere' } as SessionSummary, { id: 'elsewhere' } as SessionSummary)
    sessions.patched(early, patch)
    for (const told of [watch.created, watch.changed, watch.output]) {
      expect(told).not.toHaveBeenCalled()
    }
    tell('mine')
    for (const told of [watch.created, watch.changed, watch.output]) {
      expect(told).toHaveBeenCalledTimes(1)
    }
  })

  it('are told of from how they were, though nothing held that', () => {
    const { sessions, records, summary, watch } = setup()
    sessions.keep('mine', false)
    records.set('mine', record('mine', { title: 'Renamed' }))
    sessions.changed(undefined, summary('mine'))
    expect(watch.changed.mock.lastCall!.map((item) => (item as SessionSummary).title)).toEqual([
      'mine',
      'Renamed',
    ])
    // With nobody to tell, nothing is worked out.
    watch.wantsChanges.mockReturnValue(false)
    summary.mockClear()
    sessions.keep('mine', false)
    expect(summary).not.toHaveBeenCalled()
  })
})

describe('what is read of a conversation', () => {
  const user = (id: string, text: string, steered = false): ThreadEntry =>
    ({
      kind: 'user',
      id,
      content: [{ type: 'text', text }],
      ...(steered ? { steered } : {}),
    }) as ThreadEntry
  const agent = (id: string, markdown: string): ThreadEntry => ({
    kind: 'agent',
    id,
    markdown,
    attachments: [],
    streaming: false,
  })
  const tool = (id: string) => ({ kind: 'tool', id }) as ToolEntry
  const entries = [
    user('u1', 'Where is the key?'),
    tool('t1'),
    agent('a1', 'The key is under the mat.'),
    user('u2', 'Thanks'),
    tool('t2'),
    user('u3', 'And the other key?', true),
    tool('t3'),
  ]

  it('finds words with the turn they are in, the latest first', async () => {
    const { sessions, host } = setup(entries)
    host.findMessages = async () => ({
      matches: [
        { pos: 0, entryId: 'u1', role: 'user' },
        { pos: 2, entryId: 'a1', role: 'agent', occurrences: 2 },
        { pos: 5, entryId: 'u3', role: 'user' },
      ],
      capped: false,
    })
    const found = await sessions.search('mine', 'key', 2)
    expect(found.more).toBe(true)
    expect(found.matches).toEqual([
      { turn: 2, role: 'user', count: 1, excerpt: expect.stringContaining('other key') as string },
      { turn: 1, role: 'assistant', count: 2, excerpt: expect.stringContaining('mat') as string },
    ])
  })

  it('leaves out what is no message before it keeps the latest', async () => {
    const { sessions, host } = setup(entries)
    host.findMessages = async () => ({
      matches: [
        { pos: 0, entryId: 'u1', role: 'user' },
        { pos: 1, entryId: 't1', role: 'agent' },
        { pos: 4, entryId: 't2', role: 'agent' },
      ],
      capped: false,
    })
    const found = await sessions.search('mine', 'key', 1)
    expect(found).toMatchObject({ matches: [{ turn: 1, role: 'user' }], more: false })
  })

  const plan = (id: string, ...statuses: PlanItem['status'][]) =>
    ({
      kind: 'plan',
      id,
      items: statuses.map((status) => ({ content: id, status })),
    }) as ThreadEntry
  const threadOf = (thread: ThreadEntry[]) => ({
    order: thread.map((entry) => entry.id),
    byId: Object.fromEntries(thread.map((entry) => [entry.id, entry])),
  })
  const first = [user('u1', 'Go'), plan('p1', 'completed', 'completed'), agent('a1', 'Done')]
  const second = [...first, user('u2', 'More'), plan('p2', 'completed', 'pending'), tool('t1')]

  it('gives the plan of the latest turn alone, the same live and stored', async () => {
    const read = async (thread: ThreadEntry[], extra: Partial<SessionRecord> = {}) => {
      const { sessions, records, run } = setup(thread)
      records.set('mine', record('mine', extra))
      const stored = await sessions.plan('mine')
      const session = run('mine', { thread: threadOf(thread) })
      const live = await sessions.plan('mine')
      // It is the plan the session's summary counts.
      expect(live?.steps.length).toBe(planProgress(session.thread)?.total)
      return { stored, live }
    }
    const both = (text: string | null, ...statuses: PlanItem['status'][]) => {
      const expected =
        text === null ? null : { steps: statuses.map((status) => ({ text, status })) }
      return { stored: expected, live: expected }
    }
    expect(await read(first)).toEqual(both('p1', 'completed', 'completed'))
    expect(await read(second)).toEqual(both('p2', 'completed', 'pending'))
    // A message the agent takes in while it works starts no turn.
    const steered = [...first, user('u2', 'Also', true)]
    expect(await read(steered)).toEqual(both('p1', 'completed', 'completed'))
    expect(await read([...first, user('u2', 'More')])).toEqual(both(null))
    expect(await read([...first, user('u2', 'More'), plan('p2')])).toEqual(both(null))
    expect(await read([])).toEqual(both(null))
    // The store still holds what an edit took out of the thread until its cut is written.
    const rewound = { entryId: 'u2' } as SessionRecord['rewound']
    const { stored } = await read(second, { rewound })
    expect(stored).toEqual(both('p1', 'completed', 'completed').stored)
    const long = await read([plan('x'.repeat(1_200), 'pending')])
    expect(long).toEqual(both('x'.repeat(1_000), 'pending'))
  })

  it('never gives the plan of a turn a replay has only come to', async () => {
    const { sessions, host, run } = setup(second)
    const live = run('mine', { replaying: true, thread: threadOf(first) })
    expect((await sessions.plan('mine'))?.steps[0]!.text).toBe('p2')
    // The replay ends, with a turn from outside Kettu, while the store is read.
    const { readKind } = host
    host.readKind = async (...args) => {
      const read = await readKind(...args)
      Object.assign(live, {
        replaying: false,
        thread: threadOf([...second, user('u3', 'Outside'), plan('p3', 'pending')]),
      })
      return read
    }
    expect((await sessions.plan('mine'))?.steps[0]!.text).toBe('p3')
  })

  it('reads no messages of a session without a plan, and keeps a huge plan small enough', async () => {
    const none = setup([user('u1', 'Hi'), agent('a1', 'Hello')])
    const readKind = vi.spyOn(none.host, 'readKind')
    expect(await none.sessions.plan('mine')).toBeNull()
    expect(readKind.mock.calls.map(([, kind]) => kind)).toEqual(['plan'])

    const statuses = Array.from({ length: 2_000 }, () => 'pending' as const)
    // A control character takes six characters as JSON.
    for (const char of ['x', '"', '\0']) {
      const huge = await setup([plan(char.repeat(1_000), ...statuses)]).sessions.plan('mine')
      expect(huge?.steps).toHaveLength(2_000)
      expect(JSON.stringify(huge).length).toBeLessThan(PLUGIN_MESSAGE_LIMIT_CHARS)
    }
  })

  it('finds the sessions of a project whatever started them, the latest changed first', () => {
    const { sessions, host } = setup()
    const records = host.records as Map<string, SessionRecord>
    records.set('step', record('step', { origin: 'task', updatedAt: 8 }))
    records.set('run', record('run', { origin: 'routine', updatedAt: 7 }))
    const ids = sessions.within('/repo').map(({ id }) => id)
    expect(ids.slice(0, 3)).toEqual(['mine', 'step', 'run'])
    expect(ids).not.toContain('elsewhere')
    expect(sessions.knows('step') && sessions.knows('run')).toBe(true)
  })

  it('gives each turn its own tool calls, a message sent within a turn starting none', () => {
    const turns = [{ number: 1 }, { number: 2 }] as RenderedTurn[]
    addTurnTools(turns, entries)
    expect(turns.map((turn) => turn.tools?.map((item) => item.id))).toEqual([['t1'], ['t2', 't3']])
  })

  it('counts a turn in numbers, and says none where the agent gives none', () => {
    const live = {
      record: { agentId: 'codex' },
      thread: { session: { turnStartedAt: 5 } },
    } as unknown as Live
    const turn = { cacheCheck: { requestCount: 0 } } as unknown as Turn
    const agents = { cachedUsageLimits: () => [] }
    const usage = {
      models: [
        { model: 'small', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        { model: 'large', input: 10, output: 5, reasoning: 2, cacheRead: 100, cacheWrite: 3 },
      ],
      costUsd: null,
    } as unknown as TurnUsage
    expect(turnUsageOf(live, turn, null, agents)).toBeNull()
    expect(turnUsageOf(live, turn, usage, agents)).toMatchObject({
      model: 'large',
      requestCount: null,
      peakContextTokens: null,
      inputTokens: 11,
      outputTokens: 6,
      reasoningTokens: 2,
      cacheReadTokens: 100,
      cacheWriteTokens: 3,
      estUsd: null,
    })
  })
})

describe('permission mode of a session', () => {
  const modeOption = (id: string, value: string): ConfigOption => ({
    id,
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value,
    choices: [{ value, name: value }],
  })

  const cachedOptions = (
    byAgent: Record<string, readonly ConfigOption[]>,
  ): Pick<AgentOptionsStore, 'get'> => ({
    get: (agentId) =>
      byAgent[agentId]
        ? {
            agentId,
            config: [...byAgent[agentId]!],
            levels: {},
            remembered: {},
            observedAt: 1,
          }
        : null,
  })

  it('prefers the live config option over saved config', () => {
    const { sessions, records, run } = setup()
    records.set('oc-live', record('oc-live', { agentId: 'opencode', config: { mode: 'plan' } }))
    run('oc-live', {
      thread: { session: { config: [modeOption('mode', 'build')] } },
    })
    expect(sessions.mode('oc-live')).toBe('build')
  })

  it('reads stored mode for closed unranked agents via cached mode option id', () => {
    const { sessions, host, records } = setup()
    host.deps.options = cachedOptions({
      opencode: [modeOption('mode', 'build')],
      cline: [modeOption('approval_mode', 'act')],
    }) as AgentOptionsStore
    records.set('oc-closed', record('oc-closed', { agentId: 'opencode', config: { mode: 'plan' } }))
    records.set(
      'cline-closed',
      record('cline-closed', { agentId: 'cline', config: { approval_mode: 'plan' } }),
    )
    expect(sessions.mode('oc-closed')).toBe('plan')
    expect(sessions.mode('cline-closed')).toBe('plan')
  })

  it('reads legacy synthetic __mode for closed ACP sessions without cached options', () => {
    const { sessions, records } = setup()
    records.set(
      'acp-legacy',
      record('acp-legacy', { agentId: 'zcode', config: { __mode: 'architect' } }),
    )
    expect(sessions.mode('acp-legacy')).toBe('architect')
  })

  it('keeps reading stored mode for ranked agents without cached options', () => {
    const { sessions, records } = setup()
    records.set(
      'claude-closed',
      record('claude-closed', { agentId: 'claude-code', config: { mode: 'acceptEdits' } }),
    )
    records.set(
      'droid-closed',
      record('droid-closed', { agentId: 'droid', config: { autonomy_level: 'auto-high' } }),
    )
    expect(sessions.mode('claude-closed')).toBe('acceptEdits')
    expect(sessions.mode('droid-closed')).toBe('auto-high')
  })

  it('returns null when no session, stored config, or matching mode option exists', () => {
    const { sessions, host, records } = setup()
    records.set(
      'oc-uncached',
      record('oc-uncached', { agentId: 'opencode', config: { mode: 'plan' } }),
    )
    records.set('no-config', record('no-config', { agentId: 'opencode' }))
    expect(sessions.mode('missing')).toBeNull()
    expect(sessions.mode('no-config')).toBeNull()
    expect(sessions.mode('oc-uncached')).toBeNull()

    host.deps.options = cachedOptions({
      opencode: [modeOption('mode', 'build')],
    }) as AgentOptionsStore
    records.set('non-string', record('non-string', { agentId: 'opencode', config: { mode: true } }))
    expect(sessions.mode('non-string')).toBeNull()
  })
})
