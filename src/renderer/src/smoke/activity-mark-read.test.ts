// @vitest-environment happy-dom
import './setup'
import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { ONLINE_HOSTS_FILTER, resolveShownHostIds } from '@shared/host-workspaces'
import type { TaskSummary } from '@shared/workflow'
import {
  activityItems,
  collectAllUnread,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  countActivityItems,
} from '@renderer/features/sidebar/activity-sessions'
import { onHost } from '@renderer/lib/host-paths'

function session(id: string, changes: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'codex',
    projectPath: '/work',
    origin: 'user',
    archivedAt: null,
    attention: 'unread',
    status: 'ready',
    permissionCount: 0,
    updatedAt: 1,
    ...changes,
  } as SessionSummary
}

function task(id: string, changes: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    projectPath: '/work',
    archivedAt: null,
    status: 'done',
    steps: [],
    updatedAt: 1,
    unread: true,
    ...changes,
  } as TaskSummary
}

describe('collectAllUnread', () => {
  it.each([
    ['running', { status: 'running' }],
    ['starting', { status: 'starting' }],
    ['awaiting permission', { status: 'awaiting_permission', permissionCount: 1 }],
    [
      'waiting for background work',
      { status: 'running', phase: 'waiting_background', stillRunning: null },
    ],
    ['requesting permission', { permissionCount: 1 }],
    [
      'working in the background',
      { stillRunning: { commands: 1, subagents: 0, reportsBack: true } },
    ],
  ] as const)('keeps an unread parent until its %s subagent finishes', (_, state) => {
    const parent = session('parent')
    const agent = session('agent', { origin: 'subagent', parentId: parent.id, ...state })
    expect(collectAllUnread({ parent, agent }, {}, []).sessionIds).toEqual([])
    const finished = session('agent', { origin: 'subagent', parentId: parent.id })
    expect(collectAllUnread({ parent, agent: finished }, {}, []).sessionIds).toEqual(['parent'])
    expect(
      collectAllUnread({ parent, agent: { ...agent, archivedAt: 1 } }, {}, []).sessionIds,
    ).toEqual(['parent'])
  })

  it('checks nested subagents of routine runs and finished children independently', () => {
    const sessions = {
      routine: session('routine', { origin: 'routine' }),
      root: session('root', { status: 'running' }),
      child: session('child', { parentId: 'root' }),
      sibling: session('sibling', { parentId: 'root' }),
      first: session('first', { origin: 'subagent', parentId: 'routine' }),
      second: session('second', { origin: 'subagent', parentId: 'first', status: 'starting' }),
      worker: session('worker', { origin: 'subagent', parentId: 'child', status: 'running' }),
    }
    expect(collectAllUnread(sessions, {}, []).sessionIds).toEqual(['sibling'])
    const done = {
      ...sessions,
      second: { ...sessions.second, status: 'closed' as const },
      worker: { ...sessions.worker, status: 'ready' as const },
    }
    expect(collectAllUnread(done, {}, []).sessionIds.sort()).toEqual([
      'child',
      'routine',
      'sibling',
    ])
  })

  it('keeps a session waiting for background work even without a running summary', () => {
    const waiting = session('waiting', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
    })
    expect(collectAllUnread({ waiting }, {}, []).sessionIds).toEqual([])
  })

  it('honors explicit unread marks in foreground sessions and tasks', () => {
    const sessions = { shown: session('shown'), marked: session('marked', { manualUnread: true }) }
    const tasks = { shown: task('shown'), marked: task('marked', { manualUnread: true }) }
    const options = { activeIds: ['shown', 'marked'], activeTaskIds: ['shown', 'marked'] }
    expect(collectAllUnread(sessions, tasks, [], options)).toEqual({
      sessionIds: ['marked'],
      taskIds: ['marked'],
    })
  })

  it('excludes archived projects, hidden chats and non-user work', () => {
    const projects = [{ path: '/old', name: 'Old', archivedAt: 1 }] as Project[]
    const bots = {
      bot: {
        id: 'bot',
        chats: [
          {
            id: 'chat',
            kind: 'main',
            title: 'Archived',
            sessionId: 'archived',
            archived: true,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      } as BotView,
    }
    const chat = { origin: 'bot_main', bot: { botId: 'bot' } } as Partial<SessionSummary>
    const sessions = {
      old: session('old', { projectPath: '/old' }),
      routine: session('routine', { projectPath: '/old', origin: 'routine' }),
      archived: session('archived', chat),
      empty: session('empty', { ...chat, empty: true }),
      visible: session('visible', chat),
      work: session('work', { origin: 'bot_work' }),
      agent: session('agent', { origin: 'subagent', parentId: 'visible' }),
      interrupted: session('interrupted', {
        interrupted: { at: 1 } as SessionSummary['interrupted'],
      }),
    }
    const tasks = { old: task('old', { projectPath: '/old' }) }
    expect(collectAllUnread(sessions, tasks, projects, { bots })).toEqual({
      sessionIds: ['visible'],
      taskIds: [],
    })
  })

  it('includes finished children and routine runs without clearing busy sessions', () => {
    const sessions = {
      parent: session('parent', { status: 'running' }),
      child: session('child', { parentId: 'parent' }),
      waiting: session('waiting', { status: 'awaiting_permission' }),
      reply: session('reply', { parentId: 'waiting' }),
      auth: session('auth', { status: 'auth_required' }),
      starting: session('starting', { status: 'starting' }),
      failed: session('failed', { attention: 'error' }),
      routine: session('routine', { origin: 'routine' }),
      pending: session('pending', { origin: 'routine', status: 'running' }),
    }
    expect(collectAllUnread(sessions, {}, []).sessionIds.sort()).toEqual([
      'child',
      'reply',
      'routine',
    ])
  })

  it('leaves steps and their children with unfinished workflows', () => {
    const sessions: Record<string, SessionSummary> = {}
    const tasks: Record<string, TaskSummary> = {}
    for (const id of ['done', 'running', 'waiting']) {
      const step = id + '-step'
      sessions[step] = session(step, { origin: 'task' })
      sessions[id] = session(id, { parentId: step })
      tasks[id] = task(id, {
        status: id === 'done' ? 'done' : 'running',
        needsYou: id === 'waiting',
        running: id === 'running',
        steps: [{ sessionId: step }] as TaskSummary['steps'],
      })
    }
    const result = collectAllUnread(sessions, tasks, [])
    expect(result.sessionIds.sort()).toEqual(['done', 'done-step'])
    expect(result.taskIds).toEqual(['done'])
  })

  it('does not reclaim nested sessions from a live workflow via a separate parent row', () => {
    const sessions = {
      root: session('root'),
      child: session('child', { parentId: 'root' }),
      nested: session('nested', { parentId: 'child' }),
    }
    const live = task('live', {
      status: 'running',
      steps: [{ sessionId: 'nested' }] as TaskSummary['steps'],
    })
    expect(collectAllUnread(sessions, { live }, []).sessionIds.sort()).toEqual(['child', 'root'])
  })

  it('clears all online counts while the Activity button stays scoped to its host', () => {
    const online = 'a'.repeat(32)
    const offline = 'b'.repeat(32)
    const hosts = resolveShownHostIds({
      orderedAll: [null, online, offline],
      onlineRemoteIds: new Set([online]),
      filter: ONLINE_HOSTS_FILTER,
      workspaces: [],
    })
    const sessions = {
      local: session('local'),
      remote: session('remote', { projectPath: onHost(online, '/work') }),
      offline: session('offline', { projectPath: onHost(offline, '/work') }),
      routine: session('routine', { projectPath: onHost(offline, '/work'), origin: 'routine' }),
    }
    const tasks = { local: task('local'), remote: task('remote'), offline: task('offline') }
    const taskHosts = { remote: online, offline }
    const scoped = activityItems(sessions, tasks, [], { hosts: [online], taskHosts }).filter(
      (item) => item.bucket === 'completed',
    )
    expect(collectUnreadSessionIds(scoped)).toEqual(['remote'])
    expect(collectUnreadTaskIds(scoped)).toEqual(['remote'])
    const options = { hosts, taskHosts }
    expect(
      collectAllUnread(sessions, tasks, [], {
        hosts: [null, online, offline],
        away: [offline],
        taskHosts,
      }),
    ).toEqual(collectAllUnread(sessions, tasks, [], options))
    expect(countActivityItems(sessions, tasks, [], options).unreadCompleted).toBe(4)
    const { sessionIds, taskIds } = collectAllUnread(sessions, tasks, [], options)
    expect(sessionIds.sort()).toEqual(['local', 'remote'])
    expect(taskIds.sort()).toEqual(['local', 'remote'])
    const read = Object.fromEntries(
      Object.entries(sessions).map(([id, s]) => [
        id,
        sessionIds.includes(id) ? { ...s, attention: 'none' as const } : s,
      ]),
    )
    const updated = Object.fromEntries(
      Object.entries(tasks).map(([id, t]) => [
        id,
        taskIds.includes(id) ? { ...t, unread: false } : t,
      ]),
    )
    expect(countActivityItems(read, updated, [], options).unreadCompleted).toBe(0)
    expect(
      countActivityItems(read, updated, [], { hosts: [offline], taskHosts }).unreadCompleted,
    ).toBe(2)
  })
})
