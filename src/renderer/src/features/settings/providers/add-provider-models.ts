// What a provider that is being added starts with in the menu.

import { SMALL_CATALOG_MODELS, starterModelIds } from '@shared/provider-new-models'
import type { ProviderModel, ProviderPreset, ProviderTestResult } from '@shared/providers'

type FoundModel = ProviderTestResult['models'][number]

export function presetModels(preset: ProviderPreset): ProviderModel[] {
  return preset.models.map((model) => ({
    ...model,
    enabled: model.recommended === true,
    source: 'preset',
  }))
}

function foundModel(found: FoundModel): ProviderModel {
  return {
    id: found.id,
    ...(found.name ? { name: found.name } : {}),
    contextWindow: found.contextWindow,
    ...(found.contextFilled ? { contextFilled: true } : {}),
    ...(found.maxOutputTokens !== undefined ? { maxOutputTokens: found.maxOutputTokens } : {}),
    ...(found.reasoning !== undefined ? { reasoning: found.reasoning } : {}),
    ...(found.reasoningLevels ? { reasoningLevels: found.reasoningLevels } : {}),
    ...(found.protocols ? { protocols: found.protocols } : {}),
    price: found.price ?? null,
    ...(found.makerFacts ? { makerFacts: found.makerFacts } : {}),
    enabled: false,
    source: 'synced',
  }
}

/** Everything a small catalog has; of a large one, what the preset recommends or people use most. */
function tickStarters(models: ProviderModel[], found: readonly FoundModel[]): ProviderModel[] {
  if (models.length <= SMALL_CATALOG_MODELS) {
    const offered = new Set(found.map((model) => model.id))
    // A preset may name a model this key does not get.
    return models.map((model) => ({
      ...model,
      enabled: model.enabled || offered.size === 0 || offered.has(model.id),
    }))
  }
  if (models.some((model) => model.enabled)) return models
  const starters = new Set(starterModelIds(models.map((model) => model.id)))
  return models.map((model) => (starters.has(model.id) ? { ...model, enabled: true } : model))
}

/**
 * The models once `found` was read. `before` keeps the ones an import link named, which are the ones
 * wanted, and the ticks the user has set.
 */
export function modelsAfterConnect(
  preset: ProviderPreset | null,
  before: readonly ProviderModel[],
  found: readonly FoundModel[],
  picked: boolean,
): ProviderModel[] {
  const foundById = new Map(found.map((model) => [model.id, foundModel(model)]))
  const named = preset
    ? []
    : before
        .filter((model) => model.source === 'custom')
        .map((model) => ({
          ...foundById.get(model.id),
          ...model,
          contextWindow: model.contextWindow ?? foundById.get(model.id)?.contextWindow ?? null,
        }))
  const known = preset
    ? presetModels(preset).map((model) => ({
        ...model,
        price: model.price ?? foundById.get(model.id)?.price ?? null,
        makerFacts: foundById.get(model.id)?.makerFacts,
      }))
    : named
  const ids = new Set(known.map((model) => model.id))
  const all = [...known, ...[...foundById.values()].filter((model) => !ids.has(model.id))]
  if (picked) {
    const ticks = new Map(before.map((model) => [model.id, model.enabled]))
    return all.map((model) => ({ ...model, enabled: ticks.get(model.id) ?? model.enabled }))
  }
  return named.length > 0 ? all : tickStarters(all, found)
}
