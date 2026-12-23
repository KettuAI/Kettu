// Resolves effective Bot model and reasoning effort when switching a Bot's agentId:
// preserves compatible selections across accounts on the same harness while clearing
// omitted fields when switching harnesses or when the target account's catalog rejects them.

import type { AgentOptions } from '@shared/agent-host'
import { decodeProviderModelChoice, hasUsableEffortChoices } from '@shared/agent-providers'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Bot, BotChanges } from '@shared/bots'
import { modelHasNoLevels } from '@shared/effort'
import { isConfigValue } from '@shared/thread'
import { resolveModelChoiceValue } from '../agent-options'

function isBotEffortCompatibleOnTarget(
  targetOptions: AgentOptions | null,
  model: string | null,
  effort: string,
): boolean {
  if (model !== null) {
    const decoded = decodeProviderModelChoice(model)
    if (decoded !== null) {
      if (modelHasNoLevels(targetOptions?.noLevels, model)) return false
      if (modelHasNoLevels(targetOptions?.noLevels, decoded.modelId)) return false
      const known = targetOptions?.levels?.[model] ?? targetOptions?.levels?.[decoded.modelId]
      if (hasUsableEffortChoices(known)) return isConfigValue(known, effort)
      return true
    }
  }
  if (!targetOptions) return true
  const configModel = targetOptions.config.find(
    (option) => option.category === 'model' && option.type === 'select',
  )
  const configLevel = targetOptions.config.find(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  if (model !== null) {
    if (modelHasNoLevels(targetOptions.noLevels, model)) return false
    const modelLevel = targetOptions.levels[model]
    if (modelLevel?.type === 'select') {
      return (modelLevel.choices?.length ?? 0) > 0 && isConfigValue(modelLevel, effort)
    }
    if (configLevel && (configLevel.choices?.length ?? 0) > 0) {
      return isConfigValue(configLevel, effort)
    }
    if (configModel && typeof configModel.value === 'string' && configModel.value === model) {
      return false
    }
    return true
  }
  const defaultModel = typeof configModel?.value === 'string' ? configModel.value : null
  if (defaultModel !== null && modelHasNoLevels(targetOptions.noLevels, defaultModel)) {
    return false
  }
  const defaultLevel =
    (defaultModel !== null ? targetOptions.levels[defaultModel] : undefined) ?? configLevel
  if (defaultLevel?.type === 'select') {
    return (defaultLevel.choices?.length ?? 0) > 0 && isConfigValue(defaultLevel, effort)
  }
  if (defaultModel !== null) return false
  return true
}

export function resolveBotAgentSwitchSelection(params: {
  current: Pick<Bot, 'agentId' | 'model' | 'effort'>
  changes: Pick<BotChanges, 'agentId' | 'model' | 'effort'>
  targetOptions?: AgentOptions | null
  hasProviderBinding?: (agentId: AgentId, providerId: string) => boolean
}): { model: string | null; effort: string | null } {
  const { current, changes, targetOptions = null, hasProviderBinding } = params
  if (changes.agentId === undefined || changes.agentId === current.agentId) {
    return {
      model: changes.model !== undefined ? changes.model : current.model,
      effort: changes.effort !== undefined ? changes.effort : current.effort,
    }
  }

  const targetAgentId = changes.agentId
  if (harnessOf(current.agentId) !== harnessOf(targetAgentId)) {
    return {
      model: changes.model !== undefined ? changes.model : null,
      effort: changes.effort !== undefined ? changes.effort : null,
    }
  }

  let nextModel: string | null
  let modelDropped = false
  if (changes.model !== undefined) {
    nextModel = changes.model
  } else if (current.model === null) {
    nextModel = null
  } else {
    const decoded = decodeProviderModelChoice(current.model)
    if (decoded !== null) {
      const bound = hasProviderBinding
        ? hasProviderBinding(targetAgentId, decoded.providerId)
        : true
      nextModel = bound ? current.model : null
      modelDropped = !bound
    } else {
      const modelOption = targetOptions?.config.find(
        (option) => option.category === 'model' && option.type === 'select',
      )
      if (modelOption && (modelOption.choices?.length ?? 0) > 0) {
        if (isConfigValue(modelOption, current.model)) {
          nextModel = current.model
        } else {
          const resolved = resolveModelChoiceValue(modelOption, current.model)
          nextModel = resolved
          modelDropped = resolved === null
        }
      } else {
        nextModel = current.model
      }
    }
  }

  let nextEffort: string | null
  if (changes.effort !== undefined) {
    nextEffort = changes.effort
  } else if (current.effort === null || modelDropped) {
    nextEffort = null
  } else {
    nextEffort = isBotEffortCompatibleOnTarget(targetOptions, nextModel, current.effort)
      ? current.effort
      : null
  }

  return { model: nextModel, effort: nextEffort }
}
