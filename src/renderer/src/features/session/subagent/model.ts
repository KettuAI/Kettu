import { useCallback, useMemo } from 'react'
import { subagentModelChoice, subagentRan, type SubagentRan } from '@shared/subagent-model'
import type { ConfigOption } from '@shared/thread'
import {
  namedModelText,
  ranModelName,
  type NamedModel,
} from '@renderer/features/agents/model-origins'
import { useAgentProviderConfig } from '@renderer/stores/agent-providers'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useLevelName } from '../composer/level-name'
import { useSessionMenus } from './session-menus'

export { subagentRan, type SubagentRan }

/** What a sub-agent ran on, in words. */
export interface SubagentNames {
  /** Where the model comes from; empty for one of the agent's own account. */
  origin: string
  /** The model's name; null when unknown. */
  model: string | null
  /** The effort's name; null when unknown, and never without a model. */
  effort: string | null
  /** Both in one line; null when the model is unknown. */
  label: string | null
}

type ModelChoice = NonNullable<ConfigOption['choices']>[number]

/** Names the models that ran for a session, a sub-agent's or a swarm worker's, by its own menu. */
export function useRanModelName(
  sessionId: string,
): (id: string, choice: ModelChoice | null) => NamedModel {
  const menus = useSessionMenus(sessionId)
  const agentId = menus?.agentId ?? null
  const provider = menus?.provider ?? null
  const config = menus?.config
  const hostId = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return summary ? hostOfSession(summary) : null
  })
  const account = useAgentsStore((s) =>
    agentId ? agentsOn(s, hostId).byId[agentId]?.account : undefined,
  )
  const { providers, config: bound } = useAgentProviderConfig(hostId, agentId)
  return useCallback(
    (id, choice) =>
      ranModelName(id, choice, {
        choices: config?.find((option) => option.category === 'model')?.choices ?? [],
        provider,
        providers: providers.filter(
          (one) =>
            one.id === provider?.providerId ||
            bound.bindings.some((binding) => binding.providerId === one.id),
        ),
        account,
      }),
    [config, provider, providers, bound, account],
  )
}

/**
 * What a sub-agent ran on, by the names its parent's menus give the model and the effort; nothing
 * until those are read.
 */
export function useSubagentNames(
  parentId: string | null | undefined,
  ran: SubagentRan | null | undefined,
): SubagentNames {
  const modelId = ran?.model ?? null
  const effortId = ran?.effort ?? null
  // Nothing is read for one that told no model.
  const above = (modelId && parentId) || ''
  const menus = useSessionMenus(above)
  const config = menus?.config
  const waits = !!above && !menus
  const nameModel = useRanModelName(above)
  const levelName = useLevelName()
  return useMemo(() => {
    const named =
      modelId && !waits ? nameModel(modelId, subagentModelChoice(config, modelId)) : null
    const model = named?.name ?? null
    const levels = config?.find((option) => option.category === 'thought_level')?.choices
    const effort =
      model && effortId
        ? levelName(effortId, levels?.find((choice) => choice.value === effortId)?.name)
        : null
    return {
      origin: named?.origin ?? '',
      model,
      effort,
      label: named && [namedModelText(named), effort].filter(Boolean).join(' '),
    }
  }, [config, waits, nameModel, modelId, effortId, levelName])
}
