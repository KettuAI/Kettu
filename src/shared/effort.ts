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
