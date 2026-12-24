// What the lists say about a model. What the user set or the provider says comes first, and what
// the model's maker says fills in the rest; what nobody says is left out.

import { isFieldEdited } from '@shared/model-edits'
import type { ModelPrice, ModelReasoningLevel, ProviderModel } from '@shared/providers'

export interface ShownModelFacts {
  context: number | null
  maxOutput: number | null
  /** Null where nobody says. */
  reasoning: boolean | null
  levels: readonly ModelReasoningLevel[]
  /** Whether it reads images, or null where nobody says. */
  images: boolean | null
  price: ModelPrice | null
  /** The price is what the maker asks, and this provider may charge something else. */
  listPrice: boolean
}

export function shownModelFacts(model: ProviderModel): ShownModelFacts {
  const maker = model.makerFacts
  const reasoning = model.reasoning ?? maker?.reasoning ?? null
  // Levels the user left open are the harness's to choose, not the maker's to fill in.
  const levels =
    model.reasoningLevels ??
    (isFieldEdited(model, 'reasoning') ? undefined : maker?.reasoningLevels) ??
    []
  // A price the user took out stays out.
  const listPrice = !model.price && !model.priceCleared && maker?.price !== undefined
  return {
    context: model.contextWindow,
    maxOutput: model.maxOutputTokens ?? maker?.maxOutputTokens ?? null,
    reasoning,
    levels: reasoning ? levels.filter((level) => level !== 'none') : [],
    images: maker?.images ?? null,
    price: listPrice ? (maker?.price ?? null) : model.price,
    listPrice,
  }
}
