import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from './agent-host'
import {
  holdingLimit,
  isNonLimitTurnError,
  limitsForModel,
  modelOptionForValue,
} from './plan-limits'
import { reachedLimit, sessionModel, tightestLimit } from './session-groups'
import type { ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 1, 3, 0, 0)
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

function makeLimit(
  window: string,
  label: string,
  usedPercent: number | null,
  overrides: Partial<PlanLimit> = {},
): PlanLimit {
  return {
    window,
    label,
    usedPercent,
    resetsAt: NOW + 3 * DAY,
    state: usedPercent !== null && usedPercent >= 100 ? 'reached' : 'ok',
    observedAt: NOW,
    ...overrides,
  }
}

function modelOption(
  value: string,
  choices: NonNullable<ConfigOption['choices']> = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { value: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
  ],
): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices,
  }
}

const GEMINI_5H = makeLimit('five_hour_gemini_models', '5-hour · Gemini Models', 16, {
  resetsAt: NOW + 3 * HOUR,
  models: [
    'Gemini 4 Neon',
    'Gemini 4 Carbon',
    'Gemini 4 Hydrogen',
    'Orchestrator (Neon)',
    'Orchestrator (Carbon)',
    'Orchestrator (Argon)',
  ],
})

const GEMINI_WEEKLY = makeLimit('seven_day_gemini_models', 'Weekly · Gemini Models', 12, {
  resetsAt: NOW + 6 * DAY,
  models: [
    'Gemini 4 Neon',
    'Gemini 4 Carbon',
    'Gemini 4 Hydrogen',
    'Orchestrator (Neon)',
    'Orchestrator (Carbon)',
    'Orchestrator (Argon)',
  ],
})

const CLAUDE_GPT_5H_EXHAUSTED = makeLimit(
  'five_hour_claude_and_gpt_models',
  '5-hour · Claude and GPT models',
  100,
  {
    resetsAt: NOW + 2 * HOUR,
    state: 'reached',
    models: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'],
  },
)

const CLAUDE_GPT_WEEKLY_EXHAUSTED = makeLimit(
  'seven_day_claude_and_gpt_models',
  'Weekly · Claude and GPT models',
  100,
  {
    resetsAt: NOW + 6 * DAY,
    state: 'reached',
    models: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'],
  },
)

function withoutModelsField(limits: readonly PlanLimit[]): PlanLimit[] {
  return limits.map((limit) => {
    const copy = { ...limit }
    delete copy.models
    return copy
  })
}

const ANTIGRAVITY_LIMITS: PlanLimit[] = [
  GEMINI_WEEKLY,
  GEMINI_5H,
  CLAUDE_GPT_WEEKLY_EXHAUSTED,
  CLAUDE_GPT_5H_EXHAUSTED,
]

describe('limitsForModel and holdingLimit for Antigravity model pools (#3377)', () => {
  it('excludes exhausted Claude and GPT models when Gemini 4 Neon High is selected with an effort-suffixed id', () => {
    // agy ACP reports currentModelId as `gemini-4-neon-high` while configOptions lists `gemini-4-neon`.
    const option = modelOption('gemini-4-neon-high')
    const filtered = limitsForModel(ANTIGRAVITY_LIMITS, option)

    expect(filtered.map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(ANTIGRAVITY_LIMITS, option, NOW)).toBeNull()
    expect(tightestLimit(filtered, NOW)?.window).toBe('five_hour_gemini_models')
  })

  it('excludes exhausted Claude and GPT models when choices are empty or only contain the raw model value', () => {
    const emptyChoices = modelOption('gemini-4-neon-high', [])
    expect(limitsForModel(ANTIGRAVITY_LIMITS, emptyChoices).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(ANTIGRAVITY_LIMITS, emptyChoices, NOW)).toBeNull()
  })

  it('matches Gemini 4 Neon even when group models omit it, use version 4.0, or include effort suffixes', () => {
    const unlistedGeminiLimits: PlanLimit[] = [
      makeLimit('seven_day_gemini_models', 'Weekly · Gemini Models', 20, {
        models: ['Gemini 3 Pro', 'Gemini 3 Flash'],
      }),
      makeLimit('five_hour_gemini_models', '5-hour · Gemini Models', 15, {
        models: ['Gemini 3 Pro', 'Gemini 3 Flash'],
      }),
      CLAUDE_GPT_WEEKLY_EXHAUSTED,
      CLAUDE_GPT_5H_EXHAUSTED,
    ]
    const neon = modelOption('gemini-4-neon')
    expect(limitsForModel(unlistedGeminiLimits, neon).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(unlistedGeminiLimits, neon, NOW)).toBeNull()

    const suffixedGroupLimits: PlanLimit[] = [
      makeLimit('seven_day_gemini_models', 'Weekly · Gemini Models', 20, {
        models: ['Gemini 4.0 Neon (High)'],
      }),
      CLAUDE_GPT_WEEKLY_EXHAUSTED,
    ]
    expect(limitsForModel(suffixedGroupLimits, neon).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
    ])
    expect(holdingLimit(suffixedGroupLimits, neon, NOW)).toBeNull()
  })

  it('never falls back to Claude and GPT models when models metadata is missing on buckets', () => {
    const withoutModels = withoutModelsField(ANTIGRAVITY_LIMITS)

    const gemini = modelOption('gemini-4-neon-high')
    expect(limitsForModel(withoutModels, gemini).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(withoutModels, gemini, NOW)).toBeNull()

    const orchestrator = modelOption('orchestrator-neon', [
      { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ])
    expect(limitsForModel(withoutModels, orchestrator).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])

    const claude = modelOption('claude-opus-5-5')
    expect(limitsForModel(withoutModels, claude).map((l) => l.window)).toEqual([
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
    expect(holdingLimit(withoutModels, claude, NOW)).toEqual({
      limit: withoutModels[2],
      reached: true,
    })

    const gpt = modelOption('gpt-oss-120b')
    expect(limitsForModel(withoutModels, gpt).map((l) => l.window)).toEqual([
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
    expect(holdingLimit(withoutModels, gpt, NOW)?.reached).toBe(true)
  })

  it('never attaches Claude and GPT models to Gemini even when only the Claude and GPT pool is reported', () => {
    const claudeOnly = [CLAUDE_GPT_WEEKLY_EXHAUSTED, CLAUDE_GPT_5H_EXHAUSTED]
    const gemini = modelOption('gemini-4-neon')
    expect(limitsForModel(claudeOnly, gemini)).toEqual([])
    expect(holdingLimit(claudeOnly, gemini, NOW)).toBeNull()

    const futureGemini = modelOption('gemini-5-ultra', [
      { value: 'gemini-5-ultra', name: 'Gemini 5 Ultra' },
    ])
    expect(limitsForModel(claudeOnly, futureGemini)).toEqual([])
    expect(holdingLimit(claudeOnly, futureGemini, NOW)).toBeNull()
  })

  it('still triggers limit reached accurately when a Claude or GPT model is selected', () => {
    for (const value of ['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b']) {
      const option = modelOption(value)
      const filtered = limitsForModel(ANTIGRAVITY_LIMITS, option)
      expect(filtered.map((l) => l.window)).toEqual([
        'seven_day_claude_and_gpt_models',
        'five_hour_claude_and_gpt_models',
      ])
      expect(holdingLimit(ANTIGRAVITY_LIMITS, option, NOW)).toEqual({
        limit: CLAUDE_GPT_WEEKLY_EXHAUSTED,
        reached: true,
      })
    }

    // Claude alias without the word "Claude" still matches the Claude and GPT pool.
    const opusAlias = modelOption('opus-5-5', [{ value: 'opus-5-5', name: 'Opus 5.5' }])
    expect(holdingLimit(ANTIGRAVITY_LIMITS, opusAlias, NOW)?.limit.window).toBe(
      'seven_day_claude_and_gpt_models',
    )
  })

  it('handles Gemini sub-pools (Flash vs Pro) without cross-pool false positives', () => {
    const subPools: PlanLimit[] = [
      makeLimit('seven_day_gemini_pro', 'Weekly · Gemini Pro', 100, {
        state: 'reached',
        models: ['Gemini 3 Pro', 'Gemini 3.1 Pro'],
      }),
      makeLimit('seven_day_gemini_flash', 'Weekly · Gemini Flash', 10, {
        models: ['Gemini 3 Flash'],
      }),
      CLAUDE_GPT_WEEKLY_EXHAUSTED,
    ]
    const flash = modelOption('gemini-3-flash', [
      { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
      { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ])
    expect(limitsForModel(subPools, flash).map((l) => l.window)).toEqual(['seven_day_gemini_flash'])
    expect(holdingLimit(subPools, flash, NOW)).toBeNull()

    const pro = modelOption('gemini-4-pro', [{ value: 'gemini-4-pro', name: 'Gemini 4 Pro' }])
    expect(limitsForModel(subPools, pro).map((l) => l.window)).toEqual(['seven_day_gemini_pro'])
    expect(holdingLimit(subPools, pro, NOW)?.reached).toBe(true)
  })

  it('does not let a model description mentioning another family hijack pool matching', () => {
    const misleading = modelOption('gemini-4-neon', [
      {
        value: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        description: 'Fast alternative to Claude and GPT for coding',
      },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ])
    const withoutModels = withoutModelsField(ANTIGRAVITY_LIMITS)
    expect(limitsForModel(withoutModels, misleading).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
  })

  it('preserves Claude Code per-model weekly scoping and unscoped windows', () => {
    const claudeLimits: PlanLimit[] = [
      makeLimit('five_hour', '5-hour', 20),
      makeLimit('seven_day', 'Weekly', 30),
      makeLimit('seven_day_opus', 'Weekly · Opus', 100, { state: 'reached' }),
      makeLimit('seven_day_sonnet', 'Weekly · Sonnet', 40),
      makeLimit('seven_day_fable', 'Weekly · Fable', 100, { state: 'reached' }),
      makeLimit('seven_day_oauth_apps', 'Weekly · OAuth apps', 10),
    ]
    const choices = [
      { value: 'default', name: 'Default', description: 'Sonnet 4.6 for everyday tasks' },
      { value: 'opus', name: 'Opus 4.6', modelId: 'claude-opus-4-6' },
      { value: 'sonnet', name: 'Sonnet 4.6', modelId: 'claude-sonnet-4-6' },
      { value: 'fable', name: 'Fable 5.2', modelId: 'claude-fable-5-2' },
    ]

    expect(
      limitsForModel(claudeLimits, modelOption('sonnet', choices)).map((l) => l.window),
    ).toEqual(['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_oauth_apps'])
    expect(holdingLimit(claudeLimits, modelOption('sonnet', choices), NOW)).toBeNull()

    expect(
      limitsForModel(claudeLimits, modelOption('default', choices)).map((l) => l.window),
    ).toEqual(['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_oauth_apps'])

    expect(holdingLimit(claudeLimits, modelOption('opus', choices), NOW)?.limit.window).toBe(
      'seven_day_opus',
    )
  })

  it('scopes Codex model-specific pools away from base models', () => {
    const codexLimits: PlanLimit[] = [
      makeLimit('five_hour', '5-hour', 20),
      makeLimit('seven_day', 'Weekly', 30),
      makeLimit('gpt_5_3_codex_spark_five_hour', '5-hour · GPT-5.3-Codex-Spark', 100, {
        state: 'reached',
      }),
      makeLimit('gpt_5_3_codex_spark_seven_day', 'Weekly · GPT-5.3-Codex-Spark', 100, {
        state: 'reached',
      }),
    ]
    const choices = [
      { value: 'gpt-5.4', name: 'GPT-5.4' },
      { value: 'gpt-5.3-codex-spark', name: 'GPT-5.3-Codex-Spark' },
    ]
    expect(
      limitsForModel(codexLimits, modelOption('gpt-5.4', choices)).map((l) => l.window),
    ).toEqual(['five_hour', 'seven_day'])
    expect(holdingLimit(codexLimits, modelOption('gpt-5.4', choices), NOW)).toBeNull()
    expect(
      limitsForModel(codexLimits, modelOption('gpt-5.3-codex-spark', choices)).map((l) => l.window),
    ).toEqual([
      'five_hour',
      'seven_day',
      'gpt_5_3_codex_spark_five_hour',
      'gpt_5_3_codex_spark_seven_day',
    ])
  })

  it('keeps sessionModel and reachedLimit accurate even before agent options load', () => {
    const agent = { limits: ANTIGRAVITY_LIMITS } as AgentStatus
    expect(reachedLimit(agent, sessionModel(undefined, 'gemini-4-neon-high'), NOW)).toBeNull()
    expect(reachedLimit(agent, sessionModel(undefined, 'claude-opus-5-5'), NOW)?.window).toBe(
      'seven_day_claude_and_gpt_models',
    )
    expect(modelOptionForValue(undefined, null)).toBeUndefined()
    expect(modelOptionForValue(undefined, '   ')).toBeUndefined()
    expect(modelOptionForValue(undefined, 'gemini-4-neon-high')?.value).toBe('gemini-4-neon-high')
  })

  it('ignores expired reached buckets and handles parenthesized effort suffixes', () => {
    const expiredClaude: PlanLimit[] = [
      GEMINI_WEEKLY,
      { ...CLAUDE_GPT_WEEKLY_EXHAUSTED, resetsAt: NOW - 1_000 },
    ]
    expect(holdingLimit(expiredClaude, modelOption('claude-opus-5-5'), NOW)).toBeNull()

    const parenthesized = modelOption('Gemini 4 Neon (High)')
    expect(limitsForModel(ANTIGRAVITY_LIMITS, parenthesized).map((l) => l.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
    ])
    expect(holdingLimit(ANTIGRAVITY_LIMITS, parenthesized, NOW)).toBeNull()
  })

  it('空模型时仅保留全局窗口，绝不跨模型池匹配其他已耗尽的模型池限额 (#4556)', () => {
    const emptyModels: Array<ConfigOption | undefined> = [
      undefined,
      modelOption(''),
      modelOption('   '),
      { id: 'model', name: 'Model', category: 'model', type: 'select', value: '', choices: [] },
    ]
    const withoutModels = withoutModelsField(ANTIGRAVITY_LIMITS)
    const antigravityAgent = { limits: ANTIGRAVITY_LIMITS } as AgentStatus
    const antigravityNoModelsAgent = { limits: withoutModels } as AgentStatus

    for (const emptyModel of emptyModels) {
      expect(limitsForModel(ANTIGRAVITY_LIMITS, emptyModel)).toEqual([])
      expect(holdingLimit(ANTIGRAVITY_LIMITS, emptyModel, NOW)).toBeNull()
      expect(reachedLimit(antigravityAgent, emptyModel, NOW)).toBeNull()

      expect(limitsForModel(withoutModels, emptyModel)).toEqual([])
      expect(holdingLimit(withoutModels, emptyModel, NOW)).toBeNull()
      expect(reachedLimit(antigravityNoModelsAgent, emptyModel, NOW)).toBeNull()
    }

    // 未识别家族的其他模型（例如 Fake Balanced / 第三方新模型）同样绝不误匹配专属模型池。
    const unrelatedModel = modelOption('balanced', [
      { value: 'balanced', name: 'Fake Balanced', description: 'The default' },
    ])
    expect(limitsForModel(ANTIGRAVITY_LIMITS, unrelatedModel)).toEqual([])
    expect(holdingLimit(ANTIGRAVITY_LIMITS, unrelatedModel, NOW)).toBeNull()
    expect(reachedLimit(antigravityAgent, unrelatedModel, NOW)).toBeNull()

    // Claude Code 场景：空模型只匹配全局窗口，绝不误匹配已耗尽的 Opus/Fable 特定模型周限额。
    const claudeLimits: PlanLimit[] = [
      makeLimit('five_hour', '5-hour', 20),
      makeLimit('seven_day', 'Weekly', 30),
      makeLimit('seven_day_opus', 'Weekly · Opus', 100, { state: 'reached' }),
      makeLimit('seven_day_fable', 'Weekly · Fable', 100, { state: 'reached' }),
      makeLimit('seven_day_oauth_apps', 'Weekly · OAuth apps', 10),
    ]
    expect(limitsForModel(claudeLimits, undefined).map((l) => l.window)).toEqual([
      'five_hour',
      'seven_day',
      'seven_day_oauth_apps',
    ])
    expect(holdingLimit(claudeLimits, undefined, NOW)).toBeNull()
    expect(reachedLimit({ limits: claudeLimits } as AgentStatus, undefined, NOW)).toBeNull()

    // Codex 场景：空模型仅匹配全局 5h/7d，不误匹配已耗尽的 Spark 模型池。
    const codexLimits: PlanLimit[] = [
      makeLimit('five_hour', '5-hour', 25),
      makeLimit('seven_day', 'Weekly', 35),
      makeLimit('gpt_5_3_codex_spark_five_hour', '5-hour · GPT-5.3-Codex-Spark', 100, {
        state: 'reached',
      }),
    ]
    expect(limitsForModel(codexLimits, undefined).map((l) => l.window)).toEqual([
      'five_hour',
      'seven_day',
    ])
    expect(holdingLimit(codexLimits, undefined, NOW)).toBeNull()
  })

  it('准确识别断网/传输/缺模型类非限额报错，且不误伤真实限额报错 (#4556)', () => {
    const nonLimitMessages = [
      'failed to construct executor: plan model not specified; you must specify a valid model',
      'Post "https://oauth2.googleapis.com/token": net/http: TLS handshake timeout',
      'read tcp 127.0.0.1:54321->1.2.3.4:443: connection reset by peer',
      'unexpected EOF',
      'getaddrinfo ENOTFOUND api.example.com',
      'proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused',
      'fetch failed: ETIMEDOUT',
      'agy /usage 没有在 30 秒内给出回复',
      'Authentication required',
    ]
    for (const message of nonLimitMessages) {
      expect(isNonLimitTurnError(message), message).toBe(true)
    }

    const limitOrGenericMessages = [
      "Internal error: You've hit your limit",
      "You've reached your usage limit. Sign in to upgrade your plan.",
      'Rate limit exceeded (HTTP 429 Too Many Requests)',
      'Quota exceeded for current billing window',
      'Internal error: The fake agent failed this turn on purpose',
      '',
      null,
      undefined,
    ]
    for (const message of limitOrGenericMessages) {
      expect(isNonLimitTurnError(message), String(message)).toBe(false)
    }
  })
})
