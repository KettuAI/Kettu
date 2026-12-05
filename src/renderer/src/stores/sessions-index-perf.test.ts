import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  activeActivityTree,
  activeBrowserIdsOf,
  activeOverviewTree,
  botWorkTrees,
  childSummaries,
  pinnedTree,
  projectSummaries,
  remotePersistedSummaries,
  runningByHostKey,
  useSessionsStore,
} from './sessions'

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'claude-code',
    projectPath: '/work/a',
    scratch: false,
    title: overrides.id,
    status: 'ready',
    permissionCount: 0,
    attention: 'none',
    createdAt: 100,
    updatedAt: 100,
    pinnedAt: null,
    archivedAt: null,
    parentId: null,
    origin: 'user',
    branch: null,
    lastTurn: null,
    ...overrides,
  } as SessionSummary
}

describe('SessionIndex incremental maintenance', () => {
  it('keeps unrelated project lists, bot trees, browser ids, and remote lists stable when a pinned session updates', () => {
    const store = useSessionsStore.getState()
    const pinned = makeSession({
      id: 'pinned-1',
      projectPath: '/work/pinned',
      pinnedAt: 10,
      status: 'running',
      updatedAt: 100,
    })
    const other = makeSession({
      id: 'other-1',
      projectPath: '/work/other',
      status: 'ready',
      updatedAt: 100,
    })
    const botWork = makeSession({
      id: 'bot-work-1',
      projectPath: '/work/bot',
      origin: 'bot_work',
      bot: { botId: 'bot-1' } as SessionSummary['bot'],
      status: 'ready',
      updatedAt: 100,
    })
    const child = makeSession({
      id: 'child-1',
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

    // 置顶会话原地流式心跳更新：不能再退化为全表重建！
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

    // 活跃树与总览树也能正确同步增量更新。
    expect(activeActivityTree(after).map((n) => n.summary.id)).toContain('pinned-1')
    expect(activeOverviewTree(after).map((n) => n.summary.id)).toContain('pinned-1')
    expect(activeOverviewTree(after).map((n) => n.summary.id)).toContain('bot-work-1')

    // 置顶会话运行结束后，runningByHostKey 精确更新、活跃树自动移除。
    store.upsert({ ...pinned, updatedAt: 300, status: 'ready' })
    const done = useSessionsStore.getState().byId
    expect(runningByHostKey(done)).toBe('')
    expect(activeActivityTree(done)).toHaveLength(0)
  })
})
