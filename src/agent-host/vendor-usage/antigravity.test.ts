import { describe, expect, it } from 'vitest'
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
