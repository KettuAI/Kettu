import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  BOARD_SECTION_IDS,
  STATUS_PRIORITY_TIER,
  normalizeBoardSectionOrder,
  partitionBoardStatusItems,
} from '@shared/board'
import type { Issue, PullRequest } from '@shared/git'

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
}))

import {
  boardChildActivity,
  boardChildKeys,
  boardChildren,
  boardSubagents,
  detectDrawerAutoPeek,
  isBoardChild,
  snapshotPartitions,
} from './board-model'
import { classifyIssue, classifyPullRequest } from './status-model'

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/proj/a',
    scratch: false,
    title: id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 100,
    updatedAt: 100,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

describe('board child selection and activity (#2918)', () => {
  it('includes unarchived user child sessions and sub-agents under the parent', () => {
    const parent = summary('parent')
    const startedChild = summary('child-user', {
      parentId: 'parent',
      origin: 'user',
      status: 'running',
      agentId: 'codex',
    })
    const subagent = summary('child-subagent', {
      parentId: 'parent',
      origin: 'subagent',
      status: 'running',
    })
    const archivedRunning = summary('child-archived', {
      parentId: 'parent',
      origin: 'user',
      status: 'running',
      archivedAt: 500,
    })
    const archivedSubagent = summary('subagent-archived', {
      parentId: 'parent',
      origin: 'subagent',
      status: 'running',
      archivedAt: 500,
    })
    const preparedDraft = summary('child-prepared', {
      parentId: 'parent',
      origin: 'user',
      status: 'starting',
      prepared: { config: [], notices: [], openedAt: 100 },
    })
    const otherParentChild = summary('other-child', {
      parentId: 'other-parent',
      origin: 'user',
      status: 'running',
    })
    const grandchild = summary('grandchild', {
      parentId: 'child-user',
      origin: 'subagent',
      status: 'running',
    })
    const routineChild = summary('routine-child', {
      parentId: 'parent',
      origin: 'routine',
      status: 'running',
    })

    const byId = Object.fromEntries(
      [
        parent,
        startedChild,
        subagent,
        archivedRunning,
        archivedSubagent,
        preparedDraft,
        otherParentChild,
        grandchild,
        routineChild,
      ].map((item) => [item.id, item]),
    )

    expect(isBoardChild(startedChild, 'parent')).toBe(true)
    expect(isBoardChild(subagent, 'parent')).toBe(true)
    expect(isBoardChild(archivedRunning, 'parent')).toBe(false)
    expect(isBoardChild(preparedDraft, 'parent')).toBe(false)
    expect(isBoardChild(routineChild, 'parent')).toBe(false)

    expect(boardChildren(byId, 'parent').map((child) => child.id)).toEqual([
      'child-user',
      'child-subagent',
    ])
    expect(boardChildActivity(byId, 'parent')).toEqual({ running: 2, needs: 0 })
    expect(boardChildKeys(byId, 'parent')).toEqual([
      'agent:child-user:running',
      'agent:child-subagent:running',
    ])
  })

  it('counts waiting user child sessions under needs rather than running', () => {
    const byId: Record<string, SessionSummary> = {
      waiting: summary('waiting', {
        parentId: 'parent',
        origin: 'user',
        status: 'awaiting_permission',
      }),
      starting: summary('starting', {
        parentId: 'parent',
        origin: 'user',
        status: 'starting',
      }),
      done: summary('done', {
        parentId: 'parent',
        origin: 'user',
        status: 'ready',
      }),
    }

    expect(boardChildActivity(byId, 'parent')).toEqual({ running: 1, needs: 1 })
    expect(boardChildKeys(byId, 'parent')).toEqual([
      'agent:waiting:needs',
      'agent:starting:running',
    ])
  })

  it('deduplicates repeated child entries and orders waiting before running and finished', () => {
    const finished = summary('done', {
      parentId: 'parent',
      origin: 'user',
      status: 'ready',
      createdAt: 10,
      updatedAt: 50,
    })
    const running = summary('run', {
      parentId: 'parent',
      origin: 'subagent',
      status: 'running',
      createdAt: 20,
      updatedAt: 20,
    })
    const waiting = summary('wait', {
      parentId: 'parent',
      origin: 'user',
      status: 'awaiting_permission',
      createdAt: 15,
      updatedAt: 30,
    })

    const ordered = boardSubagents([finished, running, running, waiting, finished])
    expect(ordered.map((child) => child.id)).toEqual(['wait', 'run', 'done'])
  })
})

describe('board status priority tiers and folding (#3059)', () => {
  it('orders items by (priorityTier DESC, updatedAt DESC) and folds overflow + settled items', () => {
    const items = [
      { id: 'settled-new', priorityTier: STATUS_PRIORITY_TIER.SETTLED, updatedAt: 999 },
      { id: 'backlog-1', priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG, updatedAt: 10 },
      { id: 'backlog-2', priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG, updatedAt: 20 },
      { id: 'backlog-3', priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG, updatedAt: 30 },
      { id: 'backlog-4', priorityTier: STATUS_PRIORITY_TIER.OPEN_BACKLOG, updatedAt: 40 },
      { id: 'attention-old', priorityTier: STATUS_PRIORITY_TIER.ATTENTION, updatedAt: 5 },
      { id: 'attention-new', priorityTier: STATUS_PRIORITY_TIER.ATTENTION, updatedAt: 50 },
      { id: 'live-1', priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION, updatedAt: 1 },
      { id: 'live-2', priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION, updatedAt: 2 },
      { id: 'live-3', priorityTier: STATUS_PRIORITY_TIER.LIVE_ACTION, updatedAt: 3 },
    ]

    const { visible, folded } = partitionBoardStatusItems(items, 8)
    expect(visible.map((item) => item.id)).toEqual([
      'live-3',
      'live-2',
      'live-1',
      'attention-new',
      'attention-old',
      'backlog-4',
      'backlog-3',
      'backlog-2',
    ])
    expect(folded.map((item) => item.id)).toEqual(['backlog-1', 'settled-new'])
  })

  it('classifies PR and Issue states into their bounded priority tiers', () => {
    const basePr: PullRequest = {
      url: 'https://github.com/KettuAI/Kettu/pull/1',
      owner: 'KettuAI',
      repo: 'Kettu',
      number: 1,
      title: 'Test',
      state: 'open',
      head: 'feat/x',
      base: 'main',
      checks: { state: 'passing', passed: 2, failed: 0, pending: 0, runs: [] },
      review: 'approved',
      mergeable: 'clean',
      updatedAt: 100,
      author: null,
      createdAt: 50,
      mergedAt: null,
      closedAt: null,
      additions: 10,
      deletions: 2,
      changedFiles: 1,
    }
    expect(
      classifyPullRequest({ ...basePr, checks: { ...basePr.checks, state: 'pending' } }),
    ).toMatchObject({
      stateKey: 'checking',
      priorityTier: 4,
    })
    expect(classifyPullRequest(basePr)).toMatchObject({ stateKey: 'ready', priorityTier: 4 })
    expect(
      classifyPullRequest({ ...basePr, checks: { ...basePr.checks, state: 'failing' } }),
    ).toMatchObject({
      stateKey: 'failed',
      priorityTier: 3,
      badgeDot: true,
    })
    expect(classifyPullRequest({ ...basePr, review: 'changes_requested' })).toMatchObject({
      stateKey: 'rejected',
      priorityTier: 3,
    })
    expect(classifyPullRequest({ ...basePr, mergeable: 'conflicting' })).toMatchObject({
      stateKey: 'conflict',
      priorityTier: 3,
    })
    expect(classifyPullRequest({ ...basePr, state: 'draft' })).toMatchObject({
      stateKey: 'draft',
      priorityTier: 2,
    })
    expect(classifyPullRequest({ ...basePr, state: 'merged' })).toMatchObject({
      stateKey: 'merged',
      priorityTier: 1,
    })

    const baseIssue: Issue = {
      url: 'https://github.com/KettuAI/Kettu/issues/2',
      owner: 'KettuAI',
      repo: 'Kettu',
      number: 2,
      title: 'Issue',
      state: 'open',
      author: null,
      labels: [],
      labelCount: 0,
      comments: 0,
      createdAt: 10,
      closedAt: null,
      closedBy: null,
    }
    expect(classifyIssue({ ...baseIssue, planningStatus: 'In progress' })).toMatchObject({
      stateKey: 'in_progress',
      priorityTier: 4,
      markTone: 'success',
    })
    expect(classifyIssue({ ...baseIssue, planningStatus: 'In review' })).toMatchObject({
      stateKey: 'in_review',
      priorityTier: 4,
      markTone: 'success',
    })
    expect(
      classifyIssue({ ...baseIssue, labels: [{ name: 'blocked', color: 'ffffff' }] }),
    ).toMatchObject({
      stateKey: 'open',
      priorityTier: 2,
      markTone: 'success',
    })
    expect(classifyIssue(baseIssue)).toMatchObject({
      stateKey: 'open',
      priorityTier: 2,
      markTone: 'success',
    })
    expect(classifyIssue({ ...baseIssue, state: 'completed' })).toMatchObject({
      stateKey: 'completed',
      priorityTier: 1,
      tone: 'merged',
      markTone: 'merged',
    })
    expect(
      classifyIssue({ ...baseIssue, state: 'not_planned', stateReason: 'duplicate' }),
    ).toMatchObject({
      stateKey: 'duplicate',
      priorityTier: 1,
      markTone: 'draft',
    })
  })

  it('normalizes persisted board section orders safely', () => {
    expect(normalizeBoardSectionOrder(['status', 'agents', 'invalid', 'status'])).toEqual([
      'git',
      'status',
      'agents',
      'terminals',
      'artifacts',
    ])
    expect(normalizeBoardSectionOrder(null)).toEqual([...BOARD_SECTION_IDS])
  })
})

describe('detectDrawerAutoPeek and snapshotPartitions (#3500)', () => {
  const emptyKeys = { shown: [], folded: [] }

  it('skips auto-peek while a section is loading or before its baseline stabilizes', () => {
    const loadingBaseline = snapshotPartitions(
      {
        agents: emptyKeys,
        terminals: emptyKeys,
        status: { shown: ['pr-1'], folded: [] },
        artifacts: emptyKeys,
      },
      { status: false },
    )
    expect(loadingBaseline.status).toBeNull()

    // While still loading (ready: false), moving items never triggers auto-peek.
    expect(
      detectDrawerAutoPeek(
        snapshotPartitions({
          agents: emptyKeys,
          terminals: emptyKeys,
          status: { shown: ['pr-1'], folded: [] },
          artifacts: emptyKeys,
        }),
        {
          agents: emptyKeys,
          terminals: emptyKeys,
          status: { shown: [], folded: ['pr-1'] },
          artifacts: emptyKeys,
        },
        { ready: { status: false } },
      ),
    ).toEqual([])

    // Transitioning from null baseline (loading) to loaded establishes baseline without peeking.
    expect(
      detectDrawerAutoPeek(
        loadingBaseline,
        {
          agents: emptyKeys,
          terminals: emptyKeys,
          status: { shown: ['pr-2'], folded: ['pr-1'] },
          artifacts: emptyKeys,
        },
        { ready: { status: true }, sectionOpen: { status: true } },
      ),
    ).toEqual([])
  })

  it('respects collapsed parent sections and manually toggled drawers while preserving open-section auto-peek', () => {
    const baseline = snapshotPartitions({
      agents: { shown: ['ag-1'], folded: [] },
      terminals: emptyKeys,
      status: { shown: ['pr-1'], folded: [] },
      artifacts: emptyKeys,
    })
    const next = {
      agents: { shown: [], folded: ['ag-1'] },
      terminals: emptyKeys,
      status: { shown: [], folded: ['pr-1'] },
      artifacts: emptyKeys,
    }

    // Collapsed Status section must not auto-peek, while expanded Agents still auto-peeks.
    expect(
      detectDrawerAutoPeek(baseline, next, {
        ready: { agents: true, status: true },
        sectionOpen: { agents: true, status: false },
      }),
    ).toEqual(['agents'])

    // Manually collapsed or manually expanded `+N` drawer skips auto-peek.
    expect(
      detectDrawerAutoPeek(baseline, next, {
        ready: { agents: true, status: true },
        sectionOpen: { agents: true, status: true },
        historyOpen: { status: false, agents: true },
      }),
    ).toEqual([])

    // Open section with untouched drawer still auto-peeks on a real shown -> folded transition.
    expect(
      detectDrawerAutoPeek(baseline, next, {
        ready: { agents: true, status: true },
        sectionOpen: { agents: true, status: true },
        historyOpen: {},
      }),
    ).toEqual(['agents', 'status'])
  })
})
