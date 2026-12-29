import { useMemo } from 'react'
import type { AgentOptions } from '@shared/agent-host'
import type { AgentId, ConfigOption } from '@shared/thread'
import {
  optionsOn,
  preparedFor,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { isSelect } from '@renderer/features/session/composer/options'
import { preparedConfig, startConfig, withOwnModels } from './start-options'

/** The prepared session's config once its agent answered, else the cached options. */
export function resolveStartConfig(
  entry: AgentOptions | undefined,
  picks: OptionValues | undefined,
  prepared: { config: readonly ConfigOption[] } | undefined,
  inheritedMode?: { optionId: string; value: string } | null,
): ConfigOption[] | null {
  if (prepared) {
    return preparedConfig(
      withOwnModels(prepared.config, entry),
      entry?.levels ?? {},
      picks,
      entry?.noLevels,
      entry?.speeds,
      entry?.noSpeeds,
      entry?.rememberedEfforts,
    )
  }
  return entry ? startConfig(entry, picks, { startMode: true, inheritedMode }) : null
}

/**
 * The options a new session with the agent on the host named starts with: its prepared session's
 * once it answered, else the cached ones with the agent's start mode (or inherited parent mode
 * for sub-sessions); null while neither is known.
 */
export function useStartConfig(
  agentId: AgentId | null,
  values?: OptionValues,
  hostId: string | null = null,
  inheritedMode?: { optionId: string; value: string } | null,
): ConfigOption[] | null {
  const entry = useAgentOptionsStore((s) => (agentId ? optionsOn(s, hostId)[agentId] : undefined))
  const picks = useAgentOptionsStore((s) => (agentId ? picksOf(s, hostId, agentId) : undefined))
  const prepared = useAgentOptionsStore((s) =>
    agentId ? preparedFor(s, hostId, agentId)?.summary?.prepared : undefined,
  )
  return useMemo(
    () => resolveStartConfig(entry, values ?? picks, prepared, inheritedMode),
    [entry, picks, prepared, values, inheritedMode],
  )
}

const EMPTY_START_MODELS: ReadonlyMap<AgentId, ConfigOption | undefined> = new Map()

/** The model each of the agents on the host named starts a new session with, as the options say. */
export function useStartModels(
  hostId: string | null,
  agentIds: readonly AgentId[],
): ReadonlyMap<AgentId, ConfigOption | undefined> {
  const active = agentIds.length > 0
  const entries = useAgentOptionsStore((s) => (active ? optionsOn(s, hostId) : null))
  const allPicks = useAgentOptionsStore((s) => (active ? s.picks : null))
  const prepared = useAgentOptionsStore((s) => (active ? s.prepared : null))
  return useMemo(() => {
    if (!active || !entries || !allPicks || !prepared) return EMPTY_START_MODELS
    return new Map(
      agentIds.map((id) => {
        const config = resolveStartConfig(
          entries[id],
          picksOf({ picks: allPicks }, hostId, id),
          preparedFor({ prepared }, hostId, id)?.summary?.prepared,
        )
        return [id, config?.find((o) => o.category === 'model' && isSelect(o))]
      }),
    )
  }, [active, entries, allPicks, prepared, hostId, agentIds])
}
