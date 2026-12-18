import type { TFunction } from 'i18next'
import { resolveModelDisambiguators } from '@shared/provider-model-display'
import type { AgentId } from '@shared/thread'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import {
  MAIN_MODELS,
  defaultUses,
  moreInOrder,
  rawChoiceModelId,
  splitQualifier,
  visibleMainModels,
  type ModelLists,
  type ModelRead,
} from './model-list'
import { ModelMark } from './model-mark'
import { modelRating } from './model-ratings'

/**
 * The Model Picker's rows for an agent's lists: keeps all pinned favorites in order and appends an
 * unpinned active model as a temporary trailing row, or caps auto mode at `limit`, with the rest
 * in More models grouped by provider when the models come from several.
 */
export function pickerModels(
  lists: ModelLists,
  agentId: AgentId,
  t: TFunction<'composer'>,
  limit: number = MAIN_MODELS,
): { models: PickerModel[]; more: PickerModel[]; byValue: Map<string, ModelRead> } {
  const cap = Math.max(1, limit)
  const disambiguators = resolveModelDisambiguators(
    lists.all.map((read) => ({
      key: read.value,
      displayName: read.name,
      modelId: rawChoiceModelId(read.choice),
      sourceId: read.provider,
      sourceName: read.provider,
    })),
  )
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
    const rawId = rawChoiceModelId(read.choice)
    const flyCaption =
      rawId && !read.isDefault
        ? description && description.toLowerCase().includes(rawId.toLowerCase())
          ? description
          : [rawId, description].filter(Boolean).join(' · ')
        : undefined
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
      ...(flyCaption ? { flyCaption } : {}),
      icon: <ModelMark read={read} agentId={agentId} />,
      ...(rating ?? {}),
    }
  }
  const { models: shown, extra } = visibleMainModels(lists, cap)
  const left = lists.all.filter((read) => !shown.includes(read))
  return {
    models: shown.map((read) =>
      read === extra ? { ...row(read), tag: t('controls.currentTag'), separated: true } : row(read),
    ),
    more: moreInOrder(left).map((read): PickerModel => {
      const group = lists.several && read.provider ? read.provider : undefined
      const detail = disambiguators.get(read.value)
      return {
        ...row(read),
        ...(group ? { group } : {}),
        ...(detail && detail !== group ? { flyDetail: detail } : {}),
      }
    }),
    byValue: new Map(lists.all.map((read) => [read.value, read])),
  }
}
