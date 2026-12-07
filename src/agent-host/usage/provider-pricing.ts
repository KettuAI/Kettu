// Maps configured ModelProvider entries into per-token pricing tables for usage calculations.

import type { ModelProvider } from '@shared/providers'

/** One model's prices for a specific provider, in currency units per token. */
export interface ProviderModelPricing {
  model: string
  /** ISO 4217 currency code (e.g. 'CNY', 'USD'). */
  currency: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h?: number
}

/** Pricing rules for one configured provider. */
export interface ProviderPricingInfo {
  id: string
  /** Local loopback gateways have no API pricing and never fall back to the bundled price table. */
  local?: boolean
  currency?: string | null
  models: readonly ProviderModelPricing[]
}

const PER_MILLION = 1_000_000

/** Converts configured ModelProvider entries (prices per 1M tokens) into per-token pricing rules. */
export function providerPricingFromModels(
  providers: readonly ModelProvider[],
): ProviderPricingInfo[] {
  return providers.map((provider) => {
    const models: ProviderModelPricing[] = []
    if (!provider.isLocal) {
      for (const model of provider.models) {
        const price = model.price
        if (!price || !price.currency) continue
        models.push({
          model: model.id,
          currency: price.currency.toUpperCase(),
          input: price.input / PER_MILLION,
          output: price.output / PER_MILLION,
          cacheRead: (price.cacheRead ?? price.input) / PER_MILLION,
          cacheWrite: (price.cacheWrite ?? price.input) / PER_MILLION,
        })
      }
    }
    return {
      id: provider.id,
      local: provider.isLocal,
      currency: provider.currency,
      models,
    }
  })
}
