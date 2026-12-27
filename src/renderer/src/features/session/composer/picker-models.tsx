import type { TFunction } from 'i18next'
import type { AgentAccount } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { PickerModel } from '@renderer/components/affect/model-picker'
import type { MenuGateway } from '@renderer/features/agents/menu-gateway'
import {
  VIA_GATEWAY,
  gatewayContext,
  ownModelEnds,
  ownModelItem,
  ownSourceName,
  type RowFacts,
} from '@renderer/features/agents/model-origins'
import {
  MAIN_MODELS,
  defaultUses,
  moreInOrder,
  nameParts,
  nameWithUpstream,
  rawChoiceModelId,
  visibleMainModels,
  type ModelLists,
  type ModelRead,
} from './model-list'
import { ModelMark } from './model-mark'
import { modelRating } from './model-ratings'

/** The agent's description of a model, without the prices some of them end with. */
const withoutPrices = (description: string | undefined): string =>
  (description ?? '')
    .split(' · ')
    .filter((part) => !/[$€£¥]\s?\d/.test(part))
    .join(' · ')

/**
 * The Model Picker's rows for an agent's lists: keeps all pinned favorites in order and appends an
 * unpinned active model as a temporary trailing row, or caps auto mode, with the rest in More
 * models. `facts` tells where each comes from: a provider of the agent's own when the models come
 * from several, else the account or the gateway in the agent's settings. The models of a gateway
 * that is down stay listed and cannot be picked.
 */
export function pickerModels(
  lists: ModelLists,
  agentId: AgentId,
  t: TFunction<'composer'>,
  account: AgentAccount | null | undefined,
  gateway: MenuGateway | null = null,
): {
  models: PickerModel[]
  more: PickerModel[]
  byValue: Map<string, ModelRead>
  facts: Map<string, RowFacts>
} {
  const viaGateway = gateway !== null || account?.kind === 'gateway'
  const ownName = ownSourceName(lists, account, t('providers.officialGroup'))
  const usesOf = (read: ModelRead) => (read.isDefault ? defaultUses(read, lists.all) : null)
  const factsOf = (read: ModelRead): RowFacts => {
    const uses = usesOf(read)
    return {
      ...ownModelItem(read, lists, account, ownName),
      ends: ownModelEnds(read, account),
      ...(uses
        ? {
            line: t('controls.defaultUses', {
              model: nameWithUpstream({ ...read, name: uses }),
            }),
          }
        : {}),
    }
  }
  const row = (read: ModelRead): PickerModel => {
    const { name, short } = nameParts(read)
    const about = withoutPrices(read.choice.description)
    const modelId = read.isDefault ? '' : rawChoiceModelId(read.choice)
    const caption = viaGateway
      ? [modelId, about.replace(VIA_GATEWAY, '')].filter(Boolean).join(' · ')
      : about || modelId
    // The agent's Default takes the bars of the model it runs, when the agent says which.
    const runs = read.choice.modelId
    const context = gateway ? gatewayContext(read, account) : ''
    const rating = read.isDefault
      ? runs
        ? modelRating({ value: runs, name: usesOf(read) ?? runs })
        : null
      : modelRating(read.choice, read.older)
    return {
      id: read.value,
      name,
      // A row's name keeps the model alone, so a long one is not cut; its qualifier is on the line under it.
      ...(short !== name ? { short } : {}),
      ...(caption ? { caption } : {}),
      ...(gateway && read.choice.isNew ? { mark: gateway.newLabel } : {}),
      ...(gateway?.down ? { disabled: true } : {}),
      ...(context ? { flyDetail: context } : {}),
      icon: <ModelMark read={read} agentId={agentId} />,
      ...(rating ?? {}),
    }
  }
  const { models: shown, extra } = visibleMainModels(lists, MAIN_MODELS)
  const left = lists.all.filter((read) => !shown.includes(read))
  return {
    models: shown.map((read) =>
      read === extra ? { ...row(read), tag: t('controls.currentTag'), separated: true } : row(read),
    ),
    more: moreInOrder(left).map(row),
    byValue: new Map(lists.all.map((read) => [read.value, read])),
    facts: new Map(lists.all.map((read) => [read.value, factsOf(read)])),
  }
}
