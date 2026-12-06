import { beforeEach, describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BotRequest } from '@shared/bots'
import { onHost } from '@renderer/lib/host-paths'
import { countBotHistoricalSessions } from './bots'
import {
  activeActivityTree,
  activeBrowserIdsOf,
  activeOverviewTree,
  archivedBotMainSessions,
  archivedSessions,
  botWorkTrees,
  childSummaries,
  groupSessionTree,
  hasNoProjectSessions,
  hostGroup,
  localHarnessCounts,
  needsYouSummaries,
  needsYouTree,
  pinnedSummaries,
  pinnedTree,
  projectGroupSummaries,
  projectSessionTree,
  projectSummaries,
  remotePersistedSummaries,
  reorderRowIds,
  runningByHostKey,
  sessionTree,
  sidebarTabStop,
  sortedSidebarRows,
  useSessionsStore,
  visibleOrder,
} from './sessions'

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/proj/a',
    acpSessionId: null,
    status: 'ready',
    title: id,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    description: null,
    routine: null,
    scratch: false,
    pinnedAt: null,
    archivedAt: null,
    attention: 'none',
    permissionCount: 0,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    ...overrides,
  }
}

describe('sessions store indexing and deduplication', () => {
  beforeEach(() => {
    useSessionsStore.setState({ byId: {}, loaded: false, error: null })
  })

  it('skips state updates when upsert receives an identical summary', () => {
    const s1 = makeSummary('s1', { updatedAt: 100 })
    useSessionsStore.getState().upsert(s1)
    const before = useSessionsStore.getState().byId

    useSessionsStore.getState().upsert({ ...s1 })
    expect(useSessionsStore.getState().byId).toBe(before)

    useSessionsStore.getState().upsert({ ...s1, updatedAt: 101 })
    expect(useSessionsStore.getState().byId).not.toBe(before)
  })

  it('deduplicates summaries with structurally identical nested fields and detects nested changes', () => {
    const rich = makeSummary('s-rich', {
      status: 'running',
      folders: ['/proj/a', '/proj/b'],
      cache: { lastRequestAt: 1000, ttl: 300_000 },
      activity: {
        entryId: 't1',
        toolKind: 'execute',
        title: 'Run tests',
        detail: 'pnpm test',
        startedAt: 900,
      },
      plan: {
        done: 1,
        total: 3,
        current: { index: 1, text: 'Optimize renderer' },
        lastCompleted: { index: 0, text: 'Profile traces' },
      },
      task: { taskId: 'task-1', stepId: 'step-1', roundId: 'round-1' },
      bot: { botId: 'bot-1', role: 'work', botName: 'Builder', botHandle: 'builder' },
      pr: { number: 42, state: 'open', url: 'https://github.com/a/b/pull/42' },
      prs: [
        {
          url: 'https://github.com/a/b/pull/42',
          owner: 'a',
          repo: 'b',
          number: 42,
          state: 'open',
          failing: false,
        },
      ],
      worktree: {
        path: '/wt/a',
        branch: 'feat/x',
        base: 'main',
        baseOid: 'a'.repeat(40),
        state: 'ready',
      },
      agentWorktree: { path: '/wt/sub', branch: 'sub' },
      lastTurn: { reason: 'end_turn', endedAt: 500 },
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
    })

    useSessionsStore.getState().upsert(rich)
    const before = useSessionsStore.getState().byId

    // Deep-cloned summary (as arrives over JSON RPC) must keep `byId` stable.
    useSessionsStore.getState().upsert(structuredClone(rich))
    expect(useSessionsStore.getState().byId).toBe(before)

    // Changing a single nested field must update the store.
    const nextPlan = structuredClone(rich)
    nextPlan.plan!.done = 2
    useSessionsStore.getState().upsert(nextPlan)
    const afterPlan = useSessionsStore.getState().byId
    expect(afterPlan).not.toBe(before)
    expect(afterPlan['s-rich']?.plan?.done).toBe(2)

    const nextCache = structuredClone(nextPlan)
    nextCache.cache!.lastRequestAt = 2000
    useSessionsStore.getState().upsert(nextCache)
    expect(useSessionsStore.getState().byId).not.toBe(afterPlan)
  })

  it('indexes projects, scratch hosts, pinned trees, needs-you trees, and harness counts', () => {
    const byId: Record<string, SessionSummary> = {
      p1: makeSummary('p1', { projectPath: '/proj/a', updatedAt: 10 }),
      p2: makeSummary('p2', { projectPath: '/proj/b', updatedAt: 20, status: 'running' }),
      pin: makeSummary('pin', { projectPath: '/proj/a', pinnedAt: 5, updatedAt: 30 }),
      pinChild: makeSummary('pinChild', {
        projectPath: '/proj/a',
        parentId: 'pin',
        updatedAt: 35,
      }),
      errParent: makeSummary('errParent', { projectPath: '/proj/b', updatedAt: 40 }),
      errChild: makeSummary('errChild', {
        projectPath: '/proj/b',
        parentId: 'errParent',
        permissionCount: 2,
        updatedAt: 45,
      }),
      scratch: makeSummary('scratch', {
        projectPath: '/tmp/scratch-1',
        scratch: true,
        agentId: 'codex',
        status: 'awaiting_permission',
        updatedAt: 50,
      }),
    }

    expect(projectSummaries(byId, '/proj/a').map((s) => s.id)).toEqual(['p1', 'pin', 'pinChild'])
    expect(sessionTree(byId, '/proj/a')).toBe(sessionTree(byId, '/proj/a'))
    expect(sessionTree(byId, '/proj/a').map((n) => n.summary.id)).toEqual(['p1'])

    expect(pinnedSummaries(byId).map((s) => s.id)).toEqual(['pin', 'pinChild'])
    expect(pinnedTree(byId)).toBe(pinnedTree(byId))
    expect(pinnedTree(byId).map((n) => n.summary.id)).toEqual(['pin'])

    expect(
      needsYouSummaries(byId)
        .map((s) => s.id)
        .sort(),
    ).toEqual(['errChild', 'errParent'])
    expect(needsYouTree(byId)).toBe(needsYouTree(byId))
    expect(needsYouTree(byId).map((n) => n.summary.id)).toEqual(['errParent'])

    expect(hasNoProjectSessions(byId, null)).toBe(true)
    expect(hasNoProjectSessions(byId, 'remote-host')).toBe(false)

    expect(localHarnessCounts(byId)).toEqual([
      { harnessId: 'claude-code', total: 6, running: 1 },
      { harnessId: 'codex', total: 1, running: 1 },
    ])
  })

  it('incrementally updates SessionIndex on single-session upsert without churning unrelated projects', () => {
    const a1 = makeSummary('a1', { projectPath: '/proj/a', updatedAt: 10, status: 'ready' })
    const b1 = makeSummary('b1', { projectPath: '/proj/b', updatedAt: 20, status: 'ready' })
    useSessionsStore.getState().setAll([a1, b1])

    const before = useSessionsStore.getState().byId
    const bSummariesBefore = projectSummaries(before, '/proj/b')
    const bTreeBefore = sessionTree(before, '/proj/b')
    const countsBefore = localHarnessCounts(before)

    // Updating a1's phase/updatedAt should keep /proj/b references and harness counts identical.
    useSessionsStore.getState().upsert({ ...a1, updatedAt: 50, title: 'Updated A1' })
    const afterTitle = useSessionsStore.getState().byId
    expect(projectSummaries(afterTitle, '/proj/b')).toBe(bSummariesBefore)
    expect(sessionTree(afterTitle, '/proj/b')).toBe(bTreeBefore)
    expect(localHarnessCounts(afterTitle)).toBe(countsBefore)
    expect(projectSummaries(afterTitle, '/proj/a')[0]?.title).toBe('Updated A1')

    // Flipping a1 to running updates harness running count while still preserving /proj/b refs.
    useSessionsStore.getState().upsert({ ...a1, updatedAt: 60, status: 'running' })
    const afterRun = useSessionsStore.getState().byId
    expect(projectSummaries(afterRun, '/proj/b')).toBe(bSummariesBefore)
    expect(sessionTree(afterRun, '/proj/b')).toBe(bTreeBefore)
    expect(localHarnessCounts(afterRun)).toEqual([
      { harnessId: 'claude-code', total: 2, running: 1 },
    ])
  })

  it('fast-paths sidebarTabStop for visible active top-level sessions and respects collapsed groups', () => {
    const a1 = makeSummary('a1', { projectPath: '/proj/a', updatedAt: 10 })
    const byId = { a1 }
    const projects = [{ path: '/proj/a', name: 'A', addedAt: 1, missing: false, lastOpenedAt: 1 }]
    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 'a1' },
          collapsedProjects: {},
          expandedParents: {},
        },
        byId,
        projects,
      ),
    ).toEqual({ kind: 'session', id: 'a1' })

    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 'a1' },
          collapsedProjects: { '/proj/a': true },
          expandedParents: {},
        },
        byId,
        projects,
      ),
    ).toEqual({ kind: 'group', key: '/proj/a' })
  })

  it('单选主机时忽略历史主机头折叠状态，多机视图下仍尊重主机头折叠与焦点', () => {
    const remoteHostId = '0123456789abcdef0123456789abcdef'
    const remotePath = onHost(remoteHostId, '/remote/p')
    const localSession = makeSummary('s-local', { projectPath: '/proj/a', updatedAt: 20 })
    const remoteSession = makeSummary('s-remote', {
      projectPath: remotePath,
      updatedAt: 10,
    })
    const byId = { 's-local': localSession, 's-remote': remoteSession }
    const projects = [
      { path: '/proj/a', name: 'A', addedAt: 1, missing: false, lastOpenedAt: 20 },
      { path: remotePath, name: 'R', addedAt: 1, missing: false, lastOpenedAt: 10 },
    ]
    const collapsed: Record<string, true> = { [hostGroup(null)]: true }

    // 单选本机（hosts.length === 1）不再渲染主机分组头，应直接展开并命中会话。
    expect(
      visibleOrder(
        {
          main: { kind: 'session', sessionId: 's-local' },
          collapsedProjects: collapsed,
          expandedParents: {},
          hosts: [null],
        },
        byId,
        projects,
      ),
    ).toEqual(['s-local'])
    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 's-local' },
          collapsedProjects: collapsed,
          expandedParents: {},
          hosts: [null],
        },
        byId,
        projects,
      ),
    ).toEqual({ kind: 'session', id: 's-local' })

    // 多机视图（hosts.length > 1）仍渲染可折叠主机头，折叠本机时焦点应落在主机头上。
    expect(
      visibleOrder(
        {
          main: { kind: 'session', sessionId: 's-local' },
          collapsedProjects: collapsed,
          expandedParents: {},
          hosts: [null, remoteHostId],
        },
        byId,
        projects,
      ),
    ).toEqual(['s-remote'])
    expect(
      sidebarTabStop(
        {
          main: { kind: 'session', sessionId: 's-local' },
          collapsedProjects: collapsed,
          expandedParents: {},
          hosts: [null, remoteHostId],
        },
        byId,
        projects,
      ),
    ).toEqual({ kind: 'group', key: hostGroup(null) })
  })

  it('treats waiting_background sessions as not actively running in sidebar trees while preserving process running counts', () => {
    const waiting = makeSummary('agy-1', {
      agentId: 'antigravity',
      projectPath: '/proj/a',
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 1, reportsBack: true },
    })
    const byId = { 'agy-1': waiting }
    const [node] = sessionTree(byId, '/proj/a')
    expect(node?.own.running).toBe(false)
    expect(node?.running).toBe(false)
    // Underlying agy prompt is still alive for harness-update guards.
    expect(localHarnessCounts(byId)).toEqual([{ harnessId: 'antigravity', total: 1, running: 1 }])

    // Waking back up into writing restores active running immediately.
    const woken = { ...waiting, phase: 'writing' as const, stillRunning: null }
    const [activeNode] = sessionTree({ 'agy-1': woken }, '/proj/a')
    expect(activeNode?.own.running).toBe(true)
    expect(activeNode?.running).toBe(true)
  })

  it('includes non-empty archived bot_main in archivedSessions and archivedBotMainSessions while hiding empty shells (#3116)', () => {
    const archivedMainOlder = makeSummary('m-old', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-1/workspace',
      archivedAt: 100,
      bot: { botId: 'bot-1', role: 'main', botName: 'Lead', botHandle: 'lead' },
    })
    const archivedMainNewer = makeSummary('m-new', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-1/workspace',
      archivedAt: 200,
      bot: { botId: 'bot-1', role: 'main', botName: 'Lead', botHandle: 'lead' },
    })
    const archivedMainEmpty = makeSummary('m-empty', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-1/workspace',
      archivedAt: 300,
      empty: true,
      bot: { botId: 'bot-1', role: 'main', botName: 'Lead', botHandle: 'lead' },
    })
    const activeMain = makeSummary('m-live', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-1/workspace',
      archivedAt: null,
      bot: { botId: 'bot-1', role: 'main', botName: 'Lead', botHandle: 'lead' },
    })
    const otherBotMain = makeSummary('m-other', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-2/workspace',
      archivedAt: 250,
      bot: { botId: 'bot-2', role: 'main', botName: 'Other', botHandle: 'other' },
    })
    const archivedWork = makeSummary('w-1', {
      origin: 'bot_work',
      projectPath: '/proj/a',
      archivedAt: 150,
      bot: { botId: 'bot-1', role: 'work', botName: 'Lead', botHandle: 'lead' },
    })

    const byId = {
      [archivedMainOlder.id]: archivedMainOlder,
      [archivedMainNewer.id]: archivedMainNewer,
      [archivedMainEmpty.id]: archivedMainEmpty,
      [activeMain.id]: activeMain,
      [otherBotMain.id]: otherBotMain,
      [archivedWork.id]: archivedWork,
    }

    expect(archivedSessions(byId).map((s) => s.id)).toEqual(['m-other', 'm-new', 'w-1', 'm-old'])
    expect(archivedBotMainSessions(byId, 'bot-1').map((s) => s.id)).toEqual(['m-new', 'm-old'])
  })

  it('drops deleted local bot sessions on setAll refresh while keeping routine/task sessions', () => {
    const routine = makeSummary('r-1', { origin: 'routine' })
    const botMain = makeSummary('bm-1', {
      origin: 'bot_main',
      projectPath: '/userData/bots/bot-1/workspace',
      bot: { botId: 'bot-1', role: 'main' },
    })
    useSessionsStore.setState({ byId: { 'r-1': routine, 'bm-1': botMain }, loaded: true })

    useSessionsStore.getState().setAll([])
    expect(Object.keys(useSessionsStore.getState().byId)).toEqual(['r-1'])
  })

  it('counts Bot historical sessions including work, remote requests, and non-empty main threads', () => {
    const byId: Record<string, SessionSummary> = {
      'm-empty': makeSummary('m-empty', {
        origin: 'bot_main',
        empty: true,
        bot: { botId: 'bot-1', role: 'main' },
      }),
      'm-current': makeSummary('m-current', {
        origin: 'bot_main',
        bot: { botId: 'bot-1', role: 'main' },
      }),
      'm-archived': makeSummary('m-archived', {
        origin: 'bot_main',
        archivedAt: 500,
        bot: { botId: 'bot-1', role: 'main' },
      }),
      'w-local': makeSummary('w-local', {
        origin: 'bot_work',
        bot: { botId: 'bot-1', role: 'work' },
      }),
    }
    const baseReq: BotRequest = {
      id: 'req-1',
      botId: 'bot-1',
      title: 'Task',
      prompt: 'Run',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Mac',
      targetPlatform: 'darwin',
      projectPath: '/proj/a',
      projectName: 'a',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'edit', web: true },
      worktree: false,
      branch: null,
      sessionId: 'w-local',
      status: 'delivered',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: 1,
      updatedAt: 1,
      startedAt: 1,
      endedAt: 2,
      archivedAt: null,
    }
    const requestsById: Record<string, BotRequest> = {
      'req-local-dup': baseReq,
      'req-remote': { ...baseReq, id: 'req-remote', targetHostId: 'host-b', sessionId: 'w-remote' },
      'req-no-session': { ...baseReq, id: 'req-no-session', sessionId: null },
    }
    // 1 local work (deduplicated with req-local-dup) + 1 remote work + 2 non-empty main = 4 (empty main excluded).
    expect(countBotHistoricalSessions('bot-1', byId, requestsById)).toBe(4)
  })

  it('optimistically removes a session tree via deleteNow, suppresses in-flight re-insertion, and restores on failure', () => {
    const parent = makeSummary('p1', { projectPath: '/proj/a', title: 'Parent' })
    const child = makeSummary('c1', { projectPath: '/proj/a', parentId: 'p1', title: 'Child' })
    const sibling = makeSummary('s2', { projectPath: '/proj/a', title: 'Sibling' })
    useSessionsStore.getState().setAll([parent, child, sibling])

    const settle = useSessionsStore.getState().deleteNow('p1')
    // Parent and child leave immediately so sidebar rows collapse without waiting on the host.
    expect(Object.keys(useSessionsStore.getState().byId)).toEqual(['s2'])

    // In-flight summary updates or list refreshes must not flash deleted rows back into the sidebar.
    useSessionsStore.getState().upsert({ ...parent, title: 'Parent updated' })
    useSessionsStore
      .getState()
      .setAll([{ ...parent, title: 'Parent latest' }, { ...child, title: 'Child latest' }, sibling])
    expect(Object.keys(useSessionsStore.getState().byId)).toEqual(['s2'])

    // On failure, rollback restores the latest snapshots for the entire removed tree.
    settle(false)
    expect(Object.keys(useSessionsStore.getState().byId).sort()).toEqual(['c1', 'p1', 's2'])
    expect(useSessionsStore.getState().byId.p1?.title).toBe('Parent latest')
    expect(useSessionsStore.getState().byId.c1?.title).toBe('Child latest')
  })

  it('keeps deleted sessions removed after settle(true) or an earlier session.removed event', () => {
    const s1 = makeSummary('s1', { projectPath: '/proj/a' })
    const s2 = makeSummary('s2', { projectPath: '/proj/a' })
    useSessionsStore.getState().setAll([s1, s2])

    const settleConfirmed = useSessionsStore.getState().deleteNow('s1')
    expect(Object.keys(useSessionsStore.getState().byId)).toEqual(['s2'])
    settleConfirmed(true)
    expect(Object.keys(useSessionsStore.getState().byId)).toEqual(['s2'])

    // If a host session.removed event already confirmed removal, rollback must not resurrect it.
    const settleAfterEvent = useSessionsStore.getState().deleteNow('s2')
    useSessionsStore.getState().remove('s2')
    settleAfterEvent(false)
    expect(useSessionsStore.getState().byId).toEqual({})
  })
})

describe('groupSessionTree', () => {
  const project = (path: string, folders?: string[]): Project => ({
    path,
    name: path,
    missing: false,
    lastOpenedAt: 0,
    ...(folders ? { folders } : {}),
  })
  const sessions = [
    makeSummary('root', { updatedAt: 5 }),
    makeSummary('child-b', { parentId: 'root', createdAt: 3 }),
    makeSummary('child-a', { parentId: 'root', createdAt: 2 }),
    makeSummary('agent', { parentId: 'root', origin: 'subagent', permissionCount: 2 }),
    makeSummary('agent-child', { parentId: 'agent', createdAt: 4, status: 'running' }),
    makeSummary('tie-1', { updatedAt: 3 }),
    makeSummary('tie-2', { updatedAt: 3 }),
    makeSummary('pinned', { pinnedAt: 1 }),
    makeSummary('archived', { archivedAt: 1 }),
    makeSummary('orphan', { parentId: 'elsewhere', updatedAt: 2 }),
    makeSummary('elsewhere', { projectPath: '/proj/b' }),
    makeSummary('extra', { projectPath: '/proj/a-extra', updatedAt: 9 }),
    makeSummary('owned', { projectPath: '/proj/gone', projectOwner: '/proj/a', updatedAt: 7 }),
    makeSummary('scratch-1', { projectPath: '/tmp/s1', scratch: true, updatedAt: 4 }),
    makeSummary('scratch-2', { projectPath: '/tmp/s2', scratch: true, parentId: 'scratch-1' }),
  ]
  const byId = Object.fromEntries(sessions.map((s) => [s.id, s]))
  const asRecord = (list: SessionSummary[]) => Object.fromEntries(list.map((s) => [s.id, s]))

  it('gives the tree of a record of just the group sessions', () => {
    const withoutOwned = asRecord(sessions.filter((s) => s.id !== 'owned'))
    const multi = project('/proj/a', ['/proj/a', '/proj/a-extra'])
    const cases: [Record<string, SessionSummary>, Project | null, Project[]][] = [
      [withoutOwned, project('/proj/a'), [project('/proj/a'), project('/proj/b')]],
      [byId, project('/proj/a'), [project('/proj/a'), project('/proj/b')]],
      [byId, multi, [multi]],
      [byId, null, []],
    ]
    for (const [record, group, all] of cases) {
      const list = projectGroupSummaries(record, group, null, all)
      const expected = group
        ? projectSessionTree(asRecord(list), group, all)
        : sessionTree(asRecord(list), null, null)
      expect(expected.length).toBeGreaterThan(0)
      expect(groupSessionTree(list, group, null, all)).toEqual(expected)
    }
  })

  it('keeps the sessions of another project group out', () => {
    const list = projectGroupSummaries(byId, project('/proj/b'), null, [])
    const tree = groupSessionTree(list, project('/proj/b'), null, [])
    expect(tree.map((node) => node.summary.id)).toEqual(['elsewhere'])
  })
})

describe('session sorting and reordering', () => {
  const sA = makeSummary('s-a', { title: 'Beta', createdAt: 100, updatedAt: 500 })
  const sB = makeSummary('s-b', { title: 'Alpha', createdAt: 300, updatedAt: 200 })
  const sC = makeSummary('s-c', { title: 'Gamma', createdAt: 200, updatedAt: 400 })
  const sNew = makeSummary('s-new', { title: 'Delta', createdAt: 900, updatedAt: 900 })
  const byId = Object.fromEntries([sA, sB, sC].map((s) => [s.id, s]))
  const nodes = sessionTree(byId, '/proj/a')

  it('sorts rows by activity, created date, and natural name', () => {
    expect(sortedSidebarRows(nodes, [], 'activity').map((r) => r.id)).toEqual(['s-a', 's-c', 's-b'])
    expect(sortedSidebarRows(nodes, [], 'created').map((r) => r.id)).toEqual(['s-b', 's-c', 's-a'])
    expect(sortedSidebarRows(nodes, [], 'name', undefined, 'top', 'en').map((r) => r.id)).toEqual([
      's-b',
      's-a',
      's-c',
    ])
  })

  it('keeps custom order stable on activity updates and places new sessions at the top for projects', () => {
    const customOrder = ['s-c', 's-b', 's-a']
    const updatedById = {
      ...byId,
      's-a': { ...sA, updatedAt: 9999 },
      's-new': sNew,
    }
    const updatedNodes = sessionTree(updatedById, '/proj/a')
    expect(
      sortedSidebarRows(updatedNodes, [], 'custom', customOrder, 'top').map((r) => r.id),
    ).toEqual(['s-new', 's-c', 's-b', 's-a'])
  })

  it('appends newly pinned rows at the bottom when the Pinned group uses custom sort', () => {
    const p1 = makeSummary('p1', { pinnedAt: 10, updatedAt: 50 })
    const p2 = makeSummary('p2', { pinnedAt: 20, updatedAt: 90 })
    const p3 = makeSummary('p3', { pinnedAt: 30, updatedAt: 10 })
    const pinNodes = pinnedTree({ p1, p2, p3 })
    expect(
      sortedSidebarRows(pinNodes, [], 'custom', ['p2', 'p1'], 'bottom').map((r) => r.id),
    ).toEqual(['p2', 'p1', 'p3'])
  })

  it('computes reordered IDs and rejects invalid or no-op moves', () => {
    expect(reorderRowIds(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b'])
    expect(reorderRowIds(['a', 'b', 'c'], 'a', 'b', 'after')).toEqual(['b', 'a', 'c'])
    expect(reorderRowIds(['a', 'b', 'c'], 'a', 'b', 'before')).toBeNull()
    expect(reorderRowIds(['a', 'b', 'c'], 'b', 'a', 'after')).toBeNull()
    expect(reorderRowIds(['a', 'b', 'c'], 'a', 'a', 'before')).toBeNull()
    expect(reorderRowIds(['a', 'b', 'c'], 'missing', 'a', 'before')).toBeNull()
  })

  it('reflects project, No project, and Pinned sort modes in visibleOrder', () => {
    const p1 = makeSummary('p1', { pinnedAt: 10, updatedAt: 100 })
    const p2 = makeSummary('p2', { pinnedAt: 20, updatedAt: 300 })
    const np1 = makeSummary('np1', {
      scratch: true,
      projectPath: '/tmp/1',
      createdAt: 10,
      updatedAt: 500,
    })
    const np2 = makeSummary('np2', {
      scratch: true,
      projectPath: '/tmp/2',
      createdAt: 99,
      updatedAt: 100,
    })
    const allById = { ...byId, p1, p2, np1, np2 }
    const proj: Project = {
      path: '/proj/a',
      name: 'a',
      missing: false,
      lastOpenedAt: 0,
      sessionSort: 'custom',
      sessionOrder: ['s-c', 's-a', 's-b'],
    }
    const order = visibleOrder(
      { main: { kind: 'launch' }, collapsedProjects: {}, expandedParents: {} },
      allById,
      [proj],
      {},
      {
        '': {
          pinnedAt: null,
          sessionSort: 'created',
          pinnedSessionSort: 'custom',
          pinnedSessionOrder: ['p2', 'p1'],
        },
      },
    )
    expect(order).toEqual(['p2', 'p1', 'np2', 'np1', 's-c', 's-a', 's-b'])
  })

  it('orders pinned projects and their sessions according to pinnedProjectOrder', () => {
    const sA = makeSummary('sa', { projectPath: '/proj/a', updatedAt: 100 })
    const sB = makeSummary('sb', { projectPath: '/proj/b', updatedAt: 200 })
    const sC = makeSummary('sc', { projectPath: '/proj/c', updatedAt: 300 })
    const projA: Project = {
      path: '/proj/a',
      name: 'a',
      missing: false,
      lastOpenedAt: 0,
      pinnedAt: 10,
    }
    const projB: Project = {
      path: '/proj/b',
      name: 'b',
      missing: false,
      lastOpenedAt: 0,
      pinnedAt: 20,
    }
    const projC: Project = {
      path: '/proj/c',
      name: 'c',
      missing: false,
      lastOpenedAt: 0,
      pinnedAt: 30,
    }
    const order = visibleOrder(
      { main: { kind: 'launch' }, collapsedProjects: {}, expandedParents: {} },
      { sa: sA, sb: sB, sc: sC },
      [projA, projB, projC],
      {},
      {
        '': {
          pinnedAt: null,
          pinnedProjectOrder: ['/proj/b', '/proj/a'],
        },
      },
    )
    expect(order).toEqual(['sb', 'sa', 'sc'])
  })

  it('tracks regeneratingTitles per session and clears entries on remove (#3827)', () => {
    useSessionsStore.setState({ byId: { s1: makeSummary('s1') }, regeneratingTitles: {} })
    const store = useSessionsStore.getState()
    store.setRegeneratingTitle('s1', true)
    expect(useSessionsStore.getState().regeneratingTitles).toEqual({ s1: true })

    // No-op when setting the same state keeps reference stability.
    const refBefore = useSessionsStore.getState().regeneratingTitles
    store.setRegeneratingTitle('s1', true)
    expect(useSessionsStore.getState().regeneratingTitles).toBe(refBefore)

    store.remove('s1')
    expect(useSessionsStore.getState().regeneratingTitles).toEqual({})

    store.setRegeneratingTitle('s2', true)
    store.setRegeneratingTitle('s2', false)
    expect(useSessionsStore.getState().regeneratingTitles).toEqual({})
  })

  it('keeps unrelated project lists, bot trees, browser ids, and remote lists stable when a pinned session updates', () => {
    const store = useSessionsStore.getState()
    const pinned = makeSummary('pinned-1', {
      projectPath: '/work/pinned',
      pinnedAt: 10,
      status: 'running',
      updatedAt: 100,
    })
    const other = makeSummary('other-1', {
      projectPath: '/work/other',
      status: 'ready',
      updatedAt: 100,
    })
    const botWork = makeSummary('bot-work-1', {
      projectPath: '/work/bot',
      origin: 'bot_work',
      bot: { botId: 'bot-1' } as SessionSummary['bot'],
      status: 'ready',
      updatedAt: 100,
    })
    const child = makeSummary('child-1', {
      projectPath: '/work/other',
      parentId: 'other-1',
      origin: 'subagent',
    })

    store.setAll([pinned, other, botWork, child])
    const before = useSessionsStore.getState().byId

    const otherListBefore = projectSummaries(before, '/work/other')
    const botTreesBefore = botWorkTrees(before)
    const browserIdsBefore = activeBrowserIdsOf(before)
    const remoteBefore = remotePersistedSummaries(before)
    const runningKeyBefore = runningByHostKey(before)
    const otherChildrenBefore = childSummaries(before, 'other-1')
    const pinnedTreeBefore = pinnedTree(before)
    expect(pinnedTreeBefore).toHaveLength(1)

    store.upsert({ ...pinned, updatedAt: 200, title: 'pinned updated' })
    const after = useSessionsStore.getState().byId

    expect(projectSummaries(after, '/work/other')).toBe(otherListBefore)
    expect(botWorkTrees(after)).toBe(botTreesBefore)
    expect(activeBrowserIdsOf(after)).toBe(browserIdsBefore)
    expect(remotePersistedSummaries(after)).toBe(remoteBefore)
    expect(runningByHostKey(after)).toBe(runningKeyBefore)
    expect(childSummaries(after, 'other-1')).toBe(otherChildrenBefore)

    const pinnedTreeAfter = pinnedTree(after)
    expect(pinnedTreeAfter).not.toBe(pinnedTreeBefore)
    expect(pinnedTreeAfter[0]!.summary.title).toBe('pinned updated')

    expect(activeActivityTree(after).map((n) => n.summary.id)).toContain('pinned-1')
    expect(activeOverviewTree(after).map((n) => n.summary.id)).toContain('pinned-1')
    expect(activeOverviewTree(after).map((n) => n.summary.id)).toContain('bot-work-1')

    store.upsert({ ...pinned, updatedAt: 300, status: 'ready' })
    const done = useSessionsStore.getState().byId
    expect(runningByHostKey(done)).toBe('')
    expect(activeActivityTree(done)).toHaveLength(0)
  })
})
