// How every list, field and button tells where a model comes from: the line under its name, a
// list's headings and the words at a row's end, and the words after a name in one line.

import { shownModelParts, type ModelLine } from '@shared/model-line'
import {
  resolveModelOrigins,
  type ModelOriginItem,
  type ModelOrigin,
} from '@shared/provider-model-display'
import { offeredProviderModels, type ModelProvider, type ProviderModel } from '@shared/providers'
import type { AgentAccount } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  formatContextTokens,
  isKettuManagedModelChoice,
  type PendingProviderSwitch,
} from '@shared/agent-providers'
import { canonicalClaudeModel } from '@shared/agents'
import type { ConfigOption, HarnessId, SessionProviderView } from '@shared/thread'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import {
  modelLists,
  nameParts,
  rawChoiceModelId,
  resolveProviderModelName,
  type ModelLists,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { hostOfEndpoints } from '@renderer/features/settings/providers/helpers'

/** What a row's origin is read from, and what its line says beside it. */
export interface RowFacts extends Omit<ModelOriginItem, 'key' | 'displayName'> {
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

/** All of where a model comes from. */
export const originText = (origin: ModelOrigin | null | undefined): string =>
  words([origin?.source, origin?.upstream])

/** The nearest to the model of where it comes from: its upstream, or its source without one. */
const nearestOrigin = (origin: ModelOrigin | null | undefined): string =>
  origin?.upstream || origin?.source || ''

/** As much of where a model comes from as its line tells. */
export const lineOrigin = (
  { source }: Pick<ModelLine, 'source'>,
  origin: ModelOrigin | null | undefined,
): string => (source === 'full' ? originText(origin) : nearestOrigin(origin))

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

const itemsOf = (
  provider: ModelProvider,
  models: readonly Model[],
  own?: ModelLists | null,
): ModelOriginItem[] =>
  models.map((model) => ({
    key: `${provider.id}/${model.id}`,
    displayName: resolveProviderModelName(model.id, model.name, own?.all),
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

/**
 * The name of the gateway behind an agent's models, or null when none tells it: what the models
 * say they come via, or the agent's one provider when they say who serves them behind it.
 */
export function gatewayName(models: readonly ModelRead[]): string | null {
  const names = new Set(
    models.flatMap((read) => VIA_GATEWAY.exec(read.choice.description ?? '')?.[1]?.trim() ?? []),
  )
  const [name] = names
  if (name && names.size === 1) return name.charAt(0).toUpperCase() + name.slice(1)
  const own = models.filter((read) => !read.isDefault)
  const provider = own[0]?.provider
  const only = own.every(
    ({ value, choice }) => choice.modelId && value === `${provider}/${choice.modelId}`,
  )
  return provider && only && own.some((read) => read.upstream) ? provider : null
}

/** Whether an agent's own models come through a gateway; read from them while its account is unknown. */
const throughGateway = (lists: ModelLists, account: AgentAccount | null | undefined): boolean =>
  account ? account.kind === 'gateway' : gatewayName(lists.all) !== null

/** What an agent's own models come in through: the gateway in its settings, else its account. */
export function ownSourceName(
  lists: ModelLists,
  account: AgentAccount | null | undefined,
  fallback: string,
): string {
  return (
    (throughGateway(lists, account) && gatewayName(lists.all)) ||
    (account && account.kind !== 'none' && account.label) ||
    fallback
  )
}

/** What the origin of one of an agent's own models is read from; it may sign in to several providers. */
export function ownModelItem(
  read: ModelRead,
  lists: ModelLists,
  account: AgentAccount | null | undefined,
  sourceName: string,
): ModelOriginItem {
  const provider = lists.several && !throughGateway(lists, account) ? read.provider : ''
  return {
    key: read.value,
    displayName: nameParts(read).name,
    modelId: rawChoiceModelId(read.choice),
    sourceId: provider && `native:${provider}`,
    sourceName: provider || sourceName,
    ...(read.upstream ? { upstreamName: read.upstream } : {}),
  }
}

/** The context length a gateway's ID carries or the gateway tells; empty while neither does. */
export function gatewayContext(read: ModelRead, account: AgentAccount | null | undefined): string {
  const { contextWindow } = read.choice
  const size =
    account?.kind === 'gateway' && /\[(\d+[km])\]$/i.exec(rawChoiceModelId(read.choice))?.[1]
  return size ? size.toUpperCase() : contextWindow ? formatContextTokens(contextWindow) : ''
}

/** The context length of a provider's model, for its line in an agent's menu; empty if not known. */
export function providerModelEnds(
  { contextWindow, codexKeepsWindow }: Pick<ProviderModel, 'contextWindow' | 'codexKeepsWindow'>,
  harnessId: HarnessId | null | undefined,
): string {
  if (!contextWindow || (codexKeepsWindow && harnessId === 'codex')) return ''
  return formatContextTokens(contextWindow)
}

/** What such a model's line ends with: its qualifier and its context length. */
export const ownModelEnds = (read: ModelRead, account: AgentAccount | null | undefined): string =>
  words([nameParts(read).qualifier, gatewayContext(read, account)])

/** A provider an agent has in its menus, and the model it is bound with. */
export interface BoundSource {
  readonly provider: ModelProvider
  readonly binding?: { readonly mainModel?: string | null } | null
}

/** Where a model of an agent's list comes from. */
export interface ListedOrigin extends ModelOrigin {
  readonly sourceId: string
  /** Under or beside its name in a list without headings; empty when there is nothing to tell. */
  readonly line: string
  /** After its name in one line; null for a model of the agent's own account. */
  readonly named: ModelOrigin | null
}

/** The origins of all models an agent has, its own first, by the value each is chosen with. */
export function listedOrigins(from: {
  lists: ModelLists | null
  account: AgentAccount | null | undefined
  /** What the agent's own source is called while neither its account nor its gateway has a name. */
  ownName: string
  bound?: readonly BoundSource[]
}): Map<string, ListedOrigin> {
  const { lists, account, ownName, bound = [] } = from
  const sourceName = lists ? ownSourceName(lists, account, ownName) : ownName
  const own = lists?.all.map((read) => ownModelItem(read, lists, account, sourceName)) ?? []
  const items = [
    ...own,
    ...bound.flatMap(({ provider, binding }) => {
      const offered: readonly Model[] = offeredProviderModels(provider)
      const main = binding?.mainModel?.trim()
      return itemsOf(provider, offered.length > 0 || !main ? offered : [{ id: main }], lists).map(
        (item) => ({ ...item, key: encodeProviderModelChoice(provider.id, item.modelId) }),
      )
    }),
  ]
  const several = new Set(items.map((item) => item.sourceId)).size > 1
  const gateway = lists && throughGateway(lists, account) ? (gatewayName(lists.all) ?? '') : null
  const origins = resolveModelOrigins(items)
  return new Map(
    items.flatMap(({ key, sourceId, upstreamName }) => {
      const origin = origins.get(key)
      if (!origin) return []
      const { source, upstream } = origin
      const named = sourceId === '' ? { source: gateway ?? '', upstream } : { source, upstream }
      // An account's name is no gateway's, but an upstream taken off the name still has to stand.
      const tells = sourceId !== '' || gateway !== null || !!upstreamName
      return [
        [
          key,
          {
            source,
            upstream,
            sourceId,
            line: several || upstream ? originText(origin) : '',
            named: tells && nearestOrigin(named) ? named : null,
          },
        ] as const,
      ]
    }),
  )
}

/** A model in one line: its name, and where it comes from, null for the agent's own account. */
export interface NamedModel {
  readonly origin: ModelOrigin | null
  readonly name: string
}

/** A model among an agent's own `choices` for one line, or null when they do not list it. */
export function ownModelName(
  choices: readonly NonNullable<ConfigOption['choices']>[number][],
  value: string,
  account?: AgentAccount | null,
): NamedModel | null {
  const lists = modelLists(choices, value)
  if (!lists.chosen) return null
  const origins = listedOrigins({ lists, account, ownName: '' })
  return {
    origin: origins.get(lists.chosen.value)?.named ?? null,
    name: nameParts(lists.chosen).name,
  }
}

/**
 * A model that ran for a session, by what that session offers: `choice` is the one of its menu the
 * reported `id` stands for. `providers` are those the session's agent has in its menu.
 */
export function ranModelName(
  id: string,
  choice: NonNullable<ConfigOption['choices']>[number] | null,
  session: {
    choices: readonly NonNullable<ConfigOption['choices']>[number][]
    provider: SessionProviderView | null
    providers: readonly ModelProvider[]
    account: AgentAccount | null | undefined
  },
): NamedModel {
  const { providers, account } = session
  const own = session.choices.filter((one) => !isKettuManagedModelChoice(one))
  const encoded = choice && decodeProviderModelChoice(choice.value)
  const providerId = encoded?.providerId ?? session.provider?.providerId
  const provider = providers.find((one) => one.id === providerId)
  const ids = [encoded?.modelId, choice?.modelId, choice?.value, id].map((one) =>
    one ? canonicalClaudeModel(one) : null,
  )
  const served = provider?.models.find((one) => ids.includes(canonicalClaudeModel(one.id)))
  if (provider && served)
    return {
      origin: providerModelOrigin(providers, { providerId: provider.id, modelId: served.id }),
      name: resolveProviderModelName(served.id, served.name, modelLists(own, undefined).all),
    }
  return (
    (choice && ownModelName(own, choice.value, account)) ?? {
      origin: null,
      name: choice?.name || id,
    }
  )
}

/** Where a mention's model comes from, which it keeps as the text `source · upstream`. */
export function originIn(text: string): ModelOrigin {
  const at = text.lastIndexOf(' · ')
  return at < 0
    ? { source: text, upstream: '' }
    : { source: text.slice(0, at), upstream: text.slice(at + 3) }
}

/** A model in a line of text, as the user arranged it. */
export function namedModelLine(line: ModelLine, model: NamedModel, effort?: string | null): string {
  const drawn = { model: model.name, effort, source: lineOrigin(line, model.origin) }
  const parts = shownModelParts(line).filter((part) => drawn[part])
  return parts.reduce((text, part, i) => {
    if (i === 0) return drawn[part] ?? ''
    const apart = part === 'source' || parts[i - 1] === 'source'
    return `${text}${apart ? ' · ' : ' '}${drawn[part]}`
  }, '')
}

/** All about a model, for a sentence, a hover text or a screen reader, however it is arranged. */
export const namedModelText = (
  model: NamedModel,
  effort?: string | null,
  speed?: string | null,
): string =>
  words([
    [model.name, effort].filter(Boolean).join(' '),
    speed ?? undefined,
    originText(model.origin),
  ])

/** Where a model of one of `providers` comes from; null for a provider they do not hold. */
export function providerModelOrigin(
  providers: readonly ModelProvider[],
  { providerId, modelId }: { providerId: string; modelId: string },
): ModelOrigin | null {
  const items = providers.flatMap((one) => {
    const models: readonly Model[] = offeredProviderModels(one)
    const missing = one.id === providerId && !models.some((model) => model.id === modelId)
    return itemsOf(one, missing ? [...models, { id: modelId }] : models)
  })
  return resolveModelOrigins(items).get(`${providerId}/${modelId}`) ?? null
}

/** What a switch to another provider goes to, on one line. */
export function switchTargetLabel(
  providers: readonly ModelProvider[],
  to: Pick<PendingProviderSwitch, 'target' | 'targetProviderName' | 'targetModel'>,
): string {
  const { target, targetProviderName, targetModel } = to
  if (target.kind === 'official') return words([targetModel, targetProviderName])
  const provider = providers.find((one) => one.id === target.providerId)
  const model = provider?.models.find((one) => one.id === target.model)
  const upstream = provider && providerOrigins(provider).get(target.model)?.upstream
  return words([resolveProviderModelName(target.model, model?.name), targetProviderName, upstream])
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
}): ModelOrigin | null {
  const { view, providers, account, lists } = chosen
  if (view)
    return providerModelOrigin(providers, { providerId: view.providerId, modelId: view.model })
  const read = lists?.chosen
  if (!read) return null
  return listedOrigins({ lists, account, ownName: '' }).get(read.value)?.named ?? null
}
