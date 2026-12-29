// What public model data says about a model whose provider lists only its name: how much context it
// takes, whether an agent can use it at all, and what its maker says about it.

import type { ModelMakerFacts, ProviderDiscoveredModel, ProviderModel } from '@shared/providers'
import snapshot from './model-facts.json'
import { NON_CHAT_MODEL_RE } from './probe'
import { modelFactKey, type PublicModelData } from './public-model-data'

/** What this version was released with. */
export const BUNDLED_MODEL_DATA = snapshot as PublicModelData

const indexed = (data: PublicModelData) => ({
  context: new Map(Object.entries(data.context)),
  makers: new Map(Object.entries(data.models)),
  notChat: new Set(data.notChat),
})
let known = indexed(BUNDLED_MODEL_DATA)

/** Goes by `data` from here on; `model-facts-feed.ts` reads it. */
export function adoptModelData(data: PublicModelData): void {
  known = indexed(data)
}

function lookUpKey<T>(data: ReadonlyMap<string, T>, key: string): T | null {
  // Services write a version as `4-5` or `4.5`.
  return (
    data.get(key) ??
    data.get(key.replace(/(\d)-(?=\d(?:-|$))/g, '$1.')) ??
    data.get(key.replace(/(\d)\.(?=\d)/g, '$1-')) ??
    null
  )
}

function lookUp<T>(data: ReadonlyMap<string, T>, id: string): T | null {
  const key = modelFactKey(id)
  const direct = lookUpKey(data, key)
  if (direct !== null) return direct
  // Routed relay ids like `cn:deepseek-v4.1-flash` carry a channel prefix before `:`.
  let colon = key.indexOf(':')
  while (colon > 0 && colon < key.length - 1) {
    const hit = lookUpKey(data, key.slice(colon + 1))
    if (hit !== null) return hit
    colon = key.indexOf(':', colon + 1)
  }
  return null
}

/** The context length public data gives for a model, or null when it does not know the name. */
export function publicContextWindow(id: string): number | null {
  return lookUp(known.context, id)
}

/** What a model's maker says about it, or null when public data does not know the name. */
export function makerFacts(id: string): ModelMakerFacts | null {
  const entry = lookUp(known.makers, id)
  if (!entry) return null
  // A service's free variant of a model does not cost what the maker asks for it.
  const price = /:free$/i.test(id.trim()) ? undefined : entry.price
  return {
    ...(price ? { price: { currency: 'USD', ...price } } : {}),
    ...(entry.maxOutput !== undefined ? { maxOutputTokens: entry.maxOutput } : {}),
    ...(entry.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
    ...(entry.levels ? { reasoningLevels: entry.levels } : {}),
    ...(entry.images !== undefined ? { images: entry.images } : {}),
  }
}

/** The model as clients get it: with what its maker says, which is never stored. */
export function withMakerFacts<T extends { id: string; makerFacts?: ModelMakerFacts }>(
  model: T,
): T {
  const said = makerFacts(model.id)
  return said ? { ...model, makerFacts: said } : model
}

/** Whether an agent can run on the model: not one for images, video, speech, embeddings or ranking. */
export function isAgentModel(id: string): boolean {
  const key = modelFactKey(id)
  if (known.notChat.has(key)) return false
  return known.context.has(key) || !NON_CHAT_MODEL_RE.test(id)
}

/** Whether public data has the name at all. */
export function isKnownModel(id: string): boolean {
  return (
    publicContextWindow(id) !== null ||
    lookUp(known.makers, id) !== null ||
    known.notChat.has(modelFactKey(id))
  )
}

/** The listed models an agent can run on, or all of them when that would leave none. */
export function agentModelsOf(
  models: readonly ProviderDiscoveredModel[],
): readonly ProviderDiscoveredModel[] {
  const kept = models.filter((model) => isAgentModel(model.id))
  return kept.length > 0 ? kept : models
}

/** Adds the context length public data gives where neither the provider nor the user said one. */
export function withPublicContext<
  T extends Pick<ProviderModel, 'id' | 'contextWindow' | 'contextFilled'>,
>(model: T): T {
  if (model.contextWindow !== null && !model.contextFilled) return model
  const contextWindow = publicContextWindow(model.id)
  if (contextWindow === model.contextWindow) return model
  const next: T = { ...model, contextWindow }
  if (contextWindow === null) delete next.contextFilled
  else next.contextFilled = true
  return next
}

/** A model a client or a plugin sent back, as it is stored. */
export function storedModel(model: ProviderModel): ProviderModel {
  const kept = { ...model }
  delete kept.makerFacts
  delete kept.codexKeepsWindow
  if (kept.source === 'custom') {
    delete kept.missingUpstream
    delete kept.missingSince
  }
  return withPublicContext(kept)
}

/** Stored models as this version shows them: without the ones no agent can run on. */
export function knownModels(models: readonly ProviderModel[]): ProviderModel[] {
  const kept = models.filter((model) => model.source !== 'synced' || isAgentModel(model.id))
  return (kept.length > 0 ? kept : models).map((model) => withPublicContext(model))
}

/**
 * The window Claude Code's settings give `model`, unless public data knows it. They hold one size
 * for every model Claude Code does not know, so a gateway writes the largest of all it offers.
 */
export function importedClaudeWindow(
  env: Readonly<Record<string, unknown>>,
  model: string | null,
): number | null {
  if (!model || publicContextWindow(model) !== null) return null
  for (const name of ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW']) {
    const size = Number(env[name] ?? Number.NaN)
    if (Number.isSafeInteger(size) && size > 0) return size
  }
  return null
}
