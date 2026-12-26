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
