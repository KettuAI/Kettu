import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import { filterGrantedBotSessions, type BotSessionMentionCandidate } from './bot-session-mentions'
import { isSessionSearchable } from './global-search'
import { SESSION_SETTLE_FEATURE } from './remote/protocol'
import {
  canSettleSession,
  formatSearchSessionTrailing,
  hostAdvertisesSessionSettle,
  isSessionSettled,
  isSessionTreeWaitingForApproval,
  isSessionWaitingForApproval,
  partitionSettledRows,
  readExpandedSettled,
  supportsSessionSettle,
} from './session-settle'
import {
  resolveSidebarGroupRows,
  type SightSessionNode,
  type SightSidebarRow,
} from './sidebar-drafts'

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    agentId: 'claude-code',
    projectPath: '/workspace/alpha',
    scratch: false,
    title: 'Session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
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
    settledAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

describe('session-settle capability gate and helpers (#3439)', () => {
  it('gates settle capability across local desktop, web, older, and offline remote hosts', () => {
    // Local desktop host always supports settling.
    expect(hostAdvertisesSessionSettle({ isWeb: false, hostId: null })).toBe(true)

    // Web client requires online connection advertising SESSION_SETTLE_FEATURE.
    expect(
      hostAdvertisesSessionSettle({
        isWeb: true,
        hostId: null,
        webOnline: true,
        webFeatures: [SESSION_SETTLE_FEATURE],
      }),
    ).toBe(true)
    expect(
      hostAdvertisesSessionSettle({
        isWeb: true,
        hostId: null,
        webOnline: true,
        webFeatures: ['session-scope'],
      }),
    ).toBe(false)
    expect(
      hostAdvertisesSessionSettle({
        isWeb: true,
        hostId: null,
        webOnline: false,
        webFeatures: [SESSION_SETTLE_FEATURE],
      }),
    ).toBe(false)

    // Paired remote hosts require online + SESSION_SETTLE_FEATURE; older or offline hosts hide it.
    const remoteHosts = [
      { id: 'remote-new', online: true, features: [SESSION_SETTLE_FEATURE] },
      { id: 'remote-old', online: true, features: ['session-scope'] },
      { id: 'remote-off', online: false, features: [SESSION_SETTLE_FEATURE] },
    ]
    expect(hostAdvertisesSessionSettle({ isWeb: false, hostId: 'remote-new', remoteHosts })).toBe(
      true,
    )
    expect(hostAdvertisesSessionSettle({ isWeb: false, hostId: 'remote-old', remoteHosts })).toBe(
      false,
    )
    expect(hostAdvertisesSessionSettle({ isWeb: false, hostId: 'remote-off', remoteHosts })).toBe(
      false,
    )
    expect(
      hostAdvertisesSessionSettle({ isWeb: false, hostId: 'remote-missing', remoteHosts }),
    ).toBe(false)
  })

  it('restricts settle eligibility to non-archived top-level user sessions and blocks waiting approvals', () => {
    const idleProject = makeSummary()
    const idleScratch = makeSummary({ id: 'scratch-1', scratch: true })
    expect(supportsSessionSettle(idleProject)).toBe(true)
    expect(supportsSessionSettle(idleScratch)).toBe(true)
    expect(canSettleSession(idleProject)).toBe(true)
    expect(isSessionSettled(idleProject)).toBe(false)

    // Archived, sub-sessions, and non-user origins cannot be settled.
    expect(supportsSessionSettle(makeSummary({ archivedAt: 500 }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ parentId: 'parent-1' }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ origin: 'subagent' }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ origin: 'bot_main' }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ origin: 'bot_work' }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ origin: 'task' }))).toBe(false)
    expect(supportsSessionSettle(makeSummary({ origin: 'routine' }))).toBe(false)

    // Waiting for approval disables settling, while unsettling an already-settled session stays allowed.
    const waitingStatus = makeSummary({ status: 'awaiting_permission' })
    const waitingAttention = makeSummary({ attention: 'permission' })
    const waitingCount = makeSummary({ permissionCount: 2 })
    expect(isSessionWaitingForApproval(waitingStatus)).toBe(true)
    expect(isSessionWaitingForApproval(waitingAttention)).toBe(true)
    expect(isSessionWaitingForApproval(waitingCount)).toBe(true)
    expect(canSettleSession(waitingStatus)).toBe(false)
    expect(canSettleSession(waitingAttention)).toBe(false)
    expect(canSettleSession(waitingCount)).toBe(false)

    const settled = makeSummary({ settledAt: 5_000 })
    expect(isSessionSettled(settled)).toBe(true)
    expect(canSettleSession(settled)).toBe(true)
    expect(canSettleSession({ ...settled, permissionCount: 1 })).toBe(true)
  })

  it('detects waiting approval anywhere in a non-archived session subtree', () => {
    const parent = makeSummary({ id: 'root' })
    const childIdle = makeSummary({ id: 'child-1', parentId: 'root' })
    const childWaiting = makeSummary({
      id: 'child-2',
      parentId: 'child-1',
      status: 'awaiting_permission',
      permissionCount: 1,
    })
    const archivedWaiting = makeSummary({
      id: 'child-archived',
      parentId: 'root',
      archivedAt: 999,
      permissionCount: 1,
    })

    expect(
      isSessionTreeWaitingForApproval(
        { root: parent, 'child-1': childIdle, 'child-2': childWaiting },
        'root',
      ),
    ).toBe(true)
    expect(
      isSessionTreeWaitingForApproval(
        { root: parent, 'child-1': childIdle, 'child-archived': archivedWaiting },
        'root',
      ),
    ).toBe(false)
  })

  it('folds settled sessions out of active rows, orders newest-settled first, and excludes them from the 5-row limit', () => {
    type TestRow = SightSidebarRow<SightSessionNode<SessionSummary>>
    const makeRow = (id: string, overrides: Partial<SessionSummary> = {}): TestRow => {
      const summary = makeSummary({ id, ...overrides })
      return {
        kind: 'session',
        id,
        node: {
          summary,
          children: [],
          permissionCount: summary.permissionCount,
          running: summary.status === 'running',
        },
      }
    }

    const mixed: TestRow[] = [
      { kind: 'routine', id: 'routine-1' },
      makeRow('active-1', { updatedAt: 500 }),
      makeRow('settled-old', { updatedAt: 490, settledAt: 1_000 }),
      makeRow('active-2', { updatedAt: 480 }),
      makeRow('settled-new', { updatedAt: 470, settledAt: 3_000 }),
      makeRow('active-3', { updatedAt: 460 }),
      makeRow('settled-mid', { updatedAt: 450, settledAt: 2_000 }),
      makeRow('active-4', { updatedAt: 440 }),
      makeRow('active-5', { updatedAt: 430 }),
    ]

    const { activeRows, settledRows } = partitionSettledRows(mixed)
    expect(activeRows.map((row) => row.id)).toEqual([
      'routine-1',
      'active-1',
      'active-2',
      'active-3',
      'active-4',
      'active-5',
    ])
    expect(settledRows.map((row) => row.id)).toEqual(['settled-new', 'settled-mid', 'settled-old'])

    // With 5 active sessions + 3 settled sessions, activeRows stay within the 5-row limit without folding.
    const resolved = resolveSidebarGroupRows(activeRows, {
      allShown: false,
      shownId: null,
    })
    expect(resolved.collapsible).toBe(false)
    expect(resolved.hidden).toBe(0)
    expect(resolved.rows.map((row) => row.id)).toEqual([
      'routine-1',
      'active-1',
      'active-2',
      'active-3',
      'active-4',
      'active-5',
    ])
  })

  it('normalizes persisted per-project expandedSettled maps cleanly', () => {
    expect(readExpandedSettled(undefined)).toEqual({})
    expect(readExpandedSettled(null)).toEqual({})
    expect(readExpandedSettled(['/repo'])).toEqual({})
    expect(
      readExpandedSettled({
        '/workspace/alpha': true,
        'no-project': true,
        '/workspace/beta': false,
        '': true,
        bad: 'yes',
      }),
    ).toEqual({
      '/workspace/alpha': true,
      'no-project': true,
    })
  })

  it('keeps settled sessions searchable with a small Settled caption and included in @ mentions', () => {
    // Global search includes settled sessions even when includeArchived is false.
    expect(
      isSessionSearchable({
        origin: 'user',
        archived: false,
        includeArchived: false,
      }),
    ).toBe(true)

    expect(
      formatSearchSessionTrailing({
        age: '2h',
        archived: false,
        settled: false,
        archivedTag: 'Archived',
        settledTag: 'Settled',
      }),
    ).toBe('2h')
    expect(
      formatSearchSessionTrailing({
        age: '2h',
        archived: false,
        settled: true,
        archivedTag: 'Archived',
        settledTag: 'Settled',
      }),
    ).toBe('Settled · 2h')
    expect(
      formatSearchSessionTrailing({
        age: '2 小时前',
        archived: false,
        settled: true,
        archivedTag: '已归档',
        settledTag: '已收尾',
      }),
    ).toBe('已收尾 · 2 小时前')
    expect(
      formatSearchSessionTrailing({
        age: '2h',
        archived: true,
        settled: true,
        archivedTag: 'Archived',
        settledTag: 'Settled',
      }),
    ).toBe('Archived · 2h')

    // @ mentions include settled (non-archived) sessions.
    const candidate: BotSessionMentionCandidate = {
      sessionId: 'settled-mention-1',
      title: 'Finished migration',
      origin: 'user',
      status: 'closed',
      attention: 'none',
      permissionCount: 0,
      archivedAt: null,
      scratch: false,
      prepared: false,
      missing: false,
      updatedAt: 5_000,
      clientHostId: null,
      projectPath: '/workspace/alpha',
      projectOwnerPath: null,
      projectName: 'Alpha',
      hostName: null,
      platform: 'darwin',
    }
    const granted = filterGrantedBotSessions([candidate], {
      grants: [{ kind: 'project', hostId: null, path: '/workspace/alpha', level: 'read' }],
      botHomeHostId: null,
      selfHostId: null,
      excludeSessionId: null,
      query: 'migration',
      limit: 8,
      untitledLabel: 'New session',
    })
    expect(granted.map((row) => row.sessionId)).toEqual(['settled-mention-1'])
  })
})
