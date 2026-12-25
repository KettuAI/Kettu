import { describe, expect, it } from 'vitest'
import type { BotDelivery } from '@shared/bot-delivery'
import type { BotHandoffView, BotRequest, BotView } from '@shared/bots'
import {
  BOT_TODAY_INITIAL_LIMIT,
  localStartOfDay,
  nextLocalMidnight,
  resolveBotTodayTasks,
} from './bot-today-tasks'

function makeBot(overrides: Partial<Pick<BotView, 'id' | 'todayCount' | 'handoffs'>> = {}) {
  return {
    id: 'bot-1',
    todayCount: 0,
    handoffs: [] as BotHandoffView[],
    ...overrides,
  }
}

function makeRequest(overrides: Partial<BotRequest> = {}): BotRequest {
  const now = new Date(2026, 11, 25, 14, 0, 0, 0).getTime()
  return {
    id: 'req-1',
    botId: 'bot-1',
    title: 'Task',
    prompt: 'Do task',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'Local',
    targetPlatform: 'darwin',
    projectPath: '/workspace/app',
    projectName: 'app',
    agentId: 'claude-code',
    model: null,
    scope: { level: 'edit', web: true },
    worktree: true,
    branch: 'kettu/task',
    sessionId: 'sess-1',
    status: 'delivered',
    summary: 'Done',
    error: null,
    dedupKey: null,
    createdAt: now - 30 * 60_000,
    updatedAt: now,
    startedAt: now - 25 * 60_000,
    endedAt: now,
    archivedAt: null,
    ...overrides,
  }
}

function mergedDelivery(at: number): BotDelivery {
  return {
    summary: 'Merged PR',
    checks: [{ name: 'typecheck', ok: true }],
    checksMs: 1200,
    rule: 'push -> pr -> ci -> merge',
    steps: [
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 42 },
      { kind: 'ci', state: 'done', passed: 3, total: 3 },
      { kind: 'merge', state: 'done', into: 'dev' },
    ],
    base: 'dev',
    added: 10,
    removed: 2,
    files: 1,
    cleanedAt: at,
    reportedAt: at,
  }
}

function waitingDelivery(at: number): BotDelivery {
  return {
    summary: 'Awaiting user choice',
    checks: [{ name: 'typecheck', ok: true }],
    checksMs: 800,
    rule: null,
    steps: [],
    base: 'dev',
    added: 5,
    removed: 1,
    files: 1,
    reportedAt: at,
  }
}

describe('resolveBotTodayTasks', () => {
  const todayNoon = new Date(2026, 11, 25, 12, 0, 0, 0).getTime()
  const dayStart = localStartOfDay(todayNoon)

  it('keeps header and footer counts identical when completed tasks are archived, merged, or retried', () => {
    const requests: BotRequest[] = [
      // Plain unarchived completed task
      makeRequest({ id: 'done-live-1', endedAt: dayStart + 60_000, updatedAt: dayStart + 60_000 }),
      // Completed task whose work session was archived by the Bot
      makeRequest({
        id: 'done-archived-1',
        endedAt: dayStart + 120_000,
        updatedAt: dayStart + 180_000,
        archivedAt: dayStart + 180_000,
      }),
      // Merged delivery that was also archived after merge
      makeRequest({
        id: 'done-merged-archived',
        endedAt: dayStart + 240_000,
        updatedAt: dayStart + 300_000,
        archivedAt: dayStart + 300_000,
        delivery: mergedDelivery(dayStart + 240_000),
      }),
      // Retried task: two attempts collapsed into one completed task
      makeRequest({
        id: 'retry-1',
        status: 'failed',
        endedAt: dayStart + 300_000,
        updatedAt: dayStart + 300_000,
        supersededBy: 'retry-2',
      }),
      makeRequest({
        id: 'retry-2',
        taskId: 'retry-1',
        attempt: 2,
        endedAt: dayStart + 360_000,
        updatedAt: dayStart + 360_000,
        archivedAt: dayStart + 400_000,
      }),
      // Delivered but waiting on user choice -> belongs in Waiting for you, not Today
      makeRequest({
        id: 'waiting-delivery',
        endedAt: dayStart + 420_000,
        updatedAt: dayStart + 420_000,
        delivery: waitingDelivery(dayStart + 420_000),
      }),
      // Non-completed statuses today (still counted in host bot.todayCount, must NOT enter Today)
      makeRequest({
        id: 'running-1',
        status: 'running',
        endedAt: null,
        updatedAt: dayStart + 500_000,
      }),
      makeRequest({
        id: 'failed-1',
        status: 'failed',
        endedAt: dayStart + 510_000,
        updatedAt: dayStart + 510_000,
      }),
      makeRequest({
        id: 'cancelled-1',
        status: 'cancelled',
        endedAt: dayStart + 520_000,
        updatedAt: dayStart + 520_000,
      }),
      // Yesterday's completed task archived today -> endedAt is yesterday, must NOT enter Today
      makeRequest({
        id: 'yesterday-archived-today',
        createdAt: dayStart - 3_600_000,
        startedAt: dayStart - 3_500_000,
        endedAt: dayStart - 60_000,
        updatedAt: dayStart + 600_000,
        archivedAt: dayStart + 600_000,
      }),
      // Started yesterday but completed today -> MUST enter Today
      makeRequest({
        id: 'cross-midnight-done',
        createdAt: dayStart - 600_000,
        startedAt: dayStart - 500_000,
        endedAt: dayStart + 30_000,
        updatedAt: dayStart + 30_000,
      }),
      // Another Bot's request -> ignored
      makeRequest({
        id: 'other-bot',
        botId: 'bot-2',
        endedAt: dayStart + 700_000,
        updatedAt: dayStart + 700_000,
      }),
    ]

    // Host daily-limit counter disagrees (13), mimicking issue #10997.
    const summary = resolveBotTodayTasks({
      bot: makeBot({ todayCount: 13 }),
      requests,
      now: todayNoon,
    })

    expect(summary.headerCount).toBe(5)
    expect(summary.footerCount).toBe(5)
    expect(summary.items.map((item) => item.key)).toEqual([
      'retry-2',
      'done-merged-archived',
      'done-archived-1',
      'done-live-1',
      'cross-midnight-done',
    ])
    expect(summary.visibleItems).toHaveLength(5)
    expect(summary.hasMore).toBe(false)
    expect(summary.hiddenCount).toBe(0)
  })

  it('caps the initial list when exceeding the first page while keeping header and footer equal to the total', () => {
    // 16 completed today (12 plain + 4 merged, 13 archived) + 2 failed + 2 cancelled + 1 running
    const requests: BotRequest[] = []
    for (let i = 0; i < 16; i++) {
      const finished = dayStart + (i + 1) * 60_000
      requests.push(
        makeRequest({
          id: `done-${i + 1}`,
          endedAt: finished,
          updatedAt: finished,
          archivedAt: i < 13 ? finished + 5_000 : null,
          delivery: i % 4 === 0 ? mergedDelivery(finished) : undefined,
        }),
      )
    }
    requests.push(
      makeRequest({ id: 'fail-1', status: 'failed', endedAt: dayStart + 2_000_000 }),
      makeRequest({ id: 'fail-2', status: 'failed', endedAt: dayStart + 2_010_000 }),
      makeRequest({ id: 'cancel-1', status: 'cancelled', endedAt: dayStart + 2_020_000 }),
      makeRequest({ id: 'cancel-2', status: 'cancelled', endedAt: dayStart + 2_030_000 }),
      makeRequest({
        id: 'run-1',
        status: 'running',
        endedAt: null,
        updatedAt: dayStart + 2_040_000,
      }),
    )

    const bot = makeBot({ todayCount: 19 })
    const collapsed = resolveBotTodayTasks({ bot, requests, now: todayNoon, showAll: false })

    expect(collapsed.headerCount).toBe(16)
    expect(collapsed.footerCount).toBe(16)
    expect(collapsed.items).toHaveLength(16)
    expect(collapsed.visibleItems).toHaveLength(BOT_TODAY_INITIAL_LIMIT)
    expect(collapsed.hasMore).toBe(true)
    expect(collapsed.hiddenCount).toBe(16 - BOT_TODAY_INITIAL_LIMIT)
    expect(collapsed.visibleItems[0]!.key).toBe('done-16')

    const expanded = resolveBotTodayTasks({ bot, requests, now: todayNoon, showAll: true })

    expect(expanded.headerCount).toBe(16)
    expect(expanded.footerCount).toBe(16)
    expect(expanded.visibleItems).toHaveLength(16)
    expect(expanded.hasMore).toBe(false)
    expect(expanded.hiddenCount).toBe(0)
  })

  it('rolls header and footer counts over together at local midnight even with stale bot.todayCount', () => {
    const beforeMidnight = new Date(2026, 11, 25, 23, 59, 59, 999).getTime()
    const atMidnight = nextLocalMidnight(beforeMidnight)
    expect(atMidnight).toBe(new Date(2026, 11, 26, 0, 0, 0, 0).getTime())

    const requests = [
      makeRequest({
        id: 'day1-1',
        endedAt: beforeMidnight - 120_000,
        updatedAt: beforeMidnight - 120_000,
        archivedAt: beforeMidnight - 60_000,
      }),
      makeRequest({
        id: 'day1-2',
        endedAt: beforeMidnight - 10_000,
        updatedAt: beforeMidnight - 10_000,
      }),
    ]
    const bot = makeBot({ todayCount: 13 })

    const before = resolveBotTodayTasks({ bot, requests, now: beforeMidnight })
    expect(before.headerCount).toBe(2)
    expect(before.footerCount).toBe(2)

    const after = resolveBotTodayTasks({ bot, requests, now: atMidnight })
    expect(after.headerCount).toBe(0)
    expect(after.footerCount).toBe(0)
    expect(after.items).toHaveLength(0)

    const nextDayDone = [
      ...requests,
      makeRequest({
        id: 'day2-1',
        endedAt: atMidnight + 5_000,
        updatedAt: atMidnight + 5_000,
      }),
    ]
    const afterNew = resolveBotTodayTasks({ bot, requests: nextDayDone, now: atMidnight + 10_000 })
    expect(afterNew.headerCount).toBe(1)
    expect(afterNew.footerCount).toBe(1)
    expect(afterNew.items.map((item) => item.key)).toEqual(['day2-1'])
  })

  it('includes completed outgoing handoffs from today in both counts and excludes failed/incoming handoffs', () => {
    const handoffs: BotHandoffView[] = [
      {
        id: 'ho-ok',
        fromBotId: 'bot-1',
        toBotId: 'bot-2',
        fromSessionId: 's-1',
        title: 'Completed handoff',
        chain: ['bot-1', 'bot-2'],
        status: 'completed',
        createdAt: dayStart + 10_000,
        endedAt: dayStart + 90_000,
      },
      {
        id: 'ho-fail',
        fromBotId: 'bot-1',
        toBotId: 'bot-2',
        fromSessionId: 's-1',
        title: 'Failed handoff',
        chain: ['bot-1', 'bot-2'],
        status: 'failed',
        createdAt: dayStart + 20_000,
        endedAt: dayStart + 100_000,
      },
      {
        id: 'ho-in',
        fromBotId: 'bot-2',
        toBotId: 'bot-1',
        fromSessionId: 's-2',
        title: 'Incoming handoff',
        chain: ['bot-2', 'bot-1'],
        status: 'completed',
        createdAt: dayStart + 30_000,
        endedAt: dayStart + 110_000,
      },
    ]

    const summary = resolveBotTodayTasks({
      bot: makeBot({ todayCount: 99, handoffs }),
      requests: [
        makeRequest({ id: 'done-1', endedAt: dayStart + 50_000, updatedAt: dayStart + 50_000 }),
      ],
      now: todayNoon,
    })

    expect(summary.headerCount).toBe(2)
    expect(summary.footerCount).toBe(2)
    expect(summary.items.map((item) => item.key)).toEqual(['handoff:ho-ok', 'done-1'])
  })
})
