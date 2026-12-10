import type { AgentOptions } from '@shared/agent-host'
import { booleanConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { splitName, type SelectOption } from '@renderer/features/session/composer/levels'
import {
  modelLists,
  splitQualifier,
  type ModelRead,
} from '@renderer/features/session/composer/model-list'
import { isSelect } from '@renderer/features/session/composer/options'
import { isFast, isSpeedSelect } from '@renderer/features/session/composer/switch-options'
import type { SideConfigOverride } from '@renderer/stores/side-chat'

const FAST_ALIAS_RE = /^(fast|priority)$/i

export function modelOptionOf(
  config: readonly ConfigOption[] | undefined,
): SelectOption | undefined {
  return config?.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
}

export function effortOptionOf(
  config: readonly ConfigOption[] | undefined,
): SelectOption | undefined {
  return config?.find((o): o is SelectOption => o.category === 'thought_level' && isSelect(o))
}

export function fastOptionInfo(
  config: readonly ConfigOption[] | undefined,
): { supported: boolean; inherited: boolean } | null {
  if (!config) return null
  const boolOpt = config.find((o) => o.type === 'boolean' && isFast(o))
  if (boolOpt) return { supported: true, inherited: booleanConfigValue(boolOpt) === true }
  const speedOpt = config.find(
    (o): o is SelectOption =>
      isSpeedSelect(o) &&
      isSelect(o) &&
      o.choices.some((c) => FAST_ALIAS_RE.test(c.value) || /^fast$/i.test(c.name)),
  )
  if (speedOpt) {
    const current = typeof speedOpt.value === 'string' ? speedOpt.value.trim() : ''
    return { supported: true, inherited: FAST_ALIAS_RE.test(current) }
  }
  return null
}

export function shortModelName(read: ModelRead | null, rawValue: string | null): string | null {
  if (read) {
    const [short] = read.isDefault ? [read.name] : splitQualifier(read.name)
    return short
  }
  if (!rawValue) return null
  const [, rest] = splitName(rawValue)
  return rest || rawValue
}

/** Human-friendly label for a model value stored on a side-chat entry. */
export function sideModelLabel(
  agentId: AgentId,
  modelValue: string,
  sessionAgentId: AgentId,
  sessionConfig: readonly ConfigOption[],
  allOptions: Partial<Record<AgentId, AgentOptions>>,
): string {
  const option =
    (agentId === sessionAgentId ? modelOptionOf(sessionConfig) : undefined) ??
    modelOptionOf(allOptions[agentId]?.config)
  if (option) {
    const lists = modelLists(option.choices, modelValue)
    const label = shortModelName(lists.chosen, modelValue)
    if (label) return label
  }
  return shortModelName(null, modelValue) ?? modelValue
}

/** Whether a same-agent Claude side-chat override differs from the parent session's active config. */
export function sideOverridesDifferFromSession(
  sessionConfig: readonly ConfigOption[],
  override: SideConfigOverride,
): boolean {
  if (override.model !== null) {
    const opt = modelOptionOf(sessionConfig)
    if (!opt || typeof opt.value !== 'string') return true
    const activeChoice = opt.choices.find((c) => c.value === opt.value)
    if (override.model !== opt.value && override.model !== activeChoice?.shownAs) return true
  }
  if (override.effort !== null) {
    const opt = effortOptionOf(sessionConfig)
    if (!opt || typeof opt.value !== 'string' || override.effort !== opt.value) return true
  }
  if (override.fast !== null) {
    const info = fastOptionInfo(sessionConfig)
    const activeFast = info ? info.inherited : false
    if (sessionConfig.length === 0 || override.fast !== activeFast) return true
  }
  return false
}

export function groupByProvider(
  models: readonly ModelRead[],
): Array<{ provider: string; items: ModelRead[] }> {
  const groups: Array<{ provider: string; items: ModelRead[] }> = []
  const byProvider = new Map<string, ModelRead[]>()
  for (const item of models) {
    const key = item.provider || ''
    let list = byProvider.get(key)
    if (!list) {
      list = []
      byProvider.set(key, list)
      groups.push({ provider: key, items: list })
    }
    list.push(item)
  }
  return groups
}
