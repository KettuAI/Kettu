import { providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { isFastModeOption } from '@shared/effort'
import type { ModelOrigin } from '@shared/provider-model-display'
import type { ModelProvider } from '@shared/providers'
import { findSpeedOption, isUltrafastSpeed } from '@shared/speed-option'
import { booleanConfigValue, type AgentId, type ConfigOption } from '@shared/thread'
import { fastFromSpeedValue } from '@shared/workflow-fast'
import type { ListedOrigin } from '@renderer/features/agents/model-origins'
import { shownLevel, type SelectOption } from '@renderer/features/session/composer/levels'
import { modelLists, nameParts } from '@renderer/features/session/composer/model-list'
import type { OptionValues } from '@renderer/stores/agent-options'
import { resolveProviderChoiceEffortLabel, resolveProviderChoiceLabel } from './start-options'

// Keep the English token `Fast` untranslated across all locales.
const FAST_TOKEN = 'Fast'

const isSelect = (o: ConfigOption | undefined): o is SelectOption =>
  !!o && o.type === 'select' && !!o.choices?.length

function formatTierId(value: string): string {
  if (isUltrafastSpeed(value)) return 'Ultrafast'
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function formatSelectSpeed(option: SelectOption): string | null {
  const raw = typeof option.value === 'string' ? option.value.trim() : ''
  if (!raw) return null
  const choice = option.choices.find((c) => c.value === raw)
  const effective = choice?.shownAs?.trim() || raw
  const fast = fastFromSpeedValue(effective)
  if (fast === false) {
    return raw.toLowerCase() === 'default' && option.defaultValue === true ? FAST_TOKEN : null
  }
  if (fast === true || (choice !== undefined && fastFromSpeedValue(choice.name) === true)) {
    return FAST_TOKEN
  }
  return choice?.name.trim() || formatTierId(effective)
}

function formatRawSpeed(value: string | boolean): string | null {
  if (typeof value === 'boolean') return value ? FAST_TOKEN : null
  const trimmed = value.trim()
  if (!trimmed) return null
  const fast = fastFromSpeedValue(trimmed)
  if (fast === false) return null
  if (fast === true) return FAST_TOKEN
  return formatTierId(trimmed)
}

/**
 * Resolves the non-default speed tier token shown in a collapsed button's `ModelWords` line.
 * Standard/default speed is omitted unless "Follow default" resolves to Fast. The English
 * token `Fast` is kept untranslated across all locales.
 */
export function resolveButtonSpeed(
  activeConfig: readonly ConfigOption[] | null | undefined,
  values?: OptionValues,
): string | null {
  if (activeConfig) {
    const speed =
      findSpeedOption(activeConfig) ??
      activeConfig.find((o) => o.type === 'boolean' && isFastModeOption(o))
    if (!speed) return null
    if (speed.type === 'boolean') {
      return booleanConfigValue(speed) === true ? FAST_TOKEN : null
    }
    return isSelect(speed) ? formatSelectSpeed(speed) : formatRawSpeed(speed.value)
  }
  if (!values) return null
  for (const key of ['service-tier', 'service_tier'] as const) {
    const raw = values[key]
    if (raw !== undefined) return formatRawSpeed(raw)
  }
  for (const key of ['fast-mode', 'fast_mode', 'fast'] as const) {
    const raw = values[key]
    if (raw !== undefined) return formatRawSpeed(raw)
  }
  return null
}

/** Resolves friendly model, effort, and non-default speed trigger text. */
export function resolveButtonLabels({
  agentId,
  config,
  fallbackConfig,
  values,
  providers,
  origins,
}: {
  agentId: AgentId | null
  config: readonly ConfigOption[] | null | undefined
  fallbackConfig: readonly ConfigOption[] | null | undefined
  values?: OptionValues
  providers: readonly ModelProvider[]
  origins: ReadonlyMap<string, ListedOrigin> | undefined
}): {
  modelName: string | null
  origin: ModelOrigin | null
  level: { value: string; name: string } | null
  speed: string | null
} {
  const activeConfig = config ?? fallbackConfig
  const model = activeConfig?.find((o) => o.category === 'model')
  const fallbackModel = fallbackConfig?.find((o) => o.category === 'model')
  const effort = activeConfig?.find((o) => o.category === 'thought_level')

  const rawModelVal =
    typeof model?.value === 'string' && model.value !== ''
      ? model.value
      : typeof values?.[model?.id ?? 'model'] === 'string'
        ? (values[model?.id ?? 'model'] as string)
        : typeof values?.model === 'string'
          ? (values.model as string)
          : null

  const providerLabel = resolveProviderChoiceLabel(rawModelVal, providers)
  let modelName: string | null = null
  let origin: ModelOrigin | null = null
  if (providerLabel) {
    modelName = providerLabel.modelName
    origin = origins?.get(rawModelVal ?? '')?.named ?? providerLabel.origin
  } else if (rawModelVal) {
    const choices = isSelect(model)
      ? model.choices
      : isSelect(fallbackModel)
        ? fallbackModel.choices
        : undefined
    const read =
      (choices && modelLists(choices, rawModelVal).chosen) ??
      (isSelect(fallbackModel) ? modelLists(fallbackModel.choices, rawModelVal).chosen : null)
    modelName = read ? nameParts(read).name : rawModelVal
    origin = (read && origins?.get(read.value)?.named) ?? null
  }

  let level: { value: string; name: string } | null = isSelect(effort)
    ? shownLevel(effort, String(effort.value))
    : null
  if (!level && agentId && rawModelVal && providerLabel) {
    const effortId = providerEffortOptionId(harnessOf(agentId))
    const rawEffort =
      effortId && typeof values?.[effortId] === 'string' ? (values[effortId] as string) : null
    if (rawEffort && rawEffort !== 'default') {
      const name = resolveProviderChoiceEffortLabel(agentId, rawModelVal, rawEffort, providers)
      if (name) level = { value: rawEffort, name }
    }
  }
  const speed = resolveButtonSpeed(activeConfig, values)
  return { modelName, origin, level, speed }
}
