// Merges bound Model API providers into the AgentOptions view consumed by session tools,
// Bots, and cross-host `sessions.toolCatalog`, aligning model discovery and effort choices
// with normal new sessions and hiding disabled or signed-out official models.

import type { AgentOptions } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  effectiveDefaultSelection,
  encodeProviderModelChoice,
  isKettuManagedModelChoice,
  isKettuManagedModelValue,
  resolveProviderEffortOption,
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  defaultProviderModelId,
  offeredProviderModels,
  providerModelsCleared,
  type ModelProvider,
  type ProviderModel,
} from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'

type ModelChoice = NonNullable<ConfigOption['choices']>[number]

export interface MergeProviderToolOptionsParams {
  agentId: AgentId
  cached: AgentOptions | null
  config: AgentProvidersConfig | null | undefined
  providers: readonly ModelProvider[]
  /** True when the agent's official/native sign-in is required (`status.signIn === 'required'`). */
  officialSignedOut?: boolean
}

function resolveDefaultProviderChoice(
  config: AgentProvidersConfig | null | undefined,
  def: AgentProvidersConfig['defaultSelection'],
  providersById: ReadonlyMap<string, ModelProvider>,
  providerChoices: readonly ModelChoice[],
  seenEncoded: ReadonlySet<string>,
): string | null {
  if (def?.kind === 'provider') {
    const binding = config?.bindings.find((item) => item.providerId === def.providerId)
    const provider = binding ? providersById.get(binding.providerId) : undefined
    if (provider && binding) {
      const preferred =
        def.model?.trim() || binding.mainModel?.trim() || defaultProviderModelId(provider)
      if (preferred) {
        const encoded = encodeProviderModelChoice(provider.id, preferred)
        if (seenEncoded.has(encoded)) return encoded
      }
      const firstOfProvider = providerChoices.find(
        (choice) => decodeProviderModelChoice(choice.value)?.providerId === provider.id,
      )
      if (firstOfProvider) return firstOfProvider.value
    }
  }
  return providerChoices[0]?.value ?? null
}

/**
 * Returns the effective `AgentOptions` for session tools (`list_agents`, `start_session`,
 * `sessions.toolCatalog`), merging routable bound Model API provider models and their effort
 * options while omitting official/native models when `officialDisabled` or `officialSignedOut`
 * is active.
 */
export function mergeProviderToolOptions(
  params: MergeProviderToolOptionsParams,
): AgentOptions | null {
  const { agentId, cached, config, providers, officialSignedOut = false } = params
  const harnessId = harnessOf(agentId)
  if (!supportsModelProviders(harnessId)) return cached

  const officialDisabled = config?.officialDisabled === true
  const excludeOfficial = officialDisabled || officialSignedOut

  const providersById = new Map(providers.map((provider) => [provider.id, provider]))
  const providerChoices: ModelChoice[] = []
  const providerLevels: Record<string, ConfigOption> = {}
  const providerNoLevels: string[] = []
  const seenEncoded = new Set<string>()
  const isProviderChoice = (value: string): boolean => decodeProviderModelChoice(value) !== null
  const knownLevels = excludeOfficial
    ? Object.fromEntries(
        Object.entries(cached?.levels ?? {}).filter(([model]) => isProviderChoice(model)),
      )
    : cached?.levels

  if (config?.bindings.length) {
    for (const binding of config.bindings) {
      const provider = providersById.get(binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      if (resolveProviderRoute(harnessId, provider, binding).kind === 'unavailable') continue

      const candidates = offeredProviderModels(provider)
      const list: Array<
        Pick<ProviderModel, 'id' | 'name' | 'reasoning' | 'reasoningLevels' | 'protocols'>
      > =
        candidates.length > 0
          ? candidates
          : binding.mainModel?.trim()
            ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
            : []

      for (const entry of list) {
        if (resolveProviderRoute(harnessId, provider, binding, entry).kind === 'unavailable') {
          continue
        }
        const encoded = encodeProviderModelChoice(provider.id, entry.id)
        if (seenEncoded.has(encoded)) continue
        seenEncoded.add(encoded)

        const rawName = entry.name?.trim()
        const display = rawName && rawName !== entry.id ? rawName : entry.id
        providerChoices.push({
          value: encoded,
          name: `${provider.name} · ${display}`,
          group: provider.name,
          modelId: entry.id,
        })

        const effortOption = resolveProviderEffortOption({
          harnessId,
          providerView: { providerId: provider.id, model: entry.id },
          providerRecord: provider,
          knownLevels,
          fallbackOption: undefined,
          pickedValue: undefined,
        })
        if (effortOption) {
          providerLevels[encoded] = effortOption
        } else {
          providerNoLevels.push(encoded)
        }
      }
    }
  }

  const baseModelOpt = cached?.config.find(
    (option) => option.category === 'model' && option.type === 'select',
  )
  const baseChoices = baseModelOpt?.choices ?? []
  const nativeChoices = baseChoices.filter((choice) => !isKettuManagedModelChoice(choice))
  const removedManagedValues = new Set(
    baseChoices.filter(isKettuManagedModelChoice).map((choice) => choice.value),
  )
  // A native model can share its value with a synthetic one, and its cached data stays.
  for (const choice of nativeChoices) removedManagedValues.delete(choice.value)
  const isLeakedModel = (value: string): boolean =>
    isKettuManagedModelValue(value) || removedManagedValues.has(value)
  const hasLeakedCachedEntries =
    nativeChoices.length < baseChoices.length ||
    (typeof baseModelOpt?.value === 'string' && isLeakedModel(baseModelOpt.value)) ||
    Object.keys(cached?.levels ?? {}).some(isLeakedModel) ||
    (cached?.noLevels ?? []).some(isLeakedModel)

  if (!excludeOfficial && providerChoices.length === 0 && !hasLeakedCachedEntries) return cached

  const officialChoices = excludeOfficial ? [] : nativeChoices
  const allChoices = [...officialChoices, ...providerChoices]

  const keptConfig = (cached?.config ?? []).filter((option) =>
    excludeOfficial
      ? option.category !== 'model' &&
        option.category !== 'thought_level' &&
        option.category !== 'model_config'
      : option.category !== 'model',
  )

  if (allChoices.length === 0) {
    const cleanKeptConfig = hasLeakedCachedEntries
      ? keptConfig.filter(
          (option) => option.category !== 'thought_level' && option.category !== 'model_config',
        )
      : keptConfig
    if (cleanKeptConfig.length === 0) return null
    const keptIds = new Set(cleanKeptConfig.map((option) => option.id))
    const keptRemembered: Record<string, string | boolean> = {}
    for (const [key, value] of Object.entries(cached?.remembered ?? {})) {
      if (keptIds.has(key)) keptRemembered[key] = value
    }
    return {
      agentId,
      config: cleanKeptConfig,
      levels: {},
      remembered: keptRemembered,
      observedAt: cached?.observedAt ?? 0,
    }
  }

  const defaultSelection = effectiveDefaultSelection(config, providers)
  const defaultProvider = resolveDefaultProviderChoice(
    config,
    defaultSelection,
    providersById,
    providerChoices,
    seenEncoded,
  )
  const baseValue =
    typeof baseModelOpt?.value === 'string' &&
    allChoices.some((choice) => choice.value === baseModelOpt.value)
      ? baseModelOpt.value
      : null
  const defaultValue = excludeOfficial
    ? (defaultProvider ?? allChoices[0]!.value)
    : defaultSelection?.kind === 'provider' && defaultProvider
      ? defaultProvider
      : (baseValue ?? defaultProvider ?? allChoices[0]!.value)

  const mergedModelOpt: ConfigOption = {
    id: baseModelOpt?.id ?? 'model',
    name: baseModelOpt?.name ?? 'Model',
    category: 'model',
    type: 'select',
    value: defaultValue,
    choices: allChoices,
  }

  const cleanCachedLevels: Record<string, ConfigOption> = {}
  if (!excludeOfficial && cached?.levels) {
    for (const [key, value] of Object.entries(cached.levels)) {
      if (!isLeakedModel(key) && !isProviderChoice(key)) cleanCachedLevels[key] = value
    }
  }
  const cleanCachedNoLevels = excludeOfficial
    ? []
    : (cached?.noLevels ?? []).filter((key) => !isLeakedModel(key) && !isProviderChoice(key))
  const mergedLevels: Record<string, ConfigOption> = excludeOfficial
    ? { ...providerLevels }
    : { ...cleanCachedLevels, ...providerLevels }
  const mergedNoLevels = excludeOfficial
    ? [...providerNoLevels]
    : [...new Set([...cleanCachedNoLevels, ...providerNoLevels])]

  const providerEncodedValues = providerChoices.map((choice) => choice.value)
  const mergedNoSpeeds = excludeOfficial
    ? undefined
    : providerEncodedValues.length > 0 || (cached?.noSpeeds?.length ?? 0) > 0
      ? [...new Set([...(cached?.noSpeeds ?? []), ...providerEncodedValues])]
      : undefined

  let mergedRemembered: Record<string, string | boolean>
  if (excludeOfficial) {
    const keptIds = new Set(keptConfig.map((option) => option.id))
    mergedRemembered = {}
    for (const [key, value] of Object.entries(cached?.remembered ?? {})) {
      if (keptIds.has(key)) mergedRemembered[key] = value
    }
  } else {
    mergedRemembered = cached?.remembered ?? {}
  }

  return {
    agentId,
    config: [mergedModelOpt, ...keptConfig],
    levels: mergedLevels,
    ...(mergedNoLevels.length > 0 ? { noLevels: mergedNoLevels } : {}),
    ...(!excludeOfficial && cached?.speeds ? { speeds: cached.speeds } : {}),
    ...(mergedNoSpeeds && mergedNoSpeeds.length > 0 ? { noSpeeds: mergedNoSpeeds } : {}),
    remembered: mergedRemembered,
    ...(!excludeOfficial && cached?.defaults ? { defaults: cached.defaults } : {}),
    observedAt: cached?.observedAt ?? 0,
    ...(cached?.provisional !== undefined ? { provisional: cached.provisional } : {}),
    ...(!excludeOfficial && cached?.pinned ? { pinned: cached.pinned } : {}),
    ...(!excludeOfficial && cached?.recent ? { recent: cached.recent } : {}),
    ...(cached?.startMode !== undefined ? { startMode: cached.startMode } : {}),
  }
}
