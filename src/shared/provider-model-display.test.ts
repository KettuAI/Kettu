import { describe, expect, it } from 'vitest'
import {
  currencySymbolPrefix,
  formatContextWindowCompact,
  formatInlineModelPrice,
  formatModelPriceAmount,
  resolveModelRowAction,
} from './provider-model-display'

describe('provider-model-display', () => {
  describe('currencySymbolPrefix', () => {
    it('maps common currency codes to compact symbols and preserves unknown ISO codes', () => {
      expect(currencySymbolPrefix('USD')).toBe('$')
      expect(currencySymbolPrefix('usd')).toBe('$')
      expect(currencySymbolPrefix('')).toBe('$')
      expect(currencySymbolPrefix(null)).toBe('$')
      expect(currencySymbolPrefix('CNY')).toBe('¥')
      expect(currencySymbolPrefix('RMB')).toBe('¥')
      expect(currencySymbolPrefix('JPY')).toBe('¥')
      expect(currencySymbolPrefix('EUR')).toBe('€')
      expect(currencySymbolPrefix('GBP')).toBe('£')
      expect(currencySymbolPrefix('chf')).toBe('CHF')
    })
  })

  describe('formatModelPriceAmount', () => {
    it('formats integers, decimals, sub-unit pricing, and zero cleanly', () => {
      expect(formatModelPriceAmount(0, 'USD')).toBe('$0')
      expect(formatModelPriceAmount(-0, 'USD')).toBe('$0')
      expect(formatModelPriceAmount(10, 'USD')).toBe('$10')
      expect(formatModelPriceAmount(2.5, 'USD')).toBe('$2.5')
      expect(formatModelPriceAmount(0.075, 'USD')).toBe('$0.075')
      expect(formatModelPriceAmount(0.15, 'USD')).toBe('$0.15')
      expect(formatModelPriceAmount(1, 'CNY')).toBe('¥1')
      expect(formatModelPriceAmount(4, 'CNY')).toBe('¥4')
      expect(formatModelPriceAmount(1.25, 'CHF')).toBe('CHF 1.25')
    })

    it('returns empty string for invalid or negative prices', () => {
      expect(formatModelPriceAmount(-1, 'USD')).toBe('')
      expect(formatModelPriceAmount(Number.NaN, 'USD')).toBe('')
      expect(formatModelPriceAmount(Number.POSITIVE_INFINITY, 'USD')).toBe('')
    })
  })

  describe('formatInlineModelPrice', () => {
    it('formats configured input/output prices in USD, CNY, and custom currencies', () => {
      expect(formatInlineModelPrice({ input: 2.5, output: 10, currency: 'USD' })).toBe('$2.5 / $10')
      expect(formatInlineModelPrice({ input: 1, output: 4, currency: 'CNY' })).toBe('¥1 / ¥4')
      expect(formatInlineModelPrice({ input: 0.075, output: 0.3, currency: 'USD' })).toBe(
        '$0.075 / $0.3',
      )
      expect(formatInlineModelPrice({ input: 0, output: 0, currency: 'USD' })).toBe('$0 / $0')
      expect(formatInlineModelPrice({ input: 1.5, output: 6, currency: 'CHF' })).toBe(
        'CHF 1.5 / CHF 6',
      )
    })

    it('returns null when unpriced or malformed', () => {
      expect(formatInlineModelPrice(null)).toBeNull()
      expect(formatInlineModelPrice(undefined)).toBeNull()
      expect(formatInlineModelPrice({ input: -1, output: 4, currency: 'USD' })).toBeNull()
      expect(formatInlineModelPrice({ input: Number.NaN, output: 4, currency: 'USD' })).toBeNull()
    })
  })

  describe('formatContextWindowCompact', () => {
    it('formats K and M token sizes and rejects empty or non-positive values', () => {
      expect(formatContextWindowCompact(256_000)).toBe('256K')
      expect(formatContextWindowCompact(128_000)).toBe('128K')
      expect(formatContextWindowCompact(1_000_000)).toBe('1M')
      expect(formatContextWindowCompact(1_500_000)).toBe('1.5M')
      expect(formatContextWindowCompact(512)).toBe('512')
      expect(formatContextWindowCompact(null)).toBeNull()
      expect(formatContextWindowCompact(undefined)).toBeNull()
      expect(formatContextWindowCompact(0)).toBeNull()
      expect(formatContextWindowCompact(-1000)).toBeNull()
    })
  })

  describe('resolveModelRowAction', () => {
    it('always provides an edit entry for models with a known context length', () => {
      expect(resolveModelRowAction({ contextWindow: 256_000, price: null }, true)).toEqual({
        showEditAction: true,
        editKind: 'edit',
        contextLabel: '256K',
        priceLabel: null,
      })
    })

    it('exposes both context and inline price tags when configured', () => {
      expect(
        resolveModelRowAction(
          { contextWindow: 256_000, price: { input: 2.5, output: 10, currency: 'USD' } },
          true,
        ),
      ).toEqual({
        showEditAction: true,
        editKind: 'edit',
        contextLabel: '256K',
        priceLabel: '$2.5 / $10',
      })
    })

    it('keeps the fill-context prompt when context length is unknown', () => {
      expect(resolveModelRowAction({ contextWindow: null, price: null }, true)).toEqual({
        showEditAction: true,
        editKind: 'fill-context',
        contextLabel: null,
        priceLabel: null,
      })
      expect(
        resolveModelRowAction(
          { contextWindow: null, price: { input: 1, output: 4, currency: 'CNY' } },
          true,
        ),
      ).toEqual({
        showEditAction: true,
        editKind: 'fill-context',
        contextLabel: null,
        priceLabel: '¥1 / ¥4',
      })
    })

    it('hides the edit trigger when the picker is not editable', () => {
      expect(
        resolveModelRowAction(
          { contextWindow: 256_000, price: { input: 2.5, output: 10, currency: 'USD' } },
          false,
        ),
      ).toEqual({
        showEditAction: false,
        editKind: 'edit',
        contextLabel: '256K',
        priceLabel: '$2.5 / $10',
      })
    })
  })
})
