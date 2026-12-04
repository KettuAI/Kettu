import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { cacheCountdown, count, exactCount, exactTurnCost, tokens, turnCost } from './format'
import { i18n } from './i18n'

describe('turnCost and exactTurnCost', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('formats turn costs across magnitude bands without rounding small positive amounts to $0.00', () => {
    expect(turnCost(0)).toBe('$0.00')
    expect(turnCost(0.00004)).toBe('<$0.0001')
    expect(turnCost(0.0008)).toBe('$0.0008')
    expect(turnCost(0.0042)).toBe('$0.0042')
    expect(turnCost(0.042)).toBe('$0.042')
    expect(turnCost(0.12)).toBe('$0.12')
    expect(turnCost(1.256)).toBe('$1.26')
    expect(turnCost(123.45)).toBe('$123')
  })

  it('formats exact tooltip costs with higher sub-dollar precision', () => {
    expect(exactTurnCost(0)).toBe('$0.00')
    expect(exactTurnCost(0.000004)).toBe('<$0.00001')
    expect(exactTurnCost(0.04238)).toBe('$0.04238')
    expect(exactTurnCost(2.5)).toBe('$2.50')
  })
})

describe('tokens compact unit formatting (#3482)', () => {
  const setTokenUnit = (tokenUnit: 'locale' | 'kmb') => {
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        usage: { ...DEFAULT_SETTINGS.usage, tokenUnit },
      },
    })
  }

  beforeEach(async () => {
    await i18n.changeLanguage('en')
    setTokenUnit('locale')
  })

  afterEach(async () => {
    await i18n.changeLanguage('en')
    setTokenUnit('locale')
  })

  it('formats boundary values in English for both locale and kmb modes', async () => {
    await i18n.changeLanguage('en')
    const cases: Array<[number, string]> = [
      [0, '0'],
      [1, '1'],
      [980, '980'],
      [999, '999'],
      [1_000, '1K'],
      [1_200, '1.2K'],
      [9_999, '10K'],
      [10_000, '10K'],
      [12_345, '12.3K'],
      [999_949, '999.9K'],
      [999_950, '1M'],
      [1_000_000, '1M'],
      [1_234_567, '1.2M'],
      [100_000_000, '100M'],
      [999_950_000, '1B'],
      [41_700_000_000, '41.7B'],
      [1_500_000_000_000, '1.5T'],
      [-12_300, '-12.3K'],
    ]
    for (const [value, expected] of cases) {
      expect(tokens(value, 'locale')).toBe(expected)
      expect(tokens(value, 'kmb')).toBe(expected)
    }
  })

  it('switches between Chinese wan/yi and K/M/B across boundary values while keeping exactCount exact', async () => {
    await i18n.changeLanguage('zh-CN')
    const cases: Array<[number, string, string]> = [
      [0, '0', '0'],
      [999, '999', '999'],
      [1_000, '1000', '1K'],
      [9_999, '9999', '10K'],
      [10_000, '1万', '10K'],
      [12_345, '1.2万', '12.3K'],
      [999_949, '100万', '999.9K'],
      [999_950, '100万', '1M'],
      [1_234_567, '123.5万', '1.2M'],
      [100_000_000, '1亿', '100M'],
      [999_950_000, '10亿', '1B'],
      [41_700_000_000, '417亿', '41.7B'],
      [1_500_000_000_000, '1.5万亿', '1.5T'],
      [-12_300, '-1.2万', '-12.3K'],
    ]
    for (const [value, zhLocale, kmb] of cases) {
      expect(tokens(value, 'locale')).toBe(zhLocale)
      expect(tokens(value, 'kmb')).toBe(kmb)
      // General locale compact counts remain tied to the interface language.
      expect(count(value)).toBe(zhLocale)
    }

    // Without an explicit override, tokens() follows the live settings store.
    setTokenUnit('locale')
    expect(tokens(1_234_567)).toBe('123.5万')
    expect(exactCount(1_234_567)).toBe('1,234,567')

    setTokenUnit('kmb')
    expect(tokens(1_234_567)).toBe('1.2M')
    expect(tokens(41_700_000_000)).toBe('41.7B')
    // Exact tooltip counts stay full-precision regardless of the compact unit mode.
    expect(exactCount(1_234_567)).toBe('1,234,567')
    expect(exactCount(41_700_000_000)).toBe('41,700,000,000')
  })
})

describe('cacheCountdown', () => {
  it('formats prompt cache TTL durations as compact tabular Xm XXs values rounded up to seconds', () => {
    expect(cacheCountdown(-5_000)).toBe('0m 00s')
    expect(cacheCountdown(0)).toBe('0m 00s')
    expect(cacheCountdown(1)).toBe('0m 01s')
    expect(cacheCountdown(41_200)).toBe('0m 42s')
    expect(cacheCountdown(59_000)).toBe('0m 59s')
    expect(cacheCountdown(59_001)).toBe('1m 00s')
    expect(cacheCountdown(252_000)).toBe('4m 12s')
    expect(cacheCountdown(1_800_000)).toBe('30m 00s')
    expect(cacheCountdown(3_600_000)).toBe('60m 00s')
  })
})
