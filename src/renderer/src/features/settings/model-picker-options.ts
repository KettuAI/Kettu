import type { AgentOptions } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  resolveProviderRoute,
  supportsModelProviders,
  type AgentProvidersConfig,
} from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId, ConfigOption } from '@shared/thread'
import { resolveProviderModelName } from '@renderer/features/session/composer/model-list'

export type ModelChoice = NonNullable<ConfigOption['choices']>[number]

export interface AgentModelProviderContext {
  agentId: AgentId
  providers: readonly ModelProvider[]
  config?: AgentProvidersConfig | null
}

/**
 * An agent's selectable models grouped by source: native/official models (omitted when
 * `officialDisabled` is true) followed by each routable bound Model API provider.
 */
export function modelGroups(
  options: AgentOptions | undefined,
  providerCtx?: AgentModelProviderContext,
): { group: string | null; models: ModelChoice[] }[] {
  const harnessId = providerCtx ? harnessOf(providerCtx.agentId) : null
  const providerSupported = Boolean(harnessId && supportsModelProviders(harnessId))
  const officialDisabled = Boolean(
    providerSupported && providerCtx?.config?.officialDisabled === true,
  )
  const groups: { group: string | null; models: ModelChoice[] }[] = []

  if (!officialDisabled) {
    const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
    const choices = (option?.choices ?? []).filter(
      (choice) => choice.shownAs === undefined && !choice.value.startsWith('kettu_'),
    )
    for (const choice of choices) {
      const group = choice.group ?? null
      const last = groups.at(-1)
      if (last && last.group === group) last.models.push(choice)
      else groups.push({ group, models: [choice] })
    }
  }

  if (providerCtx && harnessId && providerSupported && providerCtx.config?.bindings.length) {
    const byId = new Map(providerCtx.providers.map((p) => [p.id, p]))
    for (const binding of providerCtx.config.bindings) {
      const provider = byId.get(binding.providerId)
      if (!provider) continue
      if (resolveProviderRoute(harnessId, provider, binding).kind === 'unavailable') continue
      const available = provider.models.filter((m) => !m.missingUpstream)
      const enabled = available.filter((m) => m.enabled)
      const candidates = enabled.length > 0 ? enabled : available
      const list =
        candidates.length > 0
          ? candidates
          : binding.mainModel?.trim()
            ? [{ id: binding.mainModel.trim(), name: binding.mainModel.trim() }]
            : []
      if (list.length === 0) continue
      groups.push({
        group: provider.name,
        models: list.map((m) => ({
          value: encodeProviderModelChoice(provider.id, m.id),
          name: resolveProviderModelName(m.id, m.name),
          group: provider.name,
        })),
      })
    }
  }

  return groups
}

/** The display name of an agent's official model or encoded Model API model choice. */
export function modelName(
  options: AgentOptions | undefined,
  model: string,
  providerCtx?: AgentModelProviderContext,
): string | null {
  const decoded = decodeProviderModelChoice(model)
  if (decoded) {
    const provider = providerCtx?.providers.find((p) => p.id === decoded.providerId)
    const entry = provider?.models.find((m) => m.id === decoded.modelId)
    const display = resolveProviderModelName(decoded.modelId, entry?.name)
    return provider ? `${provider.name} · ${display}` : display
  }
  const option = options?.config.find((o) => o.category === 'model' && o.type === 'select')
  return option?.choices?.find((choice) => choice.value === model)?.name ?? null
}

/** A pinned choice as one radio value: the agent and the model, which no model id holds. */
export const pinnedValue = (agentId: AgentId, model: string): string => `${agentId}\0${model}`
