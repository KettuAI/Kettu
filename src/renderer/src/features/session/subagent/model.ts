import { useMemo } from 'react'
import { subagentModelName, subagentRan, type SubagentRan } from '@shared/subagent-model'
import { useLevelName } from '../composer/level-name'
import { useSessionView } from '../use-thread'

export { subagentRan, type SubagentRan }

/** What a sub-agent ran on, in words. */
export interface SubagentNames {
  /** The model's name; null when unknown. */
  model: string | null
  /** The effort's name; null when unknown, and never without a model. */
  effort: string | null
  /** Both in one line; null when the model is unknown. */
  label: string | null
}

/** What a sub-agent ran on, by the names its parent's menus give the model and the effort. */
export function useSubagentNames(
  parentId: string | null | undefined,
  ran: SubagentRan | null | undefined,
): SubagentNames {
  const config = useSessionView(parentId ?? '')?.config
  const levelName = useLevelName()
  const modelId = ran?.model ?? null
  const effortId = ran?.effort ?? null
  return useMemo(() => {
    const model = subagentModelName(config, modelId)
    const levels = config?.find((option) => option.category === 'thought_level')?.choices
    const effort =
      model && effortId
        ? levelName(effortId, levels?.find((choice) => choice.value === effortId)?.name)
        : null
    return { model, effort, label: model && [model, effort].filter(Boolean).join(' ') }
  }, [config, modelId, effortId, levelName])
}
