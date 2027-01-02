import { describe, expect, it } from 'vitest'
import en from './locales/en/settings.json'
import zh from './locales/zh-CN/settings.json'
import {
  autoArchiveRefusalMessage,
  checkAutoArchivePolicy,
  collectCandidateTreeIds,
  collectFinishedArchivableIds,
  DEFAULT_AUTO_ARCHIVE_SETTINGS,
  isFinishedArchivableSession,
  shouldAutoArchiveFinishedBotWork,
  type BotWorkAutoArchiveInput,
  type FinishedCandidateNode,
  type FinishedCandidateSummary,
} from './session-auto-archive'

function summary(overrides: Partial<FinishedCandidateSummary> = {}): FinishedCandidateSummary {
  return {
    id: 'sess-1',
    origin: 'user',
    parentId: null,
    status: 'ready',
    archivedAt: null,
    pinnedAt: null,
    permissionCount: 0,
    directPermissionCount: 0,
    stillRunning: null,
    lastTurn: { reason: 'end_turn', endedAt: 1000, workedMs: 500 },
    ...overrides,
  }
}

describe('session auto-archive policy (#4923)', () => {
  it('defaults finishedSessions to on and finishedBotWork to off', () => {
    expect(DEFAULT_AUTO_ARCHIVE_SETTINGS).toEqual({
      finishedSessions: true,
      finishedBotWork: false,
    })
  })

  it('gates bot_work and top-level user sessions independently while keeping delegated child cleanup working', () => {
    // Default settings (finishedSessions on, finishedBotWork off): blocks bot_work and allows top-level user sessions
    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: false, reason: 'bot_work_disabled' })
    expect(autoArchiveRefusalMessage('bot_work_disabled', 'Bot task')).toContain(
      'Settings > Bots > Work sessions > Auto-archive finished Bot work sessions',
    )
    expect(autoArchiveRefusalMessage('bot_work_disabled', 'Bot task')).toContain(
      'conversation.auto-archive-finished-bot-work',
    )

    expect(
      checkAutoArchivePolicy({
        origin: 'user',
        parentId: null,
        startedBy: null,
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: true })

    // Explicitly turning off finishedSessions blocks top-level user sessions
    expect(
      checkAutoArchivePolicy({
        origin: 'user',
        parentId: null,
        startedBy: null,
        settings: { finishedSessions: false, finishedBotWork: false },
      }),
    ).toEqual({ allowed: false, reason: 'user_session_disabled' })
    expect(autoArchiveRefusalMessage('user_session_disabled', 'Fix bug')).toContain(
      'Settings > Agents > Sessions agents start > Allow agents to archive sessions',
    )
    expect(autoArchiveRefusalMessage('user_session_disabled', 'Fix bug')).toContain(
      'conversation.auto-archive-finished-sessions',
    )
    expect(autoArchiveRefusalMessage('user_session_disabled', 'Fix bug')).toContain(
      'Sub-sessions an agent started itself are not affected',
    )
    expect(en.conversation.autoArchiveFinishedSessions.description).toContain(
      'Sub-sessions an agent started itself are not affected.',
    )
    expect(zh.conversation.autoArchiveFinishedSessions.description).toContain(
      '智能体自己派出的子会话不受影响',
    )

    // Delegated non-bot_work child session remains archivable by its parent
    expect(
      checkAutoArchivePolicy({
        origin: 'user',
        parentId: 'coord-1',
        startedBy: 'coord-1',
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: true })

    // Enabling bot_work allows bot_work without opening top-level user sessions
    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        settings: { finishedSessions: false, finishedBotWork: true },
      }),
    ).toEqual({ allowed: true })

    expect(
      checkAutoArchivePolicy({
        origin: 'user',
        parentId: null,
        startedBy: null,
        settings: { finishedSessions: false, finishedBotWork: true },
      }),
    ).toEqual({ allowed: false, reason: 'user_session_disabled' })

    // Enabling finishedSessions allows top-level user session
    expect(
      checkAutoArchivePolicy({
        origin: 'user',
        parentId: null,
        startedBy: null,
        settings: { finishedSessions: true, finishedBotWork: false },
      }),
    ).toEqual({ allowed: true })

    // Explicit owning-Bot tool archive allows bot_private when finishedBotWork is off,
    // while keeping project-visible, unknown-visibility, and non-explicit archives blocked.
    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        botWorkVisibility: 'bot_private',
        explicitBotArchive: true,
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: true })

    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        botWorkVisibility: 'project',
        explicitBotArchive: true,
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: false, reason: 'bot_work_disabled' })

    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        explicitBotArchive: true,
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: false, reason: 'bot_work_disabled' })

    expect(
      checkAutoArchivePolicy({
        origin: 'bot_work',
        parentId: null,
        startedBy: 'bot-main',
        botWorkVisibility: 'bot_private',
        explicitBotArchive: false,
        settings: DEFAULT_AUTO_ARCHIVE_SETTINGS,
      }),
    ).toEqual({ allowed: false, reason: 'bot_work_disabled' })
  })

  it('collects only finished, unpinned, idle archivable sessions for one-click Archive finished', () => {
    const nodes: FinishedCandidateNode[] = [
      { summary: summary({ id: 'done-user' }), children: [] },
      {
        summary: summary({ id: 'done-bot', origin: 'bot_work', status: 'closed' }),
        children: [],
      },
      { summary: summary({ id: 'pinned-done', pinnedAt: 500 }), children: [] },
      { summary: summary({ id: 'blank-fresh', lastTurn: null }), children: [] },
      { summary: summary({ id: 'running-user', status: 'running' }), children: [] },
      { summary: summary({ id: 'waiting-perm', permissionCount: 1 }), children: [] },
      {
        summary: summary({ id: 'bg-running', stillRunning: { commands: 1 } as never }),
        children: [],
      },
      {
        summary: summary({ id: 'parent-with-busy-child' }),
        children: [
          {
            summary: summary({
              id: 'busy-child',
              parentId: 'parent-with-busy-child',
              status: 'running',
            }),
            children: [],
          },
        ],
      },
      {
        summary: summary({ id: 'parent-with-done-child' }),
        children: [
          {
            summary: summary({ id: 'done-child', parentId: 'parent-with-done-child' }),
            children: [],
          },
        ],
      },
      { summary: summary({ id: 'task-step', origin: 'task' }), children: [] },
    ]

    expect(isFinishedArchivableSession(summary({ id: 'done-user' }))).toBe(true)
    expect(isFinishedArchivableSession(summary({ id: 'blank-fresh', lastTurn: null }))).toBe(false)
    expect(collectFinishedArchivableIds(nodes)).toEqual([
      'done-user',
      'done-bot',
      'parent-with-done-child',
    ])
    expect(
      collectFinishedArchivableIds(nodes, {
        isActiveBotWork: (id) => id === 'done-bot',
      }),
    ).toEqual(['done-user', 'parent-with-done-child'])
  })

  it('skips sessions whose own tree or unarchived subagents have running work such as busy terminals (#7541)', () => {
    const nodes: FinishedCandidateNode[] = [
      { summary: summary({ id: 'idle-top' }), children: [] },
      { summary: summary({ id: 'busy-top' }), children: [] },
      {
        summary: summary({ id: 'parent-busy-child' }),
        children: [
          {
            summary: summary({ id: 'child-busy-terminal', parentId: 'parent-busy-child' }),
            children: [],
          },
        ],
      },
      {
        summary: summary({ id: 'parent-busy-subagent' }),
        children: [],
        subagents: [
          {
            id: 'sub-busy-terminal',
            status: 'ready',
            archivedAt: null,
            permissionCount: 0,
            stillRunning: null,
          },
        ],
      },
      {
        summary: summary({ id: 'parent-archived-subagent' }),
        children: [],
        subagents: [
          {
            id: 'sub-archived',
            status: 'ready',
            archivedAt: 999,
            permissionCount: 0,
            stillRunning: null,
          },
        ],
      },
    ]

    const busyIds = new Set([
      'busy-top',
      'child-busy-terminal',
      'sub-busy-terminal',
      'sub-archived',
    ])
    expect(collectCandidateTreeIds(nodes)).toEqual(
      new Set([
        'idle-top',
        'busy-top',
        'parent-busy-child',
        'child-busy-terminal',
        'parent-busy-subagent',
        'sub-busy-terminal',
        'parent-archived-subagent',
        'sub-archived',
      ]),
    )
    expect(
      isFinishedArchivableSession(summary({ id: 'busy-top' }), {
        hasRunningWork: (id) => busyIds.has(id),
      }),
    ).toBe(false)
    expect(
      collectFinishedArchivableIds(nodes, {
        hasRunningWork: (id) => busyIds.has(id),
      }),
    ).toEqual(['idle-top', 'parent-archived-subagent'])
  })

  it('evaluates host-side auto-archive eligibility for finished Bot work sessions (#7038)', () => {
    const base = (overrides: Partial<BotWorkAutoArchiveInput> = {}): BotWorkAutoArchiveInput => ({
      enabled: true,
      visibility: 'bot_private',
      status: 'delivered',
      sourceKind: 'main',
      archivedAt: null,
      sessionId: 'work-1',
      hasWorktree: false,
      worktreeCleaned: true,
      reportPending: false,
      lifecycleBusy: false,
      hasOpenChildWork: false,
      sessionBlocked: false,
      ...overrides,
    })

    // Eligible: finished private read-only / no-worktree work with setting enabled
    expect(shouldAutoArchiveFinishedBotWork(base())).toBe(true)

    // Blocked for project-visible collaborative work sessions (#13808)
    expect(shouldAutoArchiveFinishedBotWork(base({ visibility: 'project' }))).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({ visibility: 'project', hasWorktree: true, worktreeCleaned: true }),
      ),
    ).toBe(false)

    // Blocked when setting is off, non-delivered, routine, already archived, superseded, or missing session
    expect(shouldAutoArchiveFinishedBotWork(base({ enabled: false }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ status: 'running' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ status: 'failed' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ status: 'cancelled' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ status: 'expired' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ sourceKind: 'routine' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ archivedAt: 1234 }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ supersededBy: 'req-2' }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ sessionId: null }))).toBe(false)

    // Blocked while reporting, lifecycle transitions, child work, or session holds/activity remain
    expect(shouldAutoArchiveFinishedBotWork(base({ reportPending: true }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ lifecycleBusy: true }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ hasOpenChildWork: true }))).toBe(false)
    expect(shouldAutoArchiveFinishedBotWork(base({ sessionBlocked: true }))).toBe(false)

    // Worktree without delivery: waits until unchanged worktree is removed
    expect(
      shouldAutoArchiveFinishedBotWork(base({ hasWorktree: true, worktreeCleaned: false })),
    ).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(base({ hasWorktree: true, worktreeCleaned: true })),
    ).toBe(true)

    // Worktree with delivery: blocked while pending review, held, stuck, running step, or uncleaned
    const deliveryBase = {
      summary: 'Fix bug',
      checks: [{ name: 'Tests', ok: true }],
      checksMs: 1000,
      rule: 'merge to dev',
      steps: [{ kind: 'merge' as const, state: 'done' as const, into: 'dev' }],
      base: 'dev',
      added: 5,
      removed: 2,
      files: 1,
      reportedAt: 1000,
    }
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase, rule: null, steps: [] },
        }),
      ),
    ).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase, held: true, steps: [{ kind: 'merge', state: 'todo' }] },
        }),
      ),
    ).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: {
            ...deliveryBase,
            steps: [{ kind: 'ci', state: 'running' }],
          },
        }),
      ),
    ).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase },
        }),
      ),
    ).toBe(false)

    // Merged & cleaned, or discarded & cleaned, is eligible for private work only
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase, cleanedAt: 2000 },
        }),
      ),
    ).toBe(true)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          visibility: 'project',
          hasWorktree: true,
          delivery: { ...deliveryBase, cleanedAt: 2000 },
        }),
      ),
    ).toBe(false)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase, choice: 'discard', steps: [], cleanedAt: 2000 },
        }),
      ),
    ).toBe(true)
    expect(
      shouldAutoArchiveFinishedBotWork(
        base({
          hasWorktree: true,
          delivery: { ...deliveryBase, choice: 'discard', steps: [] },
        }),
      ),
    ).toBe(false)
  })
})
