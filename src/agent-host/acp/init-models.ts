// Reads model state advertised directly in ACP `initialize` `_meta.modelState` (for example,
// Grok CLI `grok agent stdio`), so Kettu can populate selectable models and per-model reasoning
// efforts without opening a hidden session when the agent does not advertise `session/delete`.

import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'
import { GROK_DEFAULT_MODE, withGrokMode } from './grok-access'
import {
  SESSION_MODELS_META,
  readHermesSessionModelState,
  sessionModelStateConfigOption,
} from './hermes-config'

type ConfigChoice = NonNullable<ConfigOption['choices']>[number]

export interface InitModelOptions {
  initialConfig: ConfigOption[]
  initialModelLevels?: Record<string, ConfigOption | null>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function readModelReasoningEffort(modelMeta: unknown): ConfigOption | null | undefined {
  if (!isRecord(modelMeta)) return undefined
  const supports = modelMeta.supportsReasoningEffort ?? modelMeta.supports_reasoning_effort
  if (supports === false) return null
  const rawEfforts = modelMeta.reasoningEfforts ?? modelMeta.reasoning_efforts
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return undefined

  const choices: ConfigChoice[] = []
  const seen = new Set<string>()
  let defaultFromList: string | null = null
  for (const item of rawEfforts) {
    if (typeof item === 'string') {
      const value = nonEmptyString(item)
      if (!value || seen.has(value)) continue
      seen.add(value)
      choices.push({ value, name: value })
      continue
    }
    if (!isRecord(item)) continue
    const value = nonEmptyString(item.value) ?? nonEmptyString(item.id)
    if (!value || seen.has(value)) continue
    seen.add(value)
    const name = nonEmptyString(item.label) ?? nonEmptyString(item.name) ?? value
    const description = nonEmptyString(item.description)
    choices.push({
      value,
      name,
      ...(description ? { description } : {}),
    })
    if (item.default === true && !defaultFromList) defaultFromList = value
  }
  if (choices.length === 0) return undefined

  const declared =
    nonEmptyString(modelMeta.reasoningEffort) ?? nonEmptyString(modelMeta.reasoning_effort)
  const value =
    (declared && choices.some((choice) => choice.value === declared) ? declared : null) ??
    defaultFromList ??
    choices[0]!.value

  return {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices,
  }
}

/**
 * Extracts per-model `thought_level` options from ACP `initialize` `_meta.modelState`, when
 * models advertise `_meta.reasoningEfforts` or `_meta.supportsReasoningEffort`.
 */
export function initModelLevels(meta: unknown): Record<string, ConfigOption | null> | undefined {
  if (!isRecord(meta)) return undefined
  const modelState = meta.modelState ?? meta.model_state
  if (!isRecord(modelState)) return undefined
  const rawModels = Array.isArray(modelState.availableModels)
    ? modelState.availableModels
    : Array.isArray(modelState.available_models)
      ? modelState.available_models
      : null
  if (!rawModels) return undefined

  const levels: Record<string, ConfigOption | null> = {}
  for (const item of rawModels) {
    if (!isRecord(item)) continue
    const modelId =
      nonEmptyString(item.modelId) ?? nonEmptyString(item.model_id) ?? nonEmptyString(item.id)
    if (!modelId) continue
    const effort = readModelReasoningEffort(item._meta)
    if (effort !== undefined) levels[modelId] = effort
  }
  return Object.keys(levels).length > 0 ? levels : undefined
}

/**
 * Extracts initial `ConfigOption[]` and optional per-model `thought_level` map from ACP
 * `initialize` `_meta.modelState`, when present.
 */
export function initModelOptions(meta: unknown, agentId?: AgentId): InitModelOptions | undefined {
  if (!isRecord(meta)) return undefined
  const modelOption = sessionModelStateConfigOption(
    readHermesSessionModelState(meta.modelState ?? meta.model_state),
  )
  if (!modelOption) return undefined
  const initialModelLevels = initModelLevels(meta)
  const config: ConfigOption[] = [modelOption]
  if (typeof modelOption.value === 'string') {
    const activeEffort = initialModelLevels?.[modelOption.value]
    if (activeEffort) config.push(activeEffort)
  }
  const initialConfig =
    agentId && harnessOf(agentId) === 'grok' ? withGrokMode(config, GROK_DEFAULT_MODE) : config
  return {
    initialConfig,
    ...(initialModelLevels ? { initialModelLevels } : {}),
  }
}

/** Extracts initial `ConfigOption[]` from ACP `initialize` `_meta.modelState`, when present. */
export function initModelConfig(meta: unknown, agentId?: AgentId): ConfigOption[] | undefined {
  return initModelOptions(meta, agentId)?.initialConfig
}

/** Fills in a missing or empty `model` option from session `_meta` model state. */
export function applySessionModelsMeta(
  mapped: ConfigOption[],
  meta: Record<string, unknown> | null | undefined,
): void {
  if (!meta) return
  const modelIndex = mapped.findIndex((option) => option.category === 'model')
  const existingModel = modelIndex >= 0 ? mapped[modelIndex] : undefined
  const missingModelChoices =
    !existingModel || existingModel.type !== 'select' || (existingModel.choices?.length ?? 0) === 0
  if (!missingModelChoices) return
  const modelOption = sessionModelStateConfigOption(
    readHermesSessionModelState(meta[SESSION_MODELS_META]),
  )
  if (!modelOption) return
  if (modelIndex >= 0) mapped[modelIndex] = modelOption
  else mapped.push(modelOption)
}

/**
 * Merges `initialize`-advertised config options into already-cached session options so models
 * and advertised reasoning efforts stay up to date without dropping session-only options learned
 * from a previous live session.
 */
export function mergeInitConfig(
  existing: readonly ConfigOption[] | undefined,
  initial: readonly ConfigOption[],
  modelLevels?: Readonly<Record<string, ConfigOption | null>>,
): ConfigOption[] {
  if (!existing || existing.length === 0) return [...initial]
  const next = [...existing]
  for (const option of initial) {
    const index = next.findIndex(
      (item) =>
        item.id === option.id ||
        (option.category !== undefined && item.category === option.category),
    )
    if (index < 0) {
      if (option.category === 'mode') next.unshift(option)
      else next.push(option)
    } else if (option.category === 'model' || option.category === 'thought_level') {
      next[index] = option
    }
  }
  if (modelLevels) {
    const activeModel = next.find((item) => item.category === 'model')?.value
    if (typeof activeModel === 'string' && modelLevels[activeModel] === null) {
      return next.filter((item) => item.category !== 'thought_level')
    }
  }
  return next
}
