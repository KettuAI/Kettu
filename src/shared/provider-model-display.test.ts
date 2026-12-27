import { describe, expect, it } from 'vitest'
import {
  currencySymbolPrefix,
  formatContextWindowCompact,
  formatInlineModelPrice,
  formatModelPriceAmount,
  modelIdNamespace,
  resolveFloatingTooltipPosition,
  resolveModelOrigins,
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

  describe('resolveModelOrigins', () => {
    const row = (
      sourceName: string,
      modelId: string,
      displayName: string,
      sourceId = sourceName,
      sourceHint?: string,
    ) => ({
      key: `${sourceId}:${modelId}`,
      displayName,
      modelId,
      sourceId,
      sourceName,
      ...(sourceHint ? { sourceHint } : {}),
    })
    const read = (items: ReturnType<typeof row>[]): string[] =>
      [...resolveModelOrigins(items).values()].map(({ source, upstream }) =>
        [source, upstream].filter(Boolean).join(' · '),
      )

    it('names the source and the upstream of every model of a gateway with several (#11168)', () => {
      const items = [
        row('Magpie', 'opencode/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
        row('Magpie', 'workbuddy/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
        row('Magpie', 'workbuddy/minimax-m4', 'MiniMax-M4'),
        row('Magpie', 'auto', 'Auto'),
        row('DeepSeek', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'),
      ]
      expect(read(items)).toEqual([
        'Magpie · opencode',
        'Magpie · workbuddy',
        'Magpie · workbuddy',
        'Magpie',
        'DeepSeek',
      ])
      // A model reads the same whichever others are listed.
      expect(read(items.slice(2))).toEqual(['Magpie · workbuddy', 'Magpie', 'DeepSeek'])
    })

    it("names an upstream by its source's own word for it (#12789)", () => {
      const said = (upstreamName: string, ...of: Parameters<typeof row>) => ({
        ...row(...of),
        upstreamName,
      })
      expect(
        read([
          said('ChatGPT', 'magpie', 'magpie/codex/gpt-6.1-terra', 'GPT-6.1 Terra'),
          said('Google Gemini', 'magpie', 'magpie/google/models/gemini-4-neon', 'Gemini 4 Neon'),
          said('routing group', 'magpie', 'opus', 'DeepSeek V4.1 Flash (Opus)'),
          row('magpie', 'magpie/workbuddy/kimi-k3', 'Kimi K3'),
          said('ChatGPT', 'Relay', 'codex/gpt-6.1-terra', 'GPT-6.1 Terra'),
          said('ChatGPT', 'Relay', 'codex/gpt-6.1-sol', 'GPT-6.1 Sol'),
        ]),
      ).toEqual([
        'magpie · ChatGPT',
        'magpie · Google Gemini',
        'magpie · routing group',
        'magpie · workbuddy',
        'Relay',
        'Relay',
      ])
    })

    it('leaves out the upstream of a source with one', () => {
      expect(
        read([
          row('Fireworks', 'accounts/fireworks/models/glm-5', 'GLM-5'),
          row('Fireworks', 'accounts/fireworks/models/kimi-k3', 'Kimi K3'),
          row('Claude Ultra', 'claude-opus-5-6', 'Opus 5.6', ''),
          row('OpenRouter', 'openrouter/anthropic/claude-opus-5.6', 'Opus 5.6'),
          row('OpenRouter', 'openrouter/z-ai/glm-5', 'GLM-5'),
        ]),
      ).toEqual([
        'Fireworks',
        'Fireworks',
        'Claude Ultra',
        'OpenRouter · anthropic',
        'OpenRouter · z-ai',
      ])
    })

    it('tells apart models of one name and one upstream or source', () => {
      expect(
        read([
          row('Magpie', 'qoder/m4-fast', 'MiniMax-M4'),
          row('Magpie', 'qoder/m4-pro', 'MiniMax-M4'),
          row('Magpie', 'wb/m4', 'MiniMax-M4'),
          row('Proxy', 'glm-5', 'GLM-5', 'p1', 'a.example.com'),
          row('proxy', 'glm-5', 'GLM-5', 'p2', 'b.example.com'),
          row('Relay', 'glm-5', 'GLM-5', 'r1', 'c.example.com'),
          row('Relay', 'glm-5', 'GLM-5', 'r2', 'c.example.com'),
        ]),
      ).toEqual([
        'Magpie · qoder/m4-fast',
        'Magpie · qoder/m4-pro',
        'Magpie · wb',
        'Proxy · a.example.com',
        'proxy · b.example.com',
        'Relay · r1',
        'Relay · r2',
      ])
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
})
