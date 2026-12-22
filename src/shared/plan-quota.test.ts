import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import { limitLevel, shortLimitScope } from './plan-limits'
import {
  analyzeQuotaWindow,
  classifyQuotaReadError,
  countedSpan,
  currentQuotaWindow,
  extractQuotaErrorHost,
  groupQuotaWindows,
  planCardResetPlan,
  projectedAtResetDisplay,
  reorderCardKeys,
  sanitizeQuotaErrorDetail,
  showQuotaGroupHeadings,
  sortQuotaCards,
  summarizeQuotaCards,
  windowElapsedShare,
  windowLength,
  windowPace,
  type CardRing,
  type SortableQuotaCard,
} from './plan-quota'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 18, 10, 0, 0)

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'seven_day',
    label: 'Weekly',
    usedPercent: 30,
    resetsAt: NOW + 4 * DAY,
    state: 'ok',
    observedAt: NOW - 30_000,
    ...overrides,
  }
}

function analyze(
  limit: PlanLimit,
  options: { coveredByCredits?: boolean; coveredByResourcePack?: boolean } = {},
) {
  const stale = limit.resetsAt !== null && limit.resetsAt <= NOW
  const percent = stale ? 0 : Math.round(limit.usedPercent ?? 0)
  const level = stale ? 'ok' : limitLevel(limit)
  const reached = !stale && (limit.state === 'reached' || percent >= 100)
  return analyzeQuotaWindow(
    {
      limit,
      percent,
      level,
      reached,
      coveredByCredits: options.coveredByCredits,
      coveredByResourcePack: options.coveredByResourcePack,
    },
    NOW,
  )
}

function makeCard(
  key: string,
  name: string,
  limits: PlanLimit[],
  overrides: Partial<Pick<SortableQuotaCard, 'tier' | 'state'>> & {
    coveredByCredits?: boolean
  } = {},
): SortableQuotaCard {
  const { coveredByCredits, ...rest } = overrides
  return {
    key,
    name,
    tier: rest.tier ?? 'Pro',
    state: rest.state ?? 'ready',
    windows: limits.map((limit) => {
      const stale = limit.resetsAt !== null && limit.resetsAt <= NOW
      const percent = stale ? 0 : Math.round(limit.usedPercent ?? 0)
      return {
        analysis: analyze(limit, { coveredByCredits }),
        percent,
        resetsAt: limit.resetsAt,
      }
    }),
  }
}

describe('windowLength and windowPace', () => {
  it('computes duration for standard, counted, and suffixed pool window ids', () => {
    expect(windowLength('five_hour')).toBe(5 * HOUR)
    expect(windowLength('seven_day')).toBe(7 * DAY)
    expect(windowLength('monthly')).toBe(30 * DAY)
    expect(windowLength('gpt_5_3_codex_spark_five_hour')).toBe(5 * HOUR)
    expect(windowLength('overage')).toBeNull()
    expect(windowLength('resource_pack')).toBeNull()
    expect(windowLength('org_resource_pack')).toBeNull()
  })

  it('projects run-out time only past the minimum elapsed threshold', () => {
    // 2% elapsed: too early to project, still reports passed share
    const early = makeLimit({ usedPercent: 10, resetsAt: NOW + 7 * DAY * 0.98 })
    const earlyPace = windowPace(early, NOW)
    expect(earlyPace).not.toBeNull()
    expect(earlyPace!.passed).toBeCloseTo(0.02, 2)
    expect(earlyPace!.projected).toBeNull()
    expect(earlyPace!.outAt).toBeNull()

    // 16% elapsed, 20% used -> projected 125%, runs out before reset
    const fast = makeLimit({ usedPercent: 20, resetsAt: NOW + 7 * DAY * 0.84 })
    const fastPace = windowPace(fast, NOW)
    expect(fastPace).not.toBeNull()
    expect(fastPace!.passed).toBeCloseTo(0.16, 2)
    expect(fastPace!.projected).toBeCloseTo(125, 0)
    expect(fastPace!.outAt).not.toBeNull()
    expect(fastPace!.outAt!).toBeLessThan(fast.resetsAt!)

    // 50% elapsed, 20% used -> projected 40%, does not run out early
    const slow = makeLimit({ usedPercent: 20, resetsAt: NOW + 3.5 * DAY })
    const slowPace = windowPace(slow, NOW)
    expect(slowPace!.projected).toBeCloseTo(40, 0)
    expect(slowPace!.outAt).toBeNull()
  })

  it('computes elapsed share for monthly overage caps while keeping pace null', () => {
    const overage = makeLimit({
      window: 'overage',
      label: 'Extra usage',
      usedPercent: 25,
      resetsAt: NOW + 12 * DAY,
      amount: { used: 12.4, total: 50, unit: 'USD' },
    })
    expect(windowPace(overage, NOW)).toBeNull()
    expect(windowElapsedShare(overage, NOW)).toBeCloseTo(18 / 30, 2)
  })
})

describe('currentQuotaWindow and countedSpan (#9466)', () => {
  const span = (overrides: Partial<PlanLimit>, now = NOW) =>
    currentQuotaWindow(makeLimit(overrides), now)

  it('starts a window of a fixed length that long before its reset, to the minute', () => {
    const resetsAt = NOW + HOUR + 23 * MINUTE
    expect(span({ window: 'five_hour', resetsAt })).toEqual({
      startsAt: resetsAt - 5 * HOUR,
      resetsAt,
      estimated: false,
    })
    expect(span({ window: 'seven_day_gemini_models', label: 'Weekly · Gemini Models' })).toEqual({
      startsAt: NOW - 3 * DAY,
      resetsAt: NOW + 4 * DAY,
      estimated: false,
    })
  })

  it('takes a month from the calendar and says so', () => {
    const monthly = (resetsAt: number, now: number) =>
      span({ window: 'monthly', label: 'Monthly', resetsAt }, now)
    expect(monthly(Date.UTC(2027, 0, 1), NOW)).toEqual({
      startsAt: Date.UTC(2026, 11, 1),
      resetsAt: Date.UTC(2027, 0, 1),
      estimated: true,
    })
    expect(monthly(Date.UTC(2027, 2, 31), Date.UTC(2027, 2, 10))?.startsAt).toBe(
      Date.UTC(2027, 1, 28),
    )
  })

  it('has none before a window starts, once it has reset, or when its length is unknown', () => {
    expect(span({ usedPercent: 0, resetsAt: null })).toBeNull()
    expect(span({ resetsAt: NOW })).toBeNull()
    expect(span({ resetsAt: NOW + 8 * DAY })).toBeNull()
    expect(span({ window: 'resource_pack', label: 'Resource pack' })).toBeNull()
    // An untouched window reported as one that would start at the reading.
    const untouched = { window: 'five_hour', resetsAt: NOW - 30_000 + 5 * HOUR }
    expect(span({ ...untouched, usedPercent: 0 })).toBeNull()
    expect(span({ ...untouched, usedPercent: 1 })).not.toBeNull()
  })

  it('counts whole the quarter hours a window starts and resets in', () => {
    const at = (hour: number, minute: number) => Date.UTC(2026, 11, 18, hour, minute)
    expect(countedSpan({ startsAt: at(5, 14), resetsAt: at(10, 14) })).toEqual({
      from: at(5, 0),
      to: at(10, 15),
    })
    expect(countedSpan({ startsAt: at(5, 15), resetsAt: at(10, 15) })).toEqual({
      from: at(5, 15),
      to: at(10, 15),
    })
  })
})

describe('analyzeQuotaWindow', () => {
  it('classifies not-started windows as idle with no time-gone marker', () => {
    const res = analyze(makeLimit({ usedPercent: 0, resetsAt: null }))
    expect(res.idle).toBe(true)
    expect(res.tone).toBe('idle')
    expect(res.status).toEqual({ kind: 'idle', tone: 'idle' })
    expect(res.showTimeGone).toBe(false)
  })

  it('treats a 0% window with a future reset as active, hiding time-gone below 3%', () => {
    const justStarted = analyze(
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 0,
        resetsAt: NOW + 4 * HOUR + 58 * MINUTE,
      }),
    )
    expect(justStarted.idle).toBe(false)
    expect(justStarted.tone).toBe('ok')
    expect(justStarted.status.kind).toBe('reset')
    expect(justStarted.showTimeGone).toBe(false)

    const wellIn = analyze(makeLimit({ usedPercent: 0, resetsAt: NOW + 5 * DAY }))
    expect(wellIn.idle).toBe(false)
    expect(wellIn.showTimeGone).toBe(true)
  })

  it('colors used-up uncovered windows red and covered windows amber', () => {
    const uncovered = analyze(
      makeLimit({ usedPercent: 100, state: 'reached', resetsAt: NOW + 2 * DAY }),
    )
    expect(uncovered.tone).toBe('bad')
    expect(uncovered.ringLevel).toBe('bad')
    expect(uncovered.status).toEqual({ kind: 'recover', resetsAt: NOW + 2 * DAY, tone: 'bad' })
    expect(uncovered.showTimeGone).toBe(false)

    const creditsCovered = analyze(
      makeLimit({
        usedPercent: 100,
        state: 'reached',
        resetsAt: NOW + 2 * DAY,
        extraUsage: true,
      }),
      { coveredByCredits: true },
    )
    expect(creditsCovered.tone).toBe('warn')
    expect(creditsCovered.ringLevel).toBe('warn')
    expect(creditsCovered.status).toEqual({
      kind: 'covered',
      coveredBy: 'credits',
      tone: 'warn',
    })
    expect(creditsCovered.showTimeGone).toBe(false)

    const extraCovered = analyze(
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        state: 'reached',
        resetsAt: NOW + 46 * MINUTE,
        extraUsage: true,
      }),
      { coveredByCredits: false },
    )
    expect(extraCovered.status).toEqual({
      kind: 'covered',
      coveredBy: 'extraUsage',
      tone: 'warn',
    })
  })

  it('turns low-percent fast-burning windows amber and >=90% fast-burning windows red', () => {
    const lowFast = analyze(makeLimit({ usedPercent: 20, resetsAt: NOW + 7 * DAY * 0.84 }))
    expect(lowFast.tone).toBe('warn')
    expect(lowFast.ringLevel).toBe('warn')
    expect(lowFast.status.kind).toBe('paceOut')
    expect(lowFast.status.tone).toBe('warn')
    expect(lowFast.showTimeGone).toBe(true)

    const highFast = analyze(makeLimit({ usedPercent: 99, resetsAt: NOW + 7 * DAY * 0.56 }))
    expect(highFast.tone).toBe('bad')
    expect(highFast.ringLevel).toBe('bad')
    expect(highFast.status.kind).toBe('paceOut')
    expect(highFast.status.tone).toBe('bad')
    expect(highFast.showTimeGone).toBe(true)
  })

  it('shows amount status for count-based and overage windows, turning red only when exhausted', () => {
    const normalOverage = analyze(
      makeLimit({
        window: 'overage',
        label: 'Extra usage',
        usedPercent: 25,
        resetsAt: NOW + 12 * DAY,
        amount: { used: 12.4, total: 50, unit: 'USD' },
      }),
    )
    expect(normalOverage.isOverage).toBe(true)
    expect(normalOverage.tone).toBe('ok')
    expect(normalOverage.status).toEqual({ kind: 'amount', tone: 'neutral' })

    const exhaustedCredits = analyze(
      makeLimit({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 100,
        state: 'reached',
        resetsAt: NOW + 10 * DAY,
        amount: { used: 2000, total: 2000, unit: 'credits' },
      }),
    )
    expect(exhaustedCredits.tone).toBe('bad')
    expect(exhaustedCredits.status).toEqual({ kind: 'amount', tone: 'bad' })
  })

  it('resets past-due windows to 0% idle', () => {
    const past = analyze(makeLimit({ usedPercent: 100, state: 'reached', resetsAt: NOW - MINUTE }))
    expect(past.reached).toBe(false)
    expect(past.idle).toBe(true)
    expect(past.tone).toBe('idle')
  })
})

describe('groupQuotaWindows', () => {
  it('omits headings for a single unnamed group and shows headings for multi-group or named cards', () => {
    const codex = [
      makeLimit({ window: 'seven_day', label: 'Weekly' }),
      makeLimit({ window: 'five_hour', label: '5-hour' }),
    ]
    const codexGroups = groupQuotaWindows(codex, (l) => l, shortLimitScope)
    expect(codexGroups).toHaveLength(1)
    expect(codexGroups[0]!.kind).toBe('all')
    expect(showQuotaGroupHeadings(codexGroups)).toBe(false)

    const claude = [
      makeLimit({ window: 'seven_day', label: 'Weekly' }),
      makeLimit({ window: 'seven_day_fable', label: 'Weekly · Fable' }),
      makeLimit({ window: 'five_hour', label: '5-hour' }),
      makeLimit({
        window: 'overage',
        label: 'Extra usage',
        amount: { used: 12.4, total: 50, unit: 'USD' },
      }),
    ]
    const claudeGroups = groupQuotaWindows(claude, (l) => l, shortLimitScope)
    expect(claudeGroups.map((g) => `${g.kind}:${g.name ?? ''}`)).toEqual([
      'all:',
      'scope:Fable',
      'overage:',
    ])
    expect(claudeGroups[0]!.items.map((l) => l.window)).toEqual(['seven_day', 'five_hour'])
    expect(showQuotaGroupHeadings(claudeGroups)).toBe(true)

    const singleNamed = [
      makeLimit({ window: 'seven_day_gemini', label: 'Weekly · Gemini Models' }),
      makeLimit({ window: 'five_hour_gemini', label: '5-hour · Gemini Models' }),
    ]
    const singleNamedGroups = groupQuotaWindows(singleNamed, (l) => l, shortLimitScope)
    expect(singleNamedGroups).toHaveLength(1)
    expect(singleNamedGroups[0]!.name).toBe('Gemini')
    expect(showQuotaGroupHeadings(singleNamedGroups)).toBe(true)
  })
})

describe('sortQuotaCards and summarizeQuotaCards', () => {
  const cReachedUncovered = makeCard('ag1', 'alpha@example.com', [
    makeLimit({
      window: 'seven_day_gemini',
      label: 'Weekly · Gemini',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + 27 * HOUR,
    }),
    makeLimit({
      window: 'seven_day_claude',
      label: 'Weekly · Claude and GPT',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + 91 * HOUR,
    }),
  ])
  const cReachedCovered = makeCard(
    'codex',
    'Codex',
    [
      makeLimit({
        window: 'seven_day',
        label: 'Weekly',
        usedPercent: 100,
        state: 'reached',
        extraUsage: true,
        resetsAt: NOW + 52 * HOUR,
      }),
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 62,
        resetsAt: NOW + 72 * MINUTE,
      }),
    ],
    { coveredByCredits: true },
  )
  const cOutSoon = makeCard('ag2', 'Antigravity', [
    makeLimit({
      window: 'seven_day_gemini',
      label: 'Weekly · Gemini',
      usedPercent: 99,
      resetsAt: NOW + 94 * HOUR,
    }),
    makeLimit({
      window: 'five_hour_gemini',
      label: '5-hour · Gemini',
      usedPercent: 38,
      resetsAt: NOW + 27 * MINUTE,
    }),
  ])
  const cOutLater = makeCard('cc', 'Claude Code', [
    makeLimit({
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 20,
      resetsAt: NOW + 141 * HOUR,
    }),
    makeLimit({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 50,
      resetsAt: NOW + 61 * MINUTE,
    }),
  ])
  const cFine = makeCard('ag3', 'Google Antigravity', [
    makeLimit({
      window: 'seven_day_gemini',
      label: 'Weekly · Gemini',
      usedPercent: 37,
      resetsAt: NOW + 31 * HOUR,
    }),
  ])
  const input = [cFine, cOutLater, cOutSoon, cReachedCovered, cReachedUncovered]

  it('orders by risk: uncovered used-up, covered used-up, soonest pace-out, highest used', () => {
    expect(sortQuotaCards(input, 'risk', NOW).map((c) => c.key)).toEqual([
      'ag1',
      'codex',
      'ag2',
      'cc',
      'ag3',
    ])
  })

  it('orders by soonest reset, account name, and custom order', () => {
    expect(sortQuotaCards(input, 'reset', NOW).map((c) => c.key)).toEqual([
      'ag2',
      'cc',
      'codex',
      'ag1',
      'ag3',
    ])
    expect(sortQuotaCards(input, 'name', NOW).map((c) => c.key)).toEqual([
      'ag1',
      'ag2',
      'cc',
      'codex',
      'ag3',
    ])
    expect(sortQuotaCards(input, 'custom', NOW, ['ag3', 'cc']).map((c) => c.key)).toEqual([
      'ag3',
      'cc',
      'ag1',
      'codex',
      'ag2',
    ])
  })

  it('summarizes reached, pace-out, all-ok, loading, and empty states for the quota tile', () => {
    expect(summarizeQuotaCards([], NOW)).toEqual({ kind: 'none' })
    expect(summarizeQuotaCards([makeCard('r1', 'Work', [], { state: 'reading' })], NOW)).toEqual({
      kind: 'loading',
      count: 1,
    })

    const withReached = summarizeQuotaCards(input, NOW)
    expect(withReached).toEqual({
      kind: 'reached',
      reachedCount: 3,
      outCount: 2,
      nextResetAt: NOW + 27 * MINUTE,
    })

    const onlyOut = summarizeQuotaCards([cOutSoon, cOutLater, cFine], NOW)
    expect(onlyOut).toEqual({
      kind: 'paceOut',
      outCount: 2,
      nextResetAt: NOW + 27 * MINUTE,
    })

    const allOk = summarizeQuotaCards([cFine], NOW)
    expect(allOk).toEqual({
      kind: 'ok',
      tightestPercent: 37,
      nextResetAt: NOW + 31 * HOUR,
      accountCount: 1,
    })
  })

  it('reorders visible keys while preserving keys from other hosts', () => {
    expect(reorderCardKeys(['a', 'b', 'c'], ['x', 'a', 'y', 'b', 'c'], 2, 0)).toEqual([
      'x',
      'c',
      'y',
      'a',
      'b',
    ])
  })
})

describe('resource pack quota analysis and planCardResetPlan (#5793)', () => {
  it('keeps monthly outer ring red with muted resourcePack coverage status and never marks untimed resource_pack idle', () => {
    const monthlyCovered = analyze(
      makeLimit({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 100,
        state: 'reached',
        resetsAt: NOW + 2 * DAY,
        extraUsage: true,
        amount: { used: 2000, total: 2000, unit: 'credits' },
      }),
      { coveredByResourcePack: true },
    )
    expect(monthlyCovered.covered).toBe(true)
    expect(monthlyCovered.tone).toBe('bad')
    expect(monthlyCovered.ringLevel).toBe('bad')
    expect(monthlyCovered.status).toEqual({
      kind: 'covered',
      coveredBy: 'resourcePack',
      tone: 'neutral',
    })

    const untimedZeroPack = analyze(
      makeLimit({
        window: 'resource_pack',
        label: 'Resource pack',
        usedPercent: 0,
        state: 'ok',
        resetsAt: null,
      }),
    )
    expect(untimedZeroPack.idle).toBe(false)
    expect(untimedZeroPack.tone).toBe('ok')
  })

  it('does not mark resource_pack-only cards or consumed untimed cards as not-started in planCardResetPlan', () => {
    const makeRing = (limit: PlanLimit): CardRing => ({
      limit,
      percent: Math.round(limit.usedPercent ?? 0),
      level: limitLevel(limit),
      reached: limit.state === 'reached' || Math.round(limit.usedPercent ?? 0) >= 100,
    })

    const packOnly = planCardResetPlan(
      [
        makeRing(
          makeLimit({
            window: 'resource_pack',
            label: 'Resource pack',
            usedPercent: 0,
            resetsAt: null,
            amount: { used: 0, total: 2400, unit: 'credits' },
          }),
        ),
      ],
      NOW,
    )
    expect(packOnly.footerReset).toEqual({ kind: 'none' })

    const activePackOnly = planCardResetPlan(
      [
        makeRing(
          makeLimit({
            window: 'resource_pack',
            label: 'Resource pack',
            usedPercent: 62,
            resetsAt: null,
            amount: { used: 1497, total: 2400, unit: 'credits' },
          }),
        ),
      ],
      NOW,
    )
    expect(activePackOnly.footerReset).toEqual({ kind: 'none' })

    const monthlyNotStarted = planCardResetPlan(
      [
        makeRing(
          makeLimit({
            window: 'monthly',
            label: 'Monthly',
            usedPercent: 0,
            resetsAt: null,
          }),
        ),
      ],
      NOW,
    )
    expect(monthlyNotStarted.footerReset).toEqual({ kind: 'not-started' })

    const monthlyUsedWithoutReset = planCardResetPlan(
      [
        makeRing(
          makeLimit({
            window: 'monthly',
            label: 'Monthly',
            usedPercent: 100,
            state: 'reached',
            resetsAt: null,
            extraUsage: true,
          }),
        ),
        makeRing(
          makeLimit({
            window: 'resource_pack',
            label: 'Resource pack',
            usedPercent: 62,
            resetsAt: null,
          }),
        ),
      ],
      NOW,
    )
    expect(monthlyUsedWithoutReset.footerReset).toEqual({ kind: 'none' })
  })
})

describe('projectedAtResetDisplay (#8382)', () => {
  it('returns projected used percent in used mode and flips to remaining percent in left mode', () => {
    // 64% used across 71% elapsed -> ~90.14% projected used, ~9.86% (~10%) projected left.
    const projectedUsed = 64 / 0.71
    expect(projectedAtResetDisplay(projectedUsed, 'used')).toEqual({ mode: 'used', percent: 90 })
    expect(projectedAtResetDisplay(projectedUsed, 'left')).toEqual({ mode: 'left', percent: 10 })

    // Clamps edge values cleanly and avoids -0.
    expect(projectedAtResetDisplay(0, 'used')).toEqual({ mode: 'used', percent: 0 })
    expect(projectedAtResetDisplay(0, 'left')).toEqual({ mode: 'left', percent: 100 })
    expect(projectedAtResetDisplay(100, 'used')).toEqual({ mode: 'used', percent: 100 })
    expect(projectedAtResetDisplay(100, 'left')).toEqual({ mode: 'left', percent: 0 })
    expect(projectedAtResetDisplay(125, 'used')).toEqual({ mode: 'used', percent: 100 })
    expect(projectedAtResetDisplay(125, 'left')).toEqual({ mode: 'left', percent: 0 })
    expect(projectedAtResetDisplay(-5, 'used')).toEqual({ mode: 'used', percent: 0 })
    expect(projectedAtResetDisplay(-5, 'left')).toEqual({ mode: 'left', percent: 100 })
    expect(projectedAtResetDisplay(99.6, 'left')).toEqual({ mode: 'left', percent: 0 })
  })
})

describe('classifyQuotaReadError, extractQuotaErrorHost, and sanitizeQuotaErrorDetail (#8381)', () => {
  it('classifies transient EOF/network errors with hostname extraction (not misclassified as eligibility)', () => {
    const raw =
      'agents.refreshLimits failed: HostError: agy1 没能读出套餐限额：Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'
    const res = classifyQuotaReadError(raw, { harnessId: 'antigravity' })
    expect(res).toEqual({
      kind: 'network',
      host: 'daily-cloudcode-pa.googleapis.com',
      verifyUrl: null,
      learnMoreUrl: null,
      excerpt: null,
      detail: raw,
    })

    expect(
      classifyQuotaReadError(
        'Get "https://api.anthropic.com/api/oauth/usage": dial tcp 160.79.104.10:443: i/o timeout',
      ),
    ).toMatchObject({ kind: 'network', host: 'api.anthropic.com' })

    expect(
      classifyQuotaReadError(
        'proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused',
      ),
    ).toMatchObject({ kind: 'network', host: '127.0.0.1:7890' })

    expect(classifyQuotaReadError('getaddrinfo ENOTFOUND chatgpt.com')).toMatchObject({
      kind: 'network',
      host: 'chatgpt.com',
    })

    expect(classifyQuotaReadError('agy1 在 30 秒内没有给出套餐限额')).toMatchObject({
      kind: 'network',
      host: null,
    })
  })

  it('classifies account verification failures and validates HTTPS links safely', () => {
    const verifyUrl =
      'https://accounts.google.com/v3/signin/continue?plt=secret-ticket&continue=https://developers.google.com/ok'
    const learnMoreUrl = 'https://support.google.com/accounts?p=al_alert'

    const withAction = classifyQuotaReadError(
      'agy1 could not read its plan limits: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.',
      {
        harnessId: 'antigravity',
        action: { kind: 'verify-account', url: verifyUrl, learnMoreUrl },
      },
    )
    expect(withAction).toMatchObject({
      kind: 'verify-account',
      verifyUrl,
      learnMoreUrl,
    })

    // Rejects non-HTTPS and credentialed URLs from actions.
    const unsafeAction = classifyQuotaReadError('Verify your account to continue.', {
      harnessId: 'antigravity',
      action: {
        kind: 'verify-account',
        url: 'javascript:alert(1)',
        learnMoreUrl: 'http://support.google.com/accounts?p=al_alert',
      },
    })
    expect(unsafeAction).toMatchObject({
      kind: 'verify-account',
      verifyUrl: null,
      learnMoreUrl,
    })

    const notEligible = classifyQuotaReadError(
      'Error: Your current account is not eligible for this feature.',
    )
    expect(notEligible).toMatchObject({ kind: 'verify-account', verifyUrl: null })

    // Verification outranks network wording in the same error (#8465).
    for (const sample of [
      'VALIDATION_REQUIRED: request timed out',
      'Please verify your account (network error, HTTP 502)',
    ]) {
      expect(classifyQuotaReadError(sample)?.kind, sample).toBe('verify-account')
    }
  })

  it('classifies sign-in and auth expiry errors in English and Chinese', () => {
    for (const sample of [
      'HTTP 401 Unauthorized',
      'agy1 is signed out. Sign in again to read its plan limits.',
      'agy1 已登出。请重新登录后再读取套餐限额。',
      'agy1 的刷新令牌被 Google 拒绝（invalid_grant）。',
      'oauth2: token expired and refresh token is not set',
    ]) {
      expect(classifyQuotaReadError(sample)?.kind, sample).toBe('auth')
    }
  })

  it('produces concise sanitized excerpts for fallback errors and redacts tokens/secrets', () => {
    expect(classifyQuotaReadError('')).toBeNull()
    expect(classifyQuotaReadError('   ')).toBeNull()

    const region = classifyQuotaReadError(
      'agy1 没能读出套餐限额：Error: Eligibility check failed: Antigravity is not available in your region.',
    )
    expect(region).toMatchObject({
      kind: 'unknown',
      excerpt: 'Eligibility check failed: Antigravity is not available in your region.',
    })

    const leaky =
      'Authorization: Bearer secret_token_123456 https://alice:hunter2@proxy.example.com:8080/path?access_token=ya29.AbCdEfGhIjKlMn&plt=private123 key=sk-ant-1234567890abcdef jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c gh=ghp_1234567890abcdef1234'
    const sanitized = sanitizeQuotaErrorDetail(leaky, 600)
    expect(sanitized).not.toContain('secret_token_123456')
    expect(sanitized).not.toContain('alice:hunter2')
    expect(sanitized).not.toContain('ya29.AbCdEfGhIjKlMn')
    expect(sanitized).not.toContain('private123')
    expect(sanitized).not.toContain('sk-ant-1234567890abcdef')
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(sanitized).not.toContain('ghp_1234567890abcdef1234')
    expect(sanitized).toContain('proxy.example.com:8080')

    expect(extractQuotaErrorHost('https://user:pass@daily-cloudcode-pa.googleapis.com/v1')).toBe(
      'daily-cloudcode-pa.googleapis.com',
    )
    expect(extractQuotaErrorHost('server_oauth.go failed without url')).toBeNull()
  })
})
