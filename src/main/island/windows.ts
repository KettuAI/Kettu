// How the island names a plan limit window: from its id and in the interface language, as the
// rest of the app does, and not by the label its agent wrote in English.

import type { PlanLimit } from '@shared/agent-host'
import {
  formatExhaustedSecondaryPools,
  shortLimitScope,
  windowParts,
  type SecondaryPoolExhaustion,
  type WindowKind,
  type WindowParts,
} from '@shared/plan-limits'
import { planWindowT } from '../i18n'

type Window = Pick<PlanLimit, 'window' | 'label'>

const IN_TEXT_WINDOW_KINDS: ReadonlySet<WindowKind> = new Set([
  'five_hour',
  'seven_day',
  'daily',
  'monthly',
  'annual',
  'minutes',
  'hours',
  'days',
  'budget',
  'usage',
  'unlimited',
  'resource_pack',
  'org_resource_pack',
])

/** A window's own name from one of the catalogs, without the model or group it counts. */
function windowName(
  parts: Pick<WindowParts, 'kind' | 'count'>,
  table: 'planWindow' | 'planWindowInText',
): string {
  const key = `${table}.${parts.kind}` as 'planWindow.five_hour'
  return parts.count === null ? planWindowT(key) : planWindowT(key, { count: parts.count })
}

/** A window's long name, for a row: "Weekly · Fable". A window Kettu has no name for keeps its label. */
export function limitLabel(limit: Window): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const name = windowName(parts, 'planWindow')
  const long = parts.scope
    ? planWindowT('planWindow.scoped', { window: name, scope: parts.scope })
    : name
  return parts.provider ? `${parts.provider} · ${long}` : long
}

/** Compact window label stripping a trailing "Models" suffix from the pool scope ("5-hour · Gemini"). */
export function limitCompactLabel(limit: Window): string {
  const parts = windowParts(limit)
  if (!parts.kind) return limit.label
  const name = windowName(parts, 'planWindow')
  const scope = shortLimitScope(limit)
  const label = scope ? planWindowT('planWindow.scoped', { window: name, scope }) : name
  return parts.provider ? `${parts.provider} · ${label}` : label
}

/** A window's name inside a sentence: "Fable weekly", which does not read as two windows. */
export function limitPhrase(limit: Window): string {
  const parts = windowParts(limit)
  if (!parts.kind || !parts.scope) return limitLabel(limit)
  return planWindowT('planWindowInText.scoped', {
    scope: parts.scope,
    window: windowName(parts, 'planWindowInText'),
  })
}

/** Concise notice naming exhausted secondary model pools, or null when none are exhausted. */
export function exhaustedSecondaryText(
  exhausted: readonly SecondaryPoolExhaustion[],
): string | null {
  return formatExhaustedSecondaryPools(exhausted, {
    windowName: (kind, count) =>
      IN_TEXT_WINDOW_KINDS.has(kind) ? windowName({ kind, count }, 'planWindowInText') : '',
    windowUsedUp: (pool, window) => planWindowT('planPool.windowUsedUp', { pool, window }),
    usedUp: (pool) => planWindowT('planPool.usedUp', { pool }),
    manyUsedUp: (pools) => planWindowT('planPool.manyUsedUp', { pools }),
    separator: planWindowT('planPool.separator'),
  })
}
