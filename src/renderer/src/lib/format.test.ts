import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionUsage } from '@shared/thread'
import { rollupFamilyUsage } from '@renderer/features/session/session-family-model'
import { amountText } from '@renderer/features/tray/format'
import { money, planAmount, planBalance } from './format'
import { i18n } from './i18n'

const initialLanguage = i18n.language

afterEach(async () => {
  if (i18n.language !== initialLanguage) {
    await i18n.changeLanguage(initialLanguage)
  }
})

/** 构造测试用的最小会话成员（`rollupFamilyUsage` 仅读取 `summary.id`）。 */
function makeMember(id: string): { summary: SessionSummary } {
  return {
    summary: { id } as unknown as SessionSummary,
  }
}

/** 构造测试用的会话用量对象。 */
function makeUsage(cost: SessionUsage['cost']): SessionUsage {
  return {
    used: 1000,
    size: 100_000,
    cost,
    tokens: null,
  }
}

describe('money() 货币与非 ISO 计费单位安全格式化', () => {
  it('按本地化货币格式展示标准 ISO 4217 货币码（USD / CNY / EUR / JPY）', async () => {
    await i18n.changeLanguage('en')
    expect(money(0.42, 'USD')).toBe('$0.42')
    expect(money(12.5, 'CNY')).toBe('CN¥12.50')
    expect(money(9.9, 'EUR')).toBe('€9.90')
    expect(money(500, 'JPY')).toBe('¥500')

    await i18n.changeLanguage('zh-CN')
    expect(money(12.5, 'CNY')).toBe('¥12.50')
    expect(money(0.42, 'USD')).toContain('0.42')
  })

  it('自动规范化小写及带空白的 3 位 ISO 货币码', async () => {
    await i18n.changeLanguage('en')
    expect(money(0.42, 'usd')).toBe('$0.42')
    expect(money(12.5, ' cny ')).toBe('CN¥12.50')
  })

  it('优雅格式化 credits / requests 等非 ISO 计费单位且不抛 RangeError', async () => {
    await i18n.changeLanguage('en')
    expect(money(0.25, 'credits')).toBe('0.25 credits')
    expect(money(1.5, 'CREDITS')).toBe('1.5 credits')
    expect(money(1, 'request')).toBe('1 request')
    expect(money(3, 'requests')).toBe('3 requests')
    expect(money(12.345, 'points')).toBe('12.35 points')

    await i18n.changeLanguage('zh-CN')
    expect(money(0.25, 'credits')).toBe('0.25 积分')
    expect(money(2, 'CREDITS')).toBe('2 积分')
    expect(money(3, 'requests')).toBe('3 次请求')
    expect(money(1200, 'G1 credits')).toBe('1,200 G1 credits')
  })

  it('空字符串、纯空白或运行时异常输入仅返回本地化数字且无尾随空格', async () => {
    await i18n.changeLanguage('en')
    expect(money(0.25, '')).toBe('0.25')
    expect(money(1200, '   ')).toBe('1,200')
    expect(money(0, '')).toBe('0')
    expect(money(0.5, undefined as unknown as string)).toBe('0.5')
  })

  it('非标准 3 字母码不抛错，且在 Intl.NumberFormat 抛出 RangeError 时安全回退', async () => {
    await i18n.changeLanguage('en')
    expect(() => money(1.25, 'ZZZ')).not.toThrow()
    expect(() => money(1.25, 'ABC')).not.toThrow()
    expect(money(1.25, 'ZZZ')).toContain('1.25')

    // 模拟运行时收紧 ISO 4217 校验，对未知 3 字母码抛出 RangeError。
    const OriginalNumberFormat = Intl.NumberFormat
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function NumberFormatMock(
      locales?: Intl.LocalesArgument,
      options?: Intl.NumberFormatOptions,
    ) {
      if (options?.style === 'currency' && options.currency === 'ZZZ') {
        throw new RangeError('Invalid currency code : ZZZ')
      }
      return new OriginalNumberFormat(locales, options)
    } as unknown as typeof Intl.NumberFormat)
    try {
      expect(money(1.25, 'zzz')).toBe('1.25 ZZZ')
      expect(money(1234.5, 'ZZZ')).toBe('1,234.5 ZZZ')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('planAmount() 与 planBalance() 安全格式化', () => {
  it('支持大小写 ISO 货币码、非货币单位及空单位标签', async () => {
    await i18n.changeLanguage('en')
    expect(planAmount(2.5, 10, 'usd')).toBe('$2.50 / $10.00')
    expect(planAmount(10, 50, 'credits', 'credits')).toBe('10 / 50 credits')
    expect(planAmount(10, 50, '', '')).toBe('10 / 50')

    expect(planBalance(4.5, 'usd')).toBe('$4.50')
    expect(planBalance(12.5, 'credits', 'credits')).toBe('12.5 credits')
    expect(planBalance(12.5, '', '')).toBe('12.5')
  })
})

describe('tray amountText() 安全格式化', () => {
  it('兼容大小写 ISO 货币码、非货币单位、空字符串及 Intl 抛错兜底', () => {
    expect(amountText(4.5, 'USD')).toContain('4.50')
    expect(amountText(4.5, 'usd')).toContain('4.50')
    expect(amountText(12.5, 'credits')).toBe('12.5 credits')
    expect(amountText(12.5, '')).toBe('12.5')
    expect(amountText(12.5, '   ')).toBe('12.5')

    const OriginalNumberFormat = Intl.NumberFormat
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function NumberFormatMock(
      locales?: Intl.LocalesArgument,
      options?: Intl.NumberFormatOptions,
    ) {
      if (options?.style === 'currency' && options.currency === 'ABC') {
        throw new RangeError('Invalid currency code : ABC')
      }
      return new OriginalNumberFormat(locales, options)
    } as unknown as typeof Intl.NumberFormat)
    try {
      expect(amountText(3.5, 'abc')).toBe('3.5 ABC')
    } finally {
      spy.mockRestore()
    }
  })
})

describe('rollupFamilyUsage() 费用货币码与非货币单位聚合', () => {
  it('ISO 货币码按大写合并、非货币单位按小写合并，并忽略空货币码', () => {
    const members = [
      makeMember('a'),
      makeMember('b'),
      makeMember('c'),
      makeMember('d'),
      makeMember('e'),
    ]
    const rollup = rollupFamilyUsage(members, {
      a: { loadState: 'ready', usage: makeUsage({ amount: 0.4, currency: 'usd' }) },
      b: { loadState: 'ready', usage: makeUsage({ amount: 0.6, currency: 'USD' }) },
      c: { loadState: 'ready', usage: makeUsage({ amount: 0.25, currency: 'credits' }) },
      d: { loadState: 'ready', usage: makeUsage({ amount: 0.75, currency: 'Credits' }) },
      e: { loadState: 'ready', usage: makeUsage({ amount: 0.5, currency: '' }) },
    })

    expect(rollup.cost.knownCount).toBe(4)
    expect(rollup.cost.missingCount).toBe(1)
    expect(rollup.cost.totals).toEqual([
      { currency: 'USD', amount: 1 },
      { currency: 'credits', amount: 1 },
    ])
    // 聚合结果直接传给 money() 渲染时不应抛错。
    expect(() => rollup.cost.totals.map((item) => money(item.amount, item.currency))).not.toThrow()
  })
})
