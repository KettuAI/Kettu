import { useCallback, useMemo } from 'react'
import type { ModelOrigin } from '@shared/provider-model-display'
import { namedModelText } from '@renderer/features/agents/model-origins'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { useRanModelName } from '@renderer/features/session/subagent/model'
import { useSessionMenus } from '@renderer/features/session/subagent/session-menus'
import { readSwarmModel } from './swarm-model'

/** A Swarm worker's model as its Coordinator's menus name it. */
export interface SwarmModelLabel {
  /** Where the model comes from; null for one of the agent's own account. */
  origin: ModelOrigin | null
  name: string
  effort: string | null
  /** All of it in one line. */
  label: string
}

/** Names Swarm workers' raw model ids as their Coordinator's menus do; null until those are read. */
export function useSwarmModelNames(
  coordinatorSessionId: string | null | undefined,
): (rawModelId: string | null | undefined) => SwarmModelLabel | null {
  const menus = useSessionMenus(coordinatorSessionId ?? '')
  const config = menus?.config
  const waits = !!coordinatorSessionId && !menus
  const nameModel = useRanModelName(coordinatorSessionId ?? '')
  const levelName = useLevelName()
  return useCallback(
    (rawModelId) => {
      if (waits) return null
      const read = readSwarmModel(config, rawModelId, (id) => nameModel(id, null).origin !== null)
      if (!read) return null
      const named = nameModel(read.id, read.choice)
      const effort = read.effort ? levelName(read.effort) : null
      return {
        ...named,
        effort,
        label: namedModelText(named, effort),
      }
    },
    [config, waits, nameModel, levelName],
  )
}

export function useSwarmModel(
  coordinatorSessionId: string | null | undefined,
  rawModelId: string | null | undefined,
): SwarmModelLabel | null {
  const nameOf = useSwarmModelNames(coordinatorSessionId)
  return useMemo(() => nameOf(rawModelId), [nameOf, rawModelId])
}
