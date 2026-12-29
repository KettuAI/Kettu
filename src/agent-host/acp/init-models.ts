// Reads model state advertised directly in ACP `initialize` `_meta.modelState` (for example,
// Grok CLI `grok agent stdio`), so Kettu can populate selectable models without opening a hidden
// session when the agent does not advertise `session/delete`.

import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'
import { GROK_DEFAULT_MODE, withGrokMode } from './grok-access'
import {
  SESSION_MODELS_META,
  readHermesSessionModelState,
  sessionModelStateConfigOption,
} from './hermes-config'

/** Extracts initial `ConfigOption[]` from ACP `initialize` `_meta.modelState`, when present. */
export function initModelConfig(meta: unknown, agentId?: AgentId): ConfigOption[] | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const record = meta as Record<string, unknown>
  const modelOption = sessionModelStateConfigOption(
    readHermesSessionModelState(record.modelState ?? record.model_state),
  )
  if (!modelOption) return undefined
  const config: ConfigOption[] = [modelOption]
  if (agentId && harnessOf(agentId) === 'grok') {
    return withGrokMode(config, GROK_DEFAULT_MODE)
  }
  return config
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
 * stay up to date without dropping session-only options (such as `reasoning_effort`) learned
 * from a previous live session.
 */
export function mergeInitConfig(
  existing: readonly ConfigOption[] | undefined,
  initial: readonly ConfigOption[],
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
    } else if (option.category === 'model') {
      next[index] = option
    }
  }
  return next
}
