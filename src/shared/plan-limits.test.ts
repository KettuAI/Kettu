import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import enCommon from './locales/en/common.json'
import enComposer from './locales/en/composer.json'
import enHost from './locales/en/host.json'
import enSidebar from './locales/en/sidebar.json'
import enTray from './locales/en/tray.json'
import zhCommon from './locales/zh-CN/common.json'
import zhComposer from './locales/zh-CN/composer.json'
import zhHost from './locales/zh-CN/host.json'
import zhSidebar from './locales/zh-CN/sidebar.json'
import zhTray from './locales/zh-CN/tray.json'
import {
  classifyTurnError,
  compactLimitScope,
  formatCompactWindowLabel,
  formatCountdown,
  formatExhaustedSecondaryPools,
  formatPlanCardAmountRows,
  formatPlanPoolTitle,
  formatPlanReset,
  formatPlanResetShort,
  groupPlanCardModelPools,
  holdingLimit,
  inferredAntigravityQuotaLimit,
  isLimitExhausted,
  isNonLimitTurnError,
  limitsForModel,
  modelOptionForValue,
  parseAntigravityQuotaError,
  resolvePlanCardFaceLayout,
  RING_OF,
  RING_WINDOWS,
  selectActiveModelLimit,
  shortLimitScope,
  shownPercent,
  showsPlanLimitsForAccount,
  summarizeAgentPlanLimits,
  windowParts,
  type CompactWindowTextCatalog,
  type CountdownTextCatalog,
  type PlanPoolTextCatalog,
  type WindowKind,
} from './plan-limits'
import type { ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function makeLimit(overrides: Partial<PlanLimit> & Pick<PlanLimit, 'window' | 'label'>): PlanLimit {
  return {
    usedPercent: 20,
    resetsAt: NOW + 4 * HOUR,
    state: 'ok',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

const EN_CATALOG: PlanPoolTextCatalog = {
  windowName: (kind) => (kind === 'five_hour' ? '5-hour' : kind === 'seven_day' ? 'weekly' : ''),
  windowUsedUp: (pool, window) => `${pool} ${window} used up`,
  usedUp: (pool) => `${pool} used up`,
  manyUsedUp: (pools) => `${pools} used up`,
  separator: ', ',
}

describe('shortLimitScope and isLimitExhausted', () => {
  it('strips trailing Model/Models suffix from scoped window names', () => {
    expect(
      shortLimitScope({ window: 'five_hour_gemini_models', label: '5-hour · Gemini Models' }),
    ).toBe('Gemini')
    expect(
      shortLimitScope({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
      }),
    ).toBe('Claude and GPT')
    expect(shortLimitScope({ window: 'seven_day_opus', label: 'Weekly · Opus' })).toBe('Opus')
    expect(shortLimitScope({ window: 'five_hour', label: '5-hour' })).toBeNull()
  })

  it('recognizes active exhaustion while ignoring expired and extra-usage windows', () => {
    expect(
      isLimitExhausted(
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          state: 'reached',
        }),
        NOW,
      ),
    ).toBe(true)

    expect(
      isLimitExhausted(
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 99.6,
          state: 'warning',
        }),
        NOW,
      ),
    ).toBe(true)

    expect(
      isLimitExhausted(
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW - 1_000,
        }),
        NOW,
      ),
    ).toBe(false)

    expect(
      isLimitExhausted(
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          state: 'reached',
          extraUsage: true,
        }),
        NOW,
      ),
    ).toBe(false)
  })
})

describe('summarizeAgentPlanLimits', () => {
  it('anchors Antigravity to the Gemini 5-hour window even when Claude/GPT weekly is exhausted', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
        models: ['Claude Sonnet 4.6', 'GPT-OSS 120B'],
      }),
      makeLimit({
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT models',
        usedPercent: 45,
        resetsAt: NOW + 2 * HOUR,
        state: 'ok',
        models: ['Claude Sonnet 4.6', 'GPT-OSS 120B'],
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 62,
        resetsAt: NOW + 5 * DAY,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 18,
        resetsAt: NOW + 3 * HOUR,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('five_hour_gemini_models')
    expect(summary.primary?.usedPercent).toBe(18)
    expect(summary.primaryReached).toBe(false)
    expect(summary.exhaustedSecondary).toHaveLength(1)
    expect(summary.exhaustedSecondary[0]).toMatchObject({
      pool: 'Claude and GPT',
      kind: 'seven_day',
    })
    expect(summary.exhaustedSecondary[0]?.limit.window).toBe('seven_day_claude_and_gpt_models')
    expect(formatExhaustedSecondaryPools(summary.exhaustedSecondary, EN_CATALOG)).toBe(
      'Claude and GPT weekly used up',
    )
  })

  it('falls back to Gemini weekly window when Antigravity has no 5-hour Gemini window', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 35,
        resetsAt: NOW + 5 * DAY,
        state: 'ok',
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 3 * DAY,
        state: 'reached',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('seven_day_gemini_models')
    expect(summary.primaryReached).toBe(false)
    expect(summary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Claude and GPT'])
  })

  it('handles expired Gemini 5-hour window differently between default and keepExpired modes', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 95,
        resetsAt: NOW - 10_000,
        state: 'warning',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 40,
        resetsAt: NOW + 4 * DAY,
        state: 'ok',
      }),
    ]

    const activeOnly = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(activeOnly.primary?.window).toBe('seven_day_gemini_models')
    expect(activeOnly.primary?.usedPercent).toBe(40)

    const withExpired = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
    })
    expect(withExpired.primary?.window).toBe('five_hour_gemini_models')
    expect(withExpired.primary?.usedPercent).toBe(0)
    expect(withExpired.primary?.state).toBe('ok')
    expect(withExpired.primaryReached).toBe(false)
  })

  it('ignores non-exhausted, expired, and extra-usage secondary pools', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 10,
      }),
      makeLimit({
        window: 'seven_day_claude_models',
        label: 'Weekly · Claude Models',
        usedPercent: 95,
        state: 'warning',
      }),
      makeLimit({
        window: 'seven_day_gpt_models',
        label: 'Weekly · GPT Models',
        usedPercent: 100,
        resetsAt: NOW - 5_000,
        state: 'reached',
      }),
      makeLimit({
        window: 'seven_day_other_models',
        label: 'Weekly · Other Models',
        usedPercent: 100,
        state: 'reached',
        extraUsage: true,
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('five_hour_gemini_models')
    expect(summary.exhaustedSecondary).toEqual([])
  })

  it('deduplicates multiple exhausted windows in one secondary pool and formats multiple pools', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 25,
      }),
      makeLimit({
        window: 'five_hour_claude_models',
        label: '5-hour · Claude Models',
        usedPercent: 100,
        resetsAt: NOW + 2 * HOUR,
        state: 'reached',
      }),
      makeLimit({
        window: 'seven_day_claude_models',
        label: 'Weekly · Claude Models',
        usedPercent: 100,
        resetsAt: NOW + 5 * DAY,
        state: 'reached',
      }),
      makeLimit({
        window: 'five_hour_gpt_models',
        label: '5-hour · GPT Models',
        usedPercent: 100,
        resetsAt: NOW + 3 * HOUR,
        state: 'reached',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.exhaustedSecondary).toHaveLength(2)
    expect(summary.exhaustedSecondary[0]).toMatchObject({ pool: 'Claude', kind: 'seven_day' })
    expect(summary.exhaustedSecondary[1]).toMatchObject({ pool: 'GPT', kind: 'five_hour' })
    expect(formatExhaustedSecondaryPools(summary.exhaustedSecondary, EN_CATALOG)).toBe(
      'Claude, GPT used up',
    )
  })

  it('marks primaryReached when the Gemini primary pool itself is exhausted', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 100,
        state: 'reached',
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        state: 'reached',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('five_hour_gemini_models')
    expect(summary.primaryReached).toBe(true)
  })

  it('recognizes a Gemini pool via orchestrator model names even when label omits Gemini', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'seven_day_claude_models',
        label: 'Weekly · Claude Models',
        usedPercent: 100,
        state: 'reached',
      }),
      makeLimit({
        window: 'five_hour_primary_pool',
        label: '5-hour · Primary Pool',
        usedPercent: 12,
        models: ['orchestrator-neon'],
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('five_hour_primary_pool')
    expect(summary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Claude'])
  })

  it('falls back cleanly without duplicate secondary entry when Antigravity reports no Gemini pool', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        state: 'reached',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, { harnessId: 'antigravity', now: NOW })
    expect(summary.primary?.window).toBe('seven_day_claude_and_gpt_models')
    expect(summary.primaryReached).toBe(true)
    expect(summary.exhaustedSecondary).toEqual([])
  })

  it('keeps tightest-window summary behavior for non-Antigravity harnesses', () => {
    const claudeLimits: PlanLimit[] = [
      makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 15, state: 'ok' }),
      makeLimit({
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
      }),
    ]
    const claudeSummary = summarizeAgentPlanLimits(claudeLimits, {
      harnessId: 'claude-code',
      now: NOW,
    })
    expect(claudeSummary.primary?.window).toBe('seven_day')
    expect(claudeSummary.primaryReached).toBe(true)
    expect(claudeSummary.exhaustedSecondary).toEqual([])

    const codexLimits: PlanLimit[] = [
      makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 40 }),
      makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 85, state: 'warning' }),
    ]
    const codexSummary = summarizeAgentPlanLimits(codexLimits, { harnessId: 'codex', now: NOW })
    expect(codexSummary.primary?.window).toBe('seven_day')
    expect(codexSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day',
      'five_hour',
    ])
    expect(codexSummary.poolLabel).toBeNull()
    expect(codexSummary.primaryReached).toBe(false)
    expect(codexSummary.exhaustedSecondary).toEqual([])
  })

  it('preserves dual-window poolWindows and concise poolLabel for multi-pool Antigravity', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 18,
        resetsAt: NOW + 3 * HOUR,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 80,
        resetsAt: NOW + 5 * DAY,
        state: 'warning',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT models',
        usedPercent: 45,
        resetsAt: NOW + 2 * HOUR,
        state: 'ok',
        models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
        models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
      }),
    ]

    const defaultSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
    })
    expect(defaultSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(defaultSummary.poolLabel).toBe('Gemini')
    expect(defaultSummary.primaryReached).toBe(false)
    expect(defaultSummary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Claude and GPT'])

    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        { value: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
      ],
    }

    const geminiSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
      model: modelOptionForValue(modelOption, 'gemini-4-neon'),
    })
    expect(geminiSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(geminiSummary.primary?.window).toBe('seven_day_gemini_models')
    expect(geminiSummary.poolLabel).toBe('Gemini')
    expect(geminiSummary.primaryReached).toBe(false)
    expect(geminiSummary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Claude and GPT'])

    const claudeSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
      model: modelOptionForValue(modelOption, 'claude-opus-4-6'),
    })
    expect(claudeSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
    expect(claudeSummary.primary?.window).toBe('seven_day_claude_and_gpt_models')
    expect(claudeSummary.poolLabel).toBe('Claude/GPT')
    expect(claudeSummary.primaryReached).toBe(true)
    expect(claudeSummary.exhaustedSecondary).toEqual([])

    const unknownModelSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
      model: modelOptionForValue(undefined, 'unknown-custom-model'),
    })
    expect(unknownModelSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(unknownModelSummary.poolLabel).toBe('Gemini')
  })

  it('omits poolLabel for single-pool Antigravity and marks primaryReached on weekly exhaustion', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 12,
        state: 'ok',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
    })
    expect(summary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(summary.primary?.window).toBe('seven_day_gemini_models')
    expect(summary.primary?.usedPercent).toBe(100)
    expect(summary.primary?.state).toBe('reached')
    expect(summary.poolLabel).toBeNull()
    expect(summary.primaryReached).toBe(true)
    expect(summary.exhaustedSecondary).toEqual([])
  })

  it('selects exhausted Gemini weekly window over 0% 5-hour window in multi-pool Antigravity summaries', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 0,
        resetsAt: NOW + 5 * HOUR,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT models',
        usedPercent: 33,
        resetsAt: NOW + 3 * HOUR,
        state: 'ok',
        models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 49,
        resetsAt: NOW + 5 * DAY,
        state: 'ok',
        models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
    })
    expect(summary.primary?.window).toBe('seven_day_gemini_models')
    expect(summary.primary?.usedPercent).toBe(100)
    expect(summary.primary?.state).toBe('reached')
    expect(summary.primaryReached).toBe(true)
    expect(summary.poolLabel).toBe('Gemini')
    expect(summary.exhaustedSecondary).toEqual([])
  })

  it('prefers the later-resetting exhausted window within Gemini pool and escalates warning weekly over ok 5-hour without leaking secondary pools', () => {
    const bothExhausted: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 100,
        resetsAt: NOW + 2 * HOUR,
        state: 'reached',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 6 * DAY,
        state: 'reached',
      }),
    ]
    const exhaustedSummary = summarizeAgentPlanLimits(bothExhausted, {
      harnessId: 'antigravity',
      now: NOW,
    })
    expect(exhaustedSummary.primary?.window).toBe('seven_day_gemini_models')
    expect(exhaustedSummary.primaryReached).toBe(true)
    expect(exhaustedSummary.exhaustedSecondary.map((entry) => entry.pool)).toEqual([
      'Claude and GPT',
    ])

    const weeklyWarning: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 0,
        resetsAt: NOW + 5 * HOUR,
        state: 'ok',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 92,
        resetsAt: NOW + 4 * DAY,
        state: 'warning',
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 6 * DAY,
        state: 'reached',
      }),
    ]
    const warningSummary = summarizeAgentPlanLimits(weeklyWarning, {
      harnessId: 'antigravity',
      now: NOW,
    })
    expect(warningSummary.primary?.window).toBe('seven_day_gemini_models')
    expect(warningSummary.primary?.usedPercent).toBe(92)
    expect(warningSummary.primaryReached).toBe(false)
    expect(warningSummary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Claude and GPT'])

    const extraUsageWeekly: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 10,
        resetsAt: NOW + 4 * HOUR,
        state: 'ok',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
        extraUsage: true,
      }),
    ]
    const extraUsageSummary = summarizeAgentPlanLimits(extraUsageWeekly, {
      harnessId: 'antigravity',
      now: NOW,
    })
    expect(extraUsageSummary.primary?.window).toBe('five_hour_gemini_models')
    expect(extraUsageSummary.primaryReached).toBe(false)
  })

  it('prefers genuinely blocking reached windows over extraUsage-covered windows in holdingLimit (#6812)', () => {
    const fiveHourBlocked: PlanLimit = {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: NOW + 2 * HOUR,
      state: 'reached',
      observedAt: NOW,
    }
    const weeklyExtraUsage: PlanLimit = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: NOW + 5 * DAY,
      state: 'reached',
      extraUsage: true,
      observedAt: NOW,
    }

    expect(holdingLimit([fiveHourBlocked, weeklyExtraUsage], undefined, NOW)).toEqual({
      limit: fiveHourBlocked,
      reached: true,
    })
    expect(holdingLimit([weeklyExtraUsage], undefined, NOW)).toEqual({
      limit: weeklyExtraUsage,
      reached: true,
    })
  })

  it('keeps both timed windows in poolWindows when one window expired under keepExpired', () => {
    const limits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 95,
        resetsAt: NOW - 10_000,
        state: 'warning',
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 40,
        resetsAt: NOW + 4 * DAY,
        state: 'ok',
      }),
    ]

    const summary = summarizeAgentPlanLimits(limits, {
      harnessId: 'antigravity',
      now: NOW,
      keepExpired: true,
    })
    expect(summary.poolWindows.map((limit) => [limit.window, limit.usedPercent])).toEqual([
      ['seven_day_gemini_models', 40],
      ['five_hour_gemini_models', 0],
    ])
  })

  it('filters unrelated exhausted per-model slices when active model is set on plan-wide harnesses', () => {
    const limits: PlanLimit[] = [
      makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 20, state: 'ok' }),
      makeLimit({
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 45,
        resetsAt: NOW + 4 * DAY,
        state: 'ok',
      }),
      makeLimit({
        window: 'seven_day_opus',
        label: 'Weekly · Opus',
        usedPercent: 100,
        resetsAt: NOW + 5 * DAY,
        state: 'reached',
      }),
    ]
    const modelOption: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'claude-sonnet-4-6',
      choices: [
        { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      ],
    }

    const sonnetSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'claude-code',
      now: NOW,
      keepExpired: true,
      model: modelOptionForValue(modelOption, 'claude-sonnet-4-6'),
    })
    expect(sonnetSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day',
      'five_hour',
    ])
    expect(sonnetSummary.primary?.window).toBe('seven_day')
    expect(sonnetSummary.poolLabel).toBeNull()
    expect(sonnetSummary.primaryReached).toBe(false)
    expect(sonnetSummary.exhaustedSecondary.map((entry) => entry.pool)).toEqual(['Opus'])

    const opusSummary = summarizeAgentPlanLimits(limits, {
      harnessId: 'claude-code',
      now: NOW,
      keepExpired: true,
      model: modelOptionForValue(modelOption, 'claude-opus-4-6'),
    })
    expect(opusSummary.poolWindows.map((limit) => limit.window)).toEqual([
      'seven_day',
      'seven_day_opus',
      'five_hour',
    ])
    expect(opusSummary.primary?.window).toBe('seven_day_opus')
    expect(opusSummary.poolLabel).toBeNull()
    expect(opusSummary.primaryReached).toBe(true)
    expect(opusSummary.exhaustedSecondary).toEqual([])
  })
})

describe('per-model session limit isolation on Antigravity', () => {
  const modelOption: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: 'gemini-4-neon',
    choices: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { value: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
    ],
  }

  const limits: PlanLimit[] = [
    makeLimit({
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 18,
      state: 'ok',
      models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
    }),
    makeLimit({
      window: 'seven_day_claude_and_gpt_models',
      label: 'Weekly · Claude and GPT models',
      usedPercent: 100,
      resetsAt: NOW + 4 * DAY,
      state: 'reached',
      models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
    }),
  ]

  it('keeps Gemini sessions unblocked while holding back Claude and GPT sessions', () => {
    const geminiOpt = modelOptionForValue(modelOption, 'gemini-4-neon')
    const claudeOpt = modelOptionForValue(modelOption, 'claude-opus-4-6')
    const gptOpt = modelOptionForValue(modelOption, 'gpt-oss-120b')

    expect(limitsForModel(limits, geminiOpt).map((l) => l.window)).toEqual([
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(limits, geminiOpt, NOW)).toBeNull()

    expect(holdingLimit(limits, claudeOpt, NOW)).toMatchObject({
      reached: true,
      limit: { window: 'seven_day_claude_and_gpt_models' },
    })
    expect(holdingLimit(limits, gptOpt, NOW)).toMatchObject({
      reached: true,
      limit: { window: 'seven_day_claude_and_gpt_models' },
    })
  })
})

describe('shownPercent', () => {
  it('returns used or remaining percentage and floors remaining at 0', () => {
    expect(shownPercent(92, 'used')).toBe(92)
    expect(shownPercent(92, 'left')).toBe(8)
    expect(shownPercent(100, 'left')).toBe(0)
    expect(shownPercent(105, 'left')).toBe(0)
  })
})

function makeTrayCompactCatalog(
  bundle: Pick<typeof enTray, 'window' | 'windowCompact'>,
): CompactWindowTextCatalog {
  const fill = (template: string, count: number | null): string =>
    count === null ? template : template.replace('{{count}}', String(count))
  return {
    windowName: (kind, count) => fill(bundle.window[kind], count),
    compactWindowName: (kind, count) => fill(bundle.windowCompact[kind], count),
    compactScoped: (window, scope) =>
      bundle.windowCompact.scoped.replace('{{window}}', window).replace('{{scope}}', scope),
  }
}

describe('compactLimitScope and formatCompactWindowLabel', () => {
  const enCatalog = makeTrayCompactCatalog(enTray)
  const zhCatalog = makeTrayCompactCatalog(zhTray)

  it('strips Models suffix and compacts standalone "and" to "/" without mangling words', () => {
    expect(
      compactLimitScope({ window: 'five_hour_gemini_models', label: '5-hour · Gemini Models' }),
    ).toBe('Gemini')
    expect(
      compactLimitScope({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
      }),
    ).toBe('Claude/GPT')
    expect(
      compactLimitScope({ window: 'seven_day_command_r', label: 'Weekly · Command R Models' }),
    ).toBe('Command R')
    expect(compactLimitScope({ window: 'seven_day', label: 'Weekly' })).toBeNull()
  })

  it('formats scoped Antigravity, Claude, and Codex windows with compact prefixes', () => {
    const geminiWeekly = { window: 'seven_day_gemini_models', label: 'Weekly · Gemini Models' }
    const geminiFiveHour = { window: 'five_hour_gemini_models', label: '5-hour · Gemini Models' }
    const claudeGptWeekly = {
      window: 'seven_day_claude_and_gpt_models',
      label: 'Weekly · Claude and GPT models',
    }
    const opusWeekly = { window: 'seven_day_opus', label: 'Weekly · Opus' }
    const codexSpark = {
      window: 'gpt_5_3_codex_spark_five_hour',
      label: '5-hour · GPT-5.3-Codex-Spark',
    }
    const countedScoped = { window: 'spark_3_day', label: '3-day · Spark' }

    expect(formatCompactWindowLabel(geminiWeekly, zhCatalog)).toBe('周·Gemini')
    expect(formatCompactWindowLabel(geminiWeekly, enCatalog)).toBe('7d·Gemini')
    expect(formatCompactWindowLabel(geminiFiveHour, zhCatalog)).toBe('5h·Gemini')
    expect(formatCompactWindowLabel(geminiFiveHour, enCatalog)).toBe('5h·Gemini')
    expect(formatCompactWindowLabel(claudeGptWeekly, zhCatalog)).toBe('周·Claude/GPT')
    expect(formatCompactWindowLabel(claudeGptWeekly, enCatalog)).toBe('7d·Claude/GPT')
    expect(formatCompactWindowLabel(opusWeekly, zhCatalog)).toBe('周·Opus')
    expect(formatCompactWindowLabel(opusWeekly, enCatalog)).toBe('7d·Opus')
    expect(formatCompactWindowLabel(codexSpark, zhCatalog)).toBe('5h·GPT-5.3-Codex-Spark')
    expect(formatCompactWindowLabel(countedScoped, zhCatalog)).toBe('3d·Spark')
    expect(formatCompactWindowLabel(countedScoped, enCatalog)).toBe('3d·Spark')
  })

  it('keeps full window names for unscoped limits and compacts provider-prefixed or unknown limits', () => {
    expect(formatCompactWindowLabel({ window: 'five_hour', label: '5-hour' }, zhCatalog)).toBe(
      '5 小时',
    )
    expect(formatCompactWindowLabel({ window: 'seven_day', label: 'Weekly' }, zhCatalog)).toBe(
      '每周',
    )
    expect(formatCompactWindowLabel({ window: 'five_hour', label: '5-hour' }, enCatalog)).toBe(
      '5-hour',
    )
    expect(formatCompactWindowLabel({ window: 'seven_day', label: 'Weekly' }, enCatalog)).toBe(
      'Weekly',
    )
    expect(
      formatCompactWindowLabel({ window: 'kimi:five_hour', label: 'Kimi · 5-hour' }, zhCatalog),
    ).toBe('Kimi·5h')
    expect(
      formatCompactWindowLabel(
        { window: 'opencode:seven_day_opus', label: 'OpenCode · Weekly · Opus' },
        zhCatalog,
      ),
    ).toBe('OpenCode·周·Opus')
    expect(
      formatCompactWindowLabel({ window: 'vendor_custom', label: 'Custom Quota' }, enCatalog),
    ).toBe('Custom Quota')
  })

  it('defines labels for every WindowKind across all common, host, composer, and tray locales', () => {
    const kinds: WindowKind[] = [
      'five_hour',
      'seven_day',
      'daily',
      'monthly',
      'annual',
      'minutes',
      'hours',
      'days',
      'overage',
      'auto',
      'other_models',
      'on_demand',
      'budget',
      'tool_calls',
      'tokens',
      'usage',
      'unlimited',
      'resource_pack',
      'org_resource_pack',
    ]
    for (const kind of kinds) {
      expect(enCommon.planWindow[kind].length).toBeGreaterThan(0)
      expect(zhCommon.planWindow[kind].length).toBeGreaterThan(0)
      expect(enHost.planWindow[kind].length).toBeGreaterThan(0)
      expect(zhHost.planWindow[kind].length).toBeGreaterThan(0)
      expect(enComposer.usage.shortWindow[kind].length).toBeGreaterThan(0)
      expect(zhComposer.usage.shortWindow[kind].length).toBeGreaterThan(0)
      expect(enTray.window[kind].length).toBeGreaterThan(0)
      expect(zhTray.window[kind].length).toBeGreaterThan(0)
      expect(enTray.windowCompact[kind].length).toBeGreaterThan(0)
      expect(zhTray.windowCompact[kind].length).toBeGreaterThan(0)
    }
  })
})

function makeCountdownCatalog(
  sidebar: Pick<typeof enSidebar, 'countdown'>,
  common: Pick<typeof enCommon, 'planReset'>,
): CountdownTextCatalog & { resetsIn: (time: string) => string } {
  return {
    minutes: (count) => sidebar.countdown.minutes.replace('{{count}}', String(count)),
    hours: (count) => sidebar.countdown.hours.replace('{{count}}', String(count)),
    hoursMinutes: (hours, minutes) =>
      sidebar.countdown.hoursMinutes
        .replace('{{hours}}', String(hours))
        .replace('{{minutes}}', String(minutes)),
    days: (count) => sidebar.countdown.days.replace('{{count}}', String(count)),
    daysHours: (days, hours) =>
      sidebar.countdown.daysHours
        .replace('{{days}}', String(days))
        .replace('{{hours}}', String(hours)),
    resetsIn: (time) => common.planReset.in.replace('{{time}}', time),
  }
}

describe('formatCountdown, formatPlanResetShort, and formatPlanReset', () => {
  const enCatalog = makeCountdownCatalog(enSidebar, enCommon)
  const zhCatalog = makeCountdownCatalog(zhSidebar, zhCommon)

  it('returns null for non-positive or non-finite durations', () => {
    for (const bad of [
      0,
      -1,
      -HOUR,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(formatCountdown(bad, enCatalog)).toBeNull()
      expect(formatCountdown(bad, zhCatalog)).toBeNull()
    }
    expect(formatPlanResetShort(NOW, NOW, enCatalog)).toBeNull()
    expect(formatPlanResetShort(NOW - 1_000, NOW, zhCatalog)).toBeNull()
    expect(formatPlanReset(NOW, NOW, enCatalog)).toBeNull()
    expect(formatPlanReset(NOW - MINUTE, NOW, zhCatalog)).toBeNull()
  })

  it('formats sub-hour durations and clamps positive sub-minute durations to 1 minute', () => {
    expect(formatCountdown(1, enCatalog)).toBe('1m')
    expect(formatCountdown(1, zhCatalog)).toBe('1 分钟')
    expect(formatCountdown(59_999, enCatalog)).toBe('1m')
    expect(formatCountdown(59_999, zhCatalog)).toBe('1 分钟')
    expect(formatCountdown(42 * MINUTE, enCatalog)).toBe('42m')
    expect(formatCountdown(42 * MINUTE, zhCatalog)).toBe('42 分钟')
    expect(formatCountdown(59 * MINUTE + 59_999, enCatalog)).toBe('59m')
    expect(formatCountdown(59 * MINUTE + 59_999, zhCatalog)).toBe('59 分钟')
  })

  it('formats 1h to 24h durations in hours and tightened Chinese minutes', () => {
    expect(zhSidebar.countdown.hoursMinutes).toBe('{{hours}} 小时 {{minutes}} 分')

    expect(formatCountdown(HOUR, enCatalog)).toBe('1h')
    expect(formatCountdown(HOUR, zhCatalog)).toBe('1 小时')
    expect(formatCountdown(4 * HOUR + 46 * MINUTE + 30_000, enCatalog)).toBe('4h 46m')
    expect(formatCountdown(4 * HOUR + 46 * MINUTE + 30_000, zhCatalog)).toBe('4 小时 46 分')
    expect(formatCountdown(23 * HOUR + 59 * MINUTE + 59_999, enCatalog)).toBe('23h 59m')
    expect(formatCountdown(23 * HOUR + 59 * MINUTE + 59_999, zhCatalog)).toBe('23 小时 59 分')
  })

  it('keeps multi-day resets past 24h and 6 days as two-unit relative countdowns', () => {
    expect(formatCountdown(DAY, enCatalog)).toBe('1d')
    expect(formatCountdown(DAY, zhCatalog)).toBe('1 天')
    expect(formatCountdown(5 * DAY + 19 * HOUR + 40 * MINUTE, enCatalog)).toBe('5d 19h')
    expect(formatCountdown(5 * DAY + 19 * HOUR + 40 * MINUTE, zhCatalog)).toBe('5 天 19 小时')
    expect(formatCountdown(6 * DAY + 21 * HOUR + 59 * MINUTE, enCatalog)).toBe('6d 21h')
    expect(formatCountdown(6 * DAY + 21 * HOUR + 59 * MINUTE, zhCatalog)).toBe('6 天 21 小时')
    expect(formatCountdown(10 * DAY + 4 * HOUR, enCatalog)).toBe('10d 4h')
    expect(formatCountdown(10 * DAY + 4 * HOUR, zhCatalog)).toBe('10 天 4 小时')
    expect(formatCountdown(30 * DAY, enCatalog)).toBe('30d')
    expect(formatCountdown(30 * DAY, zhCatalog)).toBe('30 天')
  })

  it('unifies planReset and planResetShort across all future ranges in en and zh-CN', () => {
    const cases: readonly {
      delta: number
      enShort: string
      enFull: string
      zhShort: string
      zhFull: string
    }[] = [
      {
        delta: 42 * MINUTE,
        enShort: '42m',
        enFull: 'Resets in 42m',
        zhShort: '42 分钟',
        zhFull: '42 分钟后重置',
      },
      {
        delta: 4 * HOUR + 46 * MINUTE,
        enShort: '4h 46m',
        enFull: 'Resets in 4h 46m',
        zhShort: '4 小时 46 分',
        zhFull: '4 小时 46 分后重置',
      },
      {
        delta: 5 * DAY + 19 * HOUR,
        enShort: '5d 19h',
        enFull: 'Resets in 5d 19h',
        zhShort: '5 天 19 小时',
        zhFull: '5 天 19 小时后重置',
      },
      {
        delta: 6 * DAY + 21 * HOUR,
        enShort: '6d 21h',
        enFull: 'Resets in 6d 21h',
        zhShort: '6 天 21 小时',
        zhFull: '6 天 21 小时后重置',
      },
      {
        delta: 10 * DAY + 4 * HOUR,
        enShort: '10d 4h',
        enFull: 'Resets in 10d 4h',
        zhShort: '10 天 4 小时',
        zhFull: '10 天 4 小时后重置',
      },
    ]

    for (const c of cases) {
      const at = NOW + c.delta
      expect(formatPlanResetShort(at, NOW, enCatalog)).toBe(c.enShort)
      expect(formatPlanReset(at, NOW, enCatalog)).toBe(c.enFull)
      expect(formatPlanResetShort(at, NOW, zhCatalog)).toBe(c.zhShort)
      expect(formatPlanReset(at, NOW, zhCatalog)).toBe(c.zhFull)
    }
  })
})

describe('resolvePlanCardFaceLayout', () => {
  it('centers the ring and metrics body when a card has no amounts or balances footer rows', () => {
    expect(resolvePlanCardFaceLayout({ amountCount: 0, balanceCount: 0 })).toEqual({
      hasFooterRows: false,
      centerBody: true,
    })
  })

  it('keeps the body compact above footer rows when balances or window amounts are present', () => {
    expect(resolvePlanCardFaceLayout({ amountCount: 0, balanceCount: 1 })).toEqual({
      hasFooterRows: true,
      centerBody: false,
    })
    expect(resolvePlanCardFaceLayout({ amountCount: 2, balanceCount: 0 })).toEqual({
      hasFooterRows: true,
      centerBody: false,
    })
    expect(resolvePlanCardFaceLayout({ amountCount: 1, balanceCount: 1 })).toEqual({
      hasFooterRows: true,
      centerBody: false,
    })
  })
})

describe('formatPlanPoolTitle and groupPlanCardModelPools', () => {
  it('strips trailing Model/Models suffix and abbreviates standalone "and" to " & "', () => {
    expect(formatPlanPoolTitle('Gemini')).toBe('Gemini')
    expect(formatPlanPoolTitle('Gemini Models')).toBe('Gemini')
    expect(formatPlanPoolTitle('Gemini model')).toBe('Gemini')
    expect(formatPlanPoolTitle('Claude and GPT')).toBe('Claude & GPT')
    expect(formatPlanPoolTitle('Claude and GPT models')).toBe('Claude & GPT')
    expect(formatPlanPoolTitle('  Claude   AND   GPT   Models  ')).toBe('Claude & GPT')
    expect(formatPlanPoolTitle('Alpha and Beta and Gamma models')).toBe('Alpha & Beta & Gamma')
    expect(formatPlanPoolTitle('Command R Models')).toBe('Command R')
    expect(formatPlanPoolTitle('Standard')).toBe('Standard')
    expect(formatPlanPoolTitle('Models')).toBe('Models')
    expect(formatPlanPoolTitle('   ')).toBe('')
  })

  it('groups multi-pool windows in upstream first-seen order while preserving sorted window order', () => {
    const windows = [
      { id: 'seven_day_gemini_models', window: 'seven_day', model: 'Gemini Models', percent: 62 },
      { id: 'five_hour_gemini_models', window: 'five_hour', model: 'Gemini Models', percent: 18 },
      {
        id: 'seven_day_claude_and_gpt_models',
        window: 'seven_day',
        model: 'Claude and GPT models',
        percent: 100,
      },
      {
        id: 'five_hour_claude_and_gpt_models',
        window: 'five_hour',
        model: 'Claude and GPT models',
        percent: 45,
      },
    ]

    const groups = groupPlanCardModelPools(windows)
    expect(groups).toEqual([
      {
        key: 'gemini',
        fullName: 'Gemini Models',
        title: 'Gemini',
        windows: [windows[0], windows[1]],
      },
      {
        key: 'claude & gpt',
        fullName: 'Claude and GPT models',
        title: 'Claude & GPT',
        windows: [windows[2], windows[3]],
      },
    ])

    const reversed = [windows[2]!, windows[3]!, windows[0]!, windows[1]!]
    expect(groupPlanCardModelPools(reversed)?.map((group) => group.title)).toEqual([
      'Claude & GPT',
      'Gemini',
    ])
  })

  it('normalizes casing and spacing within a pool and supports asymmetric or 3+ pool counts', () => {
    const asymmetric = [
      { id: 'seven_day_gemini', window: 'seven_day', model: 'Gemini Models' },
      { id: 'five_hour_gemini', window: 'five_hour', model: '  gemini  models ' },
      { id: 'seven_day_claude_gpt', window: 'seven_day', model: 'Claude and GPT' },
    ]
    const asymmetricGroups = groupPlanCardModelPools(asymmetric)
    expect(asymmetricGroups).toHaveLength(2)
    expect(asymmetricGroups?.[0]).toEqual({
      key: 'gemini',
      fullName: 'Gemini Models',
      title: 'Gemini',
      windows: [asymmetric[0], asymmetric[1]],
    })
    expect(asymmetricGroups?.[1]).toEqual({
      key: 'claude & gpt',
      fullName: 'Claude and GPT',
      title: 'Claude & GPT',
      windows: [asymmetric[2]],
    })

    const threePools = [
      { id: 'seven_day_gemini', window: 'seven_day', model: 'Gemini Models' },
      { id: 'five_hour_gemini', window: 'five_hour', model: 'Gemini Models' },
      { id: 'seven_day_claude', window: 'seven_day', model: 'Claude Models' },
      { id: 'five_hour_claude', window: 'five_hour', model: 'Claude Models' },
      { id: 'seven_day_gpt', window: 'seven_day', model: 'GPT Models' },
      { id: 'five_hour_gpt', window: 'five_hour', model: 'GPT Models' },
    ]
    expect(groupPlanCardModelPools(threePools)?.map((group) => group.title)).toEqual([
      'Gemini',
      'Claude',
      'GPT',
    ])
  })

  it('returns null for single-pool, plan-wide, balance-only, or mixed-shape cards', () => {
    expect(groupPlanCardModelPools([])).toBeNull()

    // Single-pool multi-window account (e.g. Gemini only)
    expect(
      groupPlanCardModelPools([
        { id: 'seven_day_gemini_models', window: 'seven_day', model: 'Gemini Models' },
        { id: 'five_hour_gemini_models', window: 'five_hour', model: 'Gemini Models' },
      ]),
    ).toBeNull()

    // Plan-wide accounts (Codex / OpenCode / Claude Code)
    expect(
      groupPlanCardModelPools([
        { id: 'seven_day', window: 'seven_day', model: null },
        { id: 'five_hour', window: 'five_hour', model: null },
      ]),
    ).toBeNull()

    // Plan-wide plus per-model weekly slices (Claude Code)
    expect(
      groupPlanCardModelPools([
        { id: 'seven_day', window: 'seven_day', model: null },
        { id: 'seven_day_opus', window: 'seven_day', model: 'Opus' },
        { id: 'five_hour', window: 'five_hour', model: null },
      ]),
    ).toBeNull()

    // Scoped weekly slices only without any scoped 5-hour model group
    expect(
      groupPlanCardModelPools([
        { id: 'seven_day_opus', window: 'seven_day', model: 'Opus' },
        { id: 'seven_day_sonnet', window: 'seven_day', model: 'Sonnet' },
      ]),
    ).toBeNull()

    // Mixed scoped pools + top-level unscoped window falls back cleanly
    expect(
      groupPlanCardModelPools([
        { id: 'seven_day', window: 'seven_day', model: null },
        { id: 'five_hour_gemini_models', window: 'five_hour', model: 'Gemini Models' },
        { id: 'five_hour_claude_models', window: 'five_hour', model: 'Claude Models' },
      ]),
    ).toBeNull()

    // Malformed blank model name falls back cleanly
    expect(
      groupPlanCardModelPools([
        { id: 'five_hour_blank', window: 'five_hour', model: '   ' },
        { id: 'five_hour_gemini_models', window: 'five_hour', model: 'Gemini Models' },
      ]),
    ).toBeNull()
  })

  it('recognizes Antigravity quota errors directly and synthesizes reached PlanLimit (#6460)', () => {
    const individual = parseAntigravityQuotaError(
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h37m44s.',
      NOW,
    )
    expect(individual).toEqual({
      resetsAt: NOW + (4 * 3600 + 37 * 60 + 44) * 1000,
      windowKind: 'five_hour',
    })

    const thirdParty = parseAntigravityQuotaError(
      'Third-party quota reached. Please try again later. Resets in 72h31m53s.',
      NOW,
    )
    expect(thirdParty).toEqual({
      resetsAt: NOW + (72 * 3600 + 31 * 60 + 53) * 1000,
      windowKind: 'seven_day',
    })

    expect(parseAntigravityQuotaError('RESOURCE_EXHAUSTED (code 429): quota reached', NOW)).toEqual(
      {
        resetsAt: null,
        windowKind: null,
      },
    )
    expect(
      parseAntigravityQuotaError(
        'Your usage limit has been reached. Contact your administrator to enable overages.',
        NOW,
      ),
    ).toEqual({ resetsAt: null, windowKind: null })
    expect(
      parseAntigravityQuotaError('HTTP 429: RESOURCE_EXHAUSTED. Resets in 1d 2h 30m.', NOW),
    ).toEqual({
      resetsAt: NOW + (24 * 3600 + 2 * 3600 + 30 * 60) * 1000,
      windowKind: 'seven_day',
    })

    // Non-limit network/auth/out-of-credit errors must never classify as quota exhaustion.
    expect(
      parseAntigravityQuotaError('AI credits balance is too low. Please top up.', NOW),
    ).toBeNull()
    expect(
      parseAntigravityQuotaError('token refresh failed due to network error: EOF', NOW),
    ).toBeNull()
    expect(parseAntigravityQuotaError('HTTP 429: temporary overload', NOW)).toBeNull()

    // Preserves matching cached model-pool window metadata while overriding state/resetsAt.
    const cachedLimits: PlanLimit[] = [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 84,
        resetsAt: NOW + 4 * HOUR,
        state: 'ok',
        models: ['Gemini 4 Hydrogen', 'Gemini 4 Neon'],
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 30,
        resetsAt: NOW + 4 * DAY,
        state: 'ok',
        models: ['Gemini 4 Hydrogen', 'Gemini 4 Neon'],
      }),
    ]
    const hydrogenModel: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-hydrogen',
      choices: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    }
    const inferredWithCache = inferredAntigravityQuotaLimit(
      cachedLimits,
      hydrogenModel,
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h37m44s.',
      NOW,
    )
    expect(inferredWithCache).toMatchObject({
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + (4 * 3600 + 37 * 60 + 44) * 1000,
    })

    // Works cleanly even when cached limits are completely empty (e.g. /usage timed out).
    const inferredWithoutCache = inferredAntigravityQuotaLimit(
      [],
      hydrogenModel,
      'Individual quota reached. Resets in 4h37m44s.',
      NOW,
    )
    expect(inferredWithoutCache).toEqual({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: NOW + (4 * 3600 + 37 * 60 + 44) * 1000,
      state: 'reached',
      observedAt: NOW,
    })
  })
})

describe('isNonLimitTurnError', () => {
  it('excludes raw and formatted Antigravity inline media budget errors from plan-limit classification', () => {
    expect(
      isNonLimitTurnError(
        'agent executor error: generating and executing: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824',
      ),
    ).toBe(true)
    expect(
      isNonLimitTurnError(
        'agent executor error: pre-invocation hook: context summarization: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824',
      ),
    ).toBe(true)
    expect(
      isNonLimitTurnError(
        "This session's accumulated images or media attachments exceeded Google Antigravity's 24 MiB per-request inline media limit (agy 1.5.31).",
      ),
    ).toBe(true)
    expect(
      isNonLimitTurnError(
        '当前会话累计的图片或媒体附件超过了 Google Antigravity 单次请求的 24 MiB 内联媒体上限（agy 1.5.31）。',
      ),
    ).toBe(true)
    expect(isNonLimitTurnError('RESOURCE_EXHAUSTED (code 429): quota reached')).toBe(false)
  })
})

describe('classifyTurnError (#7359)', () => {
  it('distinguishes quota exhaustion from content restrictions, concurrency limits, disabled/revoked accounts, and generic errors', () => {
    // 1. Explicit quota exhaustion -> allowAccountSwitch: true
    expect(
      classifyTurnError(
        'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h37m44s.',
      ),
    ).toEqual({ kind: 'quota_exhausted', allowAccountSwitch: true })
    expect(
      classifyTurnError(
        'Error 429, Message: API key 额度已用完, Status: RESOURCE_EXHAUSTED, Details: []',
      ),
    ).toEqual({ kind: 'quota_exhausted', allowAccountSwitch: true })
    expect(
      classifyTurnError(
        'API Error: 403 https://gateway.example: {"error":{"code":"group_daily_quota_exceeded","type":"quota_exceeded"}} (HTTP 403)',
      ),
    ).toEqual({ kind: 'quota_exhausted', allowAccountSwitch: true })
    expect(
      classifyTurnError(
        'Your usage limit has been reached. Contact your administrator to enable overages.',
      ),
    ).toEqual({ kind: 'quota_exhausted', allowAccountSwitch: true })
    expect(classifyTurnError("You've hit your 5-hour limit · resets 7pm (Asia/Shanghai)")).toEqual({
      kind: 'quota_exhausted',
      allowAccountSwitch: true,
    })
    expect(
      parseAntigravityQuotaError(
        'Error 429, Message: API key 额度已用完, Status: RESOURCE_EXHAUSTED, Details: []',
        NOW,
      ),
    ).toEqual({ resetsAt: null, windowKind: null })

    // 2. Content/policy/safety/copyright restrictions -> NEVER switch, NEVER classify as limit
    const content429 =
      'Error 429, Message: 请求内容命中上游限制规则，请调整后重试, Status: RESOURCE_EXHAUSTED, Details: []'
    expect(classifyTurnError(content429)).toEqual({
      kind: 'content_restricted',
      allowAccountSwitch: false,
    })
    expect(isNonLimitTurnError(content429)).toBe(true)
    expect(parseAntigravityQuotaError(content429, NOW)).toBeNull()

    expect(
      classifyTurnError({
        message: 'HTTP 429 RESOURCE_EXHAUSTED',
        data: { error: { code: 'content_policy_violation', type: 'invalid_request_error' } },
      }),
    ).toEqual({ kind: 'content_restricted', allowAccountSwitch: false })
    expect(
      classifyTurnError('API Error 400: {"error":{"code":"content_filter","message":"Blocked"}}'),
    ).toEqual({ kind: 'content_restricted', allowAccountSwitch: false })
    expect(classifyTurnError('Response blocked due to copyright restriction policy')).toEqual({
      kind: 'content_restricted',
      allowAccountSwitch: false,
    })
    expect(classifyTurnError('Prompt blocked by safety filter (PROHIBITED_CONTENT)')).toEqual({
      kind: 'content_restricted',
      allowAccountSwitch: false,
    })

    // 3. Concurrency and transient burst rate limits -> NEVER switch, NEVER classify as limit
    const concurrency429 =
      'Error 429, Message: Too many concurrent requests from your IP (IP redacted) for this API key (limit: 2). Please retry later.'
    expect(classifyTurnError(concurrency429)).toEqual({
      kind: 'concurrency_limit',
      allowAccountSwitch: false,
    })
    expect(isNonLimitTurnError(concurrency429)).toBe(true)
    expect(parseAntigravityQuotaError(concurrency429, NOW)).toBeNull()

    expect(
      classifyTurnError({
        message: 'HTTP 429 RESOURCE_EXHAUSTED',
        data: { error: { code: 'concurrency_limit_exceeded' } },
      }),
    ).toEqual({ kind: 'concurrency_limit', allowAccountSwitch: false })
    expect(classifyTurnError('并发请求超限，请等待其他请求完成后重试')).toEqual({
      kind: 'concurrency_limit',
      allowAccountSwitch: false,
    })
    expect(classifyTurnError('HTTP 429: temporary overload')).toEqual({
      kind: 'concurrency_limit',
      allowAccountSwitch: false,
    })
    expect(classifyTurnError('Rate limit reached for requests per min (RPM): Limit 3')).toEqual({
      kind: 'concurrency_limit',
      allowAccountSwitch: false,
    })

    // 4. Disabled accounts and revoked/expired credentials -> allowAccountSwitch: true
    expect(classifyTurnError('oauth2: "invalid_grant" Token has been expired or revoked')).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'revoked',
    })
    expect(
      classifyTurnError({ code: 'auth_required', message: 'Authentication required' }),
    ).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'revoked',
    })
    expect(classifyTurnError('HTTP 401: API key has been revoked')).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'revoked',
    })
    expect(
      classifyTurnError('Your account has been disabled by your workspace administrator.'),
    ).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'disabled',
    })
    expect(
      classifyTurnError('Antigravity is turned off. Turn it on in Settings › Agents to use it.'),
    ).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'disabled',
    })
    expect(classifyTurnError('账号已停用，请切换其他账号')).toEqual({
      kind: 'account_disabled_or_revoked',
      allowAccountSwitch: true,
      accountIssue: 'disabled',
    })

    // 5. Bare 429/RESOURCE_EXHAUSTED without quota cue, network errors, and generic errors -> generic
    const bare429 = 'Error 429, Status: RESOURCE_EXHAUSTED, Details: []'
    expect(classifyTurnError(bare429)).toEqual({ kind: 'generic', allowAccountSwitch: false })
    expect(parseAntigravityQuotaError(bare429, NOW)).toBeNull()

    expect(classifyTurnError('token refresh failed due to network error: EOF')).toEqual({
      kind: 'generic',
      allowAccountSwitch: false,
    })
    expect(
      classifyTurnError(
        'Kettu-managed permission modes are turned off for Pi. Turn them on in Settings › Agents › Pi to switch modes.',
      ),
    ).toEqual({ kind: 'generic', allowAccountSwitch: false })
    expect(classifyTurnError('AI credits balance is too low. Please top up.')).toEqual({
      kind: 'generic',
      allowAccountSwitch: false,
    })
    expect(classifyTurnError('Internal server error')).toEqual({
      kind: 'generic',
      allowAccountSwitch: false,
    })
  })
})

describe('resource_pack and org_resource_pack windows (#5793)', () => {
  it('recognizes resource_pack and org_resource_pack in windowParts and places them inside monthly in RING_WINDOWS', () => {
    expect(windowParts({ window: 'resource_pack', label: 'Resource pack' })).toEqual({
      provider: null,
      kind: 'resource_pack',
      count: null,
      scope: null,
    })
    expect(windowParts({ window: 'org_resource_pack', label: 'Org resource pack' })).toEqual({
      provider: null,
      kind: 'org_resource_pack',
      count: null,
      scope: null,
    })
    expect(RING_OF.resource_pack).toBe('resource_pack')
    expect(RING_OF.org_resource_pack).toBe('org_resource_pack')
    expect(RING_WINDOWS.indexOf('monthly')).toBeGreaterThan(RING_WINDOWS.indexOf('resource_pack'))
    expect(RING_WINDOWS.indexOf('resource_pack')).toBeGreaterThan(
      RING_WINDOWS.indexOf('org_resource_pack'),
    )
  })

  it('prefixes compact card amount rows only when multiple amount rows are displayed', () => {
    expect(
      formatPlanCardAmountRows([{ id: 'monthly', prefix: '30 天', amount: '2,000 / 2,000 积分' }]),
    ).toEqual([{ id: 'monthly', amount: '2,000 / 2,000 积分' }])

    expect(
      formatPlanCardAmountRows([
        { id: 'monthly', prefix: '30 天', amount: '2,000 / 2,000 积分' },
        { id: 'resource_pack', prefix: '资源包', amount: '1,497 / 2,400 积分' },
      ]),
    ).toEqual([
      { id: 'monthly', amount: '30 天 · 2,000 / 2,000 积分' },
      { id: 'resource_pack', amount: '资源包 · 1,497 / 2,400 积分' },
    ])
  })

  it('switches summary and composer active limit to resource_pack when monthly is covered by extraUsage', () => {
    const monthlyCovered = makeLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      resetsAt: NOW + 2 * DAY,
      state: 'reached',
      extraUsage: true,
      amount: { used: 2000, total: 2000, unit: 'credits' },
    })
    const activePack = makeLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 62,
      resetsAt: null,
      state: 'ok',
      amount: { used: 1497, total: 2400, unit: 'credits' },
    })

    const summary = summarizeAgentPlanLimits([monthlyCovered, activePack], {
      harnessId: 'qoder-cn',
      now: NOW,
    })
    expect(summary.primary?.window).toBe('resource_pack')
    expect(summary.primaryReached).toBe(false)
    expect(summary.poolWindows.map((w) => w.window)).toEqual(['monthly', 'resource_pack'])

    expect(selectActiveModelLimit([monthlyCovered, activePack], NOW)?.window).toBe('resource_pack')
    expect(holdingLimit([monthlyCovered, activePack], undefined, NOW)).toBeNull()

    const nearPack = makeLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 92,
      resetsAt: null,
      state: 'warning',
    })
    expect(holdingLimit([monthlyCovered, nearPack], undefined, NOW)).toEqual({
      limit: nearPack,
      reached: false,
    })
  })

  it('prefers monthly with reset timestamp over untimed resource_pack when both pools are exhausted', () => {
    const monthlyExhausted = makeLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      resetsAt: NOW + 2 * DAY,
      state: 'reached',
    })
    const packExhausted = makeLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 100,
      resetsAt: null,
      state: 'reached',
    })

    for (const order of [
      [monthlyExhausted, packExhausted],
      [packExhausted, monthlyExhausted],
    ]) {
      const summary = summarizeAgentPlanLimits(order, { harnessId: 'qoder', now: NOW })
      expect(summary.primary?.window).toBe('monthly')
      expect(summary.primary?.resetsAt).toBe(NOW + 2 * DAY)
      expect(summary.primaryReached).toBe(true)

      expect(selectActiveModelLimit(order, NOW)?.window).toBe('monthly')
      expect(holdingLimit(order, undefined, NOW)).toEqual({
        limit: monthlyExhausted,
        reached: true,
      })
    }
  })

  it('does not treat a depleted resource_pack as blocking while monthly still has capacity, and falls through to org_resource_pack when add-on is depleted', () => {
    const freshMonthly = makeLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 20,
      resetsAt: NOW + 20 * DAY,
      state: 'ok',
    })
    const oldDepletedPack = makeLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 100,
      resetsAt: null,
      state: 'reached',
    })
    expect(selectActiveModelLimit([freshMonthly, oldDepletedPack], NOW)?.window).toBe('monthly')
    expect(holdingLimit([freshMonthly, oldDepletedPack], undefined, NOW)).toBeNull()

    const coveredMonthly = makeLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      resetsAt: NOW + 2 * DAY,
      state: 'reached',
      extraUsage: true,
    })
    const orgPack = makeLimit({
      window: 'org_resource_pack',
      label: 'Org resource pack',
      usedPercent: 25,
      resetsAt: null,
      state: 'ok',
    })
    expect(selectActiveModelLimit([coveredMonthly, oldDepletedPack, orgPack], NOW)?.window).toBe(
      'org_resource_pack',
    )
    expect(holdingLimit([coveredMonthly, oldDepletedPack, orgPack], undefined, NOW)).toBeNull()
  })
})

describe('showsPlanLimitsForAccount', () => {
  const budgetLimit = makeLimit({
    window: 'budget',
    label: 'Budget',
    usedPercent: 24.08,
    resetsAt: null,
    amount: { used: 72.24, total: 300, unit: 'CNY' },
  })

  it('shows external quota accounts that carry limits and hides limit-less external accounts', () => {
    expect(showsPlanLimitsForAccount({ kind: 'external' }, [budgetLimit])).toBe(true)
    expect(showsPlanLimitsForAccount({ kind: 'external' }, [])).toBe(false)
  })

  it('preserves native account, non-subscription, and unknown account rules', () => {
    expect(showsPlanLimitsForAccount({ kind: 'account' }, [budgetLimit])).toBe(true)
    expect(showsPlanLimitsForAccount({ kind: 'account' }, [])).toBe(true)
    expect(showsPlanLimitsForAccount({ kind: 'api_key' }, [budgetLimit])).toBe(false)
    expect(showsPlanLimitsForAccount({ kind: 'gateway' }, [budgetLimit])).toBe(false)
    expect(showsPlanLimitsForAccount({ kind: 'none' }, [budgetLimit])).toBe(false)
    expect(showsPlanLimitsForAccount(null, [budgetLimit])).toBe(true)
    expect(showsPlanLimitsForAccount(null, [])).toBe(false)
  })
})
