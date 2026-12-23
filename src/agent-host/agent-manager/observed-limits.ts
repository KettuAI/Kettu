// The limits a running `agy` reports beside a turn, which carry less than a read of the usage does.

import type { PlanLimit } from '@shared/agent-host'

/**
 * The harnesses whose every read says whether paid or granted usage covers a reached limit, so an
 * earlier read's `extraUsage` is never carried over once it runs out.
 */
export const OWN_EXTRA_USAGE: ReadonlySet<string> = new Set(['kiro', 'qoder', 'qoder-cn'])

/** `limits` with the models and the steadier reset time of the ones `known` already. */
export function mergeObserved(
  limits: readonly PlanLimit[],
  known: ReadonlyMap<string, PlanLimit>,
  now: number,
): PlanLimit[] {
  return limits.map((limit) => {
    if (limit.models && limit.models.length > 0) return limit
    const existing = known.get(limit.window)
    const models = existing?.models
    const existingReset = existing?.resetsAt ?? null
    const keepExistingReset =
      limit.resetsAt !== null &&
      existingReset !== null &&
      (Math.abs(existingReset - limit.resetsAt) < 60_000 ||
        (limit.window.startsWith('five_hour_') &&
          existingReset > now &&
          existingReset <= now + 6 * 60 * 60 * 1_000 &&
          limit.resetsAt > now + 6 * 60 * 60 * 1_000))
    return {
      ...limit,
      resetsAt: keepExistingReset ? existingReset : limit.resetsAt,
      ...(models && models.length > 0 ? { models: [...models] } : {}),
    }
  })
}
