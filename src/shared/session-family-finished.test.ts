import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import {
  FINISHED_FILTER_THRESHOLD,
  FINISHED_PAGE_SIZE,
  archivableFinishedCount,
  currentAndAncestorIds,
  familyMemberStatus,
  filterFinishedSubagents,
  isActiveFamilyMemberStatus,
  isFinishedFamilyMember,
  paginateFinishedSubagents,
  partitionFamilyMembers,
  type SessionFamilyMemberLike,
} from './session-family-finished'

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/workspace/demo',
    title: id,
    description: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    lastViewedAt: 1_000,
    archivedAt: null,
    parentId: null,
    origin: 'user',
    status: 'ready',
    permissionCount: 0,
    phase: null,
    stillRunning: null,
    branch: null,
    worktree: null,
    agentWorktree: null,
    pinnedAt: null,
    pinScope: null,
    scratch: false,
    prepared: false,
    interrupted: null,
    bot: null,
    routine: null,
    task: null,
    hostId: null,
    ...overrides,
  } as SessionSummary
}

function toMembers(
  summaries: readonly SessionSummary[],
  currentId: string,
): SessionFamilyMemberLike[] {
  const byId = new Map(summaries.map((s) => [s.id, s]))
  const current = byId.get(currentId)!
  const root = summaries[0]!
  const depthOf = (summary: SessionSummary): number => {
    let depth = 0
    let cursor: SessionSummary | undefined = summary
    const seen = new Set<string>()
    while (cursor?.parentId && byId.has(cursor.parentId) && !seen.has(cursor.id)) {
      seen.add(cursor.id)
      depth++
      cursor = byId.get(cursor.parentId)
    }
    return depth
  }
  return summaries.map((summary) => {
    const isCurrent = summary.id === currentId
    return {
      summary,
      depth: depthOf(summary),
      isRoot: summary.id === root.id,
      isCurrent,
      isDirectParent: current.parentId === summary.id,
      status: familyMemberStatus(summary, isCurrent),
    }
  })
}

describe('session family Finished folding (#3999)', () => {
  it('classifies only running, waiting, starting, and background as active statuses', () => {
    expect(isActiveFamilyMemberStatus('running')).toBe(true)
    expect(isActiveFamilyMemberStatus('waiting')).toBe(true)
    expect(isActiveFamilyMemberStatus('starting')).toBe(true)
    expect(isActiveFamilyMemberStatus('background')).toBe(true)
    expect(isActiveFamilyMemberStatus('idle')).toBe(false)
    expect(isActiveFamilyMemberStatus('error')).toBe(false)
    expect(isActiveFamilyMemberStatus('auth')).toBe(false)
    expect(isActiveFamilyMemberStatus('unread')).toBe(false)

    expect(isFinishedFamilyMember({ isRoot: true, status: 'idle' })).toBe(false)
    expect(isFinishedFamilyMember({ isRoot: false, status: 'idle' })).toBe(true)
    expect(isFinishedFamilyMember({ isRoot: false, status: 'error' })).toBe(true)
    expect(isFinishedFamilyMember({ isRoot: false, status: 'running' })).toBe(false)
  })

  it('counts as waiting only what the user can answer in the member itself (#10216)', () => {
    const status = (overrides: Partial<SessionSummary>) =>
      familyMemberStatus(makeSummary('one', overrides), false)
    const asked = { permissionCount: 1, attention: 'permission' } as const
    expect(status(asked)).toBe('waiting')
    expect(status({ status: 'awaiting_permission' })).toBe('waiting')
    // A Bot answers for its work session's tools, but not for what only the user can allow.
    const work = { ...asked, origin: 'bot_work' } as const
    expect(status({ ...work, status: 'awaiting_permission' })).toBe('running')
    expect(status(work)).toBe('running')
    expect(status({ ...work, directPermissionCount: 1 })).toBe('waiting')
    // A folder question waits where its card is.
    expect(status({ attention: 'permission', folderAsk: 'here' })).toBe('waiting')
    expect(status({ attention: 'permission', folderAsk: 'here', origin: 'bot_work' })).toBe(
      'waiting',
    )
    expect(status({ attention: 'permission', folderAsk: 'below' })).toBe('idle')
    expect(status({ ...asked, folderAsk: 'below' })).toBe('waiting')
  })

  it('folds idle/failed/interrupted/unread sub-sessions and sub-agents while keeping root, active, current, and ancestors in primary', () => {
    const root = makeSummary('root', { createdAt: 100, updatedAt: 100 })
    const runningChild = makeSummary('running-child', {
      parentId: 'root',
      status: 'running',
      createdAt: 101,
      updatedAt: 500,
    })
    const waitingChild = makeSummary('waiting-child', {
      parentId: 'root',
      status: 'awaiting_permission',
      permissionCount: 1,
      createdAt: 102,
      updatedAt: 501,
    })
    const startingChild = makeSummary('starting-child', {
      parentId: 'root',
      status: 'starting',
      createdAt: 103,
      updatedAt: 502,
    })
    const backgroundChild = makeSummary('bg-child', {
      parentId: 'root',
      stillRunning: { subagents: 0, commands: 1, reportsBack: false },
      createdAt: 104,
      updatedAt: 503,
    })
    const idleSubSession = makeSummary('idle-subsession', {
      parentId: 'root',
      status: 'ready',
      createdAt: 105,
      updatedAt: 400,
    })
    const failedSubSession = makeSummary('failed-subsession', {
      parentId: 'root',
      status: 'failed',
      attention: 'error',
      createdAt: 106,
      updatedAt: 410,
    })
    const interruptedSubSession = makeSummary('interrupted-subsession', {
      parentId: 'root',
      status: 'closed',
      createdAt: 107,
      updatedAt: 420,
    })
    const unreadSubSession = makeSummary('unread-subsession', {
      parentId: 'root',
      status: 'ready',
      attention: 'unread',
      createdAt: 108,
      updatedAt: 430,
    })
    const idleSubagent = makeSummary('idle-subagent', {
      parentId: 'root',
      origin: 'subagent',
      status: 'ready',
      createdAt: 109,
      updatedAt: 440,
    })
    const failedSubagent = makeSummary('failed-subagent', {
      parentId: 'root',
      origin: 'subagent',
      status: 'failed',
      attention: 'error',
      createdAt: 110,
      updatedAt: 450,
    })

    const ancestor = makeSummary('ancestor-idle', {
      parentId: 'root',
      status: 'ready',
      createdAt: 111,
      updatedAt: 300,
    })
    const currentLeaf = makeSummary('current-leaf-failed', {
      parentId: 'ancestor-idle',
      status: 'failed',
      attention: 'error',
      createdAt: 112,
      updatedAt: 310,
    })
    const siblingFinished = makeSummary('sibling-finished', {
      parentId: 'ancestor-idle',
      status: 'ready',
      createdAt: 113,
      updatedAt: 320,
    })

    const summaries = [
      root,
      runningChild,
      waitingChild,
      startingChild,
      backgroundChild,
      idleSubSession,
      failedSubSession,
      interruptedSubSession,
      unreadSubSession,
      idleSubagent,
      failedSubagent,
      ancestor,
      currentLeaf,
      siblingFinished,
    ]
    const members = toMembers(summaries, currentLeaf.id)
    const partition = partitionFamilyMembers(members)
    const primaryIds = partition.primary.map((m) => m.summary.id)
    const finishedIds = partition.finished.map((m) => m.summary.id)

    expect(primaryIds).toContain('root')
    expect(primaryIds).toContain('running-child')
    expect(primaryIds).toContain('waiting-child')
    expect(primaryIds).toContain('starting-child')
    expect(primaryIds).toContain('bg-child')
    expect(primaryIds).toContain('ancestor-idle')
    expect(primaryIds).toContain('current-leaf-failed')
    expect(primaryIds).toHaveLength(7)

    expect(finishedIds).toEqual([
      'failed-subagent',
      'idle-subagent',
      'unread-subsession',
      'interrupted-subsession',
      'failed-subsession',
      'idle-subsession',
      'sibling-finished',
    ])

    expect(archivableFinishedCount(partition.finished)).toBe(5)
    expect(
      archivableFinishedCount([
        ...partition.finished,
        { summary: makeSummary('already-archived', { parentId: 'root', archivedAt: 9_999 }) },
      ]),
    ).toBe(5)
    expect(currentAndAncestorIds({ current: currentLeaf, members })).toEqual([
      'current-leaf-failed',
      'ancestor-idle',
      'root',
    ])
  })

  it('supports >8 filter threshold and 10-row paging with ~40 mixed children', () => {
    const root = makeSummary('root', { createdAt: 1, updatedAt: 1 })
    const children: SessionSummary[] = []
    for (let i = 0; i < 40; i++) {
      const isRunning = i < 4
      const isSubagent = i >= 24
      const isFailed = !isRunning && i % 5 === 0
      children.push(
        makeSummary(`child-${i}`, {
          parentId: 'root',
          title: isSubagent ? `Subagent task ${i}` : `Subsession task ${i}`,
          origin: isSubagent ? 'subagent' : 'user',
          status: isRunning ? 'running' : isFailed ? 'failed' : 'ready',
          attention: isFailed ? 'error' : undefined,
          createdAt: 100 + i,
          updatedAt: 1_000 + i,
        }),
      )
    }

    const members = toMembers([root, ...children], root.id)
    const partition = partitionFamilyMembers(members)
    expect(partition.primary).toHaveLength(5)
    expect(partition.finished).toHaveLength(36)
    expect(partition.finished.length).toBeGreaterThan(FINISHED_FILTER_THRESHOLD)

    const page1 = paginateFinishedSubagents(partition.finished, FINISHED_PAGE_SIZE)
    expect(page1.visible).toHaveLength(10)
    expect(page1.remainingCount).toBe(26)

    const filtered = filterFinishedSubagents(
      partition.finished,
      'subsession',
      (s) => s.title ?? s.id,
    )
    expect(filtered).toHaveLength(20)
  })
})
