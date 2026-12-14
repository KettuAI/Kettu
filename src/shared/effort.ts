// The effort a session keeps when its model changes: the same level when the new model offers it,
// else the nearest lower one it offers, else none, so the new model's own default applies.

import type { ConfigOption } from './thread'

// The levels agents name alike, from least to most.
const EFFORT_ORDER: readonly string[] = [
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]

const LOW_EFFORT_RANK = EFFORT_ORDER.indexOf('low')
const MEDIUM_EFFORT_RANK = EFFORT_ORDER.indexOf('medium')
const DEFAULT_EFFORT_VALUE = 'default'

/**
 * The level of `offered` that `wanted` carries to: itself, or the highest offered level below it.
 * Null when there is none, or `wanted` is not a level Kettu can rank.
 */
export function carriedEffort(offered: readonly string[], wanted: string): string | null {
  if (offered.includes(wanted)) return wanted
  const rank = EFFORT_ORDER.indexOf(wanted)
  if (rank < 0) return null
  let best: string | null = null
  let bestRank = -1
  for (const level of offered) {
    const at = EFFORT_ORDER.indexOf(level)
    if (at >= 0 && at < rank && at > bestRank) {
      best = level
      bestRank = at
    }
  }
  return best
}

/** `carriedEffort` on a model's level option; null for a model that offers none. */
export function carriedLevel(level: ConfigOption | undefined, wanted: string): string | null {
  const offered = level?.type === 'select' ? (level.choices ?? []).map((c) => c.value) : []
  return carriedEffort(offered, wanted)
}

/**
 * The lowest effort level of `offered` that Kettu can rank (`none` through `ultra`), or null when
 * none of `offered` is ranked.
 */
export function lowestEffort(offered: readonly string[]): string | null {
  let best: string | null = null
  let bestRank = Infinity
  for (const level of offered) {
    const rank = EFFORT_ORDER.indexOf(level)
    if (rank >= 0 && rank < bestRank) {
      best = level
      bestRank = rank
    }
  }
  return best
}

/**
 * The target effort level to switch to when minimizing reasoning effort on a lightweight fork, or
 * null when `current` is already at or below every safer offered level.
 */
export function loweredEffort(offered: readonly string[], current: string | null): string | null {
  const best = lowestEffort(offered)
  const bestRank = best !== null ? EFFORT_ORDER.indexOf(best) : -1
  if (current === null) return best
  const currentRank = EFFORT_ORDER.indexOf(current)
  if (currentRank >= 0) {
    if (best !== null && bestRank < currentRank) {
      // When every ranked variant is `high` or above and `'default'` is offered (e.g. OpenCode),
      // drop the variant back to `'default'` instead of keeping `'high'`.
      if (bestRank > MEDIUM_EFFORT_RANK && offered.includes(DEFAULT_EFFORT_VALUE)) {
        return DEFAULT_EFFORT_VALUE
      }
      return best
    }
    if (currentRank > MEDIUM_EFFORT_RANK && offered.includes(DEFAULT_EFFORT_VALUE)) {
      return DEFAULT_EFFORT_VALUE
    }
    return null
  }
  // Unranked `current` (such as OpenCode's `'default'`): only move down to an explicit low or
  // minimal/off/none tier so `'default'` is never upgraded to `'medium'`/`'high'`/`'max'`.
  if (best !== null && bestRank <= LOW_EFFORT_RANK && best !== current) {
    return best
  }
  return null
}

/** `loweredEffort` on a session's `thought_level` option; null when no safer lower level applies. */
export function loweredLevel(level: ConfigOption | undefined): string | null {
  if (level?.type !== 'select') return null
  const offered = (level.choices ?? []).map((c) => c.value)
  const current = typeof level.value === 'string' ? level.value : null
  return loweredEffort(offered, current)
}

/** 判断指定模型是否已被观测为不提供 `thought_level` 选项。 */
export function modelHasNoLevels(
  noLevels: readonly string[] | undefined,
  model: string | null | undefined,
): boolean {
  return typeof model === 'string' && !!noLevels?.includes(model)
}

const KNOWN_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: 'None',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max',
  ultra: 'Ultra',
}

/**
 * Extracts the confirmed concrete reasoning effort value from a session's agent-reported config
 * options, or returns `null` when the model does not offer `thought_level` or uses a bare
 * `'default'` placeholder without a concrete active tier.
 */
export function effectiveEffortOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  if (!option || typeof option.value !== 'string') return null
  if (option.choices && option.choices.length === 0) return null
  const value = option.value.trim()
  if (value === '' || /^default$/i.test(value)) return null
  return value
}

/** Formats a confirmed reasoning effort value into a compact display label (e.g. `High`, `Xhigh`, `Max`). */
export function formatEffortLabel(
  effort: string | null | undefined,
  option?: Pick<ConfigOption, 'name' | 'choices'> | null,
): string | null {
  if (typeof effort !== 'string') return null
  const raw = effort.trim()
  if (raw === '' || /^default$/i.test(raw)) return null
  const known = KNOWN_EFFORT_LABELS[raw.toLowerCase()]
  if (known) return known
  const choiceName = option?.choices?.find((choice) => choice.value === raw)?.name?.trim()
  if (choiceName) {
    const heading = option?.name?.trim()
    const stripped =
      heading && choiceName.toLowerCase().startsWith(`${heading.toLowerCase()}:`)
        ? choiceName.slice(heading.length + 1).trim()
        : choiceName
    if (stripped !== '') {
      const strippedKnown = KNOWN_EFFORT_LABELS[stripped.toLowerCase()]
      return strippedKnown ?? `${stripped[0]!.toUpperCase()}${stripped.slice(1)}`
    }
  }
  return `${raw[0]!.toUpperCase()}${raw.slice(1)}`
}

/** Whether `config` contains at least one real agent-reported option (not only Kettu synthetic toggles). */
function hasConfirmedAgentConfig(config: readonly ConfigOption[] | undefined): boolean {
  if (!config || config.length === 0) return false
  return config.some(
    (option) =>
      option.category === 'model' ||
      option.category === 'thought_level' ||
      option.category === 'mode' ||
      option.category === 'model_config',
  )
}

/**
 * Resolves the compact confirmed reasoning effort label to show on delegate/task cards.
 * Prefers live confirmed session config when loaded (returning `null` immediately for models
 * without `thought_level`), otherwise falls back to the target host's confirmed `summaryEffort`.
 * Never guesses from requested parameters or parent session defaults.
 */
export function resolveSessionEffectiveEffortLabel(input: {
  summaryEffort?: string | null
  config?: readonly ConfigOption[]
}): string | null {
  if (hasConfirmedAgentConfig(input.config)) {
    const option = input.config!.find((o) => o.category === 'thought_level' && o.type === 'select')
    return formatEffortLabel(effectiveEffortOf(input.config!), option)
  }
  return formatEffortLabel(input.summaryEffort)
}
