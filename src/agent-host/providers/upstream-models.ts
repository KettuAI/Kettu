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
  type ProviderSyncApplyInput,
} from '@shared/providers'
import { realModelId, withRealIds, withoutRedundantDisguisedIds } from './disguised-ids'
import { agentModelsOf, isAgentModel, storedModel, withPublicContext } from './model-facts'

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

/** Removes any stale `missingUpstream` state (e.g. custom models saved by an earlier version). */
function clearMissing(model: ProviderModel): ProviderModel {
  if (!model.missingUpstream && model.missingSince === undefined) return model
  const rest = { ...model }
  delete rest.missingUpstream
  delete rest.missingSince
  return rest
}

/**
 * Whether a preset or synced model the provider stopped listing stays: a preset always, a synced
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
 * - Disguised ids give way to the real ones once those are listed; `renamed` has the new by the old.
 */
export function mergeUpstreamModels(
  storedModels: readonly ProviderModel[],
  listed: readonly ProviderDiscoveredModel[],
  options: MergeUpstreamOptions,
): { changed: boolean; models: ProviderModel[]; renamed: Readonly<Record<string, string>> } {
  const complete = options.complete !== false
  const missing = (model: ProviderModel): ProviderModel =>
    model.missingUpstream && model.missingSince !== undefined
      ? model
      : { ...model, missingUpstream: true, missingSince: options.now }

  if (listed.length === 0) {
    if (!complete || !options.isLocal) {
      const models = storedModels.map((model) =>
        model.source === 'custom' ? clearMissing(model) : model,
      )
      const changed = models.some((model, index) => model !== storedModels[index])
      return { changed, models: changed ? models : [...storedModels], renamed: {} }
    }
    const models = storedModels.map((model) =>
      model.source === 'custom'
        ? clearMissing(model)
        : model.missingUpstream
          ? model
          : missing(model),
    )
    const changed = models.some((model, index) => model !== storedModels[index])
    return { changed, models: changed ? models : [...storedModels], renamed: {} }
  }

  const upstreamById = new Map<string, ProviderDiscoveredModel>()
  for (const item of agentModelsOf(withoutRedundantDisguisedIds(listed))) {
    if (!upstreamById.has(item.id)) upstreamById.set(item.id, item)
  }
  const policy = newModelsPolicy(options.newModels, {
    size: complete ? upstreamById.size : Math.max(upstreamById.size, storedModels.length),
    allTicked: storedModels.length > 0 && storedModels.every((model) => model.enabled),
  })
  const { models: currentModels, renamed } = withRealIds(
    storedModels,
    (id) => upstreamById.has(id),
    policy === 'all',
  )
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
      // Manually added models exist precisely because `/v1/models` may not advertise them.
      if (model.source === 'custom') {
        nextModels.push(withPublicContext(clearMissing(model)))
        continue
      }
      if (!complete) nextModels.push(withPublicContext(model))
      else if (staysMissing(model, options, policy)) nextModels.push(missing(model))
      continue
    }
    const base = refreshed(model, match)
    delete base.missingUpstream
    delete base.missingSince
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

  const changed = JSON.stringify(nextModels) !== JSON.stringify(storedModels)
  return { changed, models: changed ? nextModels : [...storedModels], renamed }
}

/**
 * Computes a manual model-sync diff while migrating any pre-existing stored disguised ids whose
 * real ids are now listed upstream, so references can be updated instead of stranded.
 */
export function reconcileModelSync(
  storedModels: readonly ProviderModel[],
  upstream: readonly ProviderDiscoveredModel[],
  options: { complete: boolean; newModels?: ProviderNewModels | null; checkedAt: number },
): {
  models: ProviderModel[]
  modelsChanged: boolean
  renamed: Readonly<Record<string, string>>
  upstreamCount: number
  added: ProviderDiscoveredModel[]
  missing: string[]
  unchanged: string[]
} {
  const listed = agentModelsOf(withoutRedundantDisguisedIds(upstream)).map((model) =>
    withPublicContext(model),
  )
  const upstreamIds = new Set(listed.map((model) => model.id))
  const policy = newModelsPolicy(options.newModels, {
    size: options.complete ? upstreamIds.size : Math.max(upstreamIds.size, storedModels.length),
    allTicked: storedModels.length > 0 && storedModels.every((model) => model.enabled),
  })
  const { models: migrated, renamed } = withRealIds(
    storedModels,
    (id) => upstreamIds.has(id),
    policy === 'all',
  )

  const currentIds = new Set(migrated.map((model) => model.id))
  const added = listed.filter((model) => !currentIds.has(model.id))
  const missing: string[] = []
  const unchanged: string[] = []
  for (const model of migrated) {
    if (upstreamIds.has(model.id)) {
      unchanged.push(model.id)
    } else if (options.complete && model.source !== 'custom') {
      missing.push(model.id)
    }
  }

  let modelsChanged = Object.keys(renamed).length > 0
  const models = migrated.map((model) => {
    const copy = structuredClone(model)
    if (upstreamIds.has(copy.id) || copy.source === 'custom') {
      if (copy.missingUpstream || copy.missingSince !== undefined) {
        delete copy.missingUpstream
        delete copy.missingSince
        modelsChanged = true
      }
    } else if (options.complete && !copy.missingUpstream) {
      copy.missingUpstream = true
      copy.missingSince = options.checkedAt
      modelsChanged = true
    }
    return copy
  })

  return {
    models,
    modelsChanged,
    renamed,
    upstreamCount: listed.length,
    added,
    missing,
    unchanged,
  }
}

/**
 * Applies a manual sync add/remove selection without introducing disguised ids alongside their
 * real ids, and returns any disguised->real renames so callers can migrate existing references.
 */
export function applySyncedModels(
  currentModels: readonly ProviderModel[],
  input: Pick<ProviderSyncApplyInput, 'add' | 'remove'>,
  newModels?: ProviderNewModels | null,
): { models: ProviderModel[]; renamed: Readonly<Record<string, string>> } {
  const removeSet = new Set(input.remove ?? [])
  const kept = currentModels.filter((model) => !removeSet.has(model.id))
  const candidateIds = new Set<string>([
    ...kept.map((model) => model.id),
    ...(input.add ?? []).map((model) => model.id),
  ])
  const existingIds = new Set(kept.map((model) => model.id))
  const combined = [...kept]

  for (const model of input.add ?? []) {
    const real = realModelId(model.id)
    if (real !== null && candidateIds.has(real)) continue
    if (!existingIds.has(model.id)) {
      combined.push(storedModel(structuredClone(model)))
      existingIds.add(model.id)
    }
  }

  const combinedIds = new Set(combined.map((model) => model.id))
  const policy = newModelsPolicy(newModels, {
    size: combinedIds.size,
    allTicked: currentModels.length > 0 && currentModels.every((model) => model.enabled),
  })
  const { models: collapsed, renamed } = withRealIds(
    combined,
    (id) => combinedIds.has(id),
    policy === 'all',
  )
  const finalIds = new Set(collapsed.map((model) => model.id))
  for (const model of currentModels) {
    if (!removeSet.has(model.id)) continue
    const real = realModelId(model.id)
    if (real !== null && finalIds.has(real) && !Object.hasOwn(renamed, model.id)) {
      renamed[model.id] = real
    }
  }

  return { models: [...collapsed], renamed }
}
