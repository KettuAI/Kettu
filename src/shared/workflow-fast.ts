import type { AgentOptions } from './agent-host'
import {
  findSpeedOption,
  isUltrafastSpeed,
  modelHasNoSpeeds,
  translateSpeedValue,
} from './speed-option'
import { booleanConfigValue, type ConfigOption, type HarnessId } from './thread'
import type { StepPick } from './workflow'

const STANDARD_SPEED_VALUES = new Set(['default', 'standard', 'off', 'normal'])
const FAST_SPEED_VALUES = new Set(['fast', 'priority'])

/** Default boolean fast-mode option id for `harness` when AgentOptions are not cached yet. */
export function fallbackFastOptionId(harness: HarnessId): string | null {
  if (harness === 'claude-code') return 'fast'
  if (harness === 'codex') return 'fast-mode'
  return null
}

/** Whether `option` is a boolean fast-mode toggle (e.g. Codex `fast-mode` or Claude `fast`). */
export function isFastBooleanOption(option: ConfigOption): boolean {
  return (
    option.type === 'boolean' &&
    (option.id === 'fast-mode' || option.id === 'fast' || /fast/i.test(option.id))
  )
}

/** Whether `option` is a multi-tier speed selector (`service-tier`). */
export function isSpeedSelectOption(option: ConfigOption): boolean {
  return (
    option.category === 'model_config' && option.type === 'select' && option.id === 'service-tier'
  )
}

export function fastBooleanOption(
  config: readonly ConfigOption[] | undefined,
): ConfigOption | undefined {
  return config?.find(isFastBooleanOption)
}

export function speedSelectOption(
  config: readonly ConfigOption[] | undefined,
): ConfigOption | undefined {
  return config?.find(isSpeedSelectOption)
}

/** Finds the choice value on a `service-tier` select matching `fast` (true = Fast/Priority, false = Standard). */
export function speedChoiceForFast(option: ConfigOption | undefined, fast: boolean): string | null {
  if (!option?.choices?.length) return null
  const targets = fast ? FAST_SPEED_VALUES : STANDARD_SPEED_VALUES
  const match = option.choices.find(
    (choice) =>
      targets.has(choice.value.trim().toLowerCase()) ||
      targets.has(choice.name.trim().toLowerCase()),
  )
  return match?.value ?? null
}

/** Parses a `service-tier` value into a boolean fast flag, or `undefined` for non-binary tiers (e.g. ultrafast). */
export function fastFromSpeedValue(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase()
  if (STANDARD_SPEED_VALUES.has(normalized)) return false
  if (FAST_SPEED_VALUES.has(normalized)) return true
  return undefined
}

/** Extracts the effective boolean fast-mode state from resolved config options, or `undefined` when absent/non-binary. */
export function fastValueFromConfig(config: readonly ConfigOption[]): boolean | undefined {
  const boolOption = fastBooleanOption(config)
  if (boolOption) return booleanConfigValue(boolOption)
  const speedOption = speedSelectOption(config)
  if (speedOption && typeof speedOption.value === 'string') {
    return fastFromSpeedValue(speedOption.value)
  }
  return undefined
}

/** Reads an explicit fast-mode override from an option-value map (boolean `fast-mode`/`fast` or `service-tier`). */
export function explicitFastFromValues(
  values: Readonly<Record<string, string | boolean>>,
  config?: readonly ConfigOption[],
  fallbackFastId?: string | null,
): boolean | undefined {
  const fastOpt = fastBooleanOption(config)
  if (fastOpt && typeof values[fastOpt.id] === 'boolean') return values[fastOpt.id] as boolean
  const speedOpt = speedSelectOption(config)
  if (speedOpt && typeof values[speedOpt.id] === 'string') {
    const parsed = fastFromSpeedValue(values[speedOpt.id] as string)
    if (parsed !== undefined) return parsed
  }
  if (fallbackFastId && typeof values[fallbackFastId] === 'boolean') {
    return values[fallbackFastId] as boolean
  }
  if (typeof values['fast-mode'] === 'boolean') return values['fast-mode']
  if (typeof values.fast === 'boolean') return values.fast
  if (typeof values['service-tier'] === 'string') {
    return fastFromSpeedValue(values['service-tier'])
  }
  return undefined
}

/** Writes `fast` into `target` under the agent's fast-mode or service-tier option id (or optional fallback id). */
export function applyFastOption(
  target: Record<string, string | boolean>,
  config: readonly ConfigOption[] | undefined,
  fast: boolean | null | undefined,
  fallbackFastId?: string | null,
): void {
  if (typeof fast !== 'boolean') return
  const fastOpt = fastBooleanOption(config)
  if (fastOpt) {
    target[fastOpt.id] = fast
    return
  }
  const speedOpt = speedSelectOption(config)
  const choice = speedChoiceForFast(speedOpt, fast)
  if (speedOpt && choice !== null) {
    target[speedOpt.id] = choice
    return
  }
  if (fallbackFastId) {
    target[fallbackFastId] = fast
  }
}

/** The first version whose workflow steps keep a speed tier other than Standard and Fast. */
export const STEP_SPEED_SINCE = '0.1.102'

/** The speed of a step: `fast` alone for Standard and Fast, and the tier itself for any other. */
export type StepSpeed = Pick<StepPick, 'fast' | 'serviceTier'>

/** A `service-tier` value as a step keeps it, with the nearest speed a host too old for it runs. */
export function stepSpeedOf(value: string): StepSpeed {
  const fast = fastFromSpeedValue(value)
  return fast !== undefined ? { fast } : { fast: isUltrafastSpeed(value), serviceTier: value }
}

/** The step speed resolved config options stand for; empty when they have none. */
export function stepSpeedFromConfig(config: readonly ConfigOption[]): StepSpeed {
  const value = fastBooleanOption(config) ? undefined : speedSelectOption(config)?.value
  if (typeof value === 'string' && value.trim() !== '') return stepSpeedOf(value)
  const fast = fastValueFromConfig(config)
  return fast !== undefined ? { fast } : {}
}

/** The step speed an option-value map names; empty when it names none. */
export function stepSpeedFromValues(
  values: Readonly<Record<string, string | boolean>>,
  config?: readonly ConfigOption[],
  fallbackFastId?: string | null,
): StepSpeed {
  const fast = explicitFastFromValues(values, config, fallbackFastId)
  if (fast !== undefined) return { fast }
  const tier = values['service-tier']
  return typeof tier === 'string' && tier.trim() !== '' ? stepSpeedOf(tier) : {}
}

/** The speed option of `model`, or null when it has none and undefined when that is not known. */
export function knownSpeedOption(
  options: Pick<AgentOptions, 'config' | 'speeds' | 'noSpeeds'> | null | undefined,
  model: string | null,
): ConfigOption | null | undefined {
  if (!options) return undefined
  if (modelHasNoSpeeds(options.noSpeeds, model)) return null
  const own = model === null ? undefined : options.speeds?.[model]
  if (own) return own
  const listed = options.config.find((o) => o.category === 'model' && o.type === 'select')
  return model === null || listed?.value === model ? findSpeedOption(options.config) : undefined
}

/**
 * Writes the tier into `target` for `model`. False when the model is known not to offer it, where
 * Standard is written, so that no faster default of the agent takes its place.
 */
export function applyStepTier(
  target: Record<string, string | boolean>,
  options: Pick<AgentOptions, 'config' | 'speeds' | 'noSpeeds'> | null | undefined,
  model: string | null,
  tier: string,
  fallbackFastId?: string | null,
): boolean {
  const option = knownSpeedOption(options, model)
  if (option === undefined) {
    target['service-tier'] = tier
    return true
  }
  if (option === null) return false
  const value = translateSpeedValue(option, 'service-tier', tier)
  if (value !== null) {
    target[option.id] = value
    return true
  }
  applyFastOption(target, [option], false, fallbackFastId)
  return false
}
