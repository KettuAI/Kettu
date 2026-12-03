import type { TFunction } from 'i18next'
import type { AgentId } from '@shared/thread'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import {
  MAIN_MODELS,
  defaultUses,
  moreInOrder,
  splitQualifier,
  type ModelLists,
  type ModelRead,
} from './model-list'
import { ModelMark } from './model-mark'
import { modelRating } from './model-ratings'

/**
 * The Model Picker's rows for an agent's lists: at most four in the main list, a chosen model the
 * list leaves out taking its last row, and the rest for More models, grouped by provider when the
 * models come from several.
 */
export function pickerModels(
  lists: ModelLists,
  agentId: AgentId,
  t: TFunction<'composer'>,
): { models: PickerModel[]; more: PickerModel[]; byValue: Map<string, ModelRead> } {
  const row = (read: ModelRead): PickerModel => {
    const uses = read.isDefault ? defaultUses(read, lists.all) : null
    // A row's name keeps the model alone, so a long one is not cut; its qualifier leads the line under it.
    const [short, qualifier] = read.isDefault ? [read.name, ''] : splitQualifier(read.name)
    const description =
      [
        qualifier,
        !uses && lists.several ? read.provider : '',
        uses ? t('controls.defaultUses', { model: uses }) : read.choice.description,
      ]
        .filter(Boolean)
        .join(' · ') || undefined
    // The agent's Default takes the bars of the model it runs, when the agent says which.
    const runs = read.choice.modelId
    const rating = read.isDefault
      ? runs
        ? modelRating({ value: runs, name: uses ?? runs })
        : null
      : modelRating(read.choice, read.older)
    return {
      id: read.value,
      name: read.name,
      ...(short !== read.name ? { short } : {}),
      ...(description ? { description } : {}),
      icon: <ModelMark read={read} agentId={agentId} />,
      ...(rating ?? {}),
    }
  }
  // Four rows at most: a chosen model the main list leaves out takes a row after it, or its last
  // row when it has four, which moves to More.
  const shown = lists.extra ? [...lists.main.slice(0, MAIN_MODELS - 1), lists.extra] : lists.main
  const left = lists.all.filter((read) => !shown.includes(read))
  return {
    models: shown.map(row),
    more: moreInOrder(left).map((read): PickerModel => ({
      id: read.value,
      name: read.name,
      icon: <ModelMark read={read} agentId={agentId} />,
      ...(lists.several && read.provider ? { group: read.provider } : {}),
    })),
    byValue: new Map(lists.all.map((read) => [read.value, read])),
  }
}
