import { describe, expect, it } from 'vitest'
import {
  isActivelyRunning,
  type AgentStatus,
  type PlanLimit,
  type SessionSummary,
} from './agent-host'
import {
  activeSubagentCount,
  groupSessions,
  hasUnreadReply,
  isGroupRunning,
  limitReaders,
  limitRows,
  reachedLimit,
  runningSubagentCounts,
  runningSubagents,
} from './session-groups'

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0)

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'seven_day',
    label: 'Weekly',
    usedPercent: 95,
    resetsAt: NOW + 3_600_000,
    state: 'warning',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'codex',
    name: 'Codex',
    harnessId: 'codex',
    harnessName: 'Codex',
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
    limits: [makeLimit()],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'codex',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: true,
      context: false,
      liveContext: false,
      account: true,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agentId: 'antigravity',
    projectPath: '/repo',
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

describe('session-groups officialDisabled filtering (#6702)', () => {
  it('excludes officialDisabled agents from limitReaders, limitRows, and reachedLimit', () => {
    const disabledCodex = makeAgent({
      id: 'codex',
      officialDisabled: true,
      limits: [makeLimit({ usedPercent: 100, state: 'reached' })],
    })
    const activeClaude = makeAgent({
      id: 'claude-code',
      name: 'Claude Code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      limits: [makeLimit({ usedPercent: 40, state: 'ok' })],
    })

    expect(limitReaders([disabledCodex, activeClaude])).toEqual(['claude-code'])
    expect(limitRows([disabledCodex, activeClaude], NOW).map((row) => row.agent.id)).toEqual([
      'claude-code',
    ])
    expect(reachedLimit(disabledCodex, undefined, NOW)).toBeNull()
  })
})

it('excludes subagent replies even before filtering listed sessions', () => {
  expect(hasUnreadReply({ origin: 'subagent', attention: 'unread' })).toBe(false)
})

it('keeps Bot work listed without letting its unread reply take a finished slot', () => {
  const done = makeSummary('done', { origin: 'bot_work', attention: 'unread', updatedAt: 200 })
  const chat = makeSummary('chat', { origin: 'bot_main', attention: 'unread' })
  const failed = makeSummary('failed', { origin: 'bot_work', status: 'failed', attention: 'error' })
  const running = makeSummary('running', { origin: 'bot_work', status: 'running' })
  const waiting = makeSummary('waiting', {
    origin: 'bot_work',
    status: 'awaiting_permission',
    attention: 'permission',
    permissionCount: 1,
    directPermissionCount: 1,
  })
  const background = makeSummary('background', {
    origin: 'bot_work',
    attention: 'unread',
    stillRunning: { commands: 1, subagents: 0, reportsBack: true },
  })

  const groups = groupSessions([done, chat, failed, running, waiting, background], { finished: 2 })
  expect(groups.finished).toEqual([chat, failed])
  expect(groups.running).toEqual([running])
  expect(groups.needsYou).toEqual([waiting])
  expect(groups.background).toEqual([background])
  expect(groupSessions([done]).recent).toEqual([done])
})

describe('session-groups waiting_background sub-agent handling (#7220)', () => {
  it('keeps isActivelyRunning false for waiting_background while isGroupRunning distinguishes active sub-agents', () => {
    const waitingBg = makeSummary('s-bg', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 5, reportsBack: true },
    })

    // isActivelyRunning strictly reflects the session's own turn so other surfaces stay intact.
    expect(isActivelyRunning(waitingBg)).toBe(false)
    expect(isGroupRunning(waitingBg, 0)).toBe(false)
    expect(isGroupRunning(waitingBg, 5)).toBe(true)

    // Non-running statuses never become running just because a sub-agent runs asynchronously.
    const readySession = makeSummary('s-ready', { status: 'ready', attention: 'unread' })
    expect(isGroupRunning(readySession, 2)).toBe(false)

    // Directly running turns remain running even with zero sub-agents.
    const directRunning = makeSummary('s-direct', { status: 'running', phase: 'thinking' })
    expect(isGroupRunning(directRunning, 0)).toBe(true)
  })

  it('computes activeSubagentCount safely from live children and stillRunning.subagents', () => {
    const parent = makeSummary('p-1', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 3, reportsBack: true },
    })
    const children = [
      makeSummary('c-run', { origin: 'subagent', parentId: 'p-1', status: 'running' }),
      makeSummary('c-start', { origin: 'subagent', parentId: 'p-1', status: 'starting' }),
      makeSummary('c-wait', {
        origin: 'subagent',
        parentId: 'p-1',
        status: 'awaiting_permission',
      }),
      makeSummary('c-ready', { origin: 'subagent', parentId: 'p-1', status: 'ready' }),
      makeSummary('c-archived', {
        origin: 'subagent',
        parentId: 'p-1',
        status: 'running',
        archivedAt: 50,
      }),
      makeSummary('c-normal-child', { origin: 'user', parentId: 'p-1', status: 'running' }),
    ]

    const all = [parent, ...children]
    expect(runningSubagents(all, 'p-1')).toBe(3)
    expect(runningSubagentCounts(all).get('p-1')).toBe(3)
    expect(activeSubagentCount(parent, 3)).toBe(3)

    // Older hosts omitting stillRunning still count live child summaries.
    const olderHostParent = makeSummary('p-old', {
      status: 'running',
      phase: 'waiting_background',
    })
    expect(activeSubagentCount(olderHostParent, 2)).toBe(2)

    // Swarm coordinators or nested descendants reported via stillRunning.subagents count even when
    // direct child summaries are absent.
    const swarmCoord = makeSummary('p-swarm', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 4, reportsBack: true },
    })
    expect(activeSubagentCount(swarmCoord, 0)).toBe(4)

    // Malformed or negative counts never produce bogus active counts.
    const malformed = makeSummary('p-bad', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: Number.NaN, reportsBack: true },
    })
    expect(activeSubagentCount(malformed, -2)).toBe(0)
  })

  it('groups waiting_background with active sub-agents into running while keeping daemon/command/timer waits out', () => {
    const direct = makeSummary('sess-a', {
      status: 'running',
      phase: 'execute',
      updatedAt: 500,
    })
    const withSubagents = makeSummary('sess-b', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 5, reportsBack: true },
      updatedAt: 400,
    })
    const subs = Array.from({ length: 5 }, (_, i) =>
      makeSummary(`sub-${i + 1}`, {
        origin: 'subagent',
        parentId: 'sess-b',
        status: 'running',
        phase: 'working',
        updatedAt: 410 + i,
      }),
    )
    const olderHostWithSubagent = makeSummary('sess-old', {
      status: 'running',
      phase: 'waiting_background',
      updatedAt: 350,
    })
    const olderSub = makeSummary('sub-old', {
      origin: 'subagent',
      parentId: 'sess-old',
      status: 'running',
      updatedAt: 355,
    })
    const swarmCoord = makeSummary('sess-swarm', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 2, reportsBack: true },
      updatedAt: 320,
    })
    const daemonOnly = makeSummary('sess-daemon', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: 300,
    })
    const commandOnly = makeSummary('sess-cmd', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 2, subagents: 0, reportsBack: true },
      updatedAt: 290,
    })
    const monitorOnly = makeSummary('sess-monitor', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
      updatedAt: 280,
    })
    const timerOnly = makeSummary('sess-timer', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 0, scheduled: 1, reportsBack: true },
      updatedAt: 270,
    })
    const unnamedOnly = makeSummary('sess-unnamed', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 0, unnamed: true, reportsBack: true },
      updatedAt: 260,
    })
    const finishedSubParent = makeSummary('sess-done-sub', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 1, subagents: 0, reportsBack: true },
      updatedAt: 250,
    })
    const finishedSub = makeSummary('sub-done', {
      origin: 'subagent',
      parentId: 'sess-done-sub',
      status: 'ready',
      updatedAt: 255,
    })
    const archivedSubParent = makeSummary('sess-archived-sub', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: null,
      updatedAt: 240,
    })
    const archivedSub = makeSummary('sub-archived', {
      origin: 'subagent',
      parentId: 'sess-archived-sub',
      status: 'running',
      archivedAt: 245,
      updatedAt: 245,
    })
    const readyUnreadWithBgSub = makeSummary('sess-ready-unread', {
      status: 'ready',
      attention: 'unread',
      stillRunning: { commands: 0, subagents: 1, reportsBack: false },
      updatedAt: 230,
    })
    const bgSubForReady = makeSummary('sub-for-ready', {
      origin: 'subagent',
      parentId: 'sess-ready-unread',
      status: 'running',
      updatedAt: 235,
    })
    const waitingPermission = makeSummary('sess-perm', {
      status: 'awaiting_permission',
      attention: 'permission',
      permissionCount: 1,
      updatedAt: 220,
    })

    const groups = groupSessions([
      direct,
      withSubagents,
      ...subs,
      olderHostWithSubagent,
      olderSub,
      swarmCoord,
      daemonOnly,
      commandOnly,
      monitorOnly,
      timerOnly,
      unnamedOnly,
      finishedSubParent,
      finishedSub,
      archivedSubParent,
      archivedSub,
      readyUnreadWithBgSub,
      bgSubForReady,
      waitingPermission,
    ])

    expect(groups.needsYou.map((s) => s.id)).toEqual(['sess-perm'])
    expect(groups.running.map((s) => s.id)).toEqual(['sess-a', 'sess-b', 'sess-old', 'sess-swarm'])
    // A reply with background work left is not finished yet.
    expect(groups.background.map((s) => s.id)).toContain('sess-ready-unread')
    expect(groups.finished).toEqual([])
  })

  it('honors custom subagentCount override for offline and host-scoped callers', () => {
    const parent = makeSummary('sess-offline-parent', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 3, reportsBack: true },
      updatedAt: 500,
    })
    const child = makeSummary('sub-offline', {
      origin: 'subagent',
      parentId: 'sess-offline-parent',
      status: 'running',
      updatedAt: 510,
    })

    const offlineGroups = groupSessions([parent, child], { subagentCount: () => 0 })
    expect(offlineGroups.running).toEqual([])
  })
})
