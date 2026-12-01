import { describe, expect, it } from 'vitest'
import type { TFunction } from 'i18next'
import type { Project, SessionSummary } from '@shared/agent-host'
import { onHost } from '@renderer/lib/host-paths'
import {
  activityButtonTone,
  activityContextText,
  activitySessions,
  activitySummaryText,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  countActivitySessions,
  searchButtonLabel,
  unreadIdsForOpen,
} from './activity-sessions'

function makeProject(path: string, name: string, overrides: Partial<Project> = {}): Project {
  return {
    path,
    name,
    missing: false,
    lastOpenedAt: 1,
    pinnedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'claude-code',
    projectPath: '/work/alpha',
    scratch: false,
    title: id,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1,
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

const REMOTE_ONLINE = '11111111111111111111111111111111'
const REMOTE_OFFLINE = '22222222222222222222222222222222'

describe('activitySessions filtering and sorting (#2563)', () => {
  const projects: Project[] = [
    makeProject('/work/alpha', 'Alpha'),
    makeProject('/work/beta', 'Beta'),
    makeProject('/work/archived', 'Old Project', { archivedAt: 500 }),
    makeProject(onHost(REMOTE_ONLINE, '/srv/api'), 'API'),
    makeProject(onHost(REMOTE_OFFLINE, '/srv/web'), 'Web'),
  ]

  it('includes waiting, running, starting, and background sessions while excluding idle and archived ones', () => {
    const byId: Record<string, SessionSummary> = {
      waitingPerm: makeSession('waitingPerm', {
        status: 'awaiting_permission',
        attention: 'permission',
        permissionCount: 2,
        updatedAt: 200,
      }),
      waitingQuestion: makeSession('waitingQuestion', {
        status: 'ready',
        attention: 'permission',
        permissionCount: 1,
        updatedAt: 250,
      }),
      runningTurn: makeSession('runningTurn', {
        status: 'running',
        phase: 'writing',
        updatedAt: 300,
      }),
      startingSession: makeSession('startingSession', {
        status: 'starting',
        updatedAt: 280,
      }),
      bgCommand: makeSession('bgCommand', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        updatedAt: 400,
      }),
      bgMonitor: makeSession('bgMonitor', {
        status: 'ready',
        stillRunning: { commands: 0, subagents: 0, monitors: 1, scheduled: 1, reportsBack: true },
        updatedAt: 350,
      }),
      bgSubagentParent: makeSession('bgSubagentParent', {
        status: 'ready',
        updatedAt: 150,
      }),
      bgSubagentChild: makeSession('bgSubagentChild', {
        parentId: 'bgSubagentParent',
        origin: 'subagent',
        status: 'running',
        phase: 'thinking',
        updatedAt: 320,
      }),
      idleReady: makeSession('idleReady', {
        status: 'ready',
        attention: 'none',
        updatedAt: 999,
      }),
      idleUnread: makeSession('idleUnread', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 998,
      }),
      idleError: makeSession('idleError', {
        status: 'failed',
        attention: 'error',
        updatedAt: 997,
      }),
      archivedRunning: makeSession('archivedRunning', {
        status: 'running',
        archivedAt: 100,
        updatedAt: 996,
      }),
      archivedProjectSession: makeSession('archivedProjectSession', {
        projectPath: '/work/archived',
        status: 'running',
        updatedAt: 995,
      }),
      routineRun: makeSession('routineRun', {
        origin: 'routine',
        status: 'running',
        updatedAt: 994,
      }),
      taskStep: makeSession('taskStep', {
        origin: 'task',
        status: 'running',
        updatedAt: 993,
      }),
    }

    const items = activitySessions(byId, projects)
    expect(items.map((item) => [item.node.summary.id, item.bucket])).toEqual([
      ['waitingQuestion', 'waiting'],
      ['waitingPerm', 'waiting'],
      ['runningTurn', 'running'],
      ['startingSession', 'running'],
      ['bgCommand', 'background'],
      ['bgMonitor', 'background'],
      ['bgSubagentParent', 'background'],
      ['idleUnread', 'completed'],
    ])

    const counts = countActivitySessions(items)
    expect(counts).toEqual({
      waiting: 2,
      interrupted: 0,
      running: 2,
      background: 3,
      completed: 1,
      total: 8,
    })
    expect(activityButtonTone(counts)).toBe('waiting')
  })

  it('ranks interrupted sessions above running, rolls up interrupted sub-sessions, and collects their IDs (#3452)', () => {
    const byId: Record<string, SessionSummary> = {
      waitingNow: makeSession('waitingNow', {
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 100,
      }),
      interruptedRestart: makeSession('interruptedRestart', {
        status: 'closed',
        updatedAt: 120,
        interrupted: { at: 500, reason: 'restart' },
      }),
      interruptedParent: makeSession('interruptedParent', {
        status: 'closed',
        updatedAt: 150,
      }),
      interruptedChild: makeSession('interruptedChild', {
        parentId: 'interruptedParent',
        status: 'closed',
        updatedAt: 160,
        interrupted: { at: 600, reason: 'crash' },
      }),
      interruptedArchivedChild: makeSession('interruptedArchivedChild', {
        parentId: 'interruptedParent',
        status: 'closed',
        archivedAt: 700,
        interrupted: { at: 650, reason: 'update' },
      }),
      runningNow: makeSession('runningNow', {
        status: 'running',
        phase: 'writing',
        updatedAt: 900,
      }),
      completedUnread: makeSession('completedUnread', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 950,
      }),
    }

    const items = activitySessions(byId, projects)
    expect(items.map((item) => [item.node.summary.id, item.bucket, item.updatedAt])).toEqual([
      ['waitingNow', 'waiting', 100],
      ['interruptedParent', 'interrupted', 600],
      ['interruptedRestart', 'interrupted', 500],
      ['runningNow', 'running', 900],
      ['completedUnread', 'completed', 950],
    ])

    const interrupted = items.filter((item) => item.bucket === 'interrupted')
    expect(collectInterruptedSessionIds(interrupted)).toEqual([
      'interruptedChild',
      'interruptedRestart',
    ])

    const counts = countActivitySessions(items)
    expect(counts).toEqual({
      waiting: 1,
      interrupted: 2,
      running: 1,
      background: 0,
      completed: 1,
      total: 5,
    })
  })

  it('partitions recently completed unread sessions separately and excludes read or currently viewed ones (#3448)', () => {
    const byId: Record<string, SessionSummary> = {
      runningNow: makeSession('runningNow', {
        status: 'running',
        phase: 'writing',
        updatedAt: 500,
      }),
      completedReady: makeSession('completedReady', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 700,
      }),
      completedClosed: makeSession('completedClosed', {
        status: 'closed',
        attention: 'unread',
        updatedAt: 650,
      }),
      currentlyOpenUnread: makeSession('currentlyOpenUnread', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 900,
      }),
      openViaSubagent: makeSession('openViaSubagent', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 850,
      }),
      activeSubagent: makeSession('activeSubagent', {
        parentId: 'openViaSubagent',
        origin: 'subagent',
        status: 'ready',
        updatedAt: 860,
      }),
      alreadyRead: makeSession('alreadyRead', {
        status: 'ready',
        attention: 'none',
        updatedAt: 950,
      }),
      failedUnread: makeSession('failedUnread', {
        status: 'failed',
        attention: 'unread',
        updatedAt: 940,
      }),
      parentReadWithUnreadChild: makeSession('parentReadWithUnreadChild', {
        status: 'ready',
        attention: 'none',
        updatedAt: 400,
      }),
      unreadChild: makeSession('unreadChild', {
        parentId: 'parentReadWithUnreadChild',
        status: 'ready',
        attention: 'unread',
        updatedAt: 680,
      }),
      orphanSubagentUnread: makeSession('orphanSubagentUnread', {
        origin: 'subagent',
        status: 'ready',
        attention: 'unread',
        updatedAt: 990,
      }),
    }

    const activeIds = new Set(['currentlyOpenUnread', 'activeSubagent'])
    const items = activitySessions(byId, projects, { activeIds })
    expect(items.map((item) => [item.node.summary.id, item.bucket, item.updatedAt])).toEqual([
      ['runningNow', 'running', 500],
      ['completedReady', 'completed', 700],
      ['parentReadWithUnreadChild', 'completed', 680],
      ['completedClosed', 'completed', 650],
    ])

    const completed = items.filter((item) => item.bucket === 'completed')
    expect(collectUnreadSessionIds(completed, activeIds)).toEqual([
      'completedReady',
      'unreadChild',
      'completedClosed',
    ])

    // Opening a direct unread item clears only that session; opening a read parent that rolled up
    // an unread sub-session clears the rolled-up sub-session.
    expect(unreadIdsForOpen(completed[0]!, completed[0]!.node.summary, activeIds)).toEqual([
      'completedReady',
    ])
    expect(unreadIdsForOpen(completed[1]!, completed[1]!.node.summary, activeIds)).toEqual([
      'unreadChild',
    ])
    expect(unreadIdsForOpen(completed[1]!, byId.unreadChild!, activeIds)).toEqual(['unreadChild'])
  })

  it('rolls up waiting sub-sessions and sub-agents to their top-level session and sorts by latest update', () => {
    const byId: Record<string, SessionSummary> = {
      parentIdle: makeSession('parentIdle', {
        status: 'ready',
        updatedAt: 100,
      }),
      childWaiting: makeSession('childWaiting', {
        parentId: 'parentIdle',
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 600,
      }),
      directWaitingOlder: makeSession('directWaitingOlder', {
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 500,
      }),
      parentWithWaitingSubagent: makeSession('parentWithWaitingSubagent', {
        status: 'ready',
        updatedAt: 550,
      }),
      subagentWaiting: makeSession('subagentWaiting', {
        parentId: 'parentWithWaitingSubagent',
        origin: 'subagent',
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 580,
      }),
    }

    const items = activitySessions(byId, projects)
    expect(items.map((item) => [item.node.summary.id, item.bucket, item.updatedAt])).toEqual([
      ['parentIdle', 'waiting', 600],
      ['parentWithWaitingSubagent', 'waiting', 550],
      ['directWaitingOlder', 'waiting', 500],
    ])
  })

  it('includes connected remote hosts, excludes offline hosts, and respects host filter', () => {
    const byId: Record<string, SessionSummary> = {
      localRun: makeSession('localRun', {
        projectPath: '/work/alpha',
        status: 'running',
        updatedAt: 200,
      }),
      remoteOnlineWait: makeSession('remoteOnlineWait', {
        projectPath: onHost(REMOTE_ONLINE, '/srv/api'),
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 150,
      }),
      remoteOfflineWait: makeSession('remoteOfflineWait', {
        projectPath: onHost(REMOTE_OFFLINE, '/srv/web'),
        status: 'awaiting_permission',
        permissionCount: 1,
        updatedAt: 999,
      }),
    }

    const allConnected = activitySessions(byId, projects, {
      hosts: [null, REMOTE_ONLINE, REMOTE_OFFLINE],
      away: [REMOTE_OFFLINE],
    })
    expect(
      allConnected.map((item) => [item.node.summary.id, item.hostId, item.projectName]),
    ).toEqual([
      ['remoteOnlineWait', REMOTE_ONLINE, 'API'],
      ['localRun', null, 'Alpha'],
    ])

    const filteredHost = activitySessions(byId, projects, {
      hosts: [REMOTE_ONLINE],
      away: [REMOTE_OFFLINE],
    })
    expect(filteredHost.map((item) => item.node.summary.id)).toEqual(['remoteOnlineWait'])
  })

  it('disambiguates projects with the same display name and formats context labels for single/multi-host', () => {
    const duplicateProjects = [
      makeProject('/work/client/app', 'app'),
      makeProject('/work/server/app', 'app'),
    ]
    const byId: Record<string, SessionSummary> = {
      s1: makeSession('s1', { projectPath: '/work/client/app', status: 'running', updatedAt: 20 }),
      s2: makeSession('s2', {
        projectPath: '/tmp/scratch-1',
        scratch: true,
        status: 'running',
        updatedAt: 10,
      }),
    }

    const items = activitySessions(byId, duplicateProjects)
    expect(items[0]!.projectName).toBe('app · client')
    expect(items[1]!.projectName).toBeNull()

    expect(
      activityContextText(items[0]!, {
        noProjectLabel: 'No project',
        hostName: 'This computer',
        showHost: false,
        separator: ' · ',
      }),
    ).toBe('app · client')
    expect(
      activityContextText(items[0]!, {
        noProjectLabel: 'No project',
        hostName: 'Mac Studio',
        showHost: true,
        separator: ' · ',
      }),
    ).toBe('app · client · Mac Studio')
    expect(
      activityContextText(items[1]!, {
        noProjectLabel: 'No project',
        hostName: 'This computer',
        showHost: false,
        separator: ' · ',
      }),
    ).toBe('No project')
  })

  it('computes button tone, localized summary text, and search shortcut labels', () => {
    expect(
      activityButtonTone({
        waiting: 0,
        interrupted: 0,
        running: 0,
        background: 0,
        completed: 0,
        total: 0,
      }),
    ).toBeNull()
    expect(
      activityButtonTone({
        waiting: 0,
        interrupted: 1,
        running: 2,
        background: 2,
        completed: 3,
        total: 8,
      }),
    ).toBe('interrupted')
    expect(
      activityButtonTone({
        waiting: 0,
        interrupted: 0,
        running: 1,
        background: 2,
        completed: 3,
        total: 6,
      }),
    ).toBe('running')
    expect(
      activityButtonTone({
        waiting: 0,
        interrupted: 0,
        running: 0,
        background: 2,
        completed: 1,
        total: 3,
      }),
    ).toBe('completed')
    expect(
      activityButtonTone({
        waiting: 0,
        interrupted: 0,
        running: 0,
        background: 1,
        completed: 0,
        total: 1,
      }),
    ).toBe('background')

    const fakeT = ((key: string, params?: Record<string, unknown>) => {
      if (key === 'activity.separator') return ' · '
      return `${key}:${String(params?.count ?? '')}`
    }) as unknown as TFunction<'sidebar'>
    expect(
      activitySummaryText(fakeT, {
        waiting: 0,
        interrupted: 0,
        running: 0,
        background: 0,
        completed: 0,
        total: 0,
      }),
    ).toBeNull()
    expect(
      activitySummaryText(fakeT, {
        waiting: 1,
        interrupted: 2,
        running: 2,
        background: 1,
        completed: 3,
        total: 9,
      }),
    ).toBe(
      'activity.waitingCount:1 · activity.interruptedCount:2 · activity.runningCount:2 · activity.backgroundCount:1 · activity.completedCount:3',
    )

    expect(searchButtonLabel('Search', '⌘K')).toBe('Search ⌘K')
    expect(searchButtonLabel('Search', 'Ctrl+K')).toBe('Search Ctrl+K')
    expect(searchButtonLabel('搜索', '⌘K')).toBe('搜索 ⌘K')
    expect(searchButtonLabel('搜索', 'Ctrl+K')).toBe('搜索 Ctrl+K')
  })
})
