import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { setLocale } from './i18n'
import { buildView, diffView, type HostState } from './island/view'

const NOW = Date.UTC(2026, 11, 21, 5, 0, 0)

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'antigravity',
    projectPath: '/Users/dev/work/kettu',
    scratch: false,
    title: `Session ${id}`,
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: NOW - 300_000,
    updatedAt: NOW - 42_000,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'dev',
    pr: null,
    cache: null,
    model: 'gemini-4-neon',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    turnStartedAt: null,
    plan: null,
    activity: null,
    phase: null,
    ...overrides,
  }
}

function makeHost(
  sessions: SessionSummary[],
  options: { key?: string; host?: HostState['host'] } = {},
): HostState {
  return {
    key: options.key ?? 'local',
    host: options.host ?? null,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    agents: new Map(),
    options: new Map(),
    requests: new Map(),
    tasks: new Map(),
    botNames: new Map(),
  }
}

afterEach(() => {
  setLocale('en')
})

describe('Dynamic Island buildView for waiting_background sessions (#7220)', () => {
  it('counts a waiting_background session with 5 active sub-agents as running alongside a direct session', () => {
    const sessionA = makeSession('sess-a', {
      status: 'running',
      phase: 'execute',
      turnStartedAt: NOW - 60_000,
      updatedAt: NOW - 5_000,
    })
    const sessionB = makeSession('sess-b', {
      status: 'running',
      phase: 'waiting_background',
      turnStartedAt: null,
      stillRunning: { commands: 0, subagents: 5, reportsBack: true },
      updatedAt: NOW - 42_000,
    })
    const subagents = Array.from({ length: 5 }, (_, i) =>
      makeSession(`sub-${i + 1}`, {
        origin: 'subagent',
        parentId: 'sess-b',
        status: 'running',
        phase: 'working',
        updatedAt: NOW - 10_000 + i * 1_000,
      }),
    )

    setLocale('en')
    const enView = buildView([makeHost([sessionA, sessionB, ...subagents])], NOW).view
    expect(enView.summary.running).toBe(2)

    const rowB = enView.rows.find((row) => row.sessionId === 'sess-b')
    expect(rowB).toBeDefined()
    expect(rowB?.group).toBe('running')
    expect(rowB?.status).toBe('running')
    expect(rowB?.phase).toBe('think')
    expect(rowB?.line).toBe('Waiting on background tasks')
    expect(rowB?.since).toBe(NOW - 42_000)
    expect(rowB?.toolSince).toBeNull()
    expect(rowB?.subagents).toEqual({ running: 5, text: '5 sub-agents running' })

    // Verify zh-CN localized running line and subagent copy as well.
    setLocale('zh-CN')
    const zhView = buildView([makeHost([sessionA, sessionB, ...subagents])], NOW).view
    expect(zhView.summary.running).toBe(2)
    const zhRowB = zhView.rows.find((row) => row.sessionId === 'sess-b')
    expect(zhRowB?.group).toBe('running')
    expect(zhRowB?.status).toBe('running')
    expect(zhRowB?.line).toBe('等待后台任务')
    expect(zhRowB?.subagents?.running).toBe(5)
  })

  it('keeps a lone waiting_background session with active sub-agents visible as 1 running', () => {
    const parent = makeSession('lone-parent', {
      status: 'running',
      phase: 'waiting_background',
      updatedAt: NOW - 20_000,
    })
    const child = makeSession('lone-sub', {
      origin: 'subagent',
      parentId: 'lone-parent',
      status: 'running',
      phase: 'read',
      updatedAt: NOW - 5_000,
    })

    const view = buildView([makeHost([parent, child])], NOW).view
    expect(view.summary.running).toBe(1)
    const row = view.rows.find((r) => r.sessionId === 'lone-parent')
    expect(row?.group).toBe('running')
    expect(row?.status).toBe('running')
    expect(row?.subagents?.running).toBe(1)
  })

  it('keeps pure daemon, command, monitor, timer, and unnamed waiting_background sessions idle (#2873)', () => {
    const cases: SessionSummary[] = [
      makeSession('bg-daemon', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: null,
        updatedAt: NOW - 10_000,
      }),
      makeSession('bg-command', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 1, subagents: 0, reportsBack: true },
        updatedAt: NOW - 11_000,
      }),
      makeSession('bg-monitor', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        updatedAt: NOW - 12_000,
      }),
      makeSession('bg-timer', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
        updatedAt: NOW - 13_000,
      }),
      makeSession('bg-unnamed', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, unnamed: true, reportsBack: true },
        updatedAt: NOW - 14_000,
      }),
    ]

    const view = buildView([makeHost(cases)], NOW).view
    expect(view.summary.running).toBe(0)
    for (const session of cases) {
      const row = view.rows.find((r) => r.sessionId === session.id)
      expect(row?.group).toBe('idle')
      expect(row?.status).toBe('idle')
      expect(row?.phase).toBeNull()
      expect(row?.subagents).toBeNull()
    }
  })

  it('transitions cleanly across diffView as sub-agents start, finish, and parent wakes up', () => {
    const parentIdle = makeSession('sess-bg', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      updatedAt: NOW - 30_000,
    })

    const v0 = buildView([makeHost([parentIdle])], NOW).view
    expect(v0.summary.running).toBe(0)
    expect(v0.rows[0]?.status).toBe('idle')

    // Sub-agent starts while parent remains in waiting_background.
    const parentWithSub = {
      ...parentIdle,
      stillRunning: { commands: 1, subagents: 1, reportsBack: true },
    }
    const childRunning = makeSession('sub-1', {
      origin: 'subagent',
      parentId: 'sess-bg',
      status: 'running',
      phase: 'execute',
    })
    const v1 = buildView([makeHost([parentWithSub, childRunning])], NOW + 1_000).view
    expect(v1.summary.running).toBe(1)
    expect(v1.rows[0]?.group).toBe('running')
    expect(v1.rows[0]?.status).toBe('running')
    expect(v1.rows[0]?.subagents?.running).toBe(1)

    const changeToRunning = diffView(v0, v1)
    expect(changeToRunning?.summary?.running).toBe(1)
    expect(changeToRunning?.rows.map((r) => r.sessionId)).toEqual(['sess-bg'])

    // Sub-agent completes while the background command keeps running -> returns to idle.
    const childDone = { ...childRunning, status: 'ready' as const, phase: null }
    const v2 = buildView([makeHost([parentIdle, childDone])], NOW + 2_000).view
    expect(v2.summary.running).toBe(0)
    expect(v2.rows[0]?.group).toBe('idle')
    expect(v2.rows[0]?.status).toBe('idle')
    expect(v2.rows[0]?.subagents).toBeNull()

    const changeToIdle = diffView(v1, v2)
    expect(changeToIdle?.summary?.running).toBe(0)

    // Parent wakes up to write a reply -> back to running with write phase.
    const parentWoken = {
      ...parentIdle,
      phase: 'writing' as const,
      turnStartedAt: NOW + 3_000,
      stillRunning: null,
    }
    const v3 = buildView([makeHost([parentWoken, childDone])], NOW + 3_500).view
    expect(v3.summary.running).toBe(1)
    expect(v3.rows[0]?.group).toBe('running')
    expect(v3.rows[0]?.status).toBe('running')
    expect(v3.rows[0]?.phase).toBe('write')
  })

  it('counts Swarm coordinator waiting_background via stillRunning.subagents when online, and suppresses offline or cross-host sub-agents', () => {
    const swarmCoord = makeSession('swarm-coord', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 2, reportsBack: true },
      updatedAt: NOW - 15_000,
    })

    // Online host counts Swarm workers from stillRunning.subagents.
    const onlineView = buildView([makeHost([swarmCoord])], NOW).view
    expect(onlineView.summary.running).toBe(1)
    expect(onlineView.rows[0]?.group).toBe('running')
    expect(onlineView.rows[0]?.status).toBe('running')
    expect(onlineView.rows[0]?.subagents?.running).toBe(2)

    // Offline remote host suppresses stale sub-agents so group and status stay consistent (idle).
    const offlineChild = makeSession('remote-sub', {
      origin: 'subagent',
      parentId: 'swarm-coord',
      status: 'running',
    })
    const offlineHost = makeHost([swarmCoord, offlineChild], {
      key: 'remote-1',
      host: { id: 'remote-1', name: 'Linux Box', offline: true },
    })
    const offlineView = buildView([offlineHost], NOW).view
    expect(offlineView.summary.running).toBe(0)
    const offlineRow = offlineView.rows.find((r) => r.sessionId === 'swarm-coord')
    expect(offlineRow?.group).toBe('idle')
    expect(offlineRow?.status).toBe('idle')
    expect(offlineRow?.subagents).toBeNull()

    // Multi-host isolation: a sub-agent on remote host B with matching parentId does not make
    // a waiting_background session with the same id on local host A appear running.
    const localParent = makeSession('shared-id', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: NOW - 10_000,
    })
    const remoteParent = makeSession('shared-id', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: NOW - 20_000,
    })
    const remoteSub = makeSession('sub-on-remote', {
      origin: 'subagent',
      parentId: 'shared-id',
      status: 'running',
    })
    const multiView = buildView(
      [
        makeHost([localParent], { key: 'local', host: null }),
        makeHost([remoteParent, remoteSub], {
          key: 'remote-2',
          host: { id: 'remote-2', name: 'Mac Studio', offline: false },
        }),
      ],
      NOW,
    ).view
    expect(multiView.summary.running).toBe(1)
    const localRow = multiView.rows.find((r) => r.key === 'shared-id')
    const remoteRow = multiView.rows.find((r) => r.key === 'remote-2/shared-id')
    expect(localRow?.group).toBe('idle')
    expect(localRow?.status).toBe('idle')
    expect(localRow?.subagents).toBeNull()
    expect(remoteRow?.group).toBe('running')
    expect(remoteRow?.status).toBe('running')
    expect(remoteRow?.subagents?.running).toBe(1)
  })
})
