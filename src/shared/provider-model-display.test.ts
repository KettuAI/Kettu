import { describe, expect, it } from 'vitest'
import {
  currencySymbolPrefix,
  formatContextWindowCompact,
  formatInlineModelPrice,
  formatModelPriceAmount,
  modelIdNamespace,
  resolveFloatingTooltipPosition,
  resolveModelDisambiguators,
  resolveModelRowAction,
  resolveVisibleHoveredModel,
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

  describe('modelIdNamespace', () => {
    it('extracts the prefix before the last slash and returns null without a namespace', () => {
      expect(modelIdNamespace('sjb-cpa/minimax-m4')).toBe('sjb-cpa')
      expect(modelIdNamespace('accounts/fireworks/models/deepseek-v4')).toBe(
        'accounts/fireworks/models',
      )
      expect(modelIdNamespace('minimax-m4')).toBeNull()
      expect(modelIdNamespace('/leading-only')).toBeNull()
      expect(modelIdNamespace('trailing-only/')).toBeNull()
      expect(modelIdNamespace('   ')).toBeNull()
    })
  })

  describe('resolveModelDisambiguators', () => {
    it('leaves rows without a display-name clash untouched', () => {
      const result = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'b',
          displayName: 'DeepSeek-V4',
          modelId: 'sjb-cpa/deepseek-v4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
      ])
      expect(result.size).toBe(0)
    })

    it('uses the namespace prefix for same-source rows with distinct namespaces', () => {
      const result = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'b',
          displayName: 'MiniMax-M4',
          modelId: 'cpa-2/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'c',
          displayName: 'GLM-5',
          modelId: 'sjb-cpa/glm-5',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
      ])
      expect(result.get('a')).toBe('sjb-cpa')
      expect(result.get('b')).toBe('cpa-2')
      expect(result.has('c')).toBe(false)
    })

    it('falls back to full model ID for same-source rows without namespaces or sharing a namespace', () => {
      const noNs = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4-preview',
          sourceId: 'p-custom',
          sourceName: 'Custom',
        },
        {
          key: 'b',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4-202606',
          sourceId: 'p-custom',
          sourceName: 'Custom',
        },
      ])
      expect(noNs.get('a')).toBe('minimax-m4-preview')
      expect(noNs.get('b')).toBe('minimax-m4-202606')

      const mixedAndSharedNs = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4-fast',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'b',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4-pro',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'c',
          displayName: 'MiniMax-M4',
          modelId: 'cpa-2/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'd',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
      ])
      expect(mixedAndSharedNs.get('a')).toBe('sjb-cpa/minimax-m4-fast')
      expect(mixedAndSharedNs.get('b')).toBe('sjb-cpa/minimax-m4-pro')
      expect(mixedAndSharedNs.get('c')).toBe('cpa-2')
      expect(mixedAndSharedNs.get('d')).toBe('minimax-m4')
    })

    it('falls back to full model ID when a namespace prefix equals another row bare ID', () => {
      const result = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: 'Model X',
          modelId: 'foo/bar',
          sourceId: 'p-1',
          sourceName: 'Gateway',
        },
        {
          key: 'b',
          displayName: 'Model X',
          modelId: 'foo',
          sourceId: 'p-1',
          sourceName: 'Gateway',
        },
      ])
      expect(result.get('a')).toBe('foo/bar')
      expect(result.get('b')).toBe('foo')
    })

    it('uses the source name when colliding models come from distinct sources', () => {
      const result = resolveModelDisambiguators([
        {
          key: 'official',
          displayName: 'Sonnet 4.6',
          modelId: 'claude-sonnet-4-6',
          sourceId: '',
          sourceName: 'Official login',
        },
        {
          key: 'magpie',
          displayName: 'Sonnet 4.6',
          modelId: 'sjb-cpa/claude-sonnet-4-6',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
      ])
      expect(result.get('official')).toBe('Official login')
      expect(result.get('magpie')).toBe('Magpie')
    })

    it('combines source name and namespace/ID when one source repeats or multiple sources share a name', () => {
      const multiInOneSource = resolveModelDisambiguators([
        {
          key: 'm1',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'm2',
          displayName: 'MiniMax-M4',
          modelId: 'cpa-2/minimax-m4',
          sourceId: 'p-magpie',
          sourceName: 'Magpie',
        },
        {
          key: 'or',
          displayName: 'MiniMax-M4',
          modelId: 'minimax/minimax-m4',
          sourceId: 'p-or',
          sourceName: 'OpenRouter',
        },
      ])
      expect(multiInOneSource.get('m1')).toBe('Magpie · sjb-cpa')
      expect(multiInOneSource.get('m2')).toBe('Magpie · cpa-2')
      expect(multiInOneSource.get('or')).toBe('OpenRouter')

      const sameSourceName = resolveModelDisambiguators([
        {
          key: 'p1',
          displayName: 'MiniMax-M4',
          modelId: 'sjb-cpa/minimax-m4',
          sourceId: 'prov-1',
          sourceName: 'Magpie',
        },
        {
          key: 'p2',
          displayName: 'MiniMax-M4',
          modelId: 'cpa-2/minimax-m4',
          sourceId: 'prov-2',
          sourceName: 'Magpie',
        },
      ])
      expect(sameSourceName.get('p1')).toBe('Magpie · sjb-cpa')
      expect(sameSourceName.get('p2')).toBe('Magpie · cpa-2')
    })

    it('breaks ties with sourceHint or sourceId when different sources share both name and model ID', () => {
      const withHint = resolveModelDisambiguators([
        {
          key: 'p1',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4',
          sourceId: 'prov-1',
          sourceName: 'Proxy',
          sourceHint: 'a.example.com',
        },
        {
          key: 'p2',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4',
          sourceId: 'prov-2',
          sourceName: 'Proxy',
          sourceHint: 'b.example.com',
        },
      ])
      expect(withHint.get('p1')).toBe('Proxy · a.example.com')
      expect(withHint.get('p2')).toBe('Proxy · b.example.com')

      const withoutHint = resolveModelDisambiguators([
        {
          key: 'p1',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4',
          sourceId: 'prov-1',
          sourceName: 'Proxy',
        },
        {
          key: 'p2',
          displayName: 'MiniMax-M4',
          modelId: 'minimax-m4',
          sourceId: 'prov-2',
          sourceName: 'Proxy',
        },
      ])
      expect(withoutHint.get('p1')).toBe('Proxy · prov-1')
      expect(withoutHint.get('p2')).toBe('Proxy · prov-2')
    })

    it('detects collisions case-insensitively and ignores surrounding whitespace', () => {
      const result = resolveModelDisambiguators([
        {
          key: 'a',
          displayName: ' MiniMax-M4 ',
          modelId: 'sjb-cpa/minimax-m4',
          sourceId: 'p-1',
          sourceName: 'Magpie',
        },
        {
          key: 'b',
          displayName: 'minimax-m4',
          modelId: 'cpa-2/minimax-m4',
          sourceId: 'p-1',
          sourceName: 'Magpie',
        },
      ])
      expect(result.get('a')).toBe('sjb-cpa')
      expect(result.get('b')).toBe('cpa-2')
    })
  })

  describe('resolveFloatingTooltipPosition', () => {
    it('places the tooltip below the chip when room permits', () => {
      expect(
        resolveFloatingTooltipPosition(
          { top: 200, bottom: 224, left: 160, right: 240 },
          { width: 220, height: 80 },
          { width: 1200, height: 800 },
        ),
      ).toEqual({
        top: 230,
        left: 160,
        placement: 'bottom',
      })
    })

    it('flips above the chip near the bottom of the viewport to prevent scroll overflow', () => {
      expect(
        resolveFloatingTooltipPosition(
          { top: 710, bottom: 734, left: 320, right: 410 },
          { width: 240, height: 84 },
          { width: 1200, height: 788 },
        ),
      ).toEqual({
        top: 620,
        left: 320,
        placement: 'top',
      })
    })

    it('clamps horizontally inside viewport edges for wide tooltips', () => {
      expect(
        resolveFloatingTooltipPosition(
          { top: 180, bottom: 204, left: 1050, right: 1140 },
          { width: 280, height: 80 },
          { width: 1200, height: 800 },
        ),
      ).toEqual({
        top: 210,
        left: 912,
        placement: 'bottom',
      })

      expect(
        resolveFloatingTooltipPosition(
          { top: 180, bottom: 204, left: -20, right: 60 },
          { width: 220, height: 80 },
          { width: 1200, height: 800 },
        ),
      ).toEqual({
        top: 210,
        left: 8,
        placement: 'bottom',
      })
    })

    it('respects top chrome clearance and picks the roomier side in tight viewports', () => {
      expect(
        resolveFloatingTooltipPosition(
          { top: 60, bottom: 84, left: 100, right: 180 },
          { width: 220, height: 90 },
          { width: 800, height: 150, topPadding: 40 },
        ),
      ).toEqual({
        top: 52,
        left: 100,
        placement: 'bottom',
      })

      expect(
        resolveFloatingTooltipPosition(
          { top: 110, bottom: 134, left: 100, right: 180 },
          { width: 220, height: 90 },
          { width: 800, height: 150, topPadding: 40 },
        ),
      ).toEqual({
        top: 40,
        left: 100,
        placement: 'top',
      })
    })

    it('handles non-finite coordinates defensively without returning NaN', () => {
      const pos = resolveFloatingTooltipPosition(
        { top: Number.NaN, bottom: Number.NaN, left: Number.POSITIVE_INFINITY, right: 0 },
        { width: Number.NaN, height: -10 },
        { width: 800, height: 600, topPadding: 40 },
      )
      expect(Number.isFinite(pos.top)).toBe(true)
      expect(Number.isFinite(pos.left)).toBe(true)
      expect(pos.top).toBeGreaterThanOrEqual(40)
      expect(pos.left).toBeGreaterThanOrEqual(8)
    })
  })

  describe('resolveVisibleHoveredModel', () => {
    it('returns null when nothing is hovered or the hovered model disappears from the Selected tab', () => {
      const visible = [
        { model: { id: 'deepseek-v4.1-Flash', enabled: true }, variant: 'v4.1-flash' },
      ]
      expect(resolveVisibleHoveredModel(null, visible)).toBeNull()
      expect(resolveVisibleHoveredModel('removed-model', visible)).toBeNull()
      expect(resolveVisibleHoveredModel('deepseek-v4.1-Flash', [])).toBeNull()
    })

    it('returns the live item reflecting updated enabled state when the model remains visible', () => {
      const initial = [
        { model: { id: 'deepseek-v4.1-Flash', enabled: true }, variant: 'v4.1-flash' },
      ]
      const toggled = [
        { model: { id: 'deepseek-v4.1-Flash', enabled: false }, variant: 'v4.1-flash' },
      ]
      expect(resolveVisibleHoveredModel('deepseek-v4.1-Flash', initial)?.model.enabled).toBe(true)
      expect(resolveVisibleHoveredModel('deepseek-v4.1-Flash', toggled)?.model.enabled).toBe(false)
    })
  })
})
