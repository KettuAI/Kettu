import { describe, expect, it } from 'vitest'
import type { SessionUsage, TokenTotals } from './thread'
import {
  formatTurnUsageTrigger,
  hasReportedSessionCost,
  isPlaceholderSessionCost,
  mergeMemberUsageSource,
  resolveSessionUsageCost,
  rollupSessionCosts,
  stripPlaceholderSessionCost,
  type MemberUsageState,
  type TurnUsage,
} from './turn-usage'

function makeTokens(total: number, input = Math.floor(total * 0.75)): TokenTotals {
  return {
    total,
    input,
    output: total - input,
    thought: null,
    cacheRead: null,
    cacheWrite: null,
  }
}

function makeUsage(
  tokens: number | null,
  cost: SessionUsage['cost'],
  used = tokens ?? 0,
): SessionUsage {
  return {
    used,
    size: 200_000,
    cost,
    tokens: tokens === null ? null : makeTokens(tokens),
  }
}

describe('OpenCode zero-cost placeholder vs explicit agent-reported zero cost', () => {
  it('identifies OpenCode non-estimated $0 as placeholder while preserving other harnesses and positive/estimated costs', () => {
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'USD' }, 'opencode')).toBe(true)
    expect(
      isPlaceholderSessionCost({ amount: 0, currency: 'USD', source: 'reported' }, 'opencode'),
    ).toBe(true)
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'USD' }, 'opencode~work')).toBe(true)

    // Positive OpenCode cost and price-list estimated $0 are real, never placeholders.
    expect(isPlaceholderSessionCost({ amount: 0.05, currency: 'USD' }, 'opencode')).toBe(false)
    expect(
      isPlaceholderSessionCost({ amount: 0, currency: 'USD', source: 'estimated' }, 'opencode'),
    ).toBe(false)

    // Non-OpenCode harnesses explicitly reporting $0.00 / 0 credits are never placeholders.
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'USD' }, 'claude-code')).toBe(false)
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'USD' }, 'pi')).toBe(false)
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'credits' }, 'codebuddy')).toBe(false)
    expect(isPlaceholderSessionCost({ amount: 0, currency: 'USD' }, null)).toBe(false)

    expect(hasReportedSessionCost({ amount: 0, currency: 'USD' }, 'opencode')).toBe(false)
    expect(hasReportedSessionCost({ amount: 0.42, currency: 'USD' }, 'opencode')).toBe(true)
    expect(hasReportedSessionCost({ amount: 0, currency: 'USD' }, 'claude-code')).toBe(true)
    expect(
      hasReportedSessionCost({ amount: 0, currency: 'USD', source: 'estimated' }, 'claude-code'),
    ).toBe(false)
  })

  it('strips OpenCode placeholder zero in resolveSessionUsageCost so API estimates apply and unpriced stays null', () => {
    const estimated = { amount: 42.5, currency: 'USD', source: 'estimated' as const }
    const openCodeZero = makeUsage(300_000_000, { amount: 0, currency: 'USD' })

    // OpenCode legacy/live zero placeholder falls back to API estimated cost.
    expect(resolveSessionUsageCost(openCodeZero, estimated, { agentId: 'opencode' })).toEqual({
      ...openCodeZero,
      cost: estimated,
    })

    // Without pricing in the table, OpenCode placeholder zero becomes null (unavailable), not fake $0.00.
    expect(resolveSessionUsageCost(openCodeZero, null, { agentId: 'opencode' })).toEqual({
      ...openCodeZero,
      cost: null,
    })

    // OpenCode positive reported cost still takes precedence over estimates.
    const openCodePositive = makeUsage(120_000, { amount: 0.35, currency: 'USD' })
    expect(
      resolveSessionUsageCost(openCodePositive, estimated, { agentId: 'opencode' })?.cost,
    ).toEqual({ amount: 0.35, currency: 'USD', source: 'reported' })

    // OpenCode free model priced at $0 in the built-in table keeps source: 'estimated'.
    const estimatedZero = { amount: 0, currency: 'USD', source: 'estimated' as const }
    expect(
      resolveSessionUsageCost(openCodeZero, estimatedZero, { agentId: 'opencode' })?.cost,
    ).toEqual(estimatedZero)

    // Non-OpenCode explicit $0.00 reported cost is strictly preserved over estimates.
    const claudeZero = makeUsage(50_000, { amount: 0, currency: 'USD' })
    expect(
      resolveSessionUsageCost(claudeZero, estimated, { agentId: 'claude-code' })?.cost,
    ).toEqual({ amount: 0, currency: 'USD', source: 'reported' })

    // stripPlaceholderSessionCost returns the original object when nothing changes.
    expect(stripPlaceholderSessionCost(claudeZero, 'claude-code')).toBe(claudeZero)
    expect(stripPlaceholderSessionCost(openCodePositive, 'opencode')).toBe(openCodePositive)
    expect(stripPlaceholderSessionCost(null, 'opencode')).toBeNull()
  })
})

describe('mergeMemberUsageSource (session-family scope consistency & zero-cost semantics)', () => {
  it('never splices live tokens with fetched cost from a different scope (#6138)', () => {
    // Issue #6138 repro: live has 80 tokens without cost, fetched has 100 tokens with $1.00 estimate.
    const liveUsage = makeUsage(80, null)
    const fetchedUsage = makeUsage(100, { amount: 1, currency: 'USD', source: 'estimated' })

    const merged = mergeMemberUsageSource({
      agentId: 'codex',
      hasLive: true,
      liveUsage,
      hasFetched: true,
      fetched: { loadState: 'ready', usage: fetchedUsage },
      loading: false,
    })

    expect(merged).toEqual({ loadState: 'ready', usage: fetchedUsage })
    expect(merged.usage?.tokens?.total).toBe(100)
    expect(merged.usage?.cost).toEqual({ amount: 1, currency: 'USD', source: 'estimated' })
  })

  it('keeps tokens and cost from the same fetched snapshot even when live tokens are ahead of a stale fetch', () => {
    const liveUsage = makeUsage(120, null)
    const staleFetched = makeUsage(80, { amount: 0.8, currency: 'USD', source: 'estimated' })

    const whileRefreshing = mergeMemberUsageSource({
      agentId: 'codex',
      hasLive: true,
      liveUsage,
      hasFetched: true,
      fetched: { loadState: 'ready', usage: staleFetched },
      loading: true,
    })
    expect(whileRefreshing).toEqual({ loadState: 'ready', usage: staleFetched })

    const afterSettle = mergeMemberUsageSource({
      agentId: 'codex',
      hasLive: true,
      liveUsage,
      hasFetched: true,
      fetched: { loadState: 'ready', usage: staleFetched },
      loading: false,
    })
    expect(afterSettle).toEqual({ loadState: 'ready', usage: staleFetched })
  })

  it('does not attach live tokens to a fetched cost-only snapshot with null tokens', () => {
    const liveUsage = makeUsage(80, null)
    const fetchedCostOnly = makeUsage(null, { amount: 1, currency: 'USD', source: 'estimated' }, 0)

    const merged = mergeMemberUsageSource({
      agentId: 'antigravity',
      hasLive: true,
      liveUsage,
      hasFetched: true,
      fetched: { loadState: 'ready', usage: fetchedCostOnly },
      loading: false,
    })

    expect(merged).toEqual({ loadState: 'ready', usage: fetchedCostOnly })
    expect(merged.usage?.tokens).toBeNull()
  })

  it('falls back OpenCode live $0.00 placeholder to backend estimated cost or null when unpriced', () => {
    const livePlaceholder = makeUsage(300_000_000, { amount: 0, currency: 'USD' })
    const fetchedEstimated = makeUsage(300_000_000, {
      amount: 42.5,
      currency: 'USD',
      source: 'estimated',
    })

    // While backend estimate is in flight, stay loading instead of flashing fake $0.00 or "No cost".
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: true,
        liveUsage: livePlaceholder,
        hasFetched: false,
        loading: true,
      }),
    ).toEqual({ loadState: 'loading', usage: null })

    // Once backend returns estimated cost, adopt the consistent fetched snapshot.
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: true,
        liveUsage: livePlaceholder,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: fetchedEstimated },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: fetchedEstimated })

    // When backend has no pricing for the model, strip fake $0.00 so cost shows as unavailable.
    const fetchedUnpriced = makeUsage(300_000_000, null)
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: true,
        liveUsage: livePlaceholder,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: fetchedUnpriced },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: { ...livePlaceholder, cost: null } })

    // Unloaded OpenCode session talking to an older host that still returned reported $0.00.
    const legacyRemoteFetched: MemberUsageState = {
      loadState: 'ready',
      usage: makeUsage(180_000_000, { amount: 0, currency: 'USD', source: 'reported' }),
    }
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode~remote',
        hasLive: false,
        hasFetched: true,
        fetched: legacyRemoteFetched,
        loading: false,
      }),
    ).toEqual({
      loadState: 'ready',
      usage: { ...legacyRemoteFetched.usage!, cost: null },
    })

    // OpenCode positive reported cost and price-list estimated $0.00 are both preserved.
    const openCodePaid = makeUsage(50_000, { amount: 0.42, currency: 'USD' })
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: true,
        liveUsage: openCodePaid,
        hasFetched: false,
        loading: true,
      }),
    ).toEqual({ loadState: 'ready', usage: openCodePaid })

    const openCodeFreeEstimated = makeUsage(10_000, {
      amount: 0,
      currency: 'USD',
      source: 'estimated',
    })
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: true,
        liveUsage: makeUsage(10_000, null),
        hasFetched: true,
        fetched: { loadState: 'ready', usage: openCodeFreeEstimated },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: openCodeFreeEstimated })
  })

  it('preserves explicit agent-reported $0.00 for non-OpenCode harnesses immediately and after fetch', () => {
    const claudeZero = makeUsage(50_000, { amount: 0, currency: 'USD' })
    const fetchedReportedZero = makeUsage(50_000, {
      amount: 0,
      currency: 'USD',
      source: 'reported',
    })
    const fetchedEstimated = makeUsage(100_000, {
      amount: 1.5,
      currency: 'USD',
      source: 'estimated',
    })

    // Immediately ready even while family fetch is loading.
    expect(
      mergeMemberUsageSource({
        agentId: 'claude-code',
        hasLive: true,
        liveUsage: claudeZero,
        hasFetched: false,
        loading: true,
      }),
    ).toEqual({ loadState: 'ready', usage: claudeZero })

    // Adopts explicit source: 'reported' when fetched matches the exact same snapshot.
    expect(
      mergeMemberUsageSource({
        agentId: 'claude-code',
        hasLive: true,
        liveUsage: claudeZero,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: fetchedReportedZero },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: fetchedReportedZero })

    // Never lets an estimated fallback overwrite an explicit reported $0.00.
    expect(
      mergeMemberUsageSource({
        agentId: 'claude-code',
        hasLive: true,
        liveUsage: claudeZero,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: fetchedEstimated },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: claudeZero })
  })

  it('handles live vs fetched reported freshness without regressing mid-turn cost updates', () => {
    // Live ahead of stale fetch (mid-turn cost increment on same token count): keep live.
    const liveMidTurn = makeUsage(100, { amount: 0.6, currency: 'USD' })
    const staleFetched = makeUsage(100, { amount: 0.5, currency: 'USD', source: 'reported' })
    expect(
      mergeMemberUsageSource({
        agentId: 'claude-code',
        hasLive: true,
        liveUsage: liveMidTurn,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: staleFetched },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: liveMidTurn })

    // Fetched ahead of stale live replica (more tokens + reported cost): adopt fetched whole.
    const staleLive = makeUsage(80, { amount: 0.4, currency: 'USD' })
    const newerFetched = makeUsage(120, { amount: 0.75, currency: 'USD', source: 'reported' })
    expect(
      mergeMemberUsageSource({
        agentId: 'claude-code',
        hasLive: true,
        liveUsage: staleLive,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: newerFetched },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: newerFetched })
  })

  it('handles loading, error, and unavailable states accurately for live and unloaded members', () => {
    // Live with tokens only (Codex) while initial fetch is still loading -> stay loading.
    const codexLive = makeUsage(80, null)
    expect(
      mergeMemberUsageSource({
        agentId: 'codex',
        hasLive: true,
        liveUsage: codexLive,
        hasFetched: false,
        loading: true,
      }),
    ).toEqual({ loadState: 'loading', usage: null })

    // If fetch fails, fall back to live tokens instead of losing them.
    expect(
      mergeMemberUsageSource({
        agentId: 'codex',
        hasLive: true,
        liveUsage: codexLive,
        hasFetched: true,
        fetched: { loadState: 'error', usage: null },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: codexLive })

    // If live is null and fetch fails, surface the error state.
    expect(
      mergeMemberUsageSource({
        agentId: 'codex',
        hasLive: true,
        liveUsage: null,
        hasFetched: true,
        fetched: { loadState: 'error', usage: null },
        loading: false,
      }),
    ).toEqual({ loadState: 'error', usage: null })

    // Unloaded member respects loading, error, and settled unavailable states.
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: false,
        hasFetched: false,
        loading: true,
      }),
    ).toEqual({ loadState: 'loading', usage: null })
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: false,
        hasFetched: false,
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: null })
    expect(
      mergeMemberUsageSource({
        agentId: 'opencode',
        hasLive: false,
        hasFetched: true,
        fetched: { loadState: 'error', usage: null },
        loading: false,
      }),
    ).toEqual({ loadState: 'error', usage: null })

    // Both live and fetched lack cost -> keep whichever snapshot has the higher token total.
    const moreTokensFetched = makeUsage(120, null)
    expect(
      mergeMemberUsageSource({
        agentId: 'codex',
        hasLive: true,
        liveUsage: codexLive,
        hasFetched: true,
        fetched: { loadState: 'ready', usage: moreTokensFetched },
        loading: false,
      }),
    ).toEqual({ loadState: 'ready', usage: moreTokensFetched })
  })

  it('produces accurate mixed reported + estimated family cost rollups across Codex parent and OpenCode/Claude children', () => {
    const codexParent = mergeMemberUsageSource({
      agentId: 'codex',
      hasLive: true,
      liveUsage: makeUsage(80_000, null),
      hasFetched: true,
      fetched: {
        loadState: 'ready',
        usage: makeUsage(100_000, { amount: 1.2, currency: 'USD', source: 'estimated' }),
      },
      loading: false,
    })
    const openCodeChild = mergeMemberUsageSource({
      agentId: 'opencode',
      hasLive: true,
      liveUsage: makeUsage(300_000_000, { amount: 0, currency: 'USD' }),
      hasFetched: true,
      fetched: {
        loadState: 'ready',
        usage: makeUsage(300_000_000, { amount: 42.5, currency: 'USD', source: 'estimated' }),
      },
      loading: false,
    })
    const claudeFreeChild = mergeMemberUsageSource({
      agentId: 'claude-code',
      hasLive: true,
      liveUsage: makeUsage(20_000, { amount: 0, currency: 'USD' }),
      hasFetched: true,
      fetched: {
        loadState: 'ready',
        usage: makeUsage(20_000, { amount: 0, currency: 'USD', source: 'reported' }),
      },
      loading: false,
    })

    const rollup = rollupSessionCosts([
      codexParent.usage?.cost,
      openCodeChild.usage?.cost,
      claudeFreeChild.usage?.cost,
    ])
    expect(rollup).toEqual({
      totals: [{ currency: 'USD', amount: 43.7, estimated: true }],
      knownCount: 3,
      reportedCount: 1,
      estimatedCount: 2,
      partialEstimatedCount: 0,
      missingCount: 0,
      partial: false,
    })
  })
})

describe('formatTurnUsageTrigger', () => {
  const pricedUsage: TurnUsage = {
    models: [
      {
        model: 'deepseek-chat',
        input: 8000,
        output: 2000,
        cacheRead: 2000,
        cacheWrite: 0,
        costUsd: 0.04238,
      },
    ],
    costUsd: 0.04238,
  }

  const unpricedUsage: TurnUsage = {
    models: [
      {
        model: 'local-llama',
        input: 8000,
        output: 4000,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: null,
      },
    ],
    costUsd: null,
  }

  const formatters = {
    formatTokens: (n: number) => `${(n / 1000).toFixed(0)}K tokens`,
    formatExactTokens: (n: number) => n.toLocaleString('en-US'),
    formatCost: (usd: number, estimated: boolean, exact?: boolean) =>
      `${estimated ? '~' : ''}$${usd.toFixed(exact ? 5 : 3)}`,
    noPriceLabel: 'No price',
    subscriptionNote: 'Estimate at API prices',
  }

  it('shows cost, tokens, or both for priced models according to display mode', () => {
    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'cost',
        subscription: false,
        ...formatters,
      }),
    ).toEqual({
      text: '$0.042',
      title: '$0.04238',
    })

    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'cost',
        subscription: true,
        ...formatters,
      }),
    ).toEqual({
      text: '~$0.042',
      title: '~$0.04238 · Estimate at API prices',
    })

    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'tokens',
        subscription: false,
        ...formatters,
      }),
    ).toEqual({
      text: '12K tokens',
      title: '12,000 · $0.04238',
    })

    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'tokens',
        subscription: true,
        ...formatters,
      }),
    ).toEqual({
      text: '12K tokens',
      title: '12,000 · ~$0.04238 · Estimate at API prices',
    })

    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'both',
        subscription: false,
        ...formatters,
      }),
    ).toEqual({
      text: '12K tokens · $0.042',
      title: '12,000 · $0.04238',
    })

    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'both',
        subscription: true,
        ...formatters,
      }),
    ).toEqual({
      text: '12K tokens · ~$0.042',
      title: '12,000 · ~$0.04238 · Estimate at API prices',
    })
  })

  it('shows tokens in every display mode when the model has no known price', () => {
    for (const display of ['cost', 'tokens', 'both'] as const) {
      expect(
        formatTurnUsageTrigger({
          usage: unpricedUsage,
          display,
          subscription: false,
          ...formatters,
        }),
      ).toEqual({
        text: '12K tokens',
        title: '12,000 · No price',
      })
    }
  })

  it('follows the caller token unit formatter and returns null for empty or zero-token turns', () => {
    expect(
      formatTurnUsageTrigger({
        usage: pricedUsage,
        display: 'tokens',
        subscription: false,
        ...formatters,
        formatTokens: () => '1.2万 token',
      }),
    ).toEqual({
      text: '1.2万 token',
      title: '12,000 · $0.04238',
    })

    expect(
      formatTurnUsageTrigger({
        usage: { models: [], costUsd: null },
        display: 'both',
        subscription: false,
        ...formatters,
      }),
    ).toBeNull()

    expect(
      formatTurnUsageTrigger({
        usage: {
          models: [{ model: 'm', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }],
          costUsd: 0,
        },
        display: 'cost',
        subscription: false,
        ...formatters,
      }),
    ).toBeNull()
  })
})
