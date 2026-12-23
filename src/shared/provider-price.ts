// What an edit of a model says about its price. A model without one gets the provider's own at the
// next listing, unless the user took the price out.

import type { ModelPrice, ProviderModel } from './providers'

/** The model with the price the user left in its form: null when the fields are empty. */
export function withEditedPrice(model: ProviderModel, price: ModelPrice | null): ProviderModel {
  const next: ProviderModel = { ...model, price }
  if (price) delete next.priceCleared
  // One that had no price was not cleared, so the provider may still fill it in.
  else if (model.price) next.priceCleared = true
  return next
}

/**
 * Keeps `priceCleared` on edited models sent by a client that does not know it, such as a phone
 * ticking one. A model restored to the provider's data is no edit, and drops it.
 */
export function keepPriceCleared(
  models: readonly ProviderModel[],
  before: readonly ProviderModel[],
): ProviderModel[] {
  const cleared = new Set(before.filter((model) => model.priceCleared).map((model) => model.id))
  return models.map((model) =>
    cleared.has(model.id) && model.userModified && model.price === null
      ? { ...model, priceCleared: true }
      : model,
  )
}
