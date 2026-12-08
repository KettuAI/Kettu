// Consolidated pure parser tests for vendor usage replies.

import { describe, expect, it, vi } from 'vitest'
import {
  antigravityLimitsRead,
  antigravitySignIn,
  antigravitySignInMethod,
  antigravityTier,
  antigravityTierMultiple,
  antigravityTierSignIn,
  parseAntigravityUsage,
  replyError,
} from './antigravity'
import { parseAuggieAccount } from './auggie'
import { parseCopilotQuota } from './copilot'
import { parseFactoryLimits, readFactoryLimits } from './droid'
import billing from './fixtures/grok-billing.json'
import signedIn from './fixtures/grok-auth-info-signed-in.json'
import signedOut from './fixtures/grok-auth-info-signed-out.json'
import {
  formatGrokAccount,
  grokSignInProvider,
  parseGrokAuthInfo,
  parseGrokBilling,
  parseGrokCliIdentity,
  parseGrokCliUsage,
  parseGrokIdentityText,
  parseGrokResetDate,
  parseGrokUsageJson,
  parseGrokUsageText,
} from './grok'
import { parseJunieUsage } from './junie'
import { parseKiloProfile } from './kilo'
import { parseMistralAccount } from './mistral-vibe'

describe('antigravity', () => {
  describe('Google Antigravity plan', () => {
    it('reads the plan named in an answer', () => {
      expect(
        antigravityTier({
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        }),
      ).toBe('Google AI Pro')
    })

    it('gives null when the answer names no plan', () => {
      expect(antigravityTier(undefined)).toBeNull()
      expect(antigravityTier({ antigravity: { tier: { name: '', id: '' } } })).toBeNull()
      expect(antigravityTier({ antigravity: { enabledTools: ['run_command'] } })).toBeNull()
    })

    it('extracts Ultra 5x and 20x tier multipliers from answer metadata', () => {
      expect(
        antigravityTierMultiple({
          antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } },
        }),
      ).toBe('20x')
      expect(
        antigravityTierMultiple({
          antigravity: { tier: { id: 'g1-ultra-lite-tier', name: 'Google AI Ultra' } },
        }),
      ).toBe('5x')
      expect(
        antigravityTierMultiple({
          antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } },
        }),
      ).toBeNull()
    })

    it('tells a personal Google plan from a business one by its id', () => {
      const plan = (id: unknown) => ({ antigravity: { tier: { name: 'A plan', id } } })
      // The ids agy 1.5.9 and the registry's server name: Google One's AI plans and the free tier
      // are personal; Gemini Enterprise, Google Cloud and pay-as-you-go ones are not.
      expect(antigravityTierSignIn(plan('g1-pro-tier'))).toBe('oauth-personal')
      expect(antigravityTierSignIn(plan('g1-ultra-tier'))).toBe('oauth-personal')
      expect(antigravityTierSignIn(plan('free-tier'))).toBe('oauth-personal')
      expect(antigravityTierSignIn(plan('gcp-ge-standard-tier'))).toBe('oauth-business')
      expect(antigravityTierSignIn(plan('gcp-ge-ultra-tier'))).toBe('oauth-business')
      expect(antigravityTierSignIn(plan('gcp-enterprise-tier'))).toBe('oauth-business')
      expect(antigravityTierSignIn(plan('business-paygo-tier'))).toBe('oauth-business')
      expect(antigravityTierSignIn(plan('some-new-tier'))).toBeNull()
      expect(antigravityTierSignIn(plan(7))).toBeNull()
      expect(antigravityTierSignIn(undefined)).toBeNull()
    })

    it('takes the sign-in from agy’s plan, then Kettu’s key, then agy’s auth state', () => {
      // agy names a plan only while signed in with Google, whatever signed it in before.
      expect(
        antigravitySignIn({ answered: 'oauth-personal', file: 'gemini-api-key', key: true }),
      ).toBe('oauth-personal')
      expect(antigravitySignIn({ answered: 'oauth-business', file: null, key: false })).toBe(
        'oauth-business',
      )
      // No plan shown: Kettu's key is the sign-in Kettu gives agy, whatever the file kept.
      expect(antigravitySignIn({ answered: null, file: 'oauth-personal', key: true })).toBe(
        'gemini-api-key',
      )
      // The file holds the last `authenticate` of any ACP client; a sign-in in agy's app or
      // terminal writes none.
      expect(antigravitySignIn({ answered: null, file: 'oauth-personal', key: false })).toBe(
        'oauth-personal',
      )
      expect(antigravitySignIn({ answered: null, file: 'agent-platform', key: false })).toBe(
        'agent-platform',
      )
      expect(antigravitySignIn({ answered: null, file: null, key: false })).toBeNull()
    })

    it('reads only the sign-in method from agy’s auth state', () => {
      expect(antigravitySignInMethod('{"methodId":"oauth-personal"}')).toBe('oauth-personal')
      expect(antigravitySignInMethod('{"methodId":"gemini-api-key","token":"x"}')).toBe(
        'gemini-api-key',
      )
      expect(antigravitySignInMethod('{"methodId":"Not a method"}')).toBeNull()
      expect(antigravitySignInMethod('not json')).toBeNull()
      expect(antigravitySignInMethod('')).toBeNull()
    })

    it('classifies which sign-in methods support plan limit reads', () => {
      expect(antigravityLimitsRead('oauth-personal')).toBe('read')
      expect(antigravityLimitsRead('oauth-business')).toBe('read')
      expect(antigravityLimitsRead('gemini-api-key')).toBe('none')
      expect(antigravityLimitsRead('agent-platform')).toBe('none')
      expect(antigravityLimitsRead(null)).toBe('unknown')
    })

    it('parses agy /usage replies, normalizes epoch-0 reset_time to null, and handles proto3 omitted zero', () => {
      const now = Date.UTC(2026, 10, 30, 18, 0, 0)
      const parsed = parseAntigravityUsage(
        {
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                  buckets: [
                    {
                      window: 'weekly',
                      remaining_fraction: 0.75,
                      reset_time: '2026-12-07T15:20:27Z',
                    },
                    {
                      window: '5h',
                      // Proto3 omits remaining_fraction when 0; future reset_time signals exhausted quota.
                      reset_time: '2026-11-30T21:00:00Z',
                    },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  description: 'Models within this group: Claude Opus 5.5, GPT-OSS 120B',
                  buckets: [
                    {
                      window: 'weekly',
                      remaining_fraction: 1,
                      reset_time: '1970-01-01T00:00:00Z',
                    },
                  ],
                },
              ],
            },
          },
        },
        now,
      )

      expect(parsed).not.toBeNull()
      expect(parsed!.balances).toEqual([])
      expect(parsed!.limits).toEqual([
        {
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 25,
          resetsAt: Date.parse('2026-12-07T15:20:27Z'),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 100,
          resetsAt: Date.parse('2026-11-30T21:00:00Z'),
          state: 'reached',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
        },
        {
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 0,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
          models: ['Claude Opus 5.5', 'GPT-OSS 120B'],
        },
      ])
      expect(parseAntigravityUsage({ status: 'ERROR', error: 'boom' }, now)).toBeNull()
      expect(replyError({ status: 'ERROR', error: '  boom  ' })).toBe('boom')
      expect(replyError({ status: 'SUCCESS' })).toBeNull()
    })

    it('extracts group models from multiline descriptions or explicit models arrays and infers missing window ids', () => {
      const now = Date.UTC(2026, 10, 30, 18, 0, 0)
      const parsed = parseAntigravityUsage(
        {
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  description:
                    'Shared pool.\nModels within this group: Gemini 4 Neon, Gemini 4 Hydrogen.\nSee docs.',
                  buckets: [
                    {
                      id: 'gemini-weekly',
                      name: 'Weekly Limit Remaining',
                      remaining_fraction: 0.9,
                      reset_time: '1970-01-01T00:00:00Z',
                    },
                    {
                      window: '5-hour',
                      remaining_fraction: 0.85,
                      reset_time: '2026-11-30T21:00:00Z',
                    },
                  ],
                },
                {
                  name: 'Claude and GPT models',
                  models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
                  buckets: [
                    {
                      window: 'seven_day',
                      reset_time: '2026-12-07T02:33:00Z',
                    },
                  ],
                },
              ],
            },
          },
        },
        now,
      )

      expect(parsed).not.toBeNull()
      expect(parsed!.limits).toEqual([
        {
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 10,
          resetsAt: null,
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen'],
        },
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 15,
          resetsAt: Date.parse('2026-11-30T21:00:00Z'),
          state: 'ok',
          observedAt: now,
          models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen'],
        },
        {
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          resetsAt: Date.parse('2026-12-07T02:33:00Z'),
          state: 'reached',
          observedAt: now,
          models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
        },
      ])
    })
  })
})

describe('auggie', () => {
  describe('Auggie account reply', () => {
    it('maps recorded remaining cycle credits', () => {
      const result = parseAuggieAccount(
        {
          planName: 'Pro',
          usageUnit: 'credits',
          amountRemaining: 70,
          amountIncludedPerCycle: 100,
          billingCycleEndDate: '2026-12-01T00:00:00Z',
        },
        10,
      )
      expect(result?.tier).toBe('Pro')
      expect(result?.limits[0].amount?.used).toBe(30)
    })
  })
})

describe('copilot', () => {
  describe('Copilot quota reply', () => {
    it('maps recorded premium request counts', () => {
      const result = parseCopilotQuota(
        {
          quota_snapshots: {
            premium_interactions: { entitlement: 300, quota_remaining: 288, percent_remaining: 96 },
          },
        },
        10,
      )
      expect(result?.limits[0].amount).toEqual({ used: 12, total: 300, unit: 'requests' })
    })
  })
})

describe('droid', () => {
  const SECRET = 'fk-factory-secret-123'
  const NOW = Date.parse('2026-11-15T00:00:00Z')

  // The shape Droid's /status reads from `/api/billing/limits`.
  const LIMITS = {
    limits: {
      standard: {
        fiveHour: { usedPercent: 12.5, windowEnd: '2026-11-15T04:00:00Z' },
        weekly: { usedPercent: 40, windowEnd: 1_763_600_000_000 },
        monthly: { usedPercent: 100, windowEnd: '2026-12-01T00:00:00Z' },
      },
      core: { fiveHour: { usedPercent: 3, windowEnd: '2026-11-15T04:00:00Z' } },
    },
    extraUsageBalanceCents: 1250,
    extraUsageAllowed: true,
  }

  describe('Factory limits reply', () => {
    it('maps the standard windows and the extra usage balance', () => {
      const usage = parseFactoryLimits(LIMITS, NOW)!
      expect(usage.limits.map((l) => [l.window, l.usedPercent, l.state])).toEqual([
        ['five_hour', 12.5, 'ok'],
        ['seven_day', 40, 'ok'],
        ['monthly', 100, 'reached'],
      ])
      expect(usage.limits[1]!.resetsAt).toBe(1_763_600_000_000)
      expect(usage.balances).toEqual([{ label: 'Extra usage', amount: 12.5, currency: 'USD' }])
    })

    it('reads nothing from a reply without windows or a balance', () => {
      expect(parseFactoryLimits({ limits: {} }, NOW)).toBeNull()
    })
  })

  describe('reading with FACTORY_API_KEY', () => {
    it('sends the key only to Factory limits endpoint and returns none of it', async () => {
      const fetch = vi.fn(async () => new Response(JSON.stringify({ ...LIMITS, key: SECRET })))
      const usage = await readFactoryLimits({
        env: { FACTORY_API_KEY: SECRET },
        home: '/unused',
        platform: 'linux',
        now: NOW,
        fetch: fetch as unknown as typeof globalThis.fetch,
      })
      const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://api.factory.ai/api/billing/limits')
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`)
      expect(JSON.stringify(usage)).not.toContain(SECRET)
    })

    it('fails without sending anything when no key is set', async () => {
      const fetch = vi.fn()
      await expect(
        readFactoryLimits({
          env: { FACTORY_API_KEY: '  ' },
          home: '/unused',
          platform: 'linux',
          now: NOW,
          fetch: fetch as unknown as typeof globalThis.fetch,
        }),
      ).rejects.toThrow('FACTORY_API_KEY')
      expect(fetch).not.toHaveBeenCalled()
    })
  })
})

describe('grok', () => {
  const NOW = Date.parse('2026-11-17T15:00:00Z')

  describe('Grok sign-in reply', () => {
    it('reads a recorded signed-out reply as signed out', () => {
      expect(parseGrokAuthInfo(signedOut)).toEqual({ state: 'unauthenticated', account: null })
    })

    it('reads a recorded signed-in reply with its email and no plan yet', () => {
      expect(parseGrokAuthInfo(signedIn)).toEqual({
        state: 'authenticated',
        account: { kind: 'account', label: '', email: 'user@example.com' },
      })
    })

    it('names an API key sign-in', () => {
      expect(parseGrokAuthInfo({ ...signedIn, methodId: 'xai.api_key' })?.account).toEqual({
        kind: 'api_key',
        label: 'xAI API key',
        email: 'user@example.com',
      })
    })

    it('refuses a reply it cannot read instead of calling it signed out', () => {
      expect(parseGrokAuthInfo({})).toBeNull()
      expect(parseGrokAuthInfo({ methodId: 7 })).toBeNull()
      expect(parseGrokAuthInfo(null)).toBeNull()
    })
  })

  describe('Grok billing reply', () => {
    it('maps a recorded weekly period with nothing used yet', () => {
      const result = parseGrokBilling(billing, NOW)
      expect(result?.tier).toBe('X Premium')
      expect(result?.limits).toEqual([
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 0,
          resetsAt: Date.parse('2026-11-24T12:26:43.231Z'),
          state: 'ok',
          observedAt: NOW,
        },
      ])
      // A zero prepaid balance is not shown.
      expect(result?.balances).toEqual([])
    })

    it('reads the used percent, on-demand spend and prepaid balance in cents', () => {
      const result = parseGrokBilling(
        {
          ...billing,
          config: {
            ...billing.config,
            creditUsagePercent: 42,
            onDemandUsed: { val: '250' },
            onDemandCap: { val: '1000' },
            prepaidBalance: { val: 1240 },
          },
        },
        NOW,
      )
      expect(result?.limits[0].usedPercent).toBe(42)
      expect(result?.limits[1]).toMatchObject({
        window: 'on_demand',
        usedPercent: 25,
        amount: { used: 2.5, total: 10, unit: 'USD' },
      })
      expect(result?.balances).toEqual([
        { label: 'Prepaid balance', amount: 12.4, currency: 'USD' },
      ])
    })

    it('names a monthly period', () => {
      const monthly = {
        ...billing,
        config: { ...billing.config, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY' } },
      }
      expect(parseGrokBilling(monthly, NOW)?.limits[0]).toMatchObject({
        window: 'monthly',
        resetsAt: Date.parse('2026-11-24T12:26:43.231Z'),
      })
    })

    it('refuses the shape it no longer reads', () => {
      expect(parseGrokBilling({ creditUsagePercent: 42, prepaidBalance: 12.4 }, NOW)).toBeNull()
      expect(
        parseGrokBilling({ config: { ...billing.config, creditUsagePercent: 'lots' } }, NOW),
      ).toBeNull()
    })
  })

  describe('Grok Cursor sign-in & CLI usage fallback (#4304)', () => {
    it('extracts subscription provider name and formats Cursor account labels', () => {
      const provider = grokSignInProvider([
        { id: 'cached_token', name: 'cached_token', type: 'agent' },
        { id: 'grok.com', name: 'Cursor', description: 'Sign in with Cursor', type: 'agent' },
      ])
      expect(provider).toBe('Cursor')

      // 无邮箱且有套餐名时拼接为 "Cursor Pro"，同时标明登录方式与套餐。
      expect(
        formatGrokAccount({ kind: 'account', label: '', email: null }, { provider, tier: 'Pro' }),
      ).toEqual({ kind: 'account', label: 'Cursor Pro', email: null })

      // 无邮箱且读不到套餐名时回退展示提供方名，避免账号栏空白。
      expect(formatGrokAccount({ kind: 'account', label: '', email: null }, { provider })).toEqual({
        kind: 'account',
        label: 'Cursor',
        email: null,
      })

      // 原生 Grok 带邮箱登录仍直接展示套餐名。
      expect(
        formatGrokAccount(
          { kind: 'account', label: '', email: 'user@example.com' },
          { provider: 'Grok', tier: 'X Premium' },
        ),
      ).toEqual({ kind: 'account', label: 'X Premium', email: 'user@example.com' })
    })

    it('parses natural reset dates with and without year rollover', () => {
      const dec29 = parseGrokResetDate('December 29, 23:39', NOW)
      expect(dec29).toBe(new Date(2026, 11, 29, 23, 39, 0).getTime())

      // 12 月底看到次年 1 月重置时间时自动跨年到 2027 年。
      const lateDec = new Date(2026, 11, 28, 12, 0, 0).getTime()
      expect(parseGrokResetDate('January 5, 08:00', lateDec)).toBe(
        new Date(2027, 0, 5, 8, 0, 0).getTime(),
      )
    })

    it('parses plain `grok usage` output from Grok 2.0 / Sign in with Cursor', () => {
      const output = ['Plan: Pro', 'Monthly limit: 0%', 'Next reset: December 29, 23:39'].join('\n')
      const result = parseGrokUsageText(output, NOW)
      expect(result).toEqual({
        kind: 'usage',
        usage: {
          tier: 'Pro',
          limits: [
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 0,
              resetsAt: new Date(2026, 11, 29, 23, 39, 0).getTime(),
              state: 'ok',
              observedAt: NOW,
            },
          ],
          balances: [],
        },
      })
    })

    it('parses `left` percentages, pay-as-you-go spend, credits, and team-managed notice', () => {
      const output = [
        'Plan: SuperGrok',
        'Weekly limit left: 75%',
        'Pay-as-you-go: $12.50 used of $50.00 limit',
        'Credits left: $8.00',
      ].join('\n')
      const result = parseGrokUsageText(output, NOW)
      expect(result?.kind).toBe('usage')
      if (result?.kind === 'usage') {
        expect(result.usage.tier).toBe('SuperGrok')
        expect(result.usage.limits[0]).toMatchObject({ window: 'seven_day', usedPercent: 25 })
        expect(result.usage.limits[1]).toMatchObject({
          window: 'on_demand',
          usedPercent: 25,
          amount: { used: 12.5, total: 50, unit: 'USD' },
        })
        expect(result.usage.balances).toEqual([
          { label: 'Prepaid balance', amount: 8, currency: 'USD' },
        ])
      }
      expect(parseGrokUsageText('Usage limits are managed by your team.\n', NOW)).toEqual({
        kind: 'team_managed',
      })
    })

    it('parses structured JSON from `grok usage --json`', () => {
      const flat = parseGrokUsageJson(
        {
          plan: 'Pro',
          monthly_limit: { used_percent: 14, next_reset: '2026-12-29T23:39:00Z' },
        },
        NOW,
      )
      expect(flat).toEqual({
        kind: 'usage',
        usage: {
          tier: 'Pro',
          limits: [
            {
              window: 'monthly',
              label: 'Monthly',
              usedPercent: 14,
              resetsAt: Date.parse('2026-12-29T23:39:00Z'),
              state: 'ok',
              observedAt: NOW,
            },
          ],
          balances: [],
        },
      })

      expect(
        parseGrokCliUsage({ code: 1, stdout: '', stderr: 'Error: not signed in' }, NOW),
      ).toEqual({ kind: 'unauthenticated' })
      expect(
        parseGrokCliUsage(
          {
            code: 1,
            stdout: '',
            stderr: "Error: `grok usage` can't show your plan's usage here yet.",
          },
          NOW,
        ),
      ).toEqual({ kind: 'unavailable' })
    })

    it('parses email and subscription tier from `grok whoami` and `grok about` (#4561)', () => {
      expect(
        parseGrokIdentityText(['Email: ethan@example.com', 'Subscription Tier: Pro'].join('\n')),
      ).toEqual({ email: 'ethan@example.com', tier: 'Pro' })

      expect(
        parseGrokIdentityText(
          [
            'Grok CLI 2.0.13 (public 1.0.104) [unified]',
            'Account             ethan@example.com',
            'Subscription Tier   Pro',
          ].join('\n'),
        ),
      ).toEqual({ email: 'ethan@example.com', tier: 'Pro' })

      expect(parseGrokIdentityText('Signed in as ethan@example.com (Pro)\n')).toEqual({
        email: 'ethan@example.com',
        tier: 'Pro',
      })

      expect(
        parseGrokIdentityText(JSON.stringify({ email: 'ethan@example.com', plan: 'SuperGrok' })),
      ).toEqual({ email: 'ethan@example.com', tier: 'SuperGrok' })

      expect(parseGrokIdentityText('Not signed in\n')).toBeNull()
      expect(
        parseGrokCliIdentity({ code: 1, stdout: 'Email: ethan@example.com', stderr: 'error' }),
      ).toBeNull()
    })
  })
})

describe('junie', () => {
  const report = (...tail: string[]): string =>
    [
      'Session usage  \n',
      'Here is a breakdown of the usage for the current session:  \n',
      '\n',
      '**Total usage**  \n',
      'Total cost:        0.00 credits  \n',
      'Total tokens used: 0  \n',
      '\n',
      ...tail.map((line) => `${line}  \n`),
    ]
      .join('')
      .trimEnd()

  describe('Junie usage report', () => {
    it('reads the balance of a JetBrains account in credits', () => {
      const result = parseJunieUsage(
        report('License: JetBrains AI Pro', 'Balance left: 12.5 credits'),
        10,
      )
      expect(result).toEqual({
        limits: [],
        balances: [{ label: 'Balance', amount: 12.5, currency: 'credits' }],
      })
    })

    it('reads a balance of one credit and one in dollars', () => {
      expect(parseJunieUsage(report('Balance left: 1 credit'), 10)?.balances).toEqual([
        { label: 'Balance', amount: 1, currency: 'credits' },
      ])
      expect(
        parseJunieUsage(report('Balance left: $3.25', 'Top-up: https://jb.gg/junie_top_up'), 10)
          ?.balances,
      ).toEqual([{ label: 'Balance', amount: 3.25, currency: 'USD' }])
    })

    it('reads the quota of a connected IDE as an amount', () => {
      const result = parseJunieUsage(
        report('License: JetBrains AI Ultimate', 'Quota: 120 / 300 credits remaining'),
        10,
      )
      expect(result?.balances).toEqual([])
      expect(result?.limits).toEqual([
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 60,
          resetsAt: null,
          state: 'ok',
          observedAt: 10,
          amount: { used: 180, total: 300, unit: 'credits' },
        },
      ])
    })

    it('gives empty lists for a report without credits', () => {
      expect(parseJunieUsage(report('License: No active license found'), 10)).toEqual({
        limits: [],
        balances: [],
      })
    })

    it('gives null for text that is not the report', () => {
      expect(parseJunieUsage("Command 'usage' does not accept arguments.", 10)).toBeNull()
    })
  })
})

describe('kilo', () => {
  describe('Kilo profile reply', () => {
    it('maps recorded prepaid credits and pass', () => {
      const result = parseKiloProfile({
        balance: { balance: 2.5 },
        kiloPass: {
          currentPeriodBaseCreditsUsd: 100,
          currentPeriodUsageUsd: 50,
          currentPeriodBonusCreditsUsd: 10,
        },
      })
      expect(result?.balances[0]).toEqual({
        label: 'Prepaid balance',
        amount: 2.5,
        currency: 'USD',
      })
      expect(result?.limits[0].amount).toEqual({ used: 50, total: 110, unit: 'USD' })
    })
  })
})

describe('mistral-vibe', () => {
  describe('Mistral account reply', () => {
    it('maps the recorded snake_case monthly budget', () => {
      const result = parseMistralAccount(
        {
          account: {
            plan: { kind: 'CHAT', name: 'Pro' },
            budget: { usage_percentage: 23, reset_at: '2026-12-01T00:00:00Z' },
          },
        },
        10,
      )
      expect(result?.tier).toBe('Pro')
      expect(result?.limits[0]).toMatchObject({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 23,
        resetsAt: Date.parse('2026-12-01T00:00:00Z'),
        observedAt: 10,
      })
    })

    it('maps 3.2.x camelCase payload and prefers plan.title over plan.name (#4542)', () => {
      const result = parseMistralAccount(
        {
          status: 'ready',
          plan: { kind: 'chat', name: 'INDIVIDUAL', title: 'Pro' },
          planOffer: null,
          rateLimitAction: null,
          apiKey: { preview: '****K6VB', scope: 'vibe', accessScope: 'personal_and_shared' },
          budget: {
            usagePercentage: 1.65,
            resetAt: '2027-01-01T00:00:00Z',
            paygEnabled: false,
          },
        },
        20,
      )
      expect(result).toEqual({
        tier: 'Pro',
        limits: [
          {
            window: 'monthly',
            label: 'Monthly',
            usedPercent: 1.65,
            resetsAt: Date.parse('2027-01-01T00:00:00Z'),
            state: 'ok',
            observedAt: 20,
          },
        ],
        balances: [],
      })
    })

    it('handles zero usagePercentage, blank plan.title fallback, and invalid payloads', () => {
      const zero = parseMistralAccount(
        {
          plan: { kind: 'chat', name: 'Team', title: '  ' },
          budget: { usagePercentage: 0, resetAt: 'not-a-date' },
        },
        30,
      )
      expect(zero?.tier).toBe('Team')
      expect(zero?.limits[0]).toMatchObject({
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
      })
      expect(parseMistralAccount({ status: 'ready', budget: {} }, 30)).toBeNull()
      expect(parseMistralAccount(null, 30)).toBeNull()
    })
  })
})
