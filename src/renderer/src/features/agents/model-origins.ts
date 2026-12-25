// How the model menu tells where a model comes from: the line under its name, its heading and last
// words in More models, and the words before the name on the menu's button.

import {
  resolveModelOrigins,
  type ModelDisambiguationItem,
  type ModelOrigin,
} from '@shared/provider-model-display'
import { offeredProviderModels, type ModelProvider } from '@shared/providers'
import type { AgentAccount } from '@shared/agent-host'
import type { SessionProviderView } from '@shared/thread'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import {
  rawChoiceModelId,
  type ModelLists,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { hostOfEndpoints } from '@renderer/features/settings/providers/helpers'

/** What a row's origin is read from, and what its line says beside it. */
export interface RowFacts extends Omit<ModelDisambiguationItem, 'key' | 'displayName'> {
  /** What the line ends with: the context length, or why the model is no longer offered. */
  readonly ends?: string | undefined
  /** Whether `ends` is such a reason, which More models then says too. */
  readonly gone?: boolean | undefined
  /** Why no model of the source can be used. */
  readonly down?: string | undefined
  /** The whole line, for a row that stands for no one model. */
  readonly line?: string | undefined
}

const words = (parts: readonly (string | undefined)[]): string => parts.filter(Boolean).join(' · ')

export const originText = (origin: ModelOrigin | undefined): string =>
  words([origin?.source, origin?.upstream])

/**
 * The rows with where they come from: `source · upstream · context length` under the name, leaving
 * out the source when it is the only one and has no upstreams to tell apart. More models puts the
 * source, and why it cannot be used, in its headings and the upstream at the row's end.
 */
export function withOrigins(
  rows: readonly PickerModel[],
  facts: ReadonlyMap<string, RowFacts>,
): { rows: PickerModel[]; origins: Map<string, ModelOrigin> } {
  const origins = resolveModelOrigins(
    rows.flatMap((row) => {
      const own = facts.get(row.id)
      return own ? [{ ...own, key: row.id, displayName: row.name }] : []
    }),
  )
  const several = new Set([...facts.values()].map((own) => own.sourceId)).size > 1
  return {
    origins,
    rows: rows.map((row) => {
      const own = facts.get(row.id)
      const origin = origins.get(row.id)
      if (!own || !origin) return row
      const named = several || origin.upstream !== ''
      const line = own.line ?? words([named ? originText(origin) : '', own.down ?? own.ends])
      const reason = (several ? undefined : own.down) ?? (own.gone ? own.ends : undefined)
      const detail = words([origin.upstream, reason])
      return {
        ...row,
        ...(line ? { description: line } : {}),
        ...(several && origin.source ? { group: words([origin.source, own.down]) } : {}),
        ...(detail ? { flyDetail: detail } : {}),
        ...(reason && row.tone ? { flyTone: row.tone } : {}),
      }
    }),
  }
}

type Model = { readonly id: string; readonly name?: string }

const itemsOf = (provider: ModelProvider, models: readonly Model[]): ModelDisambiguationItem[] =>
  models.map((model) => ({
    key: `${provider.id}/${model.id}`,
    displayName: model.name || model.id,
    modelId: model.id,
    sourceId: provider.id,
    sourceName: provider.name,
    sourceHint: hostOfEndpoints(provider.endpoints),
  }))

/** Where each of a provider's models comes from, by model ID. */
export function providerOrigins(provider: ModelProvider): Map<string, ModelOrigin> {
  const origins = resolveModelOrigins(itemsOf(provider, provider.models))
  return new Map(
    provider.models.flatMap(({ id }) => {
      const origin = origins.get(`${provider.id}/${id}`)
      return origin ? [[id, origin]] : []
    }),
  )
}

/** What a gateway set up in the agent's own settings ends its models' descriptions with. */
export const VIA_GATEWAY = /(?:^|\s·\s)via (\S.*)$/

/** The name the gateway behind an agent's models gives itself, or null when it gives none. */
export function gatewayName(models: readonly ModelRead[]): string | null {
  const names = new Set(
    models.flatMap((read) => VIA_GATEWAY.exec(read.choice.description ?? '')?.[1]?.trim() ?? []),
  )
  const [name] = names
  return name && names.size === 1 ? name.charAt(0).toUpperCase() + name.slice(1) : null
}

/**
 * Where the chosen model comes from, for the menu's button; null for one of the agent's own
 * account. `providers` are those the agent has in its menu.
 */
export function chosenOrigin(chosen: {
  view: SessionProviderView | null
  providers: readonly ModelProvider[]
  account: AgentAccount | null | undefined
  lists: ModelLists | null
}): string | null {
  const { view, providers, account, lists } = chosen
  if (view) {
    const own = providers.find((one) => one.id === view.providerId)
    if (!own) return null
    const items = providers.flatMap((one) => {
      const models: readonly Model[] = offeredProviderModels(one)
      const missing = one === own && !models.some((model) => model.id === view.model)
      return itemsOf(one, missing ? [...models, { id: view.model }] : models)
    })
    return originText(resolveModelOrigins(items).get(`${own.id}/${view.model}`))
  }
  const read = lists?.chosen
  if (!lists || !read) return null
  if (account?.kind !== 'gateway') return (lists.several && read.provider) || null
  const origins = resolveModelOrigins(
    lists.all.map((one) => ({
      key: one.value,
      displayName: one.name,
      modelId: rawChoiceModelId(one.choice),
      sourceId: '',
      sourceName: gatewayName(lists.all) ?? '',
    })),
  )
  return originText(origins.get(read.value)) || null
}
