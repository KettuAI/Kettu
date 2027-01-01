// Computes a session's effective auto-compact token limit from any harness's auto-compact
// configuration (window tokens, trigger tokens, context percentage, or reserved tokens) so every
// harness reflects its configured compaction threshold in context meters consistently.

import { compactSpec, type CompactUnit } from '@shared/auto-compact'
import type { ContextBreakdown } from '@shared/context'
import type { HarnessId } from '@shared/thread'
import { isObject } from '../settings-file'
import { readConfig, valueAt } from './config-files'
import { FILE_TARGETS, heldValue, readDshThreshold } from './targets'

export interface AutoCompactEntry {
  value: number | null
  other?: string | null
}

/** A harness's effective auto-compact configuration, independent of any model's window size. */
export interface AutoCompactPolicy {
  unit: CompactUnit
  all: number | null
  allOther?: string | null
  models?: ReadonlyMap<string, AutoCompactEntry> | null
}

const PERCENT_STRING = /^(\d+(?:\.\d+)?)%$/
const FREE_SPACE = /^free space$/i

function positiveInt(value: number): number | null {
  if (!Number.isFinite(value)) return null
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : null
}

/**
 * Resolves the effective auto-compact token threshold strictly below `modelSize`, or null when no
 * narrower limit applies.
 */
export function resolveEffectiveAutoCompact(
  policy: AutoCompactPolicy | null | undefined,
  modelSize: number,
  model?: string | null,
): number | null {
  if (!policy || !Number.isFinite(modelSize) || modelSize <= 0) return null
  const modelKey = typeof model === 'string' && model.trim() !== '' ? model.trim() : null
  const override = modelKey && policy.models ? policy.models.get(modelKey) : undefined
  const value = override !== undefined ? override.value : policy.all
  const other = override !== undefined ? (override.other ?? null) : (policy.allOther ?? null)

  switch (policy.unit) {
    case 'window':
    case 'trigger': {
      if (typeof value !== 'number') return null
      const tokens = positiveInt(value)
      return tokens !== null && tokens < modelSize ? tokens : null
    }
    case 'percent': {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 100) {
        return null
      }
      const tokens = positiveInt((modelSize * value) / 100)
      return tokens !== null && tokens < modelSize ? tokens : null
    }
    case 'reserve': {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        const tokens = positiveInt(modelSize - value)
        return tokens !== null && tokens < modelSize ? tokens : null
      }
      if (typeof other === 'string') {
        const match = PERCENT_STRING.exec(other.trim())
        if (match) {
          const pct = Number(match[1])
          if (Number.isFinite(pct) && pct > 0 && pct < 100) {
            const tokens = positiveInt(modelSize * (1 - pct / 100))
            return tokens !== null && tokens < modelSize ? tokens : null
          }
        }
      }
      return null
    }
  }
}

/**
 * Reads a file-based harness's auto-compact policy from its configuration file, returning null
 * when unset, disabled (`compaction.auto: false` in OpenCode or `compaction.enabled: false` in Pi),
 * or unreadable.
 */
export async function readAutoCompactPolicy(
  harness: HarnessId,
  file: string,
): Promise<AutoCompactPolicy | null> {
  const spec = compactSpec(harness)
  if (!spec) return null
  try {
    if (harness === 'deepseek') {
      const held = await readDshThreshold(file)
      if (!held) return null
      return {
        unit: spec.unit,
        all: 'value' in held ? held.value : null,
        ...('other' in held ? { allOther: held.other } : {}),
      }
    }
    const target = FILE_TARGETS[harness]
    if (!target) return null
    const config = await readConfig(file, target.format)
    if (harness === 'opencode' && valueAt(config, ['compaction', 'auto']) === false) return null
    if (harness === 'pi' && valueAt(config, ['compaction', 'enabled']) === false) return null

    const all = heldValue(valueAt(config, target.key), target.stored)
    let models: Map<string, AutoCompactEntry> | null = null
    if (target.modelKey && target.modelsAt) {
      const entries = valueAt(config, target.modelsAt)
      if (isObject(entries)) {
        const map = new Map<string, AutoCompactEntry>()
        for (const model of Object.keys(entries)) {
          const held = heldValue(valueAt(config, target.modelKey(model)), target.stored)
          if (!held) continue
          map.set(
            model,
            'value' in held ? { value: held.value } : { value: null, other: held.other },
          )
        }
        if (map.size > 0) models = map
      }
    }
    if (!all && !models) return null
    return {
      unit: spec.unit,
      all: all && 'value' in all ? all.value : null,
      ...(all && 'other' in all ? { allOther: all.other } : {}),
      ...(models ? { models } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Aligns a `ContextBreakdown` with `autoCompactWindow`: attaches/clears `autoCompactWindow`,
 * recalculates `Free space` against the effective cap (`autoCompactWindow ?? size`), and updates
 * each category's share against that cap.
 */
export function applyAutoCompactToBreakdown(
  breakdown: ContextBreakdown,
  autoCompactWindow: number | null | undefined,
): ContextBreakdown {
  if (!Number.isFinite(breakdown.size) || breakdown.size <= 0) return breakdown
  const nextCompact =
    typeof autoCompactWindow === 'number' &&
    Number.isFinite(autoCompactWindow) &&
    autoCompactWindow > 0 &&
    autoCompactWindow < breakdown.size
      ? autoCompactWindow
      : undefined
  if (breakdown.autoCompactWindow === nextCompact) return breakdown

  const cap = nextCompact ?? breakdown.size
  const occupied = breakdown.categories.reduce(
    (sum, category) => sum + (FREE_SPACE.test(category.name) ? 0 : Math.max(0, category.tokens)),
    0,
  )
  const hasFree = breakdown.categories.some((category) => FREE_SPACE.test(category.name))
  const categories = breakdown.categories.map((category) => {
    const tokens = FREE_SPACE.test(category.name) ? Math.max(0, cap - occupied) : category.tokens
    return {
      name: category.name,
      tokens,
      share: cap > 0 ? tokens / cap : null,
    }
  })
  if (!hasFree && cap > occupied) {
    const free = cap - occupied
    categories.push({ name: 'Free space', tokens: free, share: free / cap })
  }
  const next: ContextBreakdown = {
    model: breakdown.model,
    used: breakdown.used,
    size: breakdown.size,
    categories,
    lists: breakdown.lists,
    observedAt: breakdown.observedAt,
  }
  if (nextCompact !== undefined) next.autoCompactWindow = nextCompact
  return next
}
