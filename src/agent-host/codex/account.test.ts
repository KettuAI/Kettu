// Codex Enterprise / Business 与个人账号的套餐、窗口限额、消费上限及信用点数映射单元测试。

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { holdingLimit, summarizeAgentPlanLimits, windowParts } from '@shared/plan-limits'
import { resolveLimitReachedNotice } from '@shared/limit-reached-notice'
import { parseCodexWhamUsage, readCodexResets } from '../vendor-usage/codex'
import {
  chatGptPlanLabel,
  configuredCodexAccount,
  isCodexLimitRejectionError,
  mapAccount,
  mapRateLimits,
  mapRateLimitsResponse,
  mapRateLimitsSnapshot,
  mergeCodexWhamSupplement,
  planName,
  pruneStaleCodexSpendLimits,
  rateLimitsPlanType,
} from './account'

const NOW = 1_765_000_000_000
const RESET_SEC = 1_798_761_600
const RESET_MS = RESET_SEC * 1000

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function jwtWithAccountId(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

describe('Codex planType and account mapping', () => {
  it('maps Enterprise / Business / CBP variants without breaking personal plans or API key', () => {
    expect(planName('enterprise')).toBe('Enterprise')
    expect(planName('business')).toBe('Enterprise')
    expect(planName('ent26')).toBe('Enterprise')
    expect(planName('enterprise_cbp_usage_based')).toBe('Enterprise')
    expect(planName('enterprise_cbp_automation')).toBe('Enterprise (Automation)')
    expect(planName('enterprise_cbp_flex')).toBe('Enterprise')
    expect(planName('hc')).toBe('Enterprise')
    expect(planName('team')).toBe('Business')
    expect(planName('self_serve_business_usage_based')).toBe('Business')
    expect(planName('self_serve_business_prolite')).toBe('Business Premium')

    expect(chatGptPlanLabel('enterprise_cbp_usage_based')).toBe('ChatGPT Enterprise')
    expect(chatGptPlanLabel('plus')).toBe('ChatGPT Plus')
    expect(chatGptPlanLabel('pro')).toBe('ChatGPT Pro 200')
    expect(chatGptPlanLabel('unknown')).toBe('ChatGPT')

    expect(
      mapAccount({
        account: { type: 'chatgpt', email: 'dev@corp.example', planType: 'ent26' },
        requiresOpenaiAuth: true,
      }),
    ).toEqual({
      kind: 'account',
      label: 'ChatGPT Enterprise',
      email: 'dev@corp.example',
    })
    expect(
      mapAccount({
        account: { type: 'apiKey' },
        requiresOpenaiAuth: true,
      }).kind,
    ).toBe('api_key')
    expect(mapAccount({ account: null, requiresOpenaiAuth: false }).kind).toBe('gateway')
    expect(mapAccount({ account: null, requiresOpenaiAuth: true }).kind).toBe('none')
  })

  it('detects gateway accounts from Codex config.toml when requires_openai_auth is false (#5791)', () => {
    expect(configuredCodexAccount({})).toBeNull()
    expect(configuredCodexAccount({ model: 'gpt-5.4' })).toBeNull()
    expect(
      configuredCodexAccount({
        model_providers: { openai: { base_url: 'https://proxy.example.com/v1' } },
      }),
    ).toBeNull()
    expect(
      configuredCodexAccount({
        model_providers: {
          openai: { base_url: 'https://proxy.example.com/v1', requires_openai_auth: false },
        },
      })?.kind,
    ).toBe('gateway')
    expect(
      configuredCodexAccount({
        model_provider: 'kettu_acct1',
        model_providers: {
          kettu_acct1: {
            base_url: 'https://proxy.example.com/v1',
            requires_openai_auth: false,
          },
        },
      })?.kind,
    ).toBe('gateway')
    expect(
      configuredCodexAccount({
        model_provider: 'custom_proxy',
        model_providers: {
          custom_proxy: {
            base_url: 'https://proxy.example.com/v1',
          },
        },
      })?.kind,
    ).toBe('gateway')
    expect(
      configuredCodexAccount({
        model_provider: 'custom_auth',
        model_providers: {
          custom_auth: {
            base_url: 'https://proxy.example.com/v1',
            requires_openai_auth: true,
          },
        },
      }),
    ).toBeNull()
    expect(
      configuredCodexAccount({
        profile: 'work',
        profiles: { work: { model_provider: 'kettu_work' } },
        model_providers: {
          kettu_work: {
            base_url: 'https://work.example.com/v1',
            requires_openai_auth: false,
          },
        },
      })?.kind,
    ).toBe('gateway')
    expect(configuredCodexAccount({ model_provider: 'ollama' })?.kind).toBe('gateway')
  })

  it('extracts representative enterprise planType from rateLimits responses', () => {
    expect(
      rateLimitsPlanType({
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'unknown',
          primary: null,
          secondary: null,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'enterprise_cbp_usage_based',
            primary: null,
            secondary: null,
          },
        },
      }),
    ).toBe('enterprise_cbp_usage_based')
  })
})

describe('Codex Enterprise rate limit windows', () => {
  it('preserves windows with null or non-positive windowDurationMins instead of dropping them', () => {
    const limits = mapRateLimits(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 17, windowDurationMins: null, resetsAt: RESET_SEC },
        secondary: null,
      },
      NOW,
    )
    expect(limits).toEqual([
      {
        window: 'usage',
        label: expect.any(String),
        usedPercent: 17,
        resetsAt: RESET_MS,
        state: 'ok',
        observedAt: NOW,
      },
    ])
    expect(windowParts(limits[0]!)).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: null,
    })

    // 两个窗口均缺少 windowDurationMins 时生成不冲突的 window id。
    const dual = mapRateLimits(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 25, windowDurationMins: null, resetsAt: RESET_SEC },
        secondary: { usedPercent: 100, windowDurationMins: 0, resetsAt: null },
      },
      NOW,
    )
    expect(
      dual.map((item) => ({
        window: item.window,
        usedPercent: item.usedPercent,
        state: item.state,
      })),
    ).toEqual([
      { window: 'usage', usedPercent: 25, state: 'ok' },
      { window: 'usage_secondary', usedPercent: 100, state: 'reached' },
    ])
    expect(windowParts(dual[1]!).kind).toBe('usage')
  })

  it('scopes untimed windows under non-default pools', () => {
    const limits = mapRateLimits(
      {
        limitId: 'codex_spark',
        limitName: 'GPT-5.3-Codex-Spark',
        planType: 'enterprise',
        primary: { usedPercent: 40, windowDurationMins: null, resetsAt: RESET_SEC },
        secondary: null,
      },
      NOW,
    )
    expect(limits).toHaveLength(1)
    expect(limits[0]!.window).toBe('gpt_5_3_codex_spark_usage')
    expect(limits[0]!.label).toContain('GPT-5.3-Codex-Spark')
    expect(windowParts(limits[0]!)).toEqual({
      provider: null,
      kind: 'usage',
      count: null,
      scope: 'GPT-5.3-Codex-Spark',
    })
  })

  it('maps monthly 30-day and 31-day windows and enterprise individualLimit snapshots', () => {
    const monthly = mapRateLimits(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 17, windowDurationMins: 30 * 24 * 60, resetsAt: RESET_SEC },
        secondary: null,
      },
      NOW,
    )
    expect(monthly[0]).toMatchObject({ window: 'monthly', usedPercent: 17, resetsAt: RESET_MS })

    // 对应 Issue #4841 截图：仅含 individualLimit（剩余 83%，已用 US$958.26，限额 US$5,682.00）。
    const spendOnly = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise_cbp_usage_based',
        primary: null,
        secondary: null,
        individualLimit: {
          unit: 'usd',
          used: '958.26',
          limit: '5682.00',
          remainingPercent: 83,
          resetsAt: RESET_SEC,
        },
        spendControlReached: false,
      },
      NOW,
    )
    expect(spendOnly.limits).toEqual([
      {
        window: 'monthly',
        label: expect.any(String),
        usedPercent: 17,
        resetsAt: RESET_MS,
        state: 'ok',
        observedAt: NOW,
        amount: { used: 958.26, total: 5682, unit: 'USD' },
      },
    ])

    // 旧版 app-server 省略 unit 时保持空 unit（避免把美元误标为积分），携带 $ 时自动识别 USD。
    const omittedUnit = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        individualLimit: {
          used: '958.26',
          limit: '5682.00',
          remainingPercent: 83,
          resetsAt: RESET_SEC,
        },
      },
      NOW,
    )
    expect(omittedUnit.limits[0]?.amount).toEqual({ used: 958.26, total: 5682, unit: '' })

    const prefixedUsd = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        individualLimit: {
          used: 'US$958.26',
          limit: 'US$5,682.00',
          remainingPercent: 83,
          resetsAt: RESET_SEC,
        },
        spendControlReached: true,
      },
      NOW,
    )
    expect(prefixedUsd.limits[0]).toMatchObject({
      window: 'monthly',
      state: 'reached',
      amount: { used: 958.26, total: 5682, unit: 'USD' },
    })
  })

  it('merges same-cycle monthly/untimed windows with individualLimit and keeps distinct monthly budgets separate', () => {
    const mergedSameCycle = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 17, windowDurationMins: null, resetsAt: RESET_SEC },
        secondary: null,
        individualLimit: {
          unit: 'usd',
          used: '958.26',
          limit: '5682.00',
          remainingPercent: 83,
          resetsAt: RESET_SEC,
        },
      },
      NOW,
    )
    expect(mergedSameCycle.limits).toHaveLength(1)
    expect(mergedSameCycle.limits[0]).toMatchObject({
      window: 'monthly',
      usedPercent: 17,
      amount: { used: 958.26, total: 5682, unit: 'USD' },
    })

    const distinctBudget = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: {
          usedPercent: 12,
          windowDurationMins: 30 * 24 * 60,
          resetsAt: RESET_SEC - 86_400,
        },
        secondary: null,
        individualLimit: {
          unit: 'credit',
          used: '120',
          limit: '1000',
          remainingPercent: 88,
          resetsAt: RESET_SEC,
        },
      },
      NOW,
    )
    expect(distinctBudget.limits.map((item) => item.window)).toEqual(['monthly', 'budget'])
    expect(distinctBudget.limits[1]?.amount).toEqual({ used: 120, total: 1000, unit: 'credits' })
    expect(windowParts(distinctBudget.limits[1]!).kind).toBe('budget')
  })
})

describe('Codex credits and unlimited snapshots', () => {
  it('maps positive credit balances to ProviderBalance and leaves personal accounts with no credits clean', () => {
    const withCredits = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise_cbp_usage_based',
        primary: null,
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '4723.74' },
      },
      NOW,
    )
    expect(withCredits.limits).toEqual([])
    expect(withCredits.balances).toEqual([
      { label: 'Balance', amount: 4723.74, currency: 'credits' },
    ])
    expect(withCredits.hasCreditsField).toBe(true)

    const usdCredits = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '$120.50' },
      },
      NOW,
    )
    expect(usdCredits.balances).toEqual([{ label: 'Balance', amount: 120.5, currency: 'USD' }])

    // 信用点耗尽且无窗口的企业账号保留 0 余额，避免误显示"还没有报告套餐用量"。
    const depleted = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise_cbp_usage_based',
        primary: null,
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0', overageLimitReached: true },
        rateLimitReachedType: 'workspace_member_credits_depleted',
      },
      NOW,
    )
    expect(depleted.balances).toEqual([{ label: 'Balance', amount: 0, currency: 'credits' }])

    // 普通个人 Plus 账号无 credits 时不受任何影响。
    const personal = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'plus',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: RESET_SEC },
        secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: RESET_SEC },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      },
      NOW,
    )
    expect(personal.limits.map((l) => l.window)).toEqual(['five_hour', 'seven_day'])
    expect(personal.balances).toEqual([])
  })

  it('maps unlimited credits without windows to an unlimited PlanLimit, and omits it when concrete windows exist', () => {
    const unlimitedOnly = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        credits: { hasCredits: true, unlimited: true, balance: null },
      },
      NOW,
    )
    expect(unlimitedOnly.limits).toEqual([
      {
        window: 'unlimited',
        label: expect.any(String),
        usedPercent: 0,
        resetsAt: null,
        state: 'ok',
        observedAt: NOW,
      },
    ])
    expect(unlimitedOnly.balances).toEqual([])
    expect(windowParts(unlimitedOnly.limits[0]!).kind).toBe('unlimited')

    const unlimitedWithSpend = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        individualLimit: {
          unit: 'usd',
          used: '100',
          limit: '1000',
          remainingPercent: 90,
          resetsAt: RESET_SEC,
        },
        credits: { hasCredits: true, unlimited: true, balance: null },
      },
      NOW,
    )
    expect(unlimitedWithSpend.limits.map((l) => l.window)).toEqual(['monthly'])
  })

  it('picks top-level credits and individualLimit when rateLimitsByLimitId buckets omit them', () => {
    const mapped = mapRateLimitsResponse(
      {
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'enterprise',
          primary: null,
          secondary: null,
          individualLimit: {
            unit: 'usd',
            used: '50',
            limit: '500',
            remainingPercent: 90,
            resetsAt: RESET_SEC,
          },
          credits: { hasCredits: true, unlimited: false, balance: '450' },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'enterprise',
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET_SEC },
            secondary: null,
          },
        },
      },
      NOW,
    )
    expect(mapped.limits.map((l) => l.window)).toEqual(['five_hour', 'monthly'])
    expect(mapped.balances).toEqual([{ label: 'Balance', amount: 450, currency: 'credits' }])
  })
})

describe('/backend-api/wham/usage parsing and merge supplement', () => {
  it('parses Enterprise spend_control, null window seconds, credits, and unlimited from wham/usage', () => {
    const enterpriseSpend = parseCodexWhamUsage(
      {
        plan_type: 'enterprise_cbp_usage_based',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: null,
        },
        credits: {
          has_credits: true,
          unlimited: false,
          balance: '4723.74',
        },
        spend_control: {
          reached: false,
          individual_limit: {
            source: 'workspace_spend_controls',
            unit: 'usd',
            limit: '5682.00',
            used: '958.26',
            remaining: '4723.74',
            remaining_percent: 83,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )
    expect(enterpriseSpend).not.toBeNull()
    expect(enterpriseSpend?.planType).toBe('enterprise_cbp_usage_based')
    expect(enterpriseSpend?.limits).toEqual([
      {
        window: 'monthly',
        label: expect.any(String),
        usedPercent: 17,
        resetsAt: RESET_MS,
        state: 'ok',
        observedAt: NOW,
        amount: { used: 958.26, total: 5682, unit: 'USD' },
      },
    ])
    expect(enterpriseSpend?.balances).toEqual([
      { label: 'Balance', amount: 4723.74, currency: 'credits' },
    ])

    // wham/usage 省略 spend_control.individual_limit.unit 时默认按 credits 计价（对齐官方 Codex CLI）。
    const creditSpend = parseCodexWhamUsage(
      {
        plan_type: 'business',
        spend_control: {
          reached: false,
          individual_limit: {
            limit: '250000',
            remaining: '240000',
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )
    expect(creditSpend?.limits[0]).toMatchObject({
      window: 'monthly',
      usedPercent: 4,
      amount: { used: 10_000, total: 250_000, unit: 'credits' },
    })

    // limit_window_seconds 为 null 时保留为 usage 窗口。
    const nullWindow = parseCodexWhamUsage(
      {
        plan_type: 'ent26',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 33,
            limit_window_seconds: null,
            reset_after_seconds: 3600,
          },
          secondary_window: null,
        },
      },
      NOW,
    )
    expect(nullWindow?.limits[0]).toMatchObject({
      window: 'usage',
      usedPercent: 33,
      resetsAt: NOW + 3_600_000,
    })

    const unlimited = parseCodexWhamUsage(
      {
        plan_type: 'enterprise',
        credits: { has_credits: true, unlimited: true, balance: null },
      },
      NOW,
    )
    expect(unlimited?.limits).toEqual([
      expect.objectContaining({ window: 'unlimited', usedPercent: 0, state: 'ok' }),
    ])
  })

  it('merges wham/usage supplement onto app-server results without dropping existing windows', () => {
    // 1. 升级 app-server 省略 unit 的 individualLimit 为 USD。
    const appServer = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: null,
        secondary: null,
        individualLimit: {
          used: '958.26',
          limit: '5682.00',
          remainingPercent: 83,
          resetsAt: RESET_SEC,
        },
      },
      NOW,
    )
    const wham = parseCodexWhamUsage(
      {
        plan_type: 'enterprise',
        spend_control: {
          reached: false,
          individual_limit: {
            unit: 'usd',
            used: '958.26',
            limit: '5682.00',
            remaining_percent: 83,
            reset_at: RESET_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '4723.74' },
      },
      NOW,
    )!
    const upgraded = mergeCodexWhamSupplement(appServer.limits, appServer.balances, wham)
    expect(upgraded.limits).toHaveLength(1)
    expect(upgraded.limits[0]?.amount).toEqual({ used: 958.26, total: 5682, unit: 'USD' })
    expect(upgraded.balances).toEqual([{ label: 'Balance', amount: 4723.74, currency: 'credits' }])

    // 2. app-server 已有 5h/7d，wham 仅返回 unlimited 时绝不覆盖或注入冗余 unlimited。
    const personalApp = mapRateLimits(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'plus',
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: RESET_SEC },
        secondary: { usedPercent: 5, windowDurationMins: 10_080, resetsAt: RESET_SEC },
      },
      NOW,
    )
    const unlimitedWham = parseCodexWhamUsage(
      { plan_type: 'enterprise', credits: { has_credits: true, unlimited: true, balance: null } },
      NOW,
    )!
    const kept = mergeCodexWhamSupplement(personalApp, [], unlimitedWham)
    expect(kept.limits.map((l) => l.window)).toEqual(['five_hour', 'seven_day'])

    // 3. app-server 返回空列表时直接采用 wham 的企业限额。
    const adopted = mergeCodexWhamSupplement([], [], wham)
    expect(adopted.limits).toEqual(wham.limits)
    expect(adopted.balances).toEqual(wham.balances)
  })

  it('reads Enterprise workspace account_id and succeeds when wham/usage omits rate_limit_reset_credits', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-ent-'))
    tempDirs.push(dir)
    await writeFile(
      path.join(dir, 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: 'ent-token',
          account_id: 'ws-enterprise-selected',
          id_token: jwtWithAccountId('personal-fallback-id'),
        },
      }),
    )

    const seenHeaders: Record<string, string>[] = []
    const read = await readCodexResets({
      env: {},
      home: dir,
      platform: 'darwin',
      now: NOW,
      folder: dir,
      version: '0.174.0',
      fetch: async (_url, init) => {
        seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
        return new Response(
          JSON.stringify({
            plan_type: 'enterprise_cbp_usage_based',
            spend_control: {
              reached: false,
              individual_limit: {
                unit: 'usd',
                used: '958.26',
                limit: '5682.00',
                remaining_percent: 83,
                reset_at: RESET_SEC,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })

    expect(seenHeaders[0]?.['chatgpt-account-id']).toBe('ws-enterprise-selected')
    expect(read?.resets).toBeNull()
    expect(read?.details).toBe('read')
    expect(read?.usage?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        usedPercent: 17,
        amount: { used: 958.26, total: 5682, unit: 'USD' },
      }),
    ])

    // API Key 模式的 auth.json 不含 ChatGPT tokens，应静默返回 null。
    await writeFile(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test' }))
    const apiKeyRead = await readCodexResets({
      env: {},
      home: dir,
      platform: 'darwin',
      now: NOW,
      folder: dir,
      version: '0.174.0',
      fetch: async () => {
        throw new Error('must not fetch for API key')
      },
    })
    expect(apiKeyRead).toBeNull()
  })
})

describe('ChatGPT Business / Enterprise extra-credit spend controls vs included 5h/7d windows', () => {
  const NEXT_WEEK_SEC = Math.floor((NOW + 7 * 24 * 60 * 60 * 1000) / 1000)
  const NEXT_WEEK_MS = NEXT_WEEK_SEC * 1000

  it('does not report monthly limit reached when Business/Business Premium 7d window has ~99% left and spend_control is $0 or reached', () => {
    // 1. $0 extra-credit cap (admin left extra credits disabled) alongside 7d 1% used.
    const zeroCap = parseCodexWhamUsage(
      {
        plan_type: 'self_serve_business_prolite',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 1,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
          secondary_window: null,
        },
        credits: { has_credits: false, unlimited: false, balance: '0' },
        spend_control: {
          reached: true,
          individual_limit: {
            source: 'workspace_spend_controls',
            unit: 'usd',
            limit: '0',
            used: '0',
            remaining: '0',
            remaining_percent: 0,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )!
    expect(zeroCap.limits).toEqual([
      expect.objectContaining({
        window: 'seven_day',
        usedPercent: 1,
        resetsAt: NEXT_WEEK_MS,
        state: 'ok',
      }),
    ])
    expect(zeroCap.balances).toEqual([])
    expect(zeroCap.planBlocked).toBeUndefined()

    // 2. Exhausted workspace extra-credit cap with overage_limit_reached while included 7d has 99% left.
    const overageCapReached = parseCodexWhamUsage(
      {
        plan_type: 'team',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 1,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
          secondary_window: null,
        },
        credits: {
          has_credits: false,
          unlimited: false,
          balance: '0',
          overage_limit_reached: true,
        },
        spend_control: {
          reached: true,
          individual_limit: {
            source: 'workspace_spend_controls',
            unit: 'usd',
            limit: '50.00',
            used: '50.00',
            remaining: '0',
            remaining_percent: 0,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )!
    expect(overageCapReached.limits.map((l) => l.window)).toEqual(['seven_day'])
    expect(overageCapReached.limits[0]).toMatchObject({ usedPercent: 1, state: 'ok' })
    expect(overageCapReached.balances).toEqual([])

    // Verify downstream composer/notice/summary selectors show NO warning and NO limit-reached state.
    expect(holdingLimit(overageCapReached.limits, undefined, NOW)).toBeNull()
    expect(
      resolveLimitReachedNotice({
        status: 'ready',
        origin: 'user',
        limits: overageCapReached.limits,
        lastTurn: { reason: 'limit', endedAt: NOW },
        agentName: 'Codex',
        accountLabel: 'ChatGPT Business',
        now: NOW,
      }),
    ).toBeNull()
    const summary = summarizeAgentPlanLimits(overageCapReached.limits, {
      harnessId: 'codex',
      now: NOW,
    })
    expect(summary.primary?.window).toBe('seven_day')
    expect(summary.primaryReached).toBe(false)
  })

  it('ignores exhausted extra-credit individualLimit on app-server snapshots when included 5h/7d windows have capacity', () => {
    const direct = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'self_serve_business_prolite',
        primary: { usedPercent: 1, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        secondary: null,
        individualLimit: {
          unit: 'usd',
          used: '50.00',
          limit: '50.00',
          remainingPercent: 0,
          resetsAt: RESET_SEC,
        },
        spendControlReached: true,
        credits: { hasCredits: false, unlimited: false, balance: '0', overageLimitReached: true },
      },
      NOW,
    )
    expect(direct.limits.map((l) => l.window)).toEqual(['seven_day'])
    expect(direct.limits[0]).toMatchObject({ usedPercent: 1, state: 'ok' })
    expect(direct.balances).toEqual([])

    // Multi-bucket response: bucket has included 7d at 1% while top-level carries exhausted spend control.
    const multiBucket = mapRateLimitsResponse(
      {
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'self_serve_business_prolite',
          primary: null,
          secondary: null,
          individualLimit: {
            unit: 'usd',
            used: '50.00',
            limit: '50.00',
            remainingPercent: 0,
            resetsAt: RESET_SEC,
          },
          spendControlReached: true,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'self_serve_business_prolite',
            primary: { usedPercent: 1, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
            secondary: null,
          },
        },
      },
      NOW,
    )
    expect(multiBucket.limits.map((l) => l.window)).toEqual(['seven_day'])
    expect(multiBucket.limits[0]).toMatchObject({ usedPercent: 1, state: 'ok' })
  })

  it('keeps genuine explicitly-blocked hard spend caps and prevents overage caps from overshadowing shorter 7d resets', () => {
    // Hard workspace spend limit where wham/usage explicitly reports allowed: false, limit_reached: true.
    const hardBlocked = parseCodexWhamUsage(
      {
        plan_type: 'enterprise',
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: {
            used_percent: 1,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
          secondary_window: null,
        },
        spend_control: {
          reached: true,
          individual_limit: {
            unit: 'usd',
            limit: '500.00',
            used: '500.00',
            remaining: '0',
            remaining_percent: 0,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )!
    expect(hardBlocked.planBlocked).toBe(true)
    expect(hardBlocked.limits.map((l) => [l.window, l.state])).toEqual([
      ['seven_day', 'ok'],
      ['monthly', 'reached'],
    ])

    // Included 7d exhausted (resets next week) + $0 / depleted overage cap resetting much later:
    // must keep seven_day reset instead of overshadowing with monthly Jan 1 reset.
    const weeklyExhaustedWithOverageDepleted = parseCodexWhamUsage(
      {
        plan_type: 'team',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
          secondary_window: null,
        },
        credits: {
          has_credits: false,
          unlimited: false,
          balance: '0',
          overage_limit_reached: true,
        },
        spend_control: {
          reached: true,
          individual_limit: {
            unit: 'usd',
            limit: '50.00',
            used: '50.00',
            remaining: '0',
            remaining_percent: 0,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW,
    )!
    expect(weeklyExhaustedWithOverageDepleted.limits.map((l) => l.window)).toEqual(['seven_day'])
    expect(weeklyExhaustedWithOverageDepleted.limits[0]).toMatchObject({
      usedPercent: 100,
      resetsAt: NEXT_WEEK_MS,
      state: 'reached',
    })
  })

  it('clears stale reached monthly limits during wham/usage supplement merges and live pruning', () => {
    const weeklyOk = {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 1,
      resetsAt: NEXT_WEEK_MS,
      state: 'ok' as const,
      observedAt: NOW,
    }
    const staleMonthly = {
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 100,
      resetsAt: RESET_MS,
      state: 'reached' as const,
      observedAt: NOW - 60_000,
    }

    // 1. wham/usage without primary_window carrying exhausted spend_control (allowed: true) must
    // NOT inject monthly reached beside an active app-server 7d window.
    const whamSpendOnly = parseCodexWhamUsage(
      {
        plan_type: 'team',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: null,
        },
        spend_control: {
          reached: true,
          individual_limit: {
            unit: 'usd',
            limit: '50.00',
            used: '50.00',
            remaining: '0',
            remaining_percent: 0,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW + 1_000,
    )!
    const noInject = mergeCodexWhamSupplement([weeklyOk], [], whamSpendOnly)
    expect(noInject.limits).toEqual([weeklyOk])

    // 2. Authoritative wham/usage without spend_control clears stale reached monthly window.
    const whamClear = parseCodexWhamUsage(
      {
        plan_type: 'self_serve_business_prolite',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 1,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
          secondary_window: null,
        },
      },
      NOW + 2_000,
    )!
    const cleared = mergeCodexWhamSupplement([weeklyOk, staleMonthly], [], whamClear)
    expect(cleared.limits).toEqual([weeklyOk])

    // 3. Enterprise pure-monthly cap recovers from reached -> ok when fresher wham/usage reports headroom.
    const whamRecovered = parseCodexWhamUsage(
      {
        plan_type: 'enterprise_cbp_usage_based',
        spend_control: {
          reached: false,
          individual_limit: {
            unit: 'usd',
            limit: '5682.00',
            used: '958.26',
            remaining_percent: 83,
            reset_at: RESET_SEC,
          },
        },
      },
      NOW + 3_000,
    )!
    const recovered = mergeCodexWhamSupplement([staleMonthly], [], whamRecovered)
    expect(recovered.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        usedPercent: 17,
        state: 'ok',
        amount: { used: 958.26, total: 5682, unit: 'USD' },
      }),
    ])

    // 4. pruneStaleCodexSpendLimits drops older stale exhausted monthly when fresher 7d arrives,
    // preserves same-timestamp explicitly-blocked monthly, and preserves pure-Enterprise monthly.
    expect(
      pruneStaleCodexSpendLimits([weeklyOk, staleMonthly], { olderThanObservedAt: NOW }),
    ).toEqual([weeklyOk])
    expect(
      pruneStaleCodexSpendLimits([weeklyOk, { ...staleMonthly, observedAt: NOW }], {
        olderThanObservedAt: NOW,
      }),
    ).toHaveLength(2)
    expect(pruneStaleCodexSpendLimits([staleMonthly])).toEqual([staleMonthly])
  })
})

describe('Codex credit overage coverage and limit rejection classification (#6812)', () => {
  const NEXT_WEEK_SEC = Math.floor((NOW + 7 * 24 * 60 * 60 * 1000) / 1000)
  const NEXT_WEEK_MS = NEXT_WEEK_SEC * 1000
  const FIVE_HOUR_SEC = Math.floor((NOW + 5 * 60 * 60 * 1000) / 1000)

  it('marks exhausted included windows as extraUsage only when official status confirms allowance with usable credits', () => {
    const coveredWham = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 32,
            limit_window_seconds: 300 * 60,
            reset_at: FIVE_HOUR_SEC,
          },
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
          balance: '125.40',
        },
      },
      NOW,
    )!

    expect(coveredWham.creditsAvailable).toBe(true)
    expect(coveredWham.creditsUnavailable).toBeUndefined()
    expect(coveredWham.limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 32, state: 'ok' }),
      expect.objectContaining({
        window: 'seven_day',
        usedPercent: 100,
        resetsAt: NEXT_WEEK_MS,
        state: 'reached',
        extraUsage: true,
      }),
    ])
    expect(coveredWham.limits[0]?.extraUsage).toBeUndefined()

    // Thread-end blocking card is suppressed while composer holdingLimit still exposes extraUsage.
    expect(
      resolveLimitReachedNotice({
        status: 'ready',
        origin: 'user',
        limits: coveredWham.limits,
        lastTurn: { reason: 'limit', endedAt: NOW },
        agentName: 'Codex',
        accountLabel: 'ChatGPT Pro 200',
        now: NOW,
      }),
    ).toBeNull()
    expect(holdingLimit(coveredWham.limits, undefined, NOW)).toEqual({
      limit: expect.objectContaining({ window: 'seven_day', extraUsage: true }),
      reached: true,
    })
    expect(
      summarizeAgentPlanLimits(coveredWham.limits, { harnessId: 'codex', now: NOW }).primaryReached,
    ).toBe(false)

    // Balance omitted while has_credits=true and allowed=true still covers the exhausted window.
    const omittedBalance = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false },
      },
      NOW,
    )!
    expect(omittedBalance.creditsAvailable).toBe(true)
    expect(omittedBalance.limits[0]).toMatchObject({
      window: 'seven_day',
      state: 'reached',
      extraUsage: true,
    })

    // app-server ordinaryUsageAllowed=true + credits covers exhausted windows (including top-level credits).
    const appAllowed = mapRateLimitsResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'pro',
          primary: null,
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: '80.00' },
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'pro',
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: FIVE_HOUR_SEC },
            secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
          },
        },
      },
      NOW,
    )
    expect(appAllowed.creditsAvailable).toBe(true)
    expect(appAllowed.limits).toEqual([
      expect.objectContaining({ window: 'five_hour', state: 'ok' }),
      expect.objectContaining({ window: 'seven_day', state: 'reached', extraUsage: true }),
    ])
  })

  it('never disables blocking notices from a credit balance alone when blocked, unconfirmed, or depleted', () => {
    // Positive balance with allowed: false / limit_reached: true (e.g. overage toggle disabled).
    const blockedWithBalance = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '50.00' },
      },
      NOW,
    )!
    expect(blockedWithBalance.creditsAvailable).toBe(true)
    expect(blockedWithBalance.planBlocked).toBe(true)
    expect(blockedWithBalance.limits[0]?.extraUsage).toBeUndefined()
    expect(
      resolveLimitReachedNotice({
        status: 'ready',
        origin: 'user',
        limits: blockedWithBalance.limits,
        lastTurn: { reason: 'limit', endedAt: NOW },
        agentName: 'Codex',
        accountLabel: 'ChatGPT Pro 200',
        now: NOW,
      })?.window,
    ).toBe('seven_day')

    // app-server snapshot without ordinaryUsageAllowed/allowed must not infer extraUsage from balance alone.
    const unconfirmed = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '50.00' },
      },
      NOW,
    )
    expect(unconfirmed.creditsAvailable).toBe(true)
    expect(unconfirmed.limits[0]?.extraUsage).toBeUndefined()

    // Zero balance, overage_limit_reached, or rate_limit_reached_type all stay uncovered and report creditsUnavailable.
    const zeroBalance = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '0' },
      },
      NOW,
    )!
    expect(zeroBalance.creditsUnavailable).toBe(true)
    expect(zeroBalance.creditsAvailable).toBeUndefined()
    expect(zeroBalance.limits[0]?.extraUsage).toBeUndefined()

    const reachedTypeBlocked = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '100' },
        rate_limit_reached_type: 'rate_limit_reached',
      },
      NOW,
    )!
    expect(reachedTypeBlocked.limits[0]?.extraUsage).toBeUndefined()
  })

  it('syncs extraUsage upgrades, revocations, S3b preservation, and window recovery in mergeCodexWhamSupplement', () => {
    const appReached = mapRateLimitsSnapshot(
      {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: NEXT_WEEK_SEC },
        credits: { hasCredits: true, unlimited: false, balance: '90.00' },
      },
      NOW,
    )

    // 1. Authoritative wham/usage with allowed=true + credits upgrades app-server's seven_day to extraUsage.
    const whamCovered = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '90.00' },
      },
      NOW + 1_000,
    )!
    const upgraded = mergeCodexWhamSupplement(appReached.limits, appReached.balances, whamCovered)
    expect(upgraded.limits).toEqual([
      expect.objectContaining({
        window: 'seven_day',
        state: 'reached',
        extraUsage: true,
        observedAt: NOW + 1_000,
      }),
    ])

    // 2. When wham/usage reports planBlocked while credits remain available:
    //    - with preserveExtraUsageWhenCreditsAvailable=true (turn-confirmed S3b), extraUsage stays;
    //    - without it (S3a -> toggle disabled), extraUsage is revoked.
    const whamBlockedWithCredits = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '85.00' },
      },
      NOW + 2_000,
    )!
    const preserved = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamBlockedWithCredits,
      { preserveExtraUsageWhenCreditsAvailable: true },
    )
    expect(preserved.limits[0]?.extraUsage).toBe(true)

    const revokedOnToggleOff = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamBlockedWithCredits,
      { preserveExtraUsageWhenCreditsAvailable: false },
    )
    expect(revokedOnToggleOff.limits[0]?.extraUsage).toBeUndefined()
    expect(revokedOnToggleOff.limits[0]?.observedAt).toBe(NOW + 2_000)

    // 3. When credits run out, extraUsage and stale positive balance are cleared even if preserve flag is set.
    const whamDepleted = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: false,
          limit_reached: true,
          primary_window: null,
          secondary_window: {
            used_percent: 100,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC,
          },
        },
        credits: {
          has_credits: false,
          unlimited: false,
          balance: '0',
          overage_limit_reached: true,
        },
      },
      NOW + 3_000,
    )!
    const revokedOnDepleted = mergeCodexWhamSupplement(
      upgraded.limits,
      upgraded.balances,
      whamDepleted,
      { preserveExtraUsageWhenCreditsAvailable: true },
    )
    expect(revokedOnDepleted.limits[0]?.extraUsage).toBeUndefined()
    expect(revokedOnDepleted.balances).toEqual([])

    // 4. When the weekly window resets in a fresher wham/usage, seven_day recovers to ok without extraUsage.
    const whamReset = parseCodexWhamUsage(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: null,
          secondary_window: {
            used_percent: 4,
            limit_window_seconds: 10_080 * 60,
            reset_at: NEXT_WEEK_SEC + 7 * 86_400,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: '85.00' },
      },
      NOW + 4_000,
    )!
    const recovered = mergeCodexWhamSupplement(upgraded.limits, upgraded.balances, whamReset)
    expect(recovered.limits[0]).toMatchObject({
      window: 'seven_day',
      usedPercent: 4,
      state: 'ok',
    })
    expect(recovered.limits[0]?.extraUsage).toBeUndefined()
  })

  it('classifies Codex quota and credit exhaustion errors without false positives on network/auth/context errors', () => {
    expect(
      isCodexLimitRejectionError(
        { message: 'Quota exceeded', data: { codexErrorInfo: 'usageLimitExceeded' } },
        { code: 'agent_error', message: 'Quota exceeded' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'Too many requests', data: { status: 429 } },
        { code: 'agent_error', message: 'Too many requests' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(new Error('You have exceeded your current quota'), {
        code: 'agent_error',
        message: 'You have exceeded your current quota',
      }),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'Out of credits', data: { status: 402 } },
        { code: 'agent_error', message: 'Out of credits' },
      ),
    ).toBe(true)
    expect(
      isCodexLimitRejectionError(
        { message: 'ECONNRESET', data: { status: 502 } },
        { code: 'agent_error', message: 'Connection reset by peer' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        { message: 'Unauthorized', data: { codexErrorInfo: 'unauthorized', status: 401 } },
        { code: 'auth_required', message: 'Unauthorized' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        { message: 'context_length_exceeded', data: { codexErrorInfo: 'contextWindowExceeded' } },
        { code: 'agent_error', message: 'maximum context length exceeded' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        {
          message:
            'Error 429, Message: 请求内容命中上游限制规则，请调整后重试, Status: RESOURCE_EXHAUSTED',
          data: { codexErrorInfo: 'rateLimitExceeded', status: 429 },
        },
        { code: 'agent_error', message: '请求内容命中上游限制规则，请调整后重试' },
      ),
    ).toBe(false)
    expect(
      isCodexLimitRejectionError(
        {
          message:
            'Error 429, Message: Too many concurrent requests from your IP for this API key (limit: 2). Please retry later.',
          data: { codexErrorInfo: 'rateLimitExceeded', status: 429 },
        },
        { code: 'agent_error', message: 'Too many concurrent requests' },
      ),
    ).toBe(false)
  })
})
