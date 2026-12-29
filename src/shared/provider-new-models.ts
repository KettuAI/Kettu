// Which of a provider's models go into the menu by themselves: the first ones of a large catalog,
// and the ones the provider adds later.

import { isModelMissingUpstream, type ModelProvider, type ProviderNewModels } from './providers'

/** Up to this many models, everything a provider offers fits into the menu. */
export const SMALL_CATALOG_MODELS = 30

/** How long a model counts as new. */
export const NEW_MODEL_MS = 7 * 24 * 60 * 60_000

/** What applies to a provider: the user's choice, else what suits its catalog and menu so far. */
export function newModelsPolicy(
  chosen: ProviderNewModels | null | undefined,
  catalog: { size: number; allTicked: boolean },
): ProviderNewModels {
  return chosen ?? (catalog.size <= SMALL_CATALOG_MODELS || catalog.allTicked ? 'all' : 'series')
}

/** `newModelsPolicy` for a provider as clients see it. */
export function providerNewModels(
  provider: Pick<ModelProvider, 'models' | 'newModels'>,
): ProviderNewModels {
  const listed = provider.models.filter((model) => !isModelMissingUpstream(model))
  return newModelsPolicy(provider.newModels, {
    size: listed.length,
    allTicked: listed.length > 0 && listed.every((model) => model.enabled),
  })
}

/** Whether a model a provider did not have before goes into the menu by itself. */
export function ticksNewModel(
  provider: Pick<ModelProvider, 'models' | 'modelsPicked' | 'newModels'>,
  id: string,
): boolean {
  const inMenu = provider.models.filter((model) => model.enabled).map((model) => model.id)
  if (provider.modelsPicked === true && inMenu.length === 0) return false
  const policy = providerNewModels(provider)
  return policy === 'all' || (policy === 'series' && continuesSeries(id, inMenu))
}

export interface ModelSeries {
  /** The name without its version, with the part before the last slash: `anthropic/claude-opus`. */
  key: string
  version: readonly number[]
}

/** Splits a model id into its series and its version, such as `claude-opus` and `[5, 6]`. */
export function modelSeries(id: string): ModelSeries {
  const slash = id.lastIndexOf('/')
  const prefix = id.slice(0, slash + 1).toLowerCase()
  const name = id
    .slice(slash + 1)
    .toLowerCase()
    .replace(/[-@]?(?:20\d{2}-\d{2}-\d{2}|20\d{6})(?=$|[-:])/, '')
  const version: number[] = []
  const words: string[] = []
  for (const part of name.split(/[-_ ]/)) {
    if (part === '') continue
    // Sizes such as 70b tell models of one series apart.
    if (/^\d+(?:\.\d+)?[bm]$/.test(part)) {
      words.push(part)
      continue
    }
    const match = /^([a-z]*?)(\d+(?:\.\d+)*)(.*)$/.exec(part)
    if (!match) {
      words.push(part)
      continue
    }
    for (const number of match[2]!.split('.')) version.push(Number(number))
    const rest = `${match[1]}${match[3]}`
    if (rest) words.push(rest)
  }
  return { key: prefix + words.join('-'), version }
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** Returns whether a model is a newer one of a series that `inMenu` already has. */
export function continuesSeries(id: string, inMenu: readonly string[]): boolean {
  const series = modelSeries(id)
  let found = false
  for (const other of inMenu) {
    const known = modelSeries(other)
    if (known.key !== series.key) continue
    if (compareVersions(series.version, known.version) <= 0) return false
    found = true
  }
  return found
}

/** The newest model of the same series among `ids`, to take the place of one that is gone. */
export function seriesSuccessor(id: string, ids: readonly string[]): string | null {
  const { key } = modelSeries(id)
  let best: { id: string; version: readonly number[] } | null = null
  for (const other of ids) {
    if (other === id) continue
    const series = modelSeries(other)
    if (series.key !== key) continue
    if (!best || compareVersions(series.version, best.version) > 0) {
      best = { id: other, version: series.version }
    }
  }
  return best?.id ?? null
}

/** The series people reach for first, in the order they are offered. */
const LEADING_SERIES: readonly RegExp[] = [
  /^claude-opus$/,
  /^claude-sonnet$/,
  /^gpt(?:-sol)?$/,
  /^gemini-pro$/,
  /^deepseek-v(?:-pro)?$/,
  /^(?:kimi-k|glm|qwen-max|grok|minimax-m)$/,
]

/**
 * The models of a large catalog that go into the menu when it is added, since hundreds at once
 * would bury the rest: the newest of the leading series, else the first ones listed.
 */
export function starterModelIds(ids: readonly string[], limit = 4): string[] {
  const picked: string[] = []
  for (const pattern of LEADING_SERIES) {
    if (picked.length >= limit) break
    let best: { id: string; version: readonly number[] } | null = null
    for (const id of ids) {
      const { key, version } = modelSeries(id)
      if (version.length === 0 || !pattern.test(key.slice(key.lastIndexOf('/') + 1))) continue
      const newer = best ? compareVersions(version, best.version) : 1
      // Of two names for one model, the shorter is the plain one.
      if (newer > 0 || (newer === 0 && id.length < best!.id.length)) best = { id, version }
    }
    if (best) picked.push(best.id)
  }
  return picked.length > 0 ? picked : ids.slice(0, limit)
}
