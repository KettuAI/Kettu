// Grouping and lookup helpers for Antigravity (`agy acp`) third-party model providers that list
// effort-suffixed Gemini model IDs (e.g. `omnigravity/gemini-4-neon-high`, `-xhigh`, `-medium`,
// `-low`). When `agy acp` receives >= 2 effort variants of a supported Gemini family without the
// bare base ID, it merges them under `<prefix/><family>` with a `thought_level` option.

import type { ModelReasoningLevel, ProviderModel, ProviderModelSelection } from './providers'
import { offeredProviderModels } from './providers'
import type { HarnessId } from './thread'

/**
 * Gemini model families whose effort-suffixed gateway IDs `agy acp` groups under the base model
 * ID with a separate `thought_level` selector (preserving any leading vendor prefix).
 */
const ANTIGRAVITY_GROUPED_FAMILY_LEVELS: Readonly<Record<string, readonly ModelReasoningLevel[]>> =
  {
    'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-helium': ['low', 'medium', 'high', 'xhigh'],
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-argon': ['low', 'medium', 'high'],
    'gemini-3.8-flash': ['low', 'medium', 'high'],
  }

export interface ParsedAntigravityEffortVariant {
  baseId: string
  family: string
  level: ModelReasoningLevel
  allowed: readonly ModelReasoningLevel[]
}

export interface AntigravityListedEffortGroup {
  baseId: string
  levels: ModelReasoningLevel[]
  /** The effort level encoded in the queried model ID when it was a suffixed variant, else null. */
  matchedLevel: ModelReasoningLevel | null
  defaultVariantId: string
  variantIds: string[]
}

function familyOf(baseId: string): string {
  const slash = baseId.lastIndexOf('/')
  return slash >= 0 ? baseId.slice(slash + 1) : baseId
}

/**
 * Parses an effort-suffixed Antigravity gateway model ID (e.g. `omnigravity/gemini-4-neon-high`
 * or `gemini-4-carbon-low`) into its base model ID and effort level. Case-sensitive to match `agy`.
 */
export function parseAntigravityEffortVariant(
  modelId: string | null | undefined,
): ParsedAntigravityEffortVariant | null {
  if (!modelId) return null
  const trimmed = modelId.trim()
  const dash = trimmed.lastIndexOf('-')
  if (dash <= 0 || dash === trimmed.length - 1) return null
  const baseId = trimmed.slice(0, dash)
  const level = trimmed.slice(dash + 1) as ModelReasoningLevel
  const family = familyOf(baseId)
  const allowed = ANTIGRAVITY_GROUPED_FAMILY_LEVELS[family]
  if (!allowed || !allowed.includes(level)) return null
  return { baseId, family, level, allowed }
}

/**
 * Resolves the `agy acp` grouped effort metadata when a provider explicitly lists >= 2 effort
 * variants of the same base model without also listing the bare base ID (which disables `agy`
 * grouping). Returns `null` when the model is not part of a grouped effort family.
 */
export function antigravityListedEffortGroup(
  models: readonly (Pick<ProviderModel, 'id'> & { enabled?: boolean })[] | null | undefined,
  modelId: string | null | undefined,
): AntigravityListedEffortGroup | null {
  if (!models || models.length < 2 || !modelId) return null
  const trimmed = modelId.trim()
  if (!trimmed) return null
  const parsed = parseAntigravityEffortVariant(trimmed)
  let baseId: string
  let allowed: readonly ModelReasoningLevel[]
  let matchedLevel: ModelReasoningLevel | null
  if (parsed) {
    baseId = parsed.baseId
    allowed = parsed.allowed
    matchedLevel = parsed.level
  } else {
    const familyLevels = ANTIGRAVITY_GROUPED_FAMILY_LEVELS[familyOf(trimmed)]
    if (!familyLevels) return null
    baseId = trimmed
    allowed = familyLevels
    matchedLevel = null
  }
  const active = models.filter((model) => model.enabled !== false)
  // Mixing the bare base ID with its suffixed variants cancels `agy acp` grouping.
  if (active.some((model) => model.id.trim() === baseId)) return null
  const byLevel = new Map<ModelReasoningLevel, string>()
  const listedVariantIds: string[] = []
  for (const model of active) {
    const variant = parseAntigravityEffortVariant(model.id)
    if (!variant || variant.baseId !== baseId) continue
    if (!byLevel.has(variant.level)) {
      byLevel.set(variant.level, model.id)
      listedVariantIds.push(model.id)
    }
  }
  const levels = allowed.filter((level) => byLevel.has(level))
  if (levels.length < 2) return null
  if (matchedLevel !== null && !byLevel.has(matchedLevel)) return null
  const defaultVariantId = byLevel.get('medium') ?? byLevel.get('high') ?? listedVariantIds[0]!
  return {
    baseId,
    levels,
    matchedLevel,
    defaultVariantId,
    variantIds: levels.map((level) => byLevel.get(level)!),
  }
}

function stripEffortSuffixFromName(
  name: string | undefined,
  variantId: string,
  baseId: string,
  level: string,
): string {
  const trimmed = name?.trim()
  if (!trimmed || trimmed === variantId) return baseId
  const escaped = level.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stripped = trimmed
    .replace(new RegExp(`\\s*\\(${escaped}\\)$`, 'i'), '')
    .replace(new RegExp(`(?:\\s*[-:/]\\s*|\\s+)${escaped}$`, 'i'), '')
    .trim()
  return stripped || baseId
}

/**
 * Collapses provider-listed effort-suffixed Antigravity variants into a single catalog model entry
 * backed by one real provider-listed variant ID (the active variant if currently selected, else
 * the canonical default variant), with a clean base display name and the grouped effort levels.
 */
export function groupAntigravityProviderModels<
  T extends Pick<ProviderModel, 'id' | 'name'> & {
    enabled?: boolean
    reasoning?: boolean
    reasoningLevels?: readonly ModelReasoningLevel[]
  },
>(models: readonly T[], activeModelId?: string | null): T[] {
  if (models.length < 2) return [...models]
  const emittedBases = new Set<string>()
  const out: T[] = []
  for (const model of models) {
    const variant = parseAntigravityEffortVariant(model.id)
    if (!variant) {
      out.push(model)
      continue
    }
    const group = antigravityListedEffortGroup(models, model.id)
    if (!group) {
      out.push(model)
      continue
    }
    if (emittedBases.has(group.baseId)) continue
    emittedBases.add(group.baseId)
    const activeMatch =
      activeModelId && group.variantIds.includes(activeModelId)
        ? models.find((candidate) => candidate.id === activeModelId)
        : undefined
    const chosen =
      activeMatch ?? models.find((candidate) => candidate.id === group.defaultVariantId) ?? model
    const chosenVariant = parseAntigravityEffortVariant(chosen.id)
    const cleanName = stripEffortSuffixFromName(
      chosen.name,
      chosen.id,
      group.baseId,
      chosenVariant?.level ?? variant.level,
    )
    out.push({
      ...chosen,
      name: cleanName,
      reasoning: true,
      reasoningLevels: group.levels,
    })
  }
  return out
}

/**
 * Returns the provider's offered models for `harnessId`, collapsing `agy acp` effort-suffixed
 * model groups into a single catalog entry for Antigravity while leaving other harnesses untouched.
 */
export function offeredProviderModelsForHarness(
  harnessId: HarnessId | null | undefined,
  provider: ProviderModelSelection,
  activeModelId?: string | null,
): ProviderModel[] {
  const offered = offeredProviderModels(provider)
  return harnessId === 'antigravity'
    ? groupAntigravityProviderModels(offered, activeModelId)
    : offered
}
