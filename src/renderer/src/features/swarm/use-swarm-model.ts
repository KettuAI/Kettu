import { useMemo } from 'react'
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

export function useSwarmModel(
  coordinatorSessionId: string | null | undefined,
  rawModelId: string | null | undefined,
): SwarmModelLabel | null {
  const config = useThreadsStore(
    (s) => s.replicas[coordinatorSessionId ?? '']?.state?.session.config,
  )
  const nameModel = useRanModelName(coordinatorSessionId ?? '')
  const levelName = useLevelName()
  return useMemo(() => {
    const read = readSwarmModel(config, rawModelId)
    if (!read) return null
    const named = nameModel(read.id, read.choice)
    const effort = read.effort ? levelName(read.effort) : null
    return {
      ...named,
      effort,
      label: [namedModelText(named), effort].filter(Boolean).join(' · '),
    }
  }, [config, rawModelId, nameModel, levelName])
}
