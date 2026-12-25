import type { AgentAccount, AgentOptions } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { offeredProviderModels, type ModelProvider } from '@shared/providers'
import {
  booleanConfigValue,
  type AgentId,
  type ConfigOption,
  type SessionProviderView,
} from '@shared/thread'
import { listedOrigins, type ListedOrigin } from '@renderer/features/agents/model-origins'
import { splitName, type SelectOption } from '@renderer/features/session/composer/levels'
import {
  modelLists,
  nameParts,
  resolveProviderModelName,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { isFast, isSpeedSelect } from '@renderer/features/session/composer/switch-options'
import { resolveProviderChoiceLabel } from '@renderer/features/session/new-session/start-options'
import { clearedBoundProvidersFor, usableBoundProvidersFor } from '@renderer/stores/agent-providers'
import type { SideConfigOverride } from '@renderer/stores/side-chat'

const FAST_ALIAS_RE = /^(fast|priority)$/i

export function modelOptionOf(
  config: readonly ConfigOption[] | undefined,
): SelectOption | undefined {
  return config?.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
}

export function effortOptionOf(
  config: readonly ConfigOption[] | undefined,
): SelectOption | undefined {
  return config?.find((o): o is SelectOption => o.category === 'thought_level' && isSelect(o))
}

export function fastOptionInfo(
  config: readonly ConfigOption[] | undefined,
): { supported: boolean; inherited: boolean } | null {
  if (!config) return null
  const boolOpt = config.find((o) => o.type === 'boolean' && isFast(o))
  if (boolOpt) return { supported: true, inherited: booleanConfigValue(boolOpt) === true }
  const speedOpt = config.find(
    (o): o is SelectOption =>
      isSpeedSelect(o) &&
      isSelect(o) &&
      o.choices.some((c) => FAST_ALIAS_RE.test(c.value) || /^fast$/i.test(c.name)),
  )
  if (speedOpt) {
    const current = typeof speedOpt.value === 'string' ? speedOpt.value.trim() : ''
    return { supported: true, inherited: FAST_ALIAS_RE.test(current) }
  }
  return null
}

export type SideModelChoice = NonNullable<ConfigOption['choices']>[number]

export interface SideAgentModels {
  officialDisabled: boolean
  hasBoundProvider: boolean
  /** The bound providers whose models the user unticked. */
  cleared: ModelProvider[]
  officialChoices: SideModelChoice[]
  providerChoices: SideModelChoice[]
  allChoices: SideModelChoice[]
  /** Where each of them comes from, by its value. */
  origins: Map<string, ListedOrigin>
}

/**
 * Resolves the selectable official and Model API choices for one side-chat agent, hiding
 * official models when `officialDisabled` is enabled and encoding provider choices cleanly.
 */
export function buildSideAgentModels({
  agentId,
  account,
  ownName,
  baseOption,
  providers,
  providerConfig,
}: {
  agentId: AgentId
  account: AgentAccount | null | undefined
  /** What the agent's own models go under while its account has no name. */
  ownName: string
  baseOption: SelectOption | undefined
  providers: readonly ModelProvider[]
  providerConfig: AgentProvidersConfig | null | undefined
}): SideAgentModels {
  const harnessId = harnessOf(agentId)
  const providerCapable = supportsModelProviders(harnessId)
  const officialDisabled = Boolean(providerCapable && providerConfig?.officialDisabled === true)
  const rawOfficial = (baseOption?.choices ?? []).filter((c) => !isKettuManagedModelChoice(c))
  const officialLists = rawOfficial.length > 0 ? modelLists(rawOfficial, undefined) : null
  const officialChoices = officialDisabled ? [] : rawOfficial

  const usableBound = providerCapable
    ? usableBoundProvidersFor(harnessId, providerConfig, providers)
    : []
  const providerChoices: SideModelChoice[] = []
  for (const { provider, binding } of usableBound) {
    const candidates = offeredProviderModels(provider)
    const list =
      candidates.length > 0
        ? candidates
        : binding.mainModel?.trim()
          ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
          : []
    for (const m of list) {
      const encoded = encodeProviderModelChoice(provider.id, m.id)
      if (providerChoices.some((c) => c.value === encoded)) continue
      providerChoices.push({
        value: encoded,
        name: resolveProviderModelName(m.id, m.name, officialLists?.all),
        group: provider.name,
        modelId: m.id,
      })
    }
  }

  return {
    officialDisabled,
    hasBoundProvider: usableBound.length > 0,
    cleared: providerCapable ? clearedBoundProvidersFor(harnessId, providerConfig, providers) : [],
    officialChoices,
    providerChoices,
    allChoices: [...officialChoices, ...providerChoices],
    origins: listedOrigins({
      lists: officialDisabled ? null : officialLists,
      account,
      ownName,
      bound: usableBound,
    }),
  }
}

/** A model as the controls name it: where it comes from, and its name without what qualifies it. */
export interface SideModelName {
  origin: string
  name: string
}

export function sideModelName(
  read: ModelRead | null,
  rawValue: string | null,
  providers: readonly ModelProvider[],
  origins: ReadonlyMap<string, ListedOrigin>,
): SideModelName | null {
  const decoded = resolveProviderChoiceLabel(rawValue, providers)
  if (decoded) {
    return { origin: origins.get(rawValue!)?.lead ?? decoded.origin, name: decoded.modelName }
  }
  if (read) return { origin: origins.get(read.value)?.lead ?? '', name: nameParts(read).short }
  if (!rawValue) return null
  const [, rest] = splitName(rawValue)
  return { origin: '', name: rest || rawValue }
}

export const sideModelText = (model: SideModelName | null): string | null =>
  model && [model.origin, model.name].filter(Boolean).join(' · ')

/** Human-friendly label for a model value stored on a side-chat entry. */
export function sideModelLabel(
  agentId: AgentId,
  account: AgentAccount | null | undefined,
  modelValue: string,
  sessionAgentId: AgentId,
  sessionConfig: readonly ConfigOption[],
  allOptions: Partial<Record<AgentId, AgentOptions>>,
  providers: readonly ModelProvider[],
): string {
  const option =
    (agentId === sessionAgentId ? modelOptionOf(sessionConfig) : undefined) ??
    modelOptionOf(allOptions[agentId]?.config)
  const lists = option ? modelLists(option.choices, modelValue) : null
  const origins = listedOrigins({ lists, account, ownName: '' })
  return (
    sideModelText(sideModelName(lists?.chosen ?? null, modelValue, providers, origins)) ??
    modelValue
  )
}

/** Whether a same-agent Claude side-chat override differs from the parent session's active config. */
export function sideOverridesDifferFromSession(
  sessionConfig: readonly ConfigOption[],
  override: SideConfigOverride,
  sessionProvider?: SessionProviderView | null,
): boolean {
  if (override.model !== null) {
    const decoded = decodeProviderModelChoice(override.model)
    if (decoded) {
      if (
        !sessionProvider ||
        sessionProvider.providerId !== decoded.providerId ||
        sessionProvider.model !== decoded.modelId
      ) {
        return true
      }
    } else if (sessionProvider) {
      return true
    } else {
      const opt = modelOptionOf(sessionConfig)
      if (!opt || typeof opt.value !== 'string') return true
      const activeChoice = opt.choices.find((c) => c.value === opt.value)
      if (override.model !== opt.value && override.model !== activeChoice?.shownAs) return true
    }
  }
  if (override.effort !== null) {
    const opt = effortOptionOf(sessionConfig)
    if (!opt || typeof opt.value !== 'string' || override.effort !== opt.value) return true
  }
  if (override.fast !== null) {
    const info = fastOptionInfo(sessionConfig)
    const activeFast = info ? info.inherited : false
    if (sessionConfig.length === 0 || override.fast !== activeFast) return true
  }
  return false
}

/** The models of one source, below its heading where the agent has several sources. */
export interface SideModelGroup {
  key: string
  heading: string
  items: ModelRead[]
}

export function groupBySource(
  models: readonly ModelRead[],
  origins: ReadonlyMap<string, ListedOrigin>,
): SideModelGroup[] {
  const several = new Set([...origins.values()].map((one) => one.sourceId)).size > 1
  const groups = new Map<string, SideModelGroup>()
  for (const item of models) {
    const origin = origins.get(item.value)
    const key = origin?.sourceId ?? ''
    const group = groups.get(key) ?? {
      key,
      heading: several ? (origin?.source ?? '') : '',
      items: [],
    }
    group.items.push(item)
    groups.set(key, group)
  }
  return [...groups.values()]
}
