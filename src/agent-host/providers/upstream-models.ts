// Brings a provider's stored models in line with what the provider lists now.

import { isDeepStrictEqual } from 'node:util'
import {
  NEW_MODEL_MS,
  continuesSeries,
  newModelsPolicy,
  starterModelIds,
} from '@shared/provider-new-models'
import {
  PROVIDER_MAX_MODELS,
  type ProviderDiscoveredModel,
  type ProviderModel,
  type ProviderNewModels,
} from '@shared/providers'
import { agentModelsOf, isAgentModel, withPublicContext } from './model-facts'

/** How long a tick, or its absence, is remembered for a model the provider stopped listing. */
const MISSING_KEPT_MS = 14 * 24 * 60 * 60_000

export interface MergeUpstreamOptions {
  isLocal: boolean
  complete?: boolean
  /** The provider offers no model on purpose, so new ones arrive unticked too. */
  cleared?: boolean
  /** The user ticked or unticked a model, which makes the ticks theirs. */
  picked?: boolean
  newModels?: ProviderNewModels | null
  /** The key or the addresses changed since the last listing. */
  reconnected?: boolean
  now: number
}

/** Ends what lasts only for a while: being new, and being remembered while missing. */
function expired(model: ProviderModel, now: number): ProviderModel {
  if (!model.isNew && model.newSince === undefined) return model
  if (model.isNew && model.newSince !== undefined && now - model.newSince < NEW_MODEL_MS) {
    return model
  }
  const rest = { ...model }
  delete rest.isNew
  delete rest.newSince
  return rest
}

type ModelDetails = Pick<ProviderDiscoveredModel, 'id' | 'name' | 'contextWindow'> &
  Partial<ProviderModel>

/** Whether two states of a model agree on all that the user can edit, apart from the tick. */
function sameDetails(a: ModelDetails, b: ModelDetails): boolean {
  const details = (model: ModelDetails) => ({
    name: model.name ?? model.id,
    contextWindow: model.contextFilled ? null : model.contextWindow,
    price: model.price ?? null,
    priceCleared: model.priceCleared === true,
    reasoningLevels: model.reasoning ? (model.reasoningLevels ?? []) : null,
  })
  return isDeepStrictEqual(details(a), details(b))
}

/**
 * Marks the edited models of `models` whose details are still the provider's. Clients set
 * `userModified` for a tick as well, and need not know the mark.
 */
export function markOnlyTicked(
  models: readonly ProviderModel[],
  before: readonly ProviderModel[],
): ProviderModel[] {
  const beforeById = new Map(before.map((model) => [model.id, model]))
  return models.map((model) => {
    const next = { ...model }
    delete next.onlyTicked
    const last = beforeById.get(model.id)
    if (!next.userModified || !last || !sameDetails(next, last)) return next
    return last.userModified && !last.onlyTicked ? next : { ...next, onlyTicked: true }
  })
}

/**
 * Whether a model the provider stopped listing stays: one the user added or a preset has always,
 * one whose details the user edited until they delete it or connect to another catalog, and any
 * other synced one while its tick says something the user chose and may want back.
 */
function staysMissing(
  model: ProviderModel,
  options: MergeUpstreamOptions,
  policy: ProviderNewModels,
): boolean {
  if (model.source !== 'synced') return true
  // Another key or address has a catalog of its own.
  if (options.reconnected) return false
  if (model.userModified && !model.onlyTicked) return true
  if (model.missingSince !== undefined && options.now - model.missingSince >= MISSING_KEPT_MS) {
    return false
  }
  // What was in the menu may be in use, except that a proxy on this computer lists what it is
  // signed in to, which comes and goes. Of the rest, only what the user took out is remembered.
  return model.enabled
    ? policy !== 'all' || !options.isLocal
    : policy === 'all' && options.picked === true
}

/**
 * Reconciles a provider's stored models against a fresh `/v1/models` listing:
 * - A complete listing (the default) marks the models it lacks as `missingUpstream`, or removes
 *   them when nothing about them is worth keeping; a partial one leaves them as they are.
 * - Data on the models it has is refreshed unless the user edited them (`userModified`).
 * - Models it has for the first time are added, ticked as the provider's choice for new ones says.
 */
export function mergeUpstreamModels(
  currentModels: readonly ProviderModel[],
  listed: readonly ProviderDiscoveredModel[],
  options: MergeUpstreamOptions,
): { changed: boolean; models: ProviderModel[] } {
  const complete = options.complete !== false
  const missing = (model: ProviderModel): ProviderModel =>
    model.missingUpstream && model.missingSince !== undefined
      ? model
      : { ...model, missingUpstream: true, missingSince: options.now }

  if (listed.length === 0) {
    if (!complete || !options.isLocal) return { changed: false, models: [...currentModels] }
    const changed = currentModels.some((model) => !model.missingUpstream)
    return {
      changed,
      models: currentModels.map((model) => (model.missingUpstream ? model : missing(model))),
    }
  }

  const upstreamById = new Map<string, ProviderDiscoveredModel>()
  for (const item of agentModelsOf(listed)) {
    if (!upstreamById.has(item.id)) upstreamById.set(item.id, item)
  }
  const policy = newModelsPolicy(options.newModels, {
    size: complete ? upstreamById.size : Math.max(upstreamById.size, currentModels.length),
    allTicked: currentModels.length > 0 && currentModels.every((model) => model.enabled),
  })
  const inMenu = currentModels.filter((model) => model.enabled).map((model) => model.id)
  // Nobody chose yet, so the menu gets its first models here.
  const untouched = options.cleared !== true && options.picked !== true && inMenu.length === 0
  const starters =
    untouched && policy === 'series' ? new Set(starterModelIds([...upstreamById.keys()])) : null
  const ticked = (id: string): boolean => {
    if (options.cleared === true || policy === 'none') return false
    if (policy === 'all') return true
    return starters ? starters.has(id) : continuesSeries(id, inMenu)
  }

  const nextModels: ProviderModel[] = []
  for (const stored of currentModels) {
    const model = expired(stored, options.now)
    const match = upstreamById.get(model.id)
    if (!match) {
      // An earlier version listed the models no agent can run on.
      if (model.source === 'synced' && !isAgentModel(model.id)) continue
      if (!complete) nextModels.push(withPublicContext(model))
      else if (staysMissing(model, options, policy)) nextModels.push(missing(model))
      continue
    }
    const base = { ...model }
    delete base.missingUpstream
    delete base.missingSince
    if (!model.userModified) {
      if (match.name !== undefined) base.name = match.name
      if (match.maxOutputTokens !== undefined) base.maxOutputTokens = match.maxOutputTokens
      if (match.reasoning !== undefined) base.reasoning = match.reasoning
      if (match.reasoningLevels !== undefined) base.reasoningLevels = [...match.reasoningLevels]
      if (match.protocols !== undefined) base.protocols = [...match.protocols]
    }
    if (
      match.contextWindow !== null &&
      (!model.userModified || model.contextWindow === null || model.contextFilled)
    ) {
      base.contextWindow = match.contextWindow
      delete base.contextFilled
    }
    // A preset's own price list and what the user typed or took out stand.
    if (
      match.price &&
      !base.priceCleared &&
      (base.price === null || (base.source === 'synced' && !base.userModified))
    ) {
      base.price = { ...match.price }
    }
    // Earlier versions did not tell a tick from an edit.
    if (base.userModified && !base.onlyTicked && sameDetails(base, match)) base.onlyTicked = true
    if (untouched && ticked(base.id)) base.enabled = true
    nextModels.push(withPublicContext(base))
  }

  const existingIds = new Set(currentModels.map((model) => model.id))
  const first = currentModels.length === 0
  for (const discovered of upstreamById.values()) {
    if (existingIds.has(discovered.id)) continue
    if (nextModels.length >= PROVIDER_MAX_MODELS) break
    nextModels.push(
      withPublicContext({
        id: discovered.id,
        ...(discovered.name !== undefined ? { name: discovered.name } : {}),
        contextWindow: discovered.contextWindow,
        ...(discovered.maxOutputTokens !== undefined
          ? { maxOutputTokens: discovered.maxOutputTokens }
          : {}),
        ...(discovered.reasoning !== undefined ? { reasoning: discovered.reasoning } : {}),
        ...(discovered.reasoningLevels !== undefined
          ? { reasoningLevels: [...discovered.reasoningLevels] }
          : {}),
        ...(discovered.protocols !== undefined ? { protocols: [...discovered.protocols] } : {}),
        price: discovered.price ? { ...discovered.price } : null,
        enabled: ticked(discovered.id),
        // The first listing is the catalog itself, not news about it.
        ...(first ? {} : { isNew: true, newSince: options.now }),
        source: 'synced',
      }),
    )
  }

  const changed = JSON.stringify(nextModels) !== JSON.stringify(currentModels)
  return { changed, models: changed ? nextModels : [...currentModels] }
}
