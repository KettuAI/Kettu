import { describe, expect, it } from 'vitest'
import { withEditedPrice } from './provider-price'
import type { ProviderModel } from './providers'

const PRICE = { currency: 'USD', input: 3, output: 15 }
const model = (overrides: Partial<ProviderModel> = {}): ProviderModel => ({
  id: 'm',
  contextWindow: null,
  price: null,
  enabled: true,
  source: 'synced',
  ...overrides,
})

describe('the price of an edited model (#9904)', () => {
  it('is marked as taken out only when there was one', () => {
    const cleared = withEditedPrice(model({ price: PRICE }), null)
    expect(cleared).toMatchObject({ price: null, priceCleared: true })
    // Saving another field afterwards keeps the mark, and setting a price ends it.
    expect(withEditedPrice(cleared, null).priceCleared).toBe(true)
    expect(withEditedPrice(cleared, PRICE)).toEqual(model({ price: PRICE }))
    // Editing the name of a model without a price says nothing about its price.
    expect(withEditedPrice(model(), null)).toEqual(model())
  })
})
