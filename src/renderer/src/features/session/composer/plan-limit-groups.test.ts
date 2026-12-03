import { describe, expect, it } from 'vitest'
import type { PlanLimit } from '@shared/agent-host'
import { groupPlanLimits, isPlanLimitStale, planWaveTier } from './plan-limit-groups'

const NOW = Date.UTC(2026, 10, 24, 19, 36)

function limit(
  window: string,
  label: string,
  usedPercent: number | null,
  extra: Partial<PlanLimit> = {},
): PlanLimit {
  return {
    window,
    label,
    usedPercent,
    resetsAt: NOW + 60_000,
    state: 'ok',
    observedAt: NOW,
    ...extra,
  }
}

describe('groupPlanLimits', () => {
  it('groups Antigravity model pools, orders Weekly before 5-hour inside each group, and pins the current group', () => {
    const geminiWeekly = limit('seven_day_gemini_models', 'Weekly · Gemini Models', 1, {
      models: ['Gemini 4 Neon', 'Gemini 3.8 Flash'],
    })
    const gemini5h = limit('five_hour_gemini_models', '5-hour · Gemini Models', 1, {
      models: ['Gemini 4 Neon', 'Gemini 3.8 Flash'],
    })
    const thirdPartyWeekly = limit(
      'seven_day_claude_and_gpt_models',
      'Weekly · Claude and GPT models',
      0,
      { models: ['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-OSS 120B'] },
    )
    const thirdParty5h = limit(
      'five_hour_claude_and_gpt_models',
      '5-hour · Claude and GPT models',
      0,
      { models: ['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-OSS 120B'] },
    )
    const all = [gemini5h, geminiWeekly, thirdParty5h, thirdPartyWeekly]

    // When using a Claude/GPT model, the Claude and GPT models group is pinned first and marked current.
    const claudeGroups = groupPlanLimits(all, [thirdPartyWeekly, thirdParty5h])
    expect(claudeGroups).toHaveLength(2)
    expect(claudeGroups[0]).toMatchObject({
      kind: 'group',
      title: 'Claude and GPT models',
      current: true,
      models: ['Claude Sonnet 4.6', 'Claude Opus 4.6', 'GPT-OSS 120B'],
    })
    expect(claudeGroups[0]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['seven_day_claude_and_gpt_models', 'window'],
      ['five_hour_claude_and_gpt_models', 'window'],
    ])
    expect(claudeGroups[1]).toMatchObject({
      kind: 'group',
      title: 'Gemini Models',
      current: false,
      models: ['Gemini 4 Neon', 'Gemini 3.8 Flash'],
    })
    expect(claudeGroups[1]!.items.map((item) => item.limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])

    // When every group matches (unknown model fallback), none is marked current.
    const allHeld = groupPlanLimits(all, all)
    expect(allHeld.every((g) => !g.current)).toBe(true)
  })

  it('places classic Codex dual windows in an untitled solo group with longer period first', () => {
    const groups = groupPlanLimits([
      limit('five_hour', '5-hour', 24),
      limit('seven_day', 'Weekly', 12),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ kind: 'solo', title: null, current: false })
    expect(groups[0]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['seven_day', 'window'],
      ['five_hour', 'window'],
    ])
  })

  it('splits Claude Code base pool and per-model weekly windows into separate groups', () => {
    const five = limit('five_hour', '5-hour', 42)
    const week = limit('seven_day', 'Weekly', 28)
    const opus = limit('seven_day_opus', 'Weekly · Opus', 64)
    const sonnet = limit('seven_day_sonnet', 'Weekly · Sonnet', 18)

    const groups = groupPlanLimits([five, week, opus, sonnet], [five, week, opus])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ kind: 'all', title: null, current: true })
    expect(groups[0]!.items.map((item) => item.limit.window)).toEqual(['seven_day', 'five_hour'])
    expect(groups[1]).toMatchObject({
      kind: 'scoped',
      title: null,
      windowKind: 'seven_day',
      current: false,
    })
    expect(groups[1]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['seven_day_opus', 'scope'],
      ['seven_day_sonnet', 'scope'],
    ])
  })

  it('separates Codex base pool from additional model pools with longer period first in each', () => {
    const groups = groupPlanLimits([
      limit('five_hour', '5-hour', 10),
      limit('seven_day', 'Weekly', 20),
      limit('gpt_5_3_codex_spark_five_hour', '5-hour · GPT-5.3-Codex-Spark', 5),
      limit('gpt_5_3_codex_spark_seven_day', 'Weekly · GPT-5.3-Codex-Spark', 15),
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ kind: 'all', title: null })
    expect(groups[0]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['seven_day', 'window'],
      ['five_hour', 'window'],
    ])
    expect(groups[1]).toMatchObject({ kind: 'group', title: 'GPT-5.3-Codex-Spark' })
    expect(groups[1]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['gpt_5_3_codex_spark_seven_day', 'window'],
      ['gpt_5_3_codex_spark_five_hour', 'window'],
    ])
  })

  it('groups OpenCode multi-provider quotas by provider with longer period first', () => {
    const groups = groupPlanLimits([
      limit('anthropic:five_hour', 'Anthropic · 5-hour', 50),
      limit('anthropic:seven_day', 'Anthropic · Weekly', 30),
      limit('openai:five_hour', 'OpenAI · 5-hour', 10),
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ kind: 'group', title: 'Anthropic' })
    expect(groups[0]!.items.map((item) => [item.limit.window, item.labelMode])).toEqual([
      ['anthropic:seven_day', 'window'],
      ['anthropic:five_hour', 'window'],
    ])
    expect(groups[1]).toMatchObject({ kind: 'group', title: 'OpenAI' })
  })

  it('keeps unknown and untimed windows at the end after timed windows ordered longest to shortest', () => {
    const groups = groupPlanLimits([
      limit('overage', 'Extra usage', 15),
      limit('custom_bucket', 'Vendor Quota', 40),
      limit('30_minute', '30-minute', 5),
      limit('five_hour', '5-hour', 20),
      limit('12_hour', '12-hour', 25),
      limit('daily', 'Daily', 30),
      limit('3_day', '3-day', 35),
      limit('seven_day', 'Weekly', 45),
      limit('monthly', 'Monthly', 50),
      limit('annual', 'Annual', 60),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.items.map((item) => item.limit.window)).toEqual([
      'annual',
      'monthly',
      'seven_day',
      '3_day',
      'daily',
      '12_hour',
      'five_hour',
      '30_minute',
      'overage',
      'custom_bucket',
    ])
  })

  it('returns an empty array for empty input and keeps full labels for unknown window names', () => {
    expect(groupPlanLimits([])).toEqual([])
    const groups = groupPlanLimits([limit('custom_bucket', 'Vendor Quota', 40)])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('solo')
    expect(groups[0]!.items[0]!.labelMode).toBe('full')
  })
})

describe('planWaveTier', () => {
  it('按四档已用百分比临界点准确归档，并优先处理 reached 状态与空值', () => {
    expect(planWaveTier({ usedPercent: null, state: 'ok' })).toBe('safe')
    expect(planWaveTier({ usedPercent: 0, state: 'ok' })).toBe('safe')
    expect(planWaveTier({ usedPercent: 49.4, state: 'ok' })).toBe('safe')
    expect(planWaveTier({ usedPercent: 49.5, state: 'ok' })).toBe('mid')
    expect(planWaveTier({ usedPercent: 69.4, state: 'ok' })).toBe('mid')
    expect(planWaveTier({ usedPercent: 69.5, state: 'ok' })).toBe('warn')
    expect(planWaveTier({ usedPercent: 89.4, state: 'warning' })).toBe('warn')
    expect(planWaveTier({ usedPercent: 89.5, state: 'warning' })).toBe('crit')
    expect(planWaveTier({ usedPercent: 100, state: 'reached' })).toBe('crit')
    expect(planWaveTier({ usedPercent: 20, state: 'reached' })).toBe('crit')
  })

  it('drops expired windows back to safe once resetsAt <= now while keeping active and untimed windows unchanged', () => {
    expect(isPlanLimitStale({ resetsAt: NOW - 1 }, NOW)).toBe(true)
    expect(isPlanLimitStale({ resetsAt: NOW }, NOW)).toBe(true)
    expect(isPlanLimitStale({ resetsAt: NOW + 1 }, NOW)).toBe(false)
    expect(isPlanLimitStale({ resetsAt: null }, NOW)).toBe(false)

    // Before reset: preserves warn/crit tier.
    expect(planWaveTier({ usedPercent: 85, state: 'warning', resetsAt: NOW + 60_000 }, NOW)).toBe(
      'warn',
    )
    expect(planWaveTier({ usedPercent: 100, state: 'reached', resetsAt: NOW + 1 }, NOW)).toBe(
      'crit',
    )

    // At or after reset: drops back to safe even if prior state was warning or reached.
    expect(planWaveTier({ usedPercent: 85, state: 'warning', resetsAt: NOW }, NOW)).toBe('safe')
    expect(planWaveTier({ usedPercent: 100, state: 'reached', resetsAt: NOW - 60_000 }, NOW)).toBe(
      'safe',
    )

    // Untimed windows never expire.
    expect(planWaveTier({ usedPercent: 95, state: 'warning', resetsAt: null }, NOW)).toBe('crit')
  })
})
