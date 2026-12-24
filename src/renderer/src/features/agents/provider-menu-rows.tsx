// What the model menu says about models of the user's own providers: which are new, which cannot be
// used and why, and the ones a search finds that are not in the menu yet.

import type { TFunction } from 'i18next'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import { applyProviderModelToggle } from '@shared/provider-mutation-queue'
import { seriesSuccessor } from '@shared/provider-new-models'
import type { ModelProvider, ProviderModel, ProviderProtocol } from '@shared/providers'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import { originText, providerOrigins } from '@renderer/features/agents/model-origins'
import { ProviderModelMark } from '@renderer/features/session/composer/model-mark'
import { makerRank } from '@renderer/features/settings/providers/model-makers'
import { providerProblemOf } from '@renderer/features/settings/providers/provider-problem-kind'
import { hostAt } from '@renderer/lib/host'
import {
  providerMutationHostKey,
  providerMutationQueue,
  reloadHostProvidersList,
} from '@renderer/stores/agent-providers'

export interface BoundProvider {
  provider: ModelProvider
  protocol: ProviderProtocol
  mainModel: string
  /** Kettu converts what the agent sends for it. */
  converts: boolean
}

/** A provider's models are new to the user for a day after it was added. */
const JUST_ADDED_MS = 24 * 60 * 60_000
/** New models lead the list, but only this many, so they never push out the usual ones. */
export const LEADING_NEW_MODELS = 2

export function isNewInMenu(provider: ModelProvider, model: ProviderModel, now: number): boolean {
  return model.isNew === true || now - provider.createdAt < JUST_ADDED_MS
}

export interface ProviderTrouble {
  label: string
  fixLabel: string
  /** The menu fixes it by trying again; the others are fixed on the provider's page. */
  retry: boolean
  /** Its models cannot answer at all. */
  blocks: boolean
}

export function providerTrouble(
  t: TFunction<'settings'>,
  provider: ModelProvider,
): ProviderTrouble | null {
  const problem = providerProblemOf(provider)
  // A rate limit or an odd answer passes by itself.
  if (!problem || problem.kind === 'rateLimited' || problem.kind === 'failed') return null
  return {
    label: t(`providers.problem.${problem.kind}`),
    fixLabel: t(`providers.fix.${problem.fix}`),
    retry: problem.fix === 'retry',
    blocks: problem.kind !== 'outOfBalance',
  }
}

/** The model of `provider` that takes the place of one it no longer has. */
export function modelSuccessor(provider: ModelProvider, modelId: string): ProviderModel | null {
  const listed = provider.models.filter((model) => !model.missingUpstream)
  const id = seriesSuccessor(
    modelId,
    listed.map((model) => model.id),
  )
  return listed.find((model) => model.id === id) ?? null
}

/** The order of More models: by source, each with its new ones first and a maker's models together. */
export function moreModelsOrder(
  rows: readonly { id: string; name: string; modelId: string; sourceId: string }[],
  isNew: (rowId: string) => boolean,
): string[] {
  const sources = [...new Set(rows.map((row) => row.sourceId))]
  const placed = rows.map((row) => ({
    id: row.id,
    source: sources.indexOf(row.sourceId),
    old: Number(!isNew(row.id)),
    maker: makerRank({ id: row.modelId, name: row.name }),
  }))
  placed.sort((a, b) => a.source - b.source || a.old - b.old || a.maker - b.maker)
  return placed.map(({ id }) => id)
}

/** The models that are not in the menu, for a search to find. */
export function offMenuRows(
  t: TFunction<'composer'>,
  tSettings: TFunction<'settings'>,
  providers: readonly ModelProvider[],
): PickerModel[] {
  return providers
    .filter((provider) => !provider.disabled && !providerTrouble(tSettings, provider)?.blocks)
    .flatMap((provider) => {
      const origins = providerOrigins(provider)
      return provider.models
        .filter((model) => !model.enabled && !model.missingUpstream)
        .map((model) => ({
          id: encodeProviderModelChoice(provider.id, model.id),
          name: model.name || model.id,
          group: t('agentPicker.notInMenu'),
          flyDetail: originText(origins.get(model.id)),
          caption: model.id,
          hideUnratedLabel: true,
          ...(model.isNew ? { mark: tSettings('providers.models.new') } : {}),
          icon: (
            <ProviderModelMark
              modelId={model.id}
              modelName={model.name || model.id}
              providerName={provider.name}
              providerIcon={provider.icon}
              presetId={provider.presetId}
              isLocal={provider.isLocal}
            />
          ),
        }))
    })
}

/** Puts a model the user picked from a search into the menu. */
export function putInMenu(hostId: string | null, provider: ModelProvider, modelId: string): void {
  if (provider.models.find((model) => model.id === modelId)?.enabled !== false) return
  void providerMutationQueue
    .enqueue(providerMutationHostKey(hostId), provider.id, {
      initialBaseline: provider,
      applyOptimistic: (base) => ({
        ...base,
        models: applyProviderModelToggle(base.models, modelId, true),
      }),
      execute: (base) =>
        hostAt(hostId, 'providers.update', {
          providerId: provider.id,
          patch: {
            models: applyProviderModelToggle((base ?? provider).models, modelId, true),
          },
        }),
    })
    .catch(() => {
      // The session still uses the model; it is only not in the menu next time.
    })
}

export async function retryProvider(hostId: string | null, providerId: string): Promise<void> {
  await hostAt(hostId, 'providers.test', { providerId }).catch(() => null)
  await reloadHostProvidersList(hostId)
}
