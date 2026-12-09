import { describe, expect, it } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import {
  PLAN_CARD_DETAIL_WINDOW_LIMIT,
  cardRings,
  planCardResetPlan,
  type PlanCardResetPlan,
} from '@renderer/features/usage/plan-cards'

const NOW = 1_764_000_000_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 40,
    resetsAt: NOW + 3 * HOUR + 2 * MINUTE,
    observedAt: NOW - MINUTE,
    state: 'ok',
    ...overrides,
  }
}

/**
 * 统计指定卡片宽度模式下，每个窗口的实际重置倒计时在卡片正面的可见次数。
 * - compact（< 400px）：仅统计 `below` 与底栏 `compact-next`；
 * - wide（>= 400px）：仅统计 `below` 与行尾 `inline-wide`（`compact-next` 在宽卡下隐藏）。
 */
function countVisibleResets(
  plan: PlanCardResetPlan,
  layout: 'compact' | 'wide',
): Map<string, number> {
  const counts = new Map<string, number>()
  const bump = (windowId: string): void => {
    counts.set(windowId, (counts.get(windowId) ?? 0) + 1)
  }
  for (const slot of plan.windows) {
    if (slot.resetPlacement === 'below') bump(slot.ring.limit.window)
    if (layout === 'wide' && slot.resetPlacement === 'inline-wide') bump(slot.ring.limit.window)
  }
  if (layout === 'compact' && plan.footerReset.kind === 'compact-next') {
    bump(plan.footerReset.ring.limit.window)
  }
  return counts
}

/** 断言单张卡片在窄卡与宽卡布局下，任意窗口的重置倒计时均绝不超过 1 次。 */
function expectNoDuplicateResets(plan: PlanCardResetPlan, now: number): void {
  const compactCounts = countVisibleResets(plan, 'compact')
  const wideCounts = countVisibleResets(plan, 'wide')
  for (const slot of plan.windows) {
    const id = slot.ring.limit.window
    const hasFutureReset = slot.ring.limit.resetsAt !== null && slot.ring.limit.resetsAt > now
    const compact = compactCounts.get(id) ?? 0
    const wide = wideCounts.get(id) ?? 0
    expect(compact, `compact layout duplicated reset for ${id}`).toBeLessThanOrEqual(1)
    expect(wide, `wide layout duplicated reset for ${id}`).toBe(hasFutureReset ? 1 : 0)
  }
}

describe('planCardResetPlan countdown deduplication and pace separation', () => {
  it('shows each single-window reset exactly once across normal, reached, projected and idle states', () => {
    // 单窗口正常使用：次行唯一展示重置时间，底栏不重复。
    const normalRings = cardRings([makeLimit({ usedPercent: 35 })], NOW)
    const normalPlan = planCardResetPlan(normalRings, NOW)
    expect(normalPlan.windows).toHaveLength(1)
    expect(normalPlan.windows[0]!.primaryKind).toBe('percent')
    expect(normalPlan.windows[0]!.resetPlacement).toBe('below')
    expect(normalPlan.windows[0]!.projectedOutAt).toBeNull()
    expect(normalPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(normalPlan, NOW)
    expect(countVisibleResets(normalPlan, 'compact').get('five_hour')).toBe(1)

    // 单窗口已用完：主行显示“已用完”标签而非倒计时，次行保留唯一重置时间，底栏不重复。
    const reachedRings = cardRings(
      [makeLimit({ usedPercent: 100, state: 'reached', resetsAt: NOW + 3 * HOUR + 2 * MINUTE })],
      NOW,
    )
    const reachedPlan = planCardResetPlan(reachedRings, NOW)
    expect(reachedPlan.windows[0]!.primaryKind).toBe('reached')
    expect(reachedPlan.windows[0]!.resetPlacement).toBe('below')
    expect(reachedPlan.windows[0]!.projectedOutAt).toBeNull()
    expect(reachedPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(reachedPlan, NOW)
    expect(countVisibleResets(reachedPlan, 'compact').get('five_hour')).toBe(1)

    // 单窗口触发预计提前用完（已过 1 小时 / 20%，已用 60%）：预测与实际重置分离，且重置只出现 1 次。
    const projectedRings = cardRings(
      [makeLimit({ usedPercent: 60, resetsAt: NOW + 4 * HOUR })],
      NOW,
    )
    const projectedPlan = planCardResetPlan(projectedRings, NOW)
    expect(projectedPlan.windows[0]!.primaryKind).toBe('percent')
    expect(projectedPlan.windows[0]!.projectedOutAt).not.toBeNull()
    expect(projectedPlan.windows[0]!.projectedOutAt!).toBeGreaterThan(NOW)
    expect(projectedPlan.windows[0]!.projectedOutAt!).toBeLessThan(NOW + 4 * HOUR)
    expect(projectedPlan.windows[0]!.resetPlacement).toBe('below')
    expect(projectedPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(projectedPlan, NOW)
    expect(countVisibleResets(projectedPlan, 'compact').get('five_hour')).toBe(1)

    // 单窗口未开始或重置已过期：行内不显示重置时间，底栏提示未开始。
    const idleRings = cardRings([makeLimit({ usedPercent: 0, resetsAt: null })], NOW)
    const idlePlan = planCardResetPlan(idleRings, NOW)
    expect(idlePlan.windows[0]!.resetPlacement).toBe('none')
    expect(idlePlan.footerReset).toEqual({ kind: 'not-started' })
    expectNoDuplicateResets(idlePlan, NOW)

    const expiredRings = cardRings(
      [makeLimit({ usedPercent: 100, state: 'reached', resetsAt: NOW - MINUTE })],
      NOW,
    )
    const expiredPlan = planCardResetPlan(expiredRings, NOW)
    expect(expiredPlan.windows[0]!.primaryKind).toBe('percent')
    expect(expiredPlan.windows[0]!.resetPlacement).toBe('none')
    expect(expiredPlan.footerReset).toEqual({ kind: 'not-started' })
    expectNoDuplicateResets(expiredPlan, NOW)
  })

  it('deduplicates countdowns in two-window cards including reached 5h + active 7d and projected pace', () => {
    // 复现 #4571 经典场景：7 天正常 + 5 小时已用完（3 小时 2 分钟后重置）。
    const issueRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 45,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW + 3 * HOUR + 2 * MINUTE,
        }),
      ],
      NOW,
    )
    expect(issueRings).toHaveLength(PLAN_CARD_DETAIL_WINDOW_LIMIT)
    const issuePlan = planCardResetPlan(issueRings, NOW)
    const sevenDay = issuePlan.windows.find((w) => w.ring.limit.window === 'seven_day')!
    const fiveHour = issuePlan.windows.find((w) => w.ring.limit.window === 'five_hour')!

    expect(sevenDay.primaryKind).toBe('percent')
    expect(sevenDay.resetPlacement).toBe('below')
    expect(fiveHour.primaryKind).toBe('reached')
    expect(fiveHour.resetPlacement).toBe('below')
    expect(fiveHour.projectedOutAt).toBeNull()
    expect(issuePlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(issuePlan, NOW)
    expect(countVisibleResets(issuePlan, 'compact').get('five_hour')).toBe(1)
    expect(countVisibleResets(issuePlan, 'compact').get('seven_day')).toBe(1)

    // 双窗口含预测用完：7 天已过 2 天已用 65%（预计提前用完），5 小时正常。
    const pacedRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 65,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 20,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )
    const pacedPlan = planCardResetPlan(pacedRings, NOW)
    const pacedWeekly = pacedPlan.windows.find((w) => w.ring.limit.window === 'seven_day')!
    const pacedFiveHour = pacedPlan.windows.find((w) => w.ring.limit.window === 'five_hour')!
    expect(pacedWeekly.projectedOutAt).not.toBeNull()
    expect(pacedWeekly.resetPlacement).toBe('below')
    expect(pacedFiveHour.projectedOutAt).toBeNull()
    expect(pacedFiveHour.resetPlacement).toBe('below')
    expect(pacedPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(pacedPlan, NOW)

    // 双窗口中一个未开始、一个已启动：只展示已启动窗口的重置时间，底栏不重复也不报未开始。
    const partialRings = cardRings(
      [
        makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 25,
          resetsAt: NOW + 2 * HOUR,
        }),
      ],
      NOW,
    )
    const partialPlan = planCardResetPlan(partialRings, NOW)
    expect(partialPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(partialPlan, NOW)
    expect(countVisibleResets(partialPlan, 'compact').get('five_hour')).toBe(1)
    expect(countVisibleResets(partialPlan, 'compact').get('seven_day') ?? 0).toBe(0)
  })

  it('keeps multi-window (>2) cards compact while guaranteeing zero duplicate resets in compact and wide layouts', () => {
    // 3 窗口全部正常（均未超速）：窄卡仅底栏展示最早的 5 小时窗口 1 次，宽卡行尾各自展示 1 次并隐藏底栏。
    const allNormalRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 20,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 18,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 20,
          resetsAt: NOW + 3 * HOUR,
        }),
      ],
      NOW,
    )
    const allNormalPlan = planCardResetPlan(allNormalRings, NOW)
    expect(allNormalPlan.windows.every((slot) => slot.resetPlacement === 'inline-wide')).toBe(true)
    expect(allNormalPlan.footerReset.kind).toBe('compact-next')
    if (allNormalPlan.footerReset.kind === 'compact-next') {
      expect(allNormalPlan.footerReset.ring.limit.window).toBe('five_hour')
    }
    expectNoDuplicateResets(allNormalPlan, NOW)
    expect(countVisibleResets(allNormalPlan, 'compact').get('five_hour')).toBe(1)
    expect(countVisibleResets(allNormalPlan, 'compact').get('seven_day') ?? 0).toBe(0)

    // 3 窗口中最早重置的 5 小时已用完：5 小时在行内展示唯一重置时间，底栏不再重复。
    const earliestReachedRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 40,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 22,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW + 3 * HOUR + 2 * MINUTE,
        }),
      ],
      NOW,
    )
    const earliestReachedPlan = planCardResetPlan(earliestReachedRings, NOW)
    const reachedFiveHour = earliestReachedPlan.windows.find(
      (w) => w.ring.limit.window === 'five_hour',
    )!
    expect(reachedFiveHour.primaryKind).toBe('reached')
    expect(reachedFiveHour.resetPlacement).toBe('below')
    expect(earliestReachedPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(earliestReachedPlan, NOW)
    expect(countVisibleResets(earliestReachedPlan, 'compact').get('five_hour')).toBe(1)

    // 3 窗口中非最早窗口（7 天）触发预计用完，而最早窗口（5 小时）正常：
    // 7 天在次行分离展示预计用完与实际重置，5 小时在窄卡走底栏、宽卡走行尾，全程无重复。
    const nonEarliestProjectedRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 70,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 15,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 10,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )
    const nonEarliestProjectedPlan = planCardResetPlan(nonEarliestProjectedRings, NOW)
    const weeklySlot = nonEarliestProjectedPlan.windows.find(
      (w) => w.ring.limit.window === 'seven_day',
    )!
    const fiveHourSlot = nonEarliestProjectedPlan.windows.find(
      (w) => w.ring.limit.window === 'five_hour',
    )!
    expect(weeklySlot.projectedOutAt).not.toBeNull()
    expect(weeklySlot.resetPlacement).toBe('below')
    expect(fiveHourSlot.resetPlacement).toBe('inline-wide')
    expect(nonEarliestProjectedPlan.footerReset.kind).toBe('compact-next')
    if (nonEarliestProjectedPlan.footerReset.kind === 'compact-next') {
      expect(nonEarliestProjectedPlan.footerReset.ring.limit.window).toBe('five_hour')
    }
    expectNoDuplicateResets(nonEarliestProjectedPlan, NOW)
    expect(countVisibleResets(nonEarliestProjectedPlan, 'compact').get('seven_day')).toBe(1)
    expect(countVisibleResets(nonEarliestProjectedPlan, 'compact').get('five_hour')).toBe(1)

    // 3 窗口中最早重置的 5 小时触发预计用完：5 小时已在次行显示预测与重置，底栏隐藏避免重复。
    const earliestProjectedRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 25,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 12,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 75,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )
    const earliestProjectedPlan = planCardResetPlan(earliestProjectedRings, NOW)
    const projectedFiveHour = earliestProjectedPlan.windows.find(
      (w) => w.ring.limit.window === 'five_hour',
    )!
    expect(projectedFiveHour.projectedOutAt).not.toBeNull()
    expect(projectedFiveHour.resetPlacement).toBe('below')
    expect(earliestProjectedPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(earliestProjectedPlan, NOW)

    // 3 窗口中非最早窗口（7 天 · Sonnet）已用完，最早窗口（5 小时）正常：
    // 已用完的 Sonnet 在次行展示自身重置时间，最早的 5 小时在窄卡走底栏、宽卡走行尾，全程无重复。
    const nonEarliestReachedRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 20,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 15,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )
    const nonEarliestReachedPlan = planCardResetPlan(nonEarliestReachedRings, NOW)
    const sonnetSlot = nonEarliestReachedPlan.windows.find(
      (w) => w.ring.limit.window === 'seven_day_sonnet',
    )!
    expect(sonnetSlot.primaryKind).toBe('reached')
    expect(sonnetSlot.resetPlacement).toBe('below')
    expect(nonEarliestReachedPlan.footerReset.kind).toBe('compact-next')
    if (nonEarliestReachedPlan.footerReset.kind === 'compact-next') {
      expect(nonEarliestReachedPlan.footerReset.ring.limit.window).toBe('five_hour')
    }
    expectNoDuplicateResets(nonEarliestReachedPlan, NOW)
    expect(countVisibleResets(nonEarliestReachedPlan, 'compact').get('seven_day_sonnet')).toBe(1)
    expect(countVisibleResets(nonEarliestReachedPlan, 'compact').get('five_hour')).toBe(1)
  })

  it('suppresses duplicate footer countdown when multi-window model groups share the earliest reset bucket', () => {
    const sharedReset = NOW + 3 * HOUR + 2 * MINUTE
    const groupRings = cardRings(
      [
        makeLimit({
          window: 'five_hour_claude',
          label: '5-hour · Claude',
          usedPercent: 100,
          state: 'reached',
          resetsAt: sharedReset,
        }),
        makeLimit({
          window: 'five_hour_gemini',
          label: '5-hour · Gemini',
          usedPercent: 30,
          // 与 Claude 相差 15 秒，落入同一分钟倒计时桶（同显示为 3h 2m）
          resetsAt: sharedReset + 15_000,
        }),
        makeLimit({
          window: 'five_hour_gpt',
          label: '5-hour · GPT',
          usedPercent: 15,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )

    const plan = planCardResetPlan(groupRings, NOW)
    const claude = plan.windows.find((w) => w.ring.limit.window === 'five_hour_claude')!
    const gemini = plan.windows.find((w) => w.ring.limit.window === 'five_hour_gemini')!
    expect(claude.primaryKind).toBe('reached')
    expect(claude.resetPlacement).toBe('below')
    expect(gemini.resetPlacement).toBe('inline-wide')
    // 最早重置时刻已由 Claude 行内展示，底栏不再重复同倒计时。
    expect(plan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(plan, NOW)
  })

  it('handles empty rings and amount-based limits cleanly without projections or duplicate resets', () => {
    const emptyPlan = planCardResetPlan([], NOW)
    expect(emptyPlan.windows).toEqual([])
    expect(emptyPlan.footerReset).toEqual({ kind: 'none' })

    const amountRings = cardRings(
      [
        makeLimit({
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 72,
          resetsAt: NOW + 10 * DAY,
          amount: { used: 14.4, total: 20, unit: 'USD' },
        }),
      ],
      NOW,
    )
    const amountPlan = planCardResetPlan(amountRings, NOW)
    expect(amountPlan.windows[0]!.projectedOutAt).toBeNull()
    expect(amountPlan.windows[0]!.resetPlacement).toBe('below')
    expect(amountPlan.footerReset).toEqual({ kind: 'none' })
    expectNoDuplicateResets(amountPlan, NOW)
  })
})
