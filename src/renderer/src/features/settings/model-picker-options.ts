import type { AgentOptions } from '@shared/agent-host'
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
import { offeredProviderModels, providerModelsCleared, type ModelProvider } from '@shared/providers'
import {
  resolveModelDisambiguators,
  type ModelDisambiguationItem,
} from '@shared/provider-model-display'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  modelLists,
  rawChoiceModelId,
  resolveProviderModelName,
  shownValue,
  splitChoiceName,
} from '@renderer/features/session/composer/model-list'
import { hostOfEndpoints } from './providers/helpers'

export type ModelChoice = NonNullable<ConfigOption['choices']>[number]

export interface SettingsModelChoice extends ModelChoice {
  /** Visible row label (with group prefix stripped when a group header is shown). */
  label: string
  /** Full upstream model ID for tooltips and disambiguation. */
  rawModelId: string
  /** Quiet trailing distinguishing word when another model in the agent's list shares `label`. */
  disambiguator?: string
}

export interface SettingsModelGroup {
  /** Stable unique key per group (handles multiple providers sharing a display name). */
  key: string
  group: string | null
  showHeader: boolean
  models: SettingsModelChoice[]
}

export interface AgentModelProviderContext {
  agentId: AgentId
  providers: readonly ModelProvider[]
  config?: AgentProvidersConfig | null
  /** Localized source label for official models when colliding with provider models. */
  officialLabel?: string
}

interface RawSettingsGroup {
  key: string
  group: string | null
  sourceId: string
  sourceName: string
  sourceHint?: string
  models: Array<{ choice: ModelChoice; rawModelId: string }>
}

/**
 * An agent's selectable models grouped by source: native/official models (omitted when
 * `officialDisabled` is true) followed by each routable bound Model API provider, with
 * same-name rows annotated using the shared disambiguation helper.
 */
export function modelGroups(
  options: AgentOptions | undefined,
  providerCtx?: AgentModelProviderContext,
): SettingsModelGroup[] {
  const harnessId = providerCtx ? harnessOf(providerCtx.agentId) : null
  const providerSupported = Boolean(harnessId && supportsModelProviders(harnessId))
  const officialDisabled = Boolean(
    providerSupported && providerCtx?.config?.officialDisabled === true,
  )
  const officialLabel = providerCtx?.officialLabel?.trim() ?? ''
  const rawGroups: RawSettingsGroup[] = []

  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  const rawOfficialChoices = (option?.choices ?? []).filter(
    (choice) => choice.shownAs === undefined && !isKettuManagedModelChoice(choice),
  )
  const officialReads =
    rawOfficialChoices.length > 0 ? modelLists(rawOfficialChoices, undefined).all : undefined

  if (!officialDisabled) {
    const byGroup = new Map<string | null, RawSettingsGroup>()
    for (const choice of rawOfficialChoices) {
      const group = choice.group ?? null
      const existing = byGroup.get(group)
      const entry = { choice, rawModelId: rawChoiceModelId(choice) }
      if (existing) {
        existing.models.push(entry)
      } else {
        const created: RawSettingsGroup = {
          key: `official:${rawGroups.length}:${group ?? ''}`,
          group,
          sourceId: group ? `official:${group}` : '',
          sourceName: group ?? officialLabel,
          models: [entry],
        }
        byGroup.set(group, created)
        rawGroups.push(created)
      }
    }
  }

  if (providerCtx && harnessId && providerSupported && providerCtx.config?.bindings.length) {
    const byId = new Map(providerCtx.providers.map((p) => [p.id, p]))
    for (const binding of providerCtx.config.bindings) {
      const provider = byId.get(binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      if (resolveProviderRoute(harnessId, provider, binding).kind === 'unavailable') continue
      const candidates = offeredProviderModels(provider)
      const list = (
        candidates.length > 0
          ? candidates
          : binding.mainModel?.trim()
            ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
            : []
      ).filter((m) => protocolsForModel(harnessId, m.id).length > 0)
      if (list.length === 0) continue
      const host = hostOfEndpoints(provider.endpoints)
      rawGroups.push({
        key: `provider:${provider.id}`,
        group: provider.name,
        sourceId: provider.id,
        sourceName: provider.name,
        ...(host ? { sourceHint: host } : {}),
        models: list.map((m) => ({
          choice: {
            value: encodeProviderModelChoice(provider.id, m.id),
            name: resolveProviderModelName(m.id, m.name, officialReads),
            group: provider.name,
            modelId: m.id,
          },
          rawModelId: m.id,
        })),
      })
    }
  }

  const disambiguationItems: ModelDisambiguationItem[] = []
  const prepared = rawGroups.map((raw) => {
    const showHeader =
      raw.group !== null &&
      (rawGroups.length > 1 ||
        raw.models.some((m) => decodeProviderModelChoice(m.choice.value) !== null))
    const items = raw.models.map(({ choice, rawModelId }) => {
      const label = showHeader ? splitChoiceName(choice)[1] : choice.name
      disambiguationItems.push({
        key: choice.value,
        displayName: label,
        modelId: rawModelId,
        sourceId: raw.sourceId,
        sourceName: raw.sourceName,
        ...(raw.sourceHint ? { sourceHint: raw.sourceHint } : {}),
      })
      return { choice, label, rawModelId }
    })
    return { key: raw.key, group: raw.group, showHeader, items }
  })

  const disambiguators = resolveModelDisambiguators(disambiguationItems)
  return prepared.map((group) => ({
    key: group.key,
    group: group.group,
    showHeader: group.showHeader,
    models: group.items.map(({ choice, label, rawModelId }) => {
      const disambiguator = disambiguators.get(choice.value)
      return {
        ...choice,
        label,
        rawModelId,
        ...(disambiguator ? { disambiguator } : {}),
      }
    }),
  }))
}

function appendDisambiguator(
  providerName: string | undefined,
  display: string,
  disambiguator: string | undefined,
): string {
  if (!providerName) return disambiguator ? `${display} · ${disambiguator}` : display
  if (!disambiguator) return `${providerName} · ${display}`
  const normProvider = providerName.trim().toLowerCase()
  const normDetail = disambiguator.trim().toLowerCase()
  if (normDetail === normProvider) return `${providerName} · ${display}`
  const prefix = `${providerName.trim()} · `
  if (normDetail.startsWith(prefix.toLowerCase())) {
    const rest = disambiguator.trim().slice(prefix.length).trim()
    return rest ? `${providerName} · ${display} · ${rest}` : `${providerName} · ${display}`
  }
  return `${providerName} · ${display} · ${disambiguator}`
}

/** The value whose row stands for a saved model now, which the lists hold in its place. */
export function rowValue(options: AgentOptions | undefined, model: string): string {
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  return shownValue(option?.choices ?? [], model) ?? model
}

/** The display name of an agent's official model or encoded Model API model choice. */
export function modelName(
  options: AgentOptions | undefined,
  model: string,
  providerCtx?: AgentModelProviderContext,
): string | null {
  const groups = modelGroups(options, providerCtx)
  const listed = groups.flatMap((g) => g.models).find((m) => m.value === rowValue(options, model))
  const decoded = decodeProviderModelChoice(model)
  if (decoded) {
    const provider = providerCtx?.providers.find((p) => p.id === decoded.providerId)
    const entry = provider?.models.find((m) => m.id === decoded.modelId)
    const display = listed?.label ?? resolveProviderModelName(decoded.modelId, entry?.name)
    return appendDisambiguator(provider?.name, display, listed?.disambiguator)
  }
  if (listed) {
    return listed.disambiguator ? `${listed.label} · ${listed.disambiguator}` : listed.name
  }
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  return option?.choices?.find((choice) => choice.value === model)?.name ?? null
}

/** A pinned choice as one radio value: the agent and the model, which no model id holds. */
export const pinnedValue = (agentId: AgentId, model: string): string => `${agentId}\0${model}`
