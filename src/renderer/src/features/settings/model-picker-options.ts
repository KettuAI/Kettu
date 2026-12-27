import type { AgentAccount, AgentOptions } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
  protocolsForModel,
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import type { ModelOrigin } from '@shared/provider-model-display'
import { offeredProviderModels, providerModelsCleared, type ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  listedOrigins,
  originText,
  providerModelOrigin,
  type BoundSource,
  type NamedModel,
} from '@renderer/features/agents/model-origins'
import {
  modelLists,
  nameParts,
  rawChoiceModelId,
  resolveProviderModelName,
  shownValue,
} from '@renderer/features/session/composer/model-list'

export type ModelChoice = NonNullable<ConfigOption['choices']>[number]

export interface SettingsModelChoice extends ModelChoice {
  /** The model's name alone; its group tells the source. */
  label: string
  /** Full upstream model ID for tooltips. */
  rawModelId: string
  /** At its row's end: its upstream below a heading with the source, else the source too. */
  from: string
  /** Its source and upstream, for a field that shows it in one line. */
  origin: ModelOrigin | null
}

export interface SettingsModelGroup {
  /** The source's ID, unique also among providers of one name. */
  key: string
  /** The source's name, as the heading of its models. */
  group: string
  /** Whether the agent has models of several sources, which the headings then tell apart. */
  showHeader: boolean
  models: SettingsModelChoice[]
}

export interface AgentModelProviderContext {
  agentId: AgentId
  providers: readonly ModelProvider[]
  config?: AgentProvidersConfig | null
  /** The agent's account, whose name its own models go under. */
  account?: AgentAccount | null
  /** What the agent's own models go under while its account has no name. */
  officialLabel?: string
}

/**
 * An agent's selectable models grouped by source: its own (omitted when `officialDisabled` is
 * true) followed by each routable bound Model API provider.
 */
export function modelGroups(
  options: AgentOptions | undefined,
  providerCtx?: AgentModelProviderContext,
): SettingsModelGroup[] {
  const harnessId = providerCtx ? harnessOf(providerCtx.agentId) : null
  const providerSupported = Boolean(harnessId && supportsModelProviders(harnessId))
  const officialDisabled = providerSupported && providerCtx?.config?.officialDisabled === true

  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  const lists = modelLists(
    (option?.choices ?? []).filter((choice) => !isKettuManagedModelChoice(choice)),
    undefined,
  )

  const bound: BoundSource[] = []
  if (providerCtx && harnessId && providerSupported) {
    const byId = new Map(providerCtx.providers.map((p) => [p.id, p]))
    for (const binding of providerCtx.config?.bindings ?? []) {
      const provider = byId.get(binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      if (resolveProviderRoute(harnessId, provider, binding).kind === 'unavailable') continue
      bound.push({ provider, binding })
    }
  }

  const origins = listedOrigins({
    lists: officialDisabled ? null : lists,
    account: providerCtx?.account,
    ownName: providerCtx?.officialLabel?.trim() ?? '',
    bound,
  })
  const several = new Set([...origins.values()].map(({ sourceId }) => sourceId)).size > 1
  const groups = new Map<string, SettingsModelGroup>()
  const add = (choice: ModelChoice, label: string, rawModelId: string): void => {
    const origin = origins.get(choice.value)
    const key = origin?.sourceId ?? ''
    const group = groups.get(key) ?? {
      key,
      group: origin?.source ?? '',
      showHeader: several && !!origin?.source,
      models: [],
    }
    group.models.push({
      ...choice,
      label,
      rawModelId,
      from: (group.showHeader ? origin?.upstream : origin?.line) ?? '',
      origin: origin?.named ?? null,
    })
    groups.set(key, group)
  }
  if (!officialDisabled) {
    for (const read of lists.all)
      add(read.choice, nameParts(read).name, rawChoiceModelId(read.choice))
  }
  for (const { provider, binding } of bound) {
    const offered = offeredProviderModels(provider)
    const main = binding?.mainModel?.trim()
    const models = offered.length > 0 || !main ? offered : [{ id: main, name: main }]
    for (const model of models) {
      if (harnessId && protocolsForModel(harnessId, model.id).length === 0) continue
      const name = resolveProviderModelName(model.id, model.name, lists.all)
      const value = encodeProviderModelChoice(provider.id, model.id)
      add({ value, name, group: provider.name, modelId: model.id }, name, model.id)
    }
  }
  return [...groups.values()]
}

/** The value whose row stands for a saved model now, which the lists hold in its place. */
export function rowValue(options: AgentOptions | undefined, model: string): string {
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  return shownValue(option?.choices ?? [], model) ?? model
}

/** An agent's model for a field that shows it in one line: its name, and where it comes from. */
export function modelName(
  options: AgentOptions | undefined,
  model: string,
  providerCtx?: AgentModelProviderContext,
): NamedModel | null {
  const groups = modelGroups(options, providerCtx)
  const listed = groups.flatMap((g) => g.models).find((m) => m.value === rowValue(options, model))
  if (listed) return { origin: listed.origin, name: listed.label }
  const decoded = decodeProviderModelChoice(model)
  if (decoded) {
    const providers = providerCtx?.providers ?? []
    const entry = providers
      .find((p) => p.id === decoded.providerId)
      ?.models.find((m) => m.id === decoded.modelId)
    return {
      origin: providerModelOrigin(providers, decoded),
      name: resolveProviderModelName(decoded.modelId, entry?.name),
    }
  }
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  const name = option?.choices?.find((choice) => choice.value === model)?.name
  return name ? { origin: null, name } : null
}

/**
 * What a field with the agent's mark shows for its model: the name, the effort, and where that
 * comes from, or the agent when it is of its own account. `title` says it whole.
 */
export function pinnedFace(
  agent: string,
  named: NamedModel | null,
  model: string,
  effort?: string | null,
): { value: string; effort: string | null; from: ModelOrigin; title: string } {
  const value = named?.name ?? model
  const from = originText(named?.origin)
  return {
    value,
    effort: effort ?? null,
    from: (from && named?.origin) || { source: agent, upstream: '' },
    title: [agent, [value, effort].filter(Boolean).join(' '), from].filter(Boolean).join(' · '),
  }
}

/** A pinned choice as one radio value: the agent and the model, which no model id holds. */
export const pinnedValue = (agentId: AgentId, model: string): string => `${agentId}\0${model}`
