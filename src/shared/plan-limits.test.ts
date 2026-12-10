import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import {
  formatExhaustedSecondaryPools,
  holdingLimit,
  isLimitExhausted,
  limitsForModel,
  modelOptionForValue,
  shortLimitScope,
  shownPercent,
  summarizeAgentPlanLimits,
  type PlanPoolTextCatalog,
} from './plan-limits'
import type { ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0)
const HOUR = 60 * 60_000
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
    expect(codexSummary.primaryReached).toBe(false)
    expect(codexSummary.exhaustedSecondary).toEqual([])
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
