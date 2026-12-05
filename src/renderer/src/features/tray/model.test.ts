import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { RoutineView } from '@shared/routines'
import {
  DEFAULT_TRAY_WIDGETS,
  isTrayWidgetList,
  matchingTrayPreset,
  readTrayWidgets,
  TRAY_WIDGET_PRESETS,
  type TrayHostAgents,
} from '@shared/tray'
import type { UsageSummary } from '@shared/usage'
import { buildTrayUsageView, dueReads, routinesSummary, trayUsageBounds } from './model'

const MINUTE = 60_000
const NOW = 100 * 60 * MINUTE

function agent(id: string, email: string | null, readAt: number | null, extra = {}): AgentStatus {
  return {
    id,
    name: id,
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    registered: true,
    hidden: false,
    state: 'ready',
    capabilities: { reports: true },
    account: { kind: 'account', label: 'Claude Max', email },
    limits:
      readAt === null
        ? []
        : [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 10,
              resetsAt: NOW + 60 * MINUTE,
              state: 'ok',
              observedAt: readAt,
            },
          ],
    ...extra,
  } as unknown as AgentStatus
}

describe('dueReads', () => {
  it('reads an account once, and only once its newest reading anywhere is old', () => {
    const local = [
      agent('a', 'one@example.com', NOW - 10 * MINUTE),
      agent('b', 'one@example.com', NOW - 10 * MINUTE),
      agent('c', 'two@example.com', NOW - 10 * MINUTE),
      agent('d', null, null),
    ]
    const others: TrayHostAgents[] = [
      {
        hostId: 'other',
        agents: [
          {
            id: 'claude-code',
            harnessId: 'claude-code',
            account: { kind: 'account', label: 'Claude Max', email: 'two@example.com' },
            limits: agent('x', null, NOW - MINUTE).limits,
          },
        ],
      },
    ]
    const due = dueReads(local, others, NOW)
    expect([...due.values()]).toEqual(['a', 'd'])
  })

  it('never asks an agent that is not running, turned off or unable to report', () => {
    const local = [
      agent('starting', 'a@example.com', null, { state: 'starting' }),
      agent('off', 'b@example.com', null, { disabled: true }),
      agent('silent', 'c@example.com', null, { capabilities: { reports: false } }),
      agent('gone', 'd@example.com', null, { registered: false }),
    ]
    expect(dueReads(local, [], NOW).size).toBe(0)
  })
})

describe('tray widgets schema', () => {
  it('validates allowed sizes and rejects duplicates or unknown kinds', () => {
    expect(isTrayWidgetList(DEFAULT_TRAY_WIDGETS)).toBe(true)
    expect(isTrayWidgetList(TRAY_WIDGET_PRESETS.compact)).toBe(true)
    expect(isTrayWidgetList(TRAY_WIDGET_PRESETS.power)).toBe(true)
    expect(isTrayWidgetList([])).toBe(true)
    expect(isTrayWidgetList([{ kind: 'usage', size: '1x1' }])).toBe(false)
    expect(
      isTrayWidgetList([
        { kind: 'sound', size: '1x1' },
        { kind: 'sound', size: '2x1' },
      ]),
    ).toBe(false)
    expect(isTrayWidgetList([{ kind: 'unknown', size: '1x1' }])).toBe(false)
  })

  it('reads stored widgets leniently and matches built-in presets', () => {
    expect(readTrayWidgets('bad')).toEqual(DEFAULT_TRAY_WIDGETS)
    expect(
      readTrayWidgets([
        { kind: 'remote', size: '2x1' },
        { kind: 'future-widget', size: '1x1' },
        { kind: 'remote', size: '1x1' },
        { kind: 'usage', size: 'invalid-size' },
      ]),
    ).toEqual([
      { kind: 'remote', size: '2x1' },
      { kind: 'usage', size: '4x2' },
    ])
    expect(matchingTrayPreset(TRAY_WIDGET_PRESETS.compact)).toBe('compact')
    expect(matchingTrayPreset([{ kind: 'remote', size: '2x1' }])).toBeNull()
  })
})

describe('buildTrayUsageView', () => {
  it('computes priced totals, cache share, peak bar and top agents', () => {
    const bounds = trayUsageBounds(NOW)
    const summary: UsageSummary = {
      days: [
        {
          day: 2,
          agentId: 'claude-code',
          input: 1000,
          output: 500,
          reasoning: 0,
          cacheRead: 8500,
          cacheWrite: 0,
          requests: 4,
          turns: 2,
          cost: 2.5,
          unpricedTokens: 0,
          cacheSaved: 1.2,
        },
        {
          day: 6,
          agentId: 'codex',
          input: 500,
          output: 500,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          requests: 2,
          turns: 1,
          cost: 0.5,
          unpricedTokens: 0,
          cacheSaved: 0,
        },
      ],
      clock: [],
      models: [
        {
          agentId: 'claude-code',
          model: 'claude-opus-4-6',
          input: 1000,
          output: 500,
          reasoning: 0,
          cacheRead: 8500,
          cacheWrite: 0,
          requests: 4,
          turns: 2,
          cost: 2.5,
          unpricedTokens: 0,
          cacheSaved: 1.2,
        },
        {
          agentId: 'codex',
          model: 'gpt-5',
          input: 500,
          output: 500,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          requests: 2,
          turns: 1,
          cost: 0.5,
          unpricedTokens: 0,
          cacheSaved: 0,
        },
      ],
      projects: [],
      sources: {},
      first: bounds.weekStart,
      agents: ['claude-code', 'codex'],
      pricesAsOf: '2026-12-01',
    }
    const view = buildTrayUsageView('7d', summary, null, [agent('claude-code', null, NOW)], NOW)
    expect(view.empty).toBe(false)
    expect(view.unpricedOnly).toBe(false)
    expect(view.cost).toBeCloseTo(3.0)
    expect(view.tokens).toBe(11_000)
    expect(view.cacheSaved).toBeCloseTo(1.2)
    expect(view.bars).toHaveLength(7)
    expect(view.bars[2]!.peak).toBe(true)
    expect(view.agents.map((a) => a.agentId)).toEqual(['claude-code', 'codex'])
  })

  it('marks unpriced-only usage cleanly instead of showing $0.00', () => {
    const bounds = trayUsageBounds(NOW)
    const summary: UsageSummary = {
      days: [
        {
          day: 0,
          agentId: 'codex',
          input: 4000,
          output: 1000,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          requests: 3,
          turns: 3,
          cost: null,
          unpricedTokens: 5000,
          cacheSaved: 0,
        },
      ],
      clock: [],
      models: [],
      projects: [],
      sources: {},
      first: bounds.todayStart,
      agents: ['codex'],
      pricesAsOf: '2026-12-01',
    }
    const view = buildTrayUsageView('today', null, summary, [], NOW)
    expect(view.empty).toBe(false)
    expect(view.unpricedOnly).toBe(true)
    expect(view.cost).toBeNull()
    expect(view.tokens).toBe(5000)
  })
})

describe('routinesSummary', () => {
  const base = (patch: Partial<RoutineView>): RoutineView =>
    ({
      id: 'r-1',
      name: 'Daily triage',
      state: 'on',
      nextRunAt: NOW + 60 * MINUTE,
      activeRun: null,
      lastRun: null,
      unseen: { failed: 0, ended: 0 },
      ...patch,
    }) as unknown as RoutineView

  it('prioritizes waiting > running > failed > idle', () => {
    expect(routinesSummary([base({})])).toEqual({
      kind: 'idle',
      activeCount: 1,
      nextRunAt: NOW + 60 * MINUTE,
    })
    expect(routinesSummary([base({ unseen: { failed: 2, ended: 0 } })])).toMatchObject({
      kind: 'failed',
      count: 2,
    })
    expect(
      routinesSummary([
        base({ activeRun: { id: 'run-1', routineId: 'r-1', status: 'running' } as never }),
        base({ id: 'r-2', unseen: { failed: 1, ended: 0 } }),
      ]),
    ).toMatchObject({ kind: 'running', name: 'Daily triage' })
    expect(
      routinesSummary([
        base({ activeRun: { id: 'run-1', routineId: 'r-1', status: 'running' } as never }),
        base({
          id: 'r-2',
          activeRun: { id: 'run-2', routineId: 'r-2', status: 'waiting' } as never,
        }),
      ]),
    ).toMatchObject({ kind: 'waiting', count: 1 })
  })
})
