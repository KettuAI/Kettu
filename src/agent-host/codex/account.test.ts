import { describe, expect, it } from 'vitest'
import { chatGptPlanLabel, mapAccount, planName, rateLimitsPlanType } from './account'

describe('Codex 套餐名称映射与提取', () => {
  it('将全部官方 ChatGPT/Codex PlanType 映射为最新展示名称', () => {
    const cases: Array<[string, string]> = [
      ['free', 'ChatGPT Free'],
      ['go', 'ChatGPT Go'],
      ['plus', 'ChatGPT Plus'],
      ['pro', 'ChatGPT Pro 200'],
      ['prolite', 'ChatGPT Pro 100'],
      ['promax', 'ChatGPT Pro 500'],
      ['team', 'ChatGPT Business'],
      ['self_serve_business_prolite', 'ChatGPT Business Premium'],
      ['self_serve_business_usage_based', 'ChatGPT Business'],
      ['business', 'ChatGPT Enterprise'],
      ['ent26', 'ChatGPT Enterprise'],
      ['enterprise_cbp_automation', 'ChatGPT Enterprise (Automation)'],
      ['enterprise_cbp_usage_based', 'ChatGPT Enterprise'],
      ['enterprise', 'ChatGPT Enterprise'],
      ['hc', 'ChatGPT Enterprise'],
      ['edu', 'ChatGPT Edu'],
      ['education', 'ChatGPT Education'],
      ['edu_plus', 'ChatGPT Edu Plus'],
      ['edu_pro', 'ChatGPT Edu Pro'],
      ['sci', 'ChatGPT Academic Researchers'],
      ['sci_plus', 'ChatGPT Academic Researchers Plus'],
      ['unknown', 'ChatGPT'],
    ]

    for (const [planType, expectedLabel] of cases) {
      expect(
        mapAccount({
          account: { type: 'chatgpt', email: 'user@example.com', planType },
          requiresOpenaiAuth: true,
        }),
      ).toEqual({
        kind: 'account',
        label: expectedLabel,
        email: 'user@example.com',
      })
    }
  })

  it('兼容大小写、前后空白与未来新增的下划线枚举兜底格式化', () => {
    expect(planName('  ProLite  ')).toBe('Pro 100')
    expect(planName('PROMAX')).toBe('Pro 500')
    expect(planName('unknown')).toBeNull()
    expect(planName('')).toBeNull()
    expect(planName(null)).toBeNull()
    expect(chatGptPlanLabel('future_pro_ultra')).toBe('ChatGPT Future Pro Ultra')
  })

  it('从 rateLimits 响应中按优先级提取有效的非未知 planType', () => {
    expect(
      rateLimitsPlanType({
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'prolite',
          primary: null,
          secondary: null,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'plus',
            primary: null,
            secondary: null,
          },
        },
      }),
    ).toBe('prolite')

    // 主视图为 unknown 或 null 时回退到 codex 池，再回退到其它非空池。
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
          spark: {
            limitId: 'spark',
            limitName: 'Spark',
            planType: 'promax',
            primary: null,
            secondary: null,
          },
          codex: {
            limitId: 'codex',
            limitName: null,
            planType: 'pro',
            primary: null,
            secondary: null,
          },
        },
      }),
    ).toBe('pro')

    expect(
      rateLimitsPlanType({
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: null,
          primary: null,
          secondary: null,
        },
        rateLimitsByLimitId: {
          spark: {
            limitId: 'spark',
            limitName: 'Spark',
            planType: 'self_serve_business_prolite',
            primary: null,
            secondary: null,
          },
        },
      }),
    ).toBe('self_serve_business_prolite')

    expect(
      rateLimitsPlanType({
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          primary: null,
          secondary: null,
        },
        rateLimitsByLimitId: null,
      }),
    ).toBeNull()
  })
})
