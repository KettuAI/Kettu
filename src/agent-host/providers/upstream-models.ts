// Brings a provider's stored models in line with what the provider lists now.

import {
  MODEL_EDIT_FIELDS,
  fieldValues,
  hasEditedFields,
  isUnset,
  modelEdits,
  sameField,
  withField,
  withModelEdits,
} from '@shared/model-edits'
import {
  NEW_MODEL_MS,
  continuesSeries,
  newModelsPolicy,
  starterModelIds,
} from '@shared/provider-new-models'
import {
  PROVIDER_MAX_MODELS,
  type ModelEdits,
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

/**
 * CLIProxyAPI lists its models that are not Claude's to Anthropic clients under this and the real
 * id backwards. Earlier versions of Kettu stored those next to the real ones.
 */
const DISGUISED_PREFIX = 'claude-fable-5-dd-'

/** The real id of a model listed under a disguised one, else null. */
function disguisedId(id: string): string | null {
  return id.startsWith(DISGUISED_PREFIX)
    ? [...id.slice(DISGUISED_PREFIX.length)].reverse().join('')
    : null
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
  if (hasEditedFields(model)) return true
  if (model.missingSince !== undefined && options.now - model.missingSince >= MISSING_KEPT_MS) {
    return false
  }
  // What was in the menu may be in use, except that a proxy on this computer lists what it is
  // signed in to, which comes and goes. Of the rest, only what the user took out is remembered.
  return model.enabled
    ? policy !== 'all' || !options.isLocal
    : policy === 'all' && options.picked === true
}

/** The model with what the provider says now about the fields the user did not edit. */
function refreshed(model: ProviderModel, match: ProviderDiscoveredModel): ProviderModel {
  const edits: ModelEdits = { ...modelEdits(model) }
  let base = { ...model }
  for (const field of MODEL_EDIT_FIELDS) {
    if (edits[field] === 'maybe') edits[field] = !sameField(model, match, field)
    const listed = fieldValues(match, field)
    const says =
      field === 'contextWindow'
        ? match.contextWindow !== null
        : field === 'price'
          ? Boolean(match.price)
          : Object.keys(listed).length > 0
    if (!says) continue
    if (edits[field]) base.reported = { ...base.reported, ...structuredClone(listed) }
    if (field === 'price') {
      // A preset's own price list and what the user typed or took out stand.
      if (base.priceCleared) continue
      if (base.price !== null && (base.source !== 'synced' || edits.price)) continue
    } else if (edits[field] && !isUnset(base, field)) continue
    base = withField(base, field, { ...fieldValues(base, field), ...structuredClone(listed) })
    if (field === 'contextWindow') delete base.contextFilled
  }
  if (match.maxOutputTokens !== undefined) base.maxOutputTokens = match.maxOutputTokens
  if (match.protocols !== undefined) base.protocols = [...match.protocols]
  return model.userModified || model.edits ? withModelEdits(base, edits) : base
}

/**
 * Reconciles a provider's stored models against a fresh `/v1/models` listing:
 * - A complete listing (the default) marks the models it lacks as `missingUpstream`, or removes
 *   them when nothing about them is worth keeping; a partial one leaves them as they are.
 * - Data on the models it has is refreshed, except for the fields the user edited.
 * - Models it has for the first time are added, ticked as the provider's choice for new ones says.
 * - Disguised ids go once the real ones are listed, and a tick the user gave one with them.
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
  /** The listed model that `id` is a disguise of, else null. */
  const disguised = (id: string): string | null => {
    const real = disguisedId(id)
    return real !== null && upstreamById.has(real) ? real : null
  }
  for (const id of upstreamById.keys()) if (disguised(id) !== null) upstreamById.delete(id)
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

  // Where new models are ticked by themselves, a tick on a disguise is no choice of the user's.
  const tickedDisguised = new Set(
    policy === 'all' ? [] : inMenu.map(disguised).filter((id) => id !== null),
  )

  const nextModels: ProviderModel[] = []
  for (const stored of currentModels) {
    const model = expired(stored, options.now)
    const match = upstreamById.get(model.id)
    if (!match) {
      // An earlier version listed the models no agent can run on.
      if (model.source === 'synced' && !isAgentModel(model.id)) continue
      if (model.source === 'synced' && !hasEditedFields(model) && disguised(model.id)) continue
      if (!complete) nextModels.push(withPublicContext(model))
      else if (staysMissing(model, options, policy)) nextModels.push(missing(model))
      continue
    }
    const base = refreshed(model, match)
    delete base.missingUpstream
    delete base.missingSince
    if ((untouched && ticked(base.id)) || tickedDisguised.has(base.id)) base.enabled = true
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
        enabled: ticked(discovered.id) || tickedDisguised.has(discovered.id),
        // The first listing is the catalog itself, not news about it.
        ...(first ? {} : { isNew: true, newSince: options.now }),
        source: 'synced',
      }),
    )
  }

  const changed = JSON.stringify(nextModels) !== JSON.stringify(currentModels)
  return { changed, models: changed ? nextModels : [...currentModels] }
}
