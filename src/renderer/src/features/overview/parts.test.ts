import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { pickupState } from '@renderer/features/session/new-session/picker'
import { needsYouTree, overviewTree, sessionTree } from '@renderer/stores/sessions'
import {
  childSessionState,
  countByState,
  overviewRows,
  planSteps,
  rowSubParts,
  rowTooltip,
  sessionBackground,
  sessionBars,
} from './model'

const OVERVIEW_CSS_PATH = fileURLToPath(new URL('./overview.css', import.meta.url))

describe('rowSubParts', () => {
  it('separates project, agent/workflow, extra, and host while building full tooltip text', () => {
    const parts = rowSubParts(
      {
        project: 'enterprise-design-system-workspace',
        by: 'Google Antigravity',
        host: 'Studio Mac',
      },
      { project: true, extra: '2 sub-sessions', separator: ' · ' },
    )

    expect(parts).toEqual({
      project: 'enterprise-design-system-workspace',
      by: 'Google Antigravity',
      extra: '2 sub-sessions',
      host: 'Studio Mac',
      fullText:
        'enterprise-design-system-workspace · Google Antigravity · 2 sub-sessions · Studio Mac',
    })
  })

  it('omits project when grouped by project and omits host in single-host mode', () => {
    expect(
      rowSubParts(
        { project: 'kettu', by: 'Google Antigravity', host: 'dev-box' },
        { project: false, separator: ' · ' },
      ),
    ).toEqual({
      project: null,
      by: 'Google Antigravity',
      extra: null,
      host: 'dev-box',
      fullText: 'Google Antigravity · dev-box',
    })

    expect(
      rowSubParts(
        { project: 'kettu', by: 'Claude Code', host: null },
        { project: true, separator: ' · ' },
      ),
    ).toEqual({
      project: 'kettu',
      by: 'Claude Code',
      extra: null,
      host: null,
      fullText: 'kettu · Claude Code',
    })
  })
})

describe('rowTooltip', () => {
  it('joins title and subtitle with a newline and returns title alone when subtitle is empty', () => {
    expect(rowTooltip('Fix overview layout', 'project · Google Antigravity · Studio Mac')).toBe(
      'Fix overview layout\nproject · Google Antigravity · Studio Mac',
    )
    expect(rowTooltip('Fix overview layout', '')).toBe('Fix overview layout')
  })
})

describe('overview host visibility layout styles', () => {
  const css = readFileSync(OVERVIEW_CSS_PATH, 'utf8')

  it('pins the host pill so long project and agent names never push it out of view', () => {
    expect(css).toMatch(/\.k-ov-name\s*\{[^}]*container:\s*k-ov-name \/ inline-size;/s)
    expect(css).toMatch(/\.k-ov-sub\s*\{[^}]*display:\s*flex;[^}]*min-width:\s*0;/s)
    expect(css).toMatch(
      /\.k-ov-sub__host\s*\{[^}]*flex:\s*none;[^}]*max-width:\s*min\(116px,\s*40cqi\);/s,
    )
    expect(css).toMatch(
      /\.k-ov-sub__host span\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
    )
  })

  it('truncates the project folder name before the agent name', () => {
    expect(css).toMatch(
      /\.k-ov-sub__project\s*\{[^}]*flex:\s*0 2 auto;[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis;/s,
    )
    expect(css).toMatch(/\.k-ov-sub__project ~ \.k-ov-sub__by\s*\{[^}]*flex:\s*0 0 auto;/s)
  })
})

function sessionSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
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

describe('waiting_background and background tasks in overview (#2855, #3756)', () => {
  it('shows waiting_background sessions as waiting rather than actively running in overview while keeping pickup finished', () => {
    const waiting = sessionSummary('s-wait', {
      status: 'running',
      phase: 'waiting_background',
      stillRunning: { commands: 0, subagents: 1, reportsBack: true },
    })
    const active = sessionSummary('s-run', { status: 'running', phase: 'working' })

    const nodes = sessionTree({ 's-wait': waiting, 's-run': active }, '/repo')
    const rows = overviewRows({}, nodes)
    expect(rows.map((r) => [r.key, r.state])).toEqual([
      ['session:s-run', 'running'],
      ['session:s-wait', 'waiting'],
    ])

    expect(pickupState(waiting)).toBe('finished')
    expect(pickupState(active)).toBe('working')
  })

  it('surfaces sessions waiting on background monitors, commands, schedules, sub-agents, or delegated children', () => {
    const byId: Record<string, SessionSummary> = {
      monitorWait: sessionSummary('monitorWait', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        updatedAt: 500,
      }),
      unreadWait: sessionSummary('unreadWait', {
        status: 'running',
        phase: 'waiting_background',
        attention: 'unread',
        stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        updatedAt: 480,
      }),
      unnamedWait: sessionSummary('unnamedWait', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: null,
        updatedAt: 460,
      }),
      readyMonitor: sessionSummary('readyMonitor', {
        status: 'ready',
        stillRunning: { commands: 1, subagents: 0, monitors: 1, scheduled: 1, reportsBack: true },
        updatedAt: 440,
      }),
      subagentParent: sessionSummary('subagentParent', {
        status: 'ready',
        stillRunning: null,
        updatedAt: 420,
      }),
      runningSubagent: sessionSummary('runningSubagent', {
        parentId: 'subagentParent',
        origin: 'subagent',
        status: 'running',
        phase: 'working',
        updatedAt: 425,
      }),
      delegatedParentWait: sessionSummary('delegatedParentWait', {
        status: 'ready',
        updatedAt: 400,
      }),
      delegatedChildWait: sessionSummary('delegatedChildWait', {
        parentId: 'delegatedParentWait',
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 0, monitors: 2, reportsBack: true },
        updatedAt: 405,
      }),
      delegatedParentStart: sessionSummary('delegatedParentStart', {
        status: 'ready',
        updatedAt: 380,
      }),
      delegatedChildStart: sessionSummary('delegatedChildStart', {
        parentId: 'delegatedParentStart',
        status: 'starting',
        updatedAt: 385,
      }),
      permissionWait: sessionSummary('permissionWait', {
        status: 'awaiting_permission',
        permissionCount: 1,
        stillRunning: { commands: 0, subagents: 0, monitors: 1, reportsBack: true },
        updatedAt: 360,
      }),
      idleReady: sessionSummary('idleReady', {
        status: 'ready',
        attention: 'none',
        stillRunning: null,
        updatedAt: 900,
      }),
      emptyStillRunning: sessionSummary('emptyStillRunning', {
        status: 'ready',
        attention: 'none',
        stillRunning: { commands: 0, subagents: 0, reportsBack: false },
        updatedAt: 850,
      }),
      unreadDone: sessionSummary('unreadDone', {
        status: 'ready',
        attention: 'unread',
        updatedAt: 340,
      }),
    }

    const nodes = sessionTree(byId, '/repo')
    const rows = overviewRows({}, nodes)

    expect(rows.map((r) => [r.key, r.state])).toEqual([
      ['session:unreadDone', 'ready'],
      ['session:permissionWait', 'you'],
      ['session:delegatedParentStart', 'running'],
      ['session:monitorWait', 'waiting'],
      ['session:unreadWait', 'waiting'],
      ['session:unnamedWait', 'waiting'],
      ['session:readyMonitor', 'waiting'],
      ['session:subagentParent', 'waiting'],
      ['session:delegatedParentWait', 'waiting'],
    ])

    expect(countByState(rows)).toEqual({
      ready: 1,
      you: 1,
      running: 1,
      waiting: 6,
      stopped: 0,
    })

    const byKey = new Map(rows.map((r) => [r.key, r]))
    const delegatedWaitRow = byKey.get('session:delegatedParentWait')
    expect(delegatedWaitRow?.kind).toBe('session')
    if (delegatedWaitRow?.kind === 'session') {
      expect(sessionBackground(delegatedWaitRow.node)).toEqual({
        commands: 0,
        subagents: 0,
        monitors: 2,
      })
      expect(childSessionState(delegatedWaitRow.node.children[0]!)).toBe('waiting')
    }

    const delegatedStartRow = byKey.get('session:delegatedParentStart')
    expect(delegatedStartRow?.kind).toBe('session')
    if (delegatedStartRow?.kind === 'session') {
      expect(childSessionState(delegatedStartRow.node.children[0]!)).toBe('running')
    }

    const unnamedRow = byKey.get('session:unnamedWait')
    expect(unnamedRow?.kind).toBe('session')
    if (unnamedRow?.kind === 'session') {
      expect(sessionBackground(unnamedRow.node)).toEqual({
        commands: 0,
        subagents: 0,
        unnamed: true,
      })
    }
  })

  it('deduplicates sub-agent counts when both stillRunning and live subagents report them', () => {
    const byId: Record<string, SessionSummary> = {
      parent: sessionSummary('parent', {
        status: 'running',
        phase: 'waiting_background',
        stillRunning: { commands: 0, subagents: 1, reportsBack: true },
      }),
      sub: sessionSummary('sub', {
        parentId: 'parent',
        origin: 'subagent',
        status: 'running',
        phase: 'working',
      }),
    }

    const [node] = sessionTree(byId, '/repo')
    expect(sessionBackground(node!)).toEqual({ commands: 0, subagents: 1 })
  })

  it('renders an open waiting timeline bar and waiting plan step look for waiting sessions', () => {
    expect(
      sessionBars(
        'waiting',
        1_000,
        { turnStartedAt: 500, turnMs: 500 } as never,
        'Waiting on 1 monitor',
        2_500,
      ),
    ).toEqual([
      {
        key: 'turn',
        name: 'Waiting on 1 monitor',
        look: 'waiting',
        from: 1_000,
        to: 2_500,
        open: true,
      },
    ])

    const steps = planSteps(
      {
        plan: [
          { content: 'Start Codex CLI', status: 'completed' },
          { content: 'Wait for Codex result', status: 'in_progress' },
          { content: 'Review changes', status: 'pending' },
        ],
      } as never,
      'waiting',
    )
    expect(steps?.map((s) => [s.name, s.look])).toEqual([
      ['Start Codex CLI', 'done'],
      ['Wait for Codex result', 'waiting'],
      ['Review changes', 'todo'],
    ])
  })
})

describe('Bot work sessions in Overview and Needs You deduplication (#3901)', () => {
  it('includes bot_work in overviewTree, distinguishes Bot-handled vs escalated waiting state, and deduplicates needsYouTree', () => {
    const botMain = sessionSummary('bot-main-1', {
      origin: 'bot_main',
      status: 'awaiting_permission',
      permissionCount: 1,
      bot: { botId: 'bot-1', role: 'main', botName: 'Dev' },
      updatedAt: 500,
    })
    const handledWork = sessionSummary('work-handling', {
      origin: 'bot_work',
      status: 'awaiting_permission',
      permissionCount: 1,
      bot: { botId: 'bot-1', role: 'work', botName: 'Dev' },
      updatedAt: 400,
    })
    const escalatedWork = sessionSummary('work-escalated', {
      origin: 'bot_work',
      status: 'awaiting_permission',
      permissionCount: 1,
      bot: { botId: 'bot-1', role: 'work', botName: 'Dev' },
      updatedAt: 300,
    })
    const failedWork = sessionSummary('work-failed', {
      origin: 'bot_work',
      status: 'failed',
      attention: 'error',
      permissionCount: 0,
      bot: { botId: 'bot-1', role: 'work', botName: 'Dev' },
      updatedAt: 200,
    })

    const byId = {
      [botMain.id]: botMain,
      [handledWork.id]: handledWork,
      [escalatedWork.id]: escalatedWork,
      [failedWork.id]: failedWork,
    }

    // Sidebar sessionTree hides bot_work, while overviewTree includes them.
    expect(sessionTree(byId, '/repo')).toHaveLength(0)
    const ovNodes = overviewTree(byId)
    expect(ovNodes.map((n) => n.summary.id).sort()).toEqual([
      'work-escalated',
      'work-failed',
      'work-handling',
    ])

    // In Overview, non-escalated awaiting_permission bot_work stays 'running'; escalated shows 'you'.
    const rows = overviewRows({}, ovNodes, new Set(['work-escalated']))
    expect(rows.map((r) => [r.key, r.state])).toEqual([
      ['session:work-escalated', 'you'],
      ['session:work-handling', 'running'],
      ['session:work-failed', 'stopped'],
    ])

    // Needs You shows bot_main for escalated work permissions (not duplicate bot_work rows),
    // while still surfacing failed bot_work.
    const needsIds = needsYouTree(byId).map((n) => n.summary.id)
    expect(needsIds).toContain('bot-main-1')
    expect(needsIds).toContain('work-failed')
    expect(needsIds).not.toContain('work-handling')
    expect(needsIds).not.toContain('work-escalated')
  })
})
