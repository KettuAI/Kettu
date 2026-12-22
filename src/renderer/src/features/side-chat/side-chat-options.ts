import type { AgentOptions } from '@shared/agent-host'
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
import { splitName, type SelectOption } from '@renderer/features/session/composer/levels'
import {
  modelLists,
  resolveProviderModelName,
  splitQualifier,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { isFast, isSpeedSelect } from '@renderer/features/session/composer/switch-options'
import { resolveProviderChoiceLabel } from '@renderer/features/session/new-session/start-options'
import {
  clearedBoundProvidersFor,
  usableBoundProvidersFor,
  useAgentProvidersStore,
} from '@renderer/stores/agent-providers'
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
}

/**
 * Resolves the selectable official and Model API choices for one side-chat agent, hiding
 * official models when `officialDisabled` is enabled and encoding provider choices cleanly.
 */
export function buildSideAgentModels({
  agentId,
  baseOption,
  providers,
  providerConfig,
}: {
  agentId: AgentId
  baseOption: SelectOption | undefined
  providers: readonly ModelProvider[]
  providerConfig: AgentProvidersConfig | null | undefined
}): SideAgentModels {
  const harnessId = harnessOf(agentId)
  const providerCapable = supportsModelProviders(harnessId)
  const officialDisabled = Boolean(providerCapable && providerConfig?.officialDisabled === true)
  const rawOfficial = (baseOption?.choices ?? []).filter((c) => !isKettuManagedModelChoice(c))
  const officialReads = rawOfficial.length > 0 ? modelLists(rawOfficial, undefined).all : undefined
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
        name: resolveProviderModelName(m.id, m.name, officialReads),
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
  }
}

export function shortModelName(
  read: ModelRead | null,
  rawValue: string | null,
  providers?: readonly ModelProvider[],
): string | null {
  if (rawValue) {
    const decoded = resolveProviderChoiceLabel(rawValue, providers ?? [])
    if (decoded) return decoded.modelName
  }
  if (read) {
    const [short] = read.isDefault ? [read.name] : splitQualifier(read.name)
    return short
  }
  if (!rawValue) return null
  const [, rest] = splitName(rawValue)
  return rest || rawValue
}

/** Human-friendly label for a model value stored on a side-chat entry. */
export function sideModelLabel(
  agentId: AgentId,
  modelValue: string,
  sessionAgentId: AgentId,
  sessionConfig: readonly ConfigOption[],
  allOptions: Partial<Record<AgentId, AgentOptions>>,
  providers?: readonly ModelProvider[],
): string {
  const resolvedProviders =
    providers ?? useAgentProvidersStore.getState().byHost.__local__?.providers ?? []
  const providerLabel = resolveProviderChoiceLabel(modelValue, resolvedProviders)
  if (providerLabel) return providerLabel.modelName
  const option =
    (agentId === sessionAgentId ? modelOptionOf(sessionConfig) : undefined) ??
    modelOptionOf(allOptions[agentId]?.config)
  if (option) {
    const lists = modelLists(option.choices, modelValue)
    const label = shortModelName(lists.chosen, modelValue, resolvedProviders)
    if (label) return label
  }
  return shortModelName(null, modelValue, resolvedProviders) ?? modelValue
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

export function groupByProvider(
  models: readonly ModelRead[],
): Array<{ provider: string; items: ModelRead[] }> {
  const groups: Array<{ provider: string; items: ModelRead[] }> = []
  const byProvider = new Map<string, ModelRead[]>()
  for (const item of models) {
    const key = item.provider || ''
    let list = byProvider.get(key)
    if (!list) {
      list = []
      byProvider.set(key, list)
      groups.push({ provider: key, items: list })
    }
    list.push(item)
  }
  return groups
}
