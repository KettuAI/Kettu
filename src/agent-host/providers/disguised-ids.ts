// CLIProxyAPI lists its models that are not Claude's to Anthropic clients under made-up Claude ids:
// a prefix and the real id backwards. It takes both. Kettu goes by the real one wherever the
// gateway lists that as well; a relay in front of it may know the model only by the other.

import type { ProviderModel } from '@shared/providers'
import { hasEditedFields } from '@shared/model-edits'

const DISGUISED_PREFIX = 'claude-fable-5-dd-'

/** The id a disguised one stands for, else null. */
export function realModelId(id: string): string | null {
  const backwards = id.startsWith(DISGUISED_PREFIX) ? id.slice(DISGUISED_PREFIX.length) : ''
  return backwards ? [...backwards].reverse().join('') : null
}

/** `id`, or the one it stands for where only that is listed. */
export function listedModelId(id: string, isListed: (id: string) => boolean): string {
  const real = realModelId(id)
  return real !== null && !isListed(id) && isListed(real) ? real : id
}

/** Drops disguised ids whose real model id is also present in the same list. */
export function withoutRedundantDisguisedIds<T extends { id: string }>(models: readonly T[]): T[] {
  const ids = new Set(models.map((model) => model.id))
  return models.filter((model) => {
    const real = realModelId(model.id)
    return real === null || !ids.has(real)
  })
}

/**
 * Resolves disguised ids from an Anthropic listing against a plain (`chat`) listing of the same
 * endpoint. When the plain listing failed or was truncated, disguised ids that it did not confirm
 * are dropped and `unresolved` is set so callers treat the catalog as partial rather than flipping
 * stored real models to disguised ids.
 */
export function resolveDisguisedListedModels<T extends { id: string }>(
  listed: readonly T[],
  plain: { complete: boolean; ids: ReadonlySet<string> | null },
): { models: T[]; unresolved: boolean } {
  const deduped = withoutRedundantDisguisedIds(listed)
  const seen = new Set<string>()
  const models: T[] = []
  let unresolved = false

  for (const model of deduped) {
    const real = realModelId(model.id)
    let id = model.id
    if (real !== null) {
      if (plain.complete && plain.ids) {
        id = listedModelId(model.id, (candidate) => plain.ids!.has(candidate))
      } else if (plain.ids?.has(model.id)) {
        id = model.id
      } else if (plain.ids?.has(real)) {
        id = real
      } else {
        unresolved = true
        continue
      }
    }
    if (seen.has(id)) continue
    seen.add(id)
    models.push(id === model.id ? model : { ...model, id })
  }

  return { models, unresolved }
}

/**
 * The stored models with each disguised one under its real id, where the provider lists that. A
 * model stored under both becomes one: with what the user edited, and ticked when either was,
 * unless the ticks come by themselves (`ticksAll`), where the real one's says what the user chose.
 */
export function withRealIds(
  models: readonly ProviderModel[],
  isListed: (id: string) => boolean,
  ticksAll: boolean,
): { models: readonly ProviderModel[]; renamed: Record<string, string> } {
  const renamed: Record<string, string> = {}
  const disguised: ProviderModel[] = []
  for (const model of models) {
    const real = realModelId(model.id)
    if (real === null || !isListed(real)) continue
    renamed[model.id] = real
    disguised.push(model)
  }
  if (disguised.length === 0) return { models, renamed }

  const byId = new Map(models.map((model) => [model.id, model]))
  const joined = new Map<string, ProviderModel>()
  for (const model of disguised) {
    const id = renamed[model.id]!
    const same = byId.get(id)
    if (!same) {
      joined.set(id, { ...model, id })
      continue
    }
    const kept = hasEditedFields(model) && !hasEditedFields(same) ? model : same
    const enabled = same.enabled || (model.enabled && !ticksAll)
    joined.set(id, { ...kept, id, source: same.source, enabled })
  }
  return {
    models: models.flatMap((model) => {
      const id = renamed[model.id]
      if (id === undefined) return [joined.get(model.id) ?? model]
      return byId.has(id) ? [] : [joined.get(id)!]
    }),
    renamed,
  }
}
