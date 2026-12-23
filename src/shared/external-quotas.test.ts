import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import {
  EXTERNAL_QUOTA_LIMITS,
  canonicalQuotaBrand,
  matchComposerExternalLimit,
  parseExternalQuotaResponse,
  quotaAccountIdentityHash,
  reconcileExternalQuotas,
  selectComposerQuotaCandidate,
  selectDenoisedExternalCards,
  selectPlanRingExternalCardKey,
  type ExternalQuotaCard,
  type ExternalQuotaSourceRef,
} from './external-quotas'

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 40,
    resetsAt: 2_000_000_000_000,
    state: 'ok',
    observedAt: 1_770_000_000_000,
    ...overrides,
  }
}

function makeCard(overrides: Partial<ExternalQuotaCard> = {}): ExternalQuotaCard {
  const sourceKey = overrides.sourceKey ?? 'plugin:p1:gw'
  const id = overrides.id ?? 'card-1'
  return {
    key: `ext:${sourceKey}:${id}`,
    id,
    sourceKey,
    sourceKind: 'plugin',
    sourceTitle: 'Gateway Plugin',
    title: 'Claude Pro',
    brand: 'claude',
    tier: 'Pro',
    pooled: null,
    accountIdentityHash: null,
    limits: [makeLimit()],
    balances: [],
    state: 'ready',
    error: null,
    observedAt: 1_770_000_000_000,
    route: null,
    ...overrides,
  }
}

function makeSource(overrides: Partial<ExternalQuotaSourceRef> = {}): ExternalQuotaSourceRef {
  return {
    sourceKey: 'plugin:p1:gw',
    kind: 'plugin',
    id: 'gw',
    pluginId: 'p1',
    title: 'Gateway Plugin',
    state: 'ready',
    readAt: 1_770_000_000_000,
    error: null,
    minRefreshSeconds: 60,
    ...overrides,
  }
}

describe('canonicalQuotaBrand and quotaAccountIdentityHash', () => {
  it('maps vendor and harness aliases to identical canonical brands', () => {
    expect(canonicalQuotaBrand('anthropic')).toBe('claude')
    expect(canonicalQuotaBrand('claude-code')).toBe('claude')
    expect(canonicalQuotaBrand('OpenAI')).toBe('codex')
    expect(canonicalQuotaBrand('ChatGPT')).toBe('codex')
    expect(canonicalQuotaBrand('Google')).toBe('gemini')
  })

  it('produces identical SHA-256 hashes for matching brand aliases and case-insensitive emails', () => {
    const a = quotaAccountIdentityHash('claude-code', ' Alice@Example.COM ')
    const b = quotaAccountIdentityHash('anthropic', 'alice@example.com')
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).toBe(b)
  })

  it('isolates hashes across different brands for the same email', () => {
    const claude = quotaAccountIdentityHash('claude', 'alice@example.com')
    const codex = quotaAccountIdentityHash('codex', 'alice@example.com')
    expect(claude).not.toBeNull()
    expect(codex).not.toBeNull()
    expect(claude).not.toBe(codex)
  })

  it('returns null for missing or invalid email/brand', () => {
    expect(quotaAccountIdentityHash('', 'alice@example.com')).toBeNull()
    expect(quotaAccountIdentityHash('claude', '')).toBeNull()
    expect(quotaAccountIdentityHash('claude', 'not-an-email')).toBeNull()
  })
})

describe('parseExternalQuotaResponse', () => {
  it('rejects non-object payloads, wrong schema version, and missing cards array', () => {
    const opts = {
      sourceKey: 'plugin:p1:gw',
      sourceKind: 'plugin' as const,
      sourceTitle: 'Gateway',
      now: 1_770_000_000_000,
    }
    expect(parseExternalQuotaResponse(null, opts).ok).toBe(false)
    expect(parseExternalQuotaResponse({ version: 2, cards: [] }, opts).ok).toBe(false)
    expect(parseExternalQuotaResponse({ version: 1 }, opts).ok).toBe(false)
  })

  it('validates, clamps percentages, hashes raw accountEmail, strips pooled hashes, and redacts errors', () => {
    const res = parseExternalQuotaResponse(
      {
        version: 1,
        nextRefreshSeconds: 5, // clamped up to minRefreshSeconds
        cards: [
          {
            id: 'acct-1',
            title: '  Claude\nPro  ',
            brand: 'Anthropic',
            tier: 'Max',
            accountEmail: 'Alice@Example.com',
            observedAt: 1_770_000_100_000,
            limits: [
              {
                window: 'five_hour',
                label: '5-hour',
                usedPercent: 140,
                resetsAt: 2_000_000_000_000,
              },
              { window: 'seven_day', label: 'Weekly', usedPercent: -5, resetsAt: null },
            ],
            balances: [{ label: 'Credits', amount: 12.34567, currency: 'USD' }],
            route: { active: true },
          },
          {
            id: 'pool-1',
            title: 'Claude Pool',
            brand: 'claude',
            pooled: { count: 4 },
            // Even if a sender mistakenly sets a hash on a pooled card, host strips it.
            accountIdentityHash: 'a'.repeat(64),
            observedAt: 1_770_000_100_000,
            limits: [{ window: 'five_hour', label: '5-hour', usedPercent: 55, resetsAt: null }],
          },
          {
            id: 'err-1',
            title: 'Broken',
            state: 'error',
            error: 'Failed with token sk-secret-123',
            observedAt: 1_770_000_100_000,
            limits: [],
          },
          {
            // Invalid duplicate id -> dropped
            id: 'acct-1',
            title: 'Duplicate',
            observedAt: 1_770_000_100_000,
            limits: [{ window: 'five_hour', label: '5-hour', usedPercent: 10, resetsAt: null }],
          },
        ],
      },
      {
        sourceKey: 'provider:gw-1',
        sourceKind: 'provider',
        sourceTitle: 'Local Gateway',
        now: 1_770_000_000_000,
        defaultProviderId: 'gw-1',
        redactError: (s) => s.replace(/sk-[a-z0-9-]+/gi, '[redacted]'),
      },
    )

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.nextRefreshSeconds).toBe(EXTERNAL_QUOTA_LIMITS.minRefreshSeconds)
    expect(res.value.cards).toHaveLength(3)

    const [acct, pool, errCard] = res.value.cards
    expect(acct?.title).toBe('Claude Pro')
    expect(acct?.brand).toBe('claude')
    expect(acct?.accountIdentityHash).toBe(quotaAccountIdentityHash('claude', 'alice@example.com'))
    expect('accountEmail' in acct!).toBe(false)
    expect(acct?.limits[0]?.usedPercent).toBe(100)
    expect(acct?.limits[0]?.state).toBe('reached')
    expect(acct?.limits[1]?.usedPercent).toBe(0)
    expect(acct?.balances[0]?.amount).toBe(12.3457)
    expect(acct?.route).toEqual({ providerId: 'gw-1', active: true })

    expect(pool?.pooled).toEqual({ count: 4 })
    expect(pool?.accountIdentityHash).toBeNull()

    expect(errCard?.state).toBe('error')
    expect(errCard?.error).toBe('Failed with token [redacted]')
  })
})

describe('reconcileExternalQuotas', () => {
  const hash = quotaAccountIdentityHash('claude', 'alice@example.com')!

  it('leaves an external card alone when its email has several workspaces', () => {
    const native = (accountId: string) => ({
      key: accountId,
      harnessId: 'claude-code',
      name: 'Claude Code',
      email: 'alice@example.com',
      accountId,
      hostId: null,
      limits: [makeLimit({ usedPercent: 30, observedAt: 1_770_000_100_000 })],
      readAt: 1_770_000_100_000,
    })
    const input = {
      externalSources: [{ hostId: null, source: makeSource({ sourceKey: 'plugin:p1:gw' }) }],
      externalCards: [
        {
          hostId: null,
          card: makeCard({ sourceKey: 'plugin:p1:gw', accountIdentityHash: hash }),
        },
      ],
    }
    const two = reconcileExternalQuotas({ ...input, nativeCards: [native('a'), native('b')] })
    expect(two.nativeOverlays.size).toBe(0)
    expect(two.groups[0]?.cards).toHaveLength(1)
    const one = reconcileExternalQuotas({ ...input, nativeCards: [native('a'), native('a')] })
    expect(one.totalMergedCount).toBe(1)
  })

  it('merges N external sources into one native card, picking newest reading and hiding empty source groups', () => {
    const nativeLimit = makeLimit({ usedPercent: 30, observedAt: 1_770_000_100_000 })
    const pluginNewer = makeLimit({ usedPercent: 48, observedAt: 1_770_000_200_000 })
    const httpOlder = makeLimit({ usedPercent: 25, observedAt: 1_770_000_050_000 })

    const res = reconcileExternalQuotas({
      nativeCards: [
        {
          key: 'account:claude:alice@example.com',
          harnessId: 'claude-code',
          name: 'Claude Code',
          email: 'alice@example.com',
          hostId: null,
          limits: [nativeLimit],
          readAt: 1_770_000_100_000,
        },
      ],
      externalSources: [
        { hostId: null, source: makeSource({ sourceKey: 'plugin:p1:gw', title: 'Plugin A' }) },
        {
          hostId: null,
          source: makeSource({
            sourceKey: 'provider:gw',
            kind: 'provider',
            providerId: 'gw',
            title: 'Gateway HTTP',
          }),
        },
      ],
      externalCards: [
        {
          hostId: null,
          card: makeCard({
            sourceKey: 'plugin:p1:gw',
            sourceKind: 'plugin',
            sourceTitle: 'Plugin A',
            accountIdentityHash: hash,
            limits: [pluginNewer],
            observedAt: 1_770_000_200_000,
            route: { providerId: 'gw', active: true },
          }),
        },
        {
          hostId: null,
          card: makeCard({
            sourceKey: 'provider:gw',
            sourceKind: 'provider',
            sourceTitle: 'Gateway HTTP',
            accountIdentityHash: hash,
            limits: [httpOlder],
            observedAt: 1_770_000_050_000,
            route: { providerId: 'gw', active: false },
          }),
        },
      ],
    })

    const overlay = res.nativeOverlays.get('account:claude:alice@example.com')
    expect(overlay).toBeDefined()
    expect(overlay?.limits[0]?.usedPercent).toBe(48)
    expect(overlay?.readAt).toBe(1_770_000_200_000)
    expect(overlay?.mergedExternalCount).toBe(2)
    expect(overlay?.provenance).toHaveLength(3)
    expect(overlay?.provenance.find((p) => p.winner)?.title).toBe('Plugin A')
    expect(overlay?.inheritedRoutes).toHaveLength(2)

    expect(res.totalMergedCount).toBe(2)
    expect(res.hiddenMergedSources).toHaveLength(2)
    expect(res.groups.every((g) => g.hiddenBecauseAllMerged)).toBe(true)
  })

  it('breaks equal-timestamp ties using native > provider > plugin priority', () => {
    const ts = 1_770_000_100_000
    const res = reconcileExternalQuotas({
      nativeCards: [
        {
          key: 'native:claude',
          harnessId: 'claude',
          name: 'Claude',
          email: 'alice@example.com',
          hostId: null,
          limits: [makeLimit({ usedPercent: 40, observedAt: ts })],
          readAt: ts,
        },
      ],
      externalSources: [{ hostId: null, source: makeSource() }],
      externalCards: [
        {
          hostId: null,
          card: makeCard({
            accountIdentityHash: hash,
            limits: [makeLimit({ usedPercent: 90, observedAt: ts })],
            observedAt: ts,
          }),
        },
      ],
    })
    const overlay = res.nativeOverlays.get('native:claude')
    expect(overlay?.limits[0]?.usedPercent).toBe(40)
    expect(overlay?.provenance.find((p) => p.winner)?.kind).toBe('native')
  })

  it('deduplicates matching accounts across multiple external sources when no native card exists', () => {
    const res = reconcileExternalQuotas({
      nativeCards: [],
      externalSources: [
        { hostId: null, source: makeSource({ sourceKey: 'plugin:a:src', title: 'Plugin A' }) },
        {
          hostId: null,
          source: makeSource({ sourceKey: 'provider:b', kind: 'provider', title: 'Provider B' }),
        },
      ],
      externalCards: [
        {
          hostId: null,
          card: makeCard({
            sourceKey: 'plugin:a:src',
            sourceKind: 'plugin',
            sourceTitle: 'Plugin A',
            accountIdentityHash: hash,
            limits: [makeLimit({ usedPercent: 20, observedAt: 1_770_000_100_000 })],
            observedAt: 1_770_000_100_000,
          }),
        },
        {
          hostId: null,
          card: makeCard({
            sourceKey: 'provider:b',
            sourceKind: 'provider',
            sourceTitle: 'Provider B',
            accountIdentityHash: hash,
            limits: [makeLimit({ usedPercent: 55, observedAt: 1_770_000_200_000 })],
            observedAt: 1_770_000_200_000,
          }),
        },
      ],
    })

    expect(res.totalMergedCount).toBe(1)
    const groupA = res.groups.find((g) => g.source.sourceKey === 'plugin:a:src')
    const groupB = res.groups.find((g) => g.source.sourceKey === 'provider:b')
    expect(groupA?.cards).toHaveLength(0)
    expect(groupA?.hiddenBecauseAllMerged).toBe(true)
    expect(groupB?.cards).toHaveLength(1)
    expect(groupB?.cards[0]?.card.limits[0]?.usedPercent).toBe(55)
    expect(groupB?.cards[0]?.provenance).toHaveLength(2)
  })

  it('never merges pooled cards or anonymous cards into native accounts', () => {
    const res = reconcileExternalQuotas({
      nativeCards: [
        {
          key: 'native:claude',
          harnessId: 'claude',
          name: 'Claude',
          email: 'alice@example.com',
          hostId: null,
          limits: [makeLimit()],
          readAt: 1_770_000_000_000,
        },
      ],
      externalSources: [{ hostId: null, source: makeSource() }],
      externalCards: [
        {
          hostId: null,
          card: makeCard({ id: 'pool', pooled: { count: 3 }, accountIdentityHash: hash }),
        },
        {
          hostId: null,
          card: makeCard({ id: 'anon', pooled: null, accountIdentityHash: null }),
        },
      ],
    })
    expect(res.nativeOverlays.size).toBe(0)
    expect(res.groups[0]?.cards).toHaveLength(2)
    expect(res.groups[0]?.hiddenBecauseAllMerged).toBe(false)
  })
})

describe('selectDenoisedExternalCards', () => {
  it('selects only pooled or route.active cards per source when present, else keeps all', () => {
    const s1Active = makeCard({
      id: 'active',
      sourceKey: 'plugin:p1:gw',
      route: { providerId: 'gw', active: true },
    })
    const s1Standby = makeCard({
      id: 'standby',
      sourceKey: 'plugin:p1:gw',
      route: { providerId: 'gw', active: false },
    })
    const s2Pool = makeCard({
      id: 'pool',
      sourceKey: 'provider:p2',
      pooled: { count: 5 },
    })
    const s2Member = makeCard({
      id: 'member',
      sourceKey: 'provider:p2',
    })
    const s3OnlyA = makeCard({ id: 'a', sourceKey: 'plugin:p3:plain' })
    const s3OnlyB = makeCard({ id: 'b', sourceKey: 'plugin:p3:plain' })

    const selected = selectDenoisedExternalCards([
      s1Active,
      s1Standby,
      s2Pool,
      s2Member,
      s3OnlyA,
      s3OnlyB,
    ])
    expect(selected.map((c) => `${c.sourceKey}:${c.id}`)).toEqual([
      'plugin:p1:gw:active',
      'provider:p2:pool',
      'plugin:p3:plain:a',
      'plugin:p3:plain:b',
    ])
  })
})

describe('matchComposerExternalLimit', () => {
  const now = 1_770_000_000_000
  const reachedLimit = makeLimit({ usedPercent: 100, state: 'reached', resetsAt: now + 3_600_000 })

  it('prefers the unique active non-pooled card bound to providerId', () => {
    const match = matchComposerExternalLimit({
      providerId: 'gw',
      model: undefined,
      now,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [reachedLimit],
          routes: [{ providerId: 'gw', active: true }],
        },
        {
          key: 'c2',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [makeLimit({ usedPercent: 10 })],
          routes: [{ providerId: 'gw', active: false }],
        },
      ],
    })
    expect(match?.cardKey).toBe('c1')
    expect(match?.holding.reached).toBe(true)
  })

  it('returns null on ambiguity instead of guessing across multiple unmarked or active accounts', () => {
    const ambiguousUnmarked = matchComposerExternalLimit({
      providerId: 'gw',
      model: undefined,
      now,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [reachedLimit],
          routes: [{ providerId: 'gw' }],
        },
        {
          key: 'c2',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [makeLimit({ usedPercent: 10 })],
          routes: [{ providerId: 'gw' }],
        },
      ],
    })
    expect(ambiguousUnmarked).toBeNull()

    const ambiguousActive = matchComposerExternalLimit({
      providerId: 'gw',
      model: undefined,
      now,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [reachedLimit],
          routes: [{ providerId: 'gw', active: true }],
        },
        {
          key: 'c2',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [makeLimit({ usedPercent: 20 })],
          routes: [{ providerId: 'gw', active: true }],
        },
      ],
    })
    expect(ambiguousActive).toBeNull()
  })

  it('falls back to a unique pooled summary card when individual cards are ambiguous', () => {
    const match = matchComposerExternalLimit({
      providerId: 'gw',
      model: undefined,
      now,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [makeLimit({ usedPercent: 20 })],
          routes: [{ providerId: 'gw' }],
        },
        {
          key: 'c2',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [makeLimit({ usedPercent: 80 })],
          routes: [{ providerId: 'gw' }],
        },
        {
          key: 'pool',
          sourceTitle: 'Gateway',
          pooled: true,
          limits: [reachedLimit],
          routes: [{ providerId: 'gw' }],
        },
      ],
    })
    expect(match?.cardKey).toBe('pool')
  })

  it('ignores cards bound to a different providerId', () => {
    const match = matchComposerExternalLimit({
      providerId: 'gw-a',
      model: undefined,
      now,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Other',
          pooled: false,
          limits: [reachedLimit],
          routes: [{ providerId: 'gw-b', active: true }],
        },
      ],
    })
    expect(match).toBeNull()
  })
})

describe('selectComposerQuotaCandidate', () => {
  const healthyBudget = makeLimit({
    window: 'budget',
    label: 'Budget',
    usedPercent: 24.08,
    resetsAt: null,
    state: 'ok',
    amount: { used: 72.24, total: 300, unit: 'CNY' },
  })

  it('matches healthy non-holding external quota cards below 90% usage', () => {
    const candidates = [
      {
        key: 'ext:provider:capinfo:default',
        sourceTitle: 'capinfo',
        pooled: false,
        limits: [healthyBudget],
        routes: [{ providerId: 'capinfo', active: true }],
      },
    ]

    const selected = selectComposerQuotaCandidate({
      providerId: 'capinfo',
      model: undefined,
      candidates,
    })
    expect(selected).toEqual({
      cardKey: 'ext:provider:capinfo:default',
      sourceTitle: 'capinfo',
      applicable: [healthyBudget],
    })
    // Confirm holding-only matching stays null when quota is healthy.
    expect(
      matchComposerExternalLimit({
        providerId: 'capinfo',
        model: undefined,
        candidates,
        now: 1_770_000_000_000,
      }),
    ).toBeNull()
  })

  it('supports balance-only cards only when allowBalanceOnly is enabled', () => {
    const candidates = [
      {
        key: 'ext:provider:capinfo:wallet',
        sourceTitle: 'capinfo',
        pooled: false,
        limits: [],
        routes: [{ providerId: 'capinfo', active: true }],
        hasBalances: true,
      },
    ]

    expect(
      selectComposerQuotaCandidate({
        providerId: 'capinfo',
        model: undefined,
        candidates,
      }),
    ).toBeNull()
    expect(
      selectComposerQuotaCandidate({
        providerId: 'capinfo',
        model: undefined,
        candidates,
        allowBalanceOnly: true,
      }),
    ).toEqual({
      cardKey: 'ext:provider:capinfo:wallet',
      sourceTitle: 'capinfo',
      applicable: [],
    })
  })

  it('prefers an active pooled card over inactive pooled cards when individual cards are ambiguous', () => {
    const selected = selectComposerQuotaCandidate({
      providerId: 'gw',
      model: undefined,
      candidates: [
        {
          key: 'c1',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [healthyBudget],
          routes: [{ providerId: 'gw' }],
        },
        {
          key: 'c2',
          sourceTitle: 'Gateway',
          pooled: false,
          limits: [healthyBudget],
          routes: [{ providerId: 'gw' }],
        },
        {
          key: 'pool-standby',
          sourceTitle: 'Gateway',
          pooled: true,
          limits: [healthyBudget],
          routes: [{ providerId: 'gw', active: false }],
        },
        {
          key: 'pool-active',
          sourceTitle: 'Gateway',
          pooled: true,
          limits: [healthyBudget],
          routes: [{ providerId: 'gw', active: true }],
        },
      ],
    })
    expect(selected?.cardKey).toBe('pool-active')
  })
})

describe('selectPlanRingExternalCardKey', () => {
  const budgetLimit = makeLimit({
    window: 'budget',
    label: 'Budget',
    usedPercent: 24.08,
    resetsAt: null,
    state: 'ok',
    amount: { used: 72.24, total: 300, unit: 'CNY' },
  })

  it('matches an external ring card bound to the active provider on the target host', () => {
    const key = selectPlanRingExternalCardKey({
      hostId: null,
      providerId: 'capinfo',
      model: undefined,
      cards: [
        {
          key: 'remote-1\0ext:provider:capinfo:default',
          hostId: 'remote-1',
          hostIds: ['remote-1'],
          name: 'Capinfo Remote',
          externalSourceTitle: 'capinfo',
          externalRoutes: [{ providerId: 'capinfo', active: true }],
          limits: [budgetLimit],
          hasBalances: false,
          hasDisplay: true,
        },
        {
          key: '\0ext:provider:capinfo:default',
          hostId: null,
          hostIds: [null],
          name: 'Capinfo Local',
          externalSourceTitle: 'capinfo',
          externalRoutes: [{ providerId: 'capinfo', active: true }],
          limits: [budgetLimit],
          hasBalances: true,
          hasDisplay: true,
        },
      ],
    })
    expect(key).toBe('\0ext:provider:capinfo:default')
  })

  it('matches a merged native ring card carrying inherited external routes and balance-only cards', () => {
    const mergedKey = selectPlanRingExternalCardKey({
      hostId: null,
      providerId: 'my-gw',
      model: undefined,
      cards: [
        {
          key: 'account:claude:alice@example.com',
          hostId: null,
          hostIds: [null],
          name: 'Claude Code',
          externalRoutes: [{ providerId: 'my-gw', active: true }],
          limits: [makeLimit({ usedPercent: 35 })],
          hasBalances: false,
          hasDisplay: true,
        },
      ],
    })
    expect(mergedKey).toBe('account:claude:alice@example.com')

    const balanceOnlyKey = selectPlanRingExternalCardKey({
      hostId: null,
      providerId: 'wallet-gw',
      model: undefined,
      cards: [
        {
          key: '\0ext:provider:wallet-gw:wallet',
          hostId: null,
          hostIds: [null],
          name: 'Wallet',
          externalSourceTitle: 'Wallet',
          externalRoutes: [{ providerId: 'wallet-gw', active: true }],
          limits: [],
          hasBalances: true,
          hasDisplay: true,
        },
      ],
    })
    expect(balanceOnlyKey).toBe('\0ext:provider:wallet-gw:wallet')
  })

  it('returns null when matching cards are ambiguous, non-displayable, or bound elsewhere', () => {
    expect(
      selectPlanRingExternalCardKey({
        hostId: null,
        providerId: 'capinfo',
        model: undefined,
        cards: [
          {
            key: '\0ext:provider:capinfo:a',
            hostId: null,
            hostIds: [null],
            name: 'Account A',
            externalSourceTitle: 'capinfo',
            externalRoutes: [{ providerId: 'capinfo' }],
            limits: [budgetLimit],
            hasBalances: false,
            hasDisplay: true,
          },
          {
            key: '\0ext:provider:capinfo:b',
            hostId: null,
            hostIds: [null],
            name: 'Account B',
            externalSourceTitle: 'capinfo',
            externalRoutes: [{ providerId: 'capinfo' }],
            limits: [budgetLimit],
            hasBalances: false,
            hasDisplay: true,
          },
        ],
      }),
    ).toBeNull()

    expect(
      selectPlanRingExternalCardKey({
        hostId: null,
        providerId: 'capinfo',
        model: undefined,
        cards: [
          {
            key: '\0ext:provider:capinfo:hidden',
            hostId: null,
            hostIds: [null],
            name: 'Hidden',
            externalSourceTitle: 'capinfo',
            externalRoutes: [{ providerId: 'capinfo', active: true }],
            limits: [budgetLimit],
            hasBalances: false,
            hasDisplay: false,
          },
        ],
      }),
    ).toBeNull()
  })
})
