import { describe, expect, it } from 'vitest'
import type { LastTurn, PlanLimit } from './agent-host'
import {
  evaluateSwitchAgentAvailability,
  formatLimitResetTime,
  resolveLimitReachedNotice,
  type SessionLimitNoticeInput,
  type SwitchAgentAvailabilityInput,
  type SwitchAgentCandidate,
} from './limit-reached-notice'
import type { ConfigOption } from './thread'

const NOW = Date.UTC(2026, 11, 9, 10, 0, 0)
const HOUR = 60 * 60_000
const DAY = 24 * HOUR

function planLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 100,
    resetsAt: NOW + 2 * HOUR,
    state: 'reached',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

function modelConfig(value: string, choices: ConfigOption['choices'] = []): ConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices,
  }
}

function baseNoticeInput(
  overrides: Partial<SessionLimitNoticeInput> = {},
): SessionLimitNoticeInput {
  return {
    status: 'ready',
    origin: 'user',
    agentName: 'Claude Code',
    accountLabel: 'Claude Max',
    now: NOW,
    ...overrides,
  }
}

function baseSwitchInput(
  overrides: Partial<SwitchAgentAvailabilityInput> = {},
): SwitchAgentAvailabilityInput {
  return {
    status: 'ready',
    origin: 'user',
    currentAgentId: 'claude-code',
    agentsLoaded: true,
    candidates: [
      { id: 'claude-code', startable: true },
      { id: 'codex', startable: true },
    ],
    ...overrides,
  }
}

describe('resolveLimitReachedNotice', () => {
  it('returns the reached live window holding back the session', () => {
    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [planLimit({ window: 'five_hour', label: '5-hour', resetsAt: NOW + 3 * HOUR })],
      }),
    )

    expect(notice).toEqual({
      source: 'live',
      window: 'five_hour',
      label: '5-hour',
      account: 'Claude Max',
      resetsAt: NOW + 3 * HOUR,
      continuesAt: null,
    })
  })

  it('treats 100% usedPercent as reached even when state is warning', () => {
    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [planLimit({ state: 'warning', usedPercent: 99.6, resetsAt: NOW + HOUR })],
      }),
    )

    expect(notice?.source).toBe('live')
    expect(notice?.window).toBe('five_hour')
  })

  it('picks the reached window that resets last when multiple windows are reached', () => {
    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [
          planLimit({ window: 'five_hour', label: '5-hour', resetsAt: NOW + 2 * HOUR }),
          planLimit({ window: 'seven_day', label: 'Weekly', resetsAt: NOW + 4 * DAY }),
        ],
      }),
    )

    expect(notice?.window).toBe('seven_day')
    expect(notice?.resetsAt).toBe(NOW + 4 * DAY)
  })

  it('prefers an unknown reset time over a bounded one when both windows are reached', () => {
    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [
          planLimit({ window: 'five_hour', label: '5-hour', resetsAt: NOW + 2 * HOUR }),
          planLimit({ window: 'seven_day', label: 'Weekly', resetsAt: null }),
        ],
      }),
    )

    expect(notice?.window).toBe('seven_day')
    expect(notice?.resetsAt).toBeNull()
  })

  it('ignores windows covered by extra usage or already past their reset time', () => {
    const extraUsageNotice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [planLimit({ extraUsage: true })],
      }),
    )
    expect(extraUsageNotice).toBeNull()

    const expiredNotice = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [planLimit({ resetsAt: NOW })],
      }),
    )
    expect(expiredNotice).toBeNull()
  })

  it('respects model-scoped limits so an unrelated exhausted pool does not trigger the card', () => {
    const opusWeekly = planLimit({
      window: 'seven_day_opus',
      label: 'Weekly · Opus',
      resetsAt: NOW + 3 * DAY,
    })

    const sonnetNotice = resolveLimitReachedNotice(
      baseNoticeInput({
        config: [
          modelConfig('claude-sonnet-4-6', [
            { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          ]),
        ],
        limits: [opusWeekly],
      }),
    )
    expect(sonnetNotice).toBeNull()

    const opusNotice = resolveLimitReachedNotice(
      baseNoticeInput({
        summaryModel: 'claude-opus-4-6',
        limits: [opusWeekly],
      }),
    )
    expect(opusNotice?.window).toBe('seven_day_opus')
  })

  it('falls back to lastTurn when the turn failed due to limit and live limits are missing', () => {
    const lastTurn: LastTurn = {
      reason: 'limit',
      endedAt: NOW - 10_000,
      error: 'Rate limit reached',
      limit: {
        window: 'five_hour',
        label: '5-hour',
        account: 'Claude Pro',
        resetsAt: NOW + HOUR,
      },
      continuesAt: NOW + HOUR + 60_000,
    }

    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        accountLabel: null,
        limits: [],
        lastTurn,
      }),
    )

    expect(notice).toEqual({
      source: 'last_turn',
      window: 'five_hour',
      label: '5-hour',
      account: 'Claude Pro',
      resetsAt: NOW + HOUR,
      continuesAt: NOW + HOUR + 60_000,
    })
  })

  it('suppresses lastTurn fallback when a newer live reading shows quota recovered or extra usage covers it', () => {
    const lastTurn: LastTurn = {
      reason: 'limit',
      endedAt: NOW - 60_000,
      limit: {
        window: 'five_hour',
        label: '5-hour',
        account: 'Claude Max',
        resetsAt: NOW + HOUR,
      },
    }

    const recovered = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [
          planLimit({
            state: 'ok',
            usedPercent: 12,
            resetsAt: NOW + 4 * HOUR,
            observedAt: NOW - 10_000,
          }),
        ],
        lastTurn,
      }),
    )
    expect(recovered).toBeNull()

    const coveredByExtraUsage = resolveLimitReachedNotice(
      baseNoticeInput({
        limits: [
          planLimit({
            extraUsage: true,
            observedAt: NOW - 90_000,
          }),
        ],
        lastTurn,
      }),
    )
    expect(coveredByExtraUsage).toBeNull()

    // Codex weekly exhaustion covered by credits suppresses stale weekly lastTurn, and revoking
    // extraUsage restores the blocking notice immediately.
    const weeklyLastTurn: LastTurn = {
      reason: 'limit',
      endedAt: NOW - 60_000,
      limit: {
        window: 'seven_day',
        label: 'Weekly',
        account: 'ChatGPT Pro 200',
        resetsAt: NOW + 4 * DAY,
      },
    }
    const weeklyCovered = planLimit({
      window: 'seven_day',
      label: 'Weekly',
      resetsAt: NOW + 4 * DAY,
      extraUsage: true,
      observedAt: NOW - 5_000,
    })
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          agentName: 'Codex',
          accountLabel: 'ChatGPT Pro 200',
          limits: [weeklyCovered],
          lastTurn: weeklyLastTurn,
        }),
      ),
    ).toBeNull()

    const weeklyRevoked = planLimit({
      window: 'seven_day',
      label: 'Weekly',
      resetsAt: NOW + 4 * DAY,
      observedAt: NOW,
    })
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          agentName: 'Codex',
          accountLabel: 'ChatGPT Pro 200',
          limits: [weeklyRevoked],
          lastTurn: weeklyLastTurn,
        }),
      )?.window,
    ).toBe('seven_day')
  })

  it('suppresses limit card while Qoder resource_pack covers monthly, and picks monthly reset on dual exhaustion (#5793)', () => {
    const monthlyCovered = planLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      state: 'reached',
      extraUsage: true,
      resetsAt: NOW + 2 * DAY,
    })
    const activePack = planLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 62,
      state: 'ok',
      resetsAt: null,
    })
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          agentName: 'Qoder CN',
          accountLabel: 'Personal Professional',
          limits: [monthlyCovered, activePack],
        }),
      ),
    ).toBeNull()

    const monthlyExhausted = planLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      state: 'reached',
      resetsAt: NOW + 2 * DAY,
    })
    const packExhausted = planLimit({
      window: 'resource_pack',
      label: 'Resource pack',
      usedPercent: 100,
      state: 'reached',
      resetsAt: null,
    })
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          agentName: 'Qoder CN',
          accountLabel: 'Personal Professional',
          limits: [packExhausted, monthlyExhausted],
        }),
      ),
    ).toMatchObject({
      source: 'live',
      window: 'monthly',
      resetsAt: NOW + 2 * DAY,
    })

    const freshMonthly = planLimit({
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 20,
      state: 'ok',
      resetsAt: NOW + 20 * DAY,
    })
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          agentName: 'Qoder CN',
          accountLabel: 'Personal Professional',
          limits: [freshMonthly, packExhausted],
        }),
      ),
    ).toBeNull()
  })

  it('suppresses lastTurn fallback once reset passes or the session switches to an unblocked model', () => {
    const expiredLastTurn = resolveLimitReachedNotice(
      baseNoticeInput({
        lastTurn: {
          reason: 'limit',
          endedAt: NOW - 2 * HOUR,
          limit: {
            window: 'five_hour',
            label: '5-hour',
            account: 'Claude Max',
            resetsAt: NOW - 1000,
          },
        },
      }),
    )
    expect(expiredLastTurn).toBeNull()

    const switchedModel = resolveLimitReachedNotice(
      baseNoticeInput({
        config: [
          modelConfig('claude-sonnet-4-6', [
            { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
            { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          ]),
        ],
        lastTurn: {
          reason: 'limit',
          endedAt: NOW - 10_000,
          limit: {
            window: 'seven_day_opus',
            label: 'Weekly · Opus',
            account: 'Claude Max',
            resetsAt: NOW + 2 * DAY,
          },
        },
      }),
    )
    expect(switchedModel).toBeNull()
  })

  it('suppresses the notice while actively running, starting, pending switch, archived, away, locked, or non-user work', () => {
    const reached = [planLimit()]

    expect(
      resolveLimitReachedNotice(baseNoticeInput({ status: 'running', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ status: 'starting', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({ status: 'awaiting_permission', limits: reached }),
      ),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ status: 'auth_required', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ status: 'failed', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ hasPendingSwitch: true, limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ mustSwitch: true, limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ archived: true, limits: reached })),
    ).toBeNull()
    expect(resolveLimitReachedNotice(baseNoticeInput({ away: true, limits: reached }))).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ unreadableWorktree: true, limits: reached })),
    ).toBeNull()
    expect(resolveLimitReachedNotice(baseNoticeInput({ locked: true, limits: reached }))).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ origin: 'subagent', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(baseNoticeInput({ origin: 'bot_work', limits: reached })),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          provider: { providerId: 'custom', protocol: 'anthropic', model: 'claude-sonnet-4-6' },
          limits: reached,
        }),
      ),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          pendingProvider: {
            provider: { providerId: 'custom', protocol: 'anthropic', model: 'claude-sonnet-4-6' },
            sameProtocol: true,
          },
          limits: reached,
        }),
      ),
    ).toBeNull()
    expect(
      resolveLimitReachedNotice(
        baseNoticeInput({
          provider: { providerId: 'custom', protocol: 'anthropic', model: 'claude-sonnet-4-6' },
          pendingProvider: { provider: null, sameProtocol: true },
          limits: reached,
        }),
      )?.source,
    ).toBe('live')
  })

  it('shows when idle-waiting on background tasks and falls back to agentName without an account label', () => {
    const notice = resolveLimitReachedNotice(
      baseNoticeInput({
        status: 'running',
        waitingBackground: true,
        accountLabel: '   ',
        agentName: 'Codex',
        limits: [planLimit()],
      }),
    )

    expect(notice?.account).toBe('Codex')
    expect(notice?.source).toBe('live')
  })
})

describe('formatLimitResetTime', () => {
  it('returns null for missing, non-finite, or non-future reset timestamps', () => {
    expect(formatLimitResetTime(null, NOW, 'en-US')).toBeNull()
    expect(formatLimitResetTime(undefined, NOW, 'en-US')).toBeNull()
    expect(formatLimitResetTime(Number.NaN, NOW, 'en-US')).toBeNull()
    expect(formatLimitResetTime(Number.POSITIVE_INFINITY, NOW, 'en-US')).toBeNull()
    expect(formatLimitResetTime(NOW, NOW, 'en-US')).toBeNull()
    expect(formatLimitResetTime(NOW - 5_000, NOW, 'en-US')).toBeNull()
  })

  it('formats same-day, within-week, and distant reset timestamps cleanly across locales', () => {
    const base = new Date(2026, 11, 9, 10, 0, 0).getTime()
    const laterToday = new Date(2026, 11, 9, 15, 30, 0).getTime()
    const inThreeDays = new Date(2026, 11, 12, 18, 0, 0).getTime()
    const inTenDays = new Date(2026, 11, 19, 9, 15, 0).getTime()

    const todayEn = formatLimitResetTime(laterToday, base, 'en-US')
    const weekEn = formatLimitResetTime(inThreeDays, base, 'en-US')
    const farEn = formatLimitResetTime(inTenDays, base, 'en-US')
    const todayZh = formatLimitResetTime(laterToday, base, 'zh-CN')
    const weekZh = formatLimitResetTime(inThreeDays, base, 'zh-CN')
    const farZh = formatLimitResetTime(inTenDays, base, 'zh-CN')

    expect(todayEn).toBe(
      new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(laterToday),
    )
    expect(weekEn).toBe(
      new Intl.DateTimeFormat('en-US', {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(inThreeDays),
    )
    expect(farEn).toBe(
      new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(inTenDays),
    )
    expect(todayZh).toBe(
      new Intl.DateTimeFormat('zh-CN', { hour: 'numeric', minute: '2-digit' }).format(laterToday),
    )
    expect(weekZh).toBe(
      new Intl.DateTimeFormat('zh-CN', {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(inThreeDays),
    )
    expect(farZh).toBe(
      new Intl.DateTimeFormat('zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(inTenDays),
    )
  })
})

describe('evaluateSwitchAgentAvailability', () => {
  it('allows switching when another startable, enabled, visible agent is registered', () => {
    const candidates: SwitchAgentCandidate[] = [
      { id: 'claude-code', startable: true },
      { id: 'codex', startable: true },
      { id: 'opencode', startable: true },
      { id: 'pi', startable: false },
      { id: 'gemini', startable: true, disabled: true },
      { id: 'cline', startable: true, hidden: true },
      { id: 'devin', startable: true, registered: false },
    ]

    expect(evaluateSwitchAgentAvailability(baseSwitchInput({ candidates }))).toEqual({
      available: true,
      alternativeCount: 2,
    })
  })

  it('reports no_other_agent when only the current agent or unusable candidates exist', () => {
    expect(
      evaluateSwitchAgentAvailability(
        baseSwitchInput({
          candidates: [
            { id: 'claude-code', startable: true },
            { id: 'codex', startable: false },
            { id: 'pi', startable: true, disabled: true },
          ],
        }),
      ),
    ).toEqual({
      available: false,
      reason: 'no_other_agent',
      alternativeCount: 0,
    })
  })

  it('reports loading_agents while the host has not finished reading its agent list', () => {
    expect(
      evaluateSwitchAgentAvailability(
        baseSwitchInput({
          agentsLoaded: false,
          candidates: [{ id: 'claude-code', startable: true }],
        }),
      ),
    ).toEqual({
      available: false,
      reason: 'loading_agents',
      alternativeCount: 0,
    })
  })

  it('blocks switching while actively running or held outside, but allows it when waitingBackground', () => {
    expect(evaluateSwitchAgentAvailability(baseSwitchInput({ status: 'running' }))).toEqual({
      available: false,
      reason: 'running',
      alternativeCount: 0,
    })
    expect(evaluateSwitchAgentAvailability(baseSwitchInput({ status: 'starting' }))).toEqual({
      available: false,
      reason: 'running',
      alternativeCount: 0,
    })
    expect(
      evaluateSwitchAgentAvailability(
        baseSwitchInput({ status: 'running', waitingBackground: true }),
      ),
    ).toEqual({
      available: true,
      alternativeCount: 1,
    })
    expect(evaluateSwitchAgentAvailability(baseSwitchInput({ heldOutside: true }))).toEqual({
      available: false,
      reason: 'held_outside',
      alternativeCount: 0,
    })
  })

  it('blocks switching on non-interactive or unavailable sessions', () => {
    for (const overrides of [
      { origin: 'subagent' as const },
      { origin: 'bot_work' as const },
      { archived: true },
      { away: true },
      { unreadableWorktree: true },
      { locked: true },
    ]) {
      expect(evaluateSwitchAgentAvailability(baseSwitchInput(overrides))).toEqual({
        available: false,
        reason: 'unavailable_session',
        alternativeCount: 0,
      })
    }
  })
})
