import { useCallback, useMemo } from 'react'
import { namedModelText } from '@renderer/features/agents/model-origins'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { useRanModelName } from '@renderer/features/session/subagent/model'
import { useThreadsStore } from '@renderer/stores/threads'
import { readSwarmModel } from './swarm-model'

/** A Swarm worker's model as its Coordinator's menus name it. */
export interface SwarmModelLabel {
  /** Where the model comes from; empty for one of the agent's own account. */
  origin: string
  name: string
  effort: string | null
  /** All of it in one line. */
  label: string
}

/** Names Swarm workers' raw model ids as their Coordinator's menus do. */
export function useSwarmModelNames(
  coordinatorSessionId: string | null | undefined,
): (rawModelId: string | null | undefined) => SwarmModelLabel | null {
  const config = useThreadsStore(
    (s) => s.replicas[coordinatorSessionId ?? '']?.state?.session.config,
  )
  const nameModel = useRanModelName(coordinatorSessionId ?? '')
  const levelName = useLevelName()
  return useCallback(
    (rawModelId) => {
      const read = readSwarmModel(config, rawModelId, (id) => nameModel(id, null).origin !== '')
      if (!read) return null
      const named = nameModel(read.id, read.choice)
      const effort = read.effort ? levelName(read.effort) : null
      return {
        ...named,
        effort,
        label: [namedModelText(named), effort].filter(Boolean).join(' · '),
      }
    },
    [config, nameModel, levelName],
  )
}

export function useSwarmModel(
  coordinatorSessionId: string | null | undefined,
  rawModelId: string | null | undefined,
): SwarmModelLabel | null {
  const nameOf = useSwarmModelNames(coordinatorSessionId)
  return useMemo(() => nameOf(rawModelId), [nameOf, rawModelId])
}
