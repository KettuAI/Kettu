// Refuses to add a model whose id the provider already has, which would replace that model.

import type { ProviderModel, ProviderUpdatePatch } from '@shared/providers'
import { HostError } from '../errors'

/** `patch` against the models as they are now, since the client's list may be an older one. */
export function refuseTakenModelIds(
  patch: Pick<ProviderUpdatePatch, 'models' | 'addedModelIds'>,
  current: readonly ProviderModel[],
): void {
  if (!patch.models) return
  const added = new Set(patch.addedModelIds)
  const currentById = new Map(current.map((model) => [model.id, model]))
  for (const model of patch.models) {
    const last = currentById.get(model.id)
    if (!last) continue
    // Clients up to 0.1.99 do not name what they add. Only their Add form turns a model of the
    // provider or the preset into the user's own: editing one keeps its source.
    const addedOver = model.source === 'custom' && model.userModified && last.source !== 'custom'
    if (added.has(model.id) || addedOver) {
      throw new HostError(
        'invalid_params',
        `"${last.name || last.id}" already has the model ID "${last.id}". Edit that model instead.`,
      )
    }
  }
}
