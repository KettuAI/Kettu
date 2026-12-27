// Pure speed-tier / Fast Mode option resolution for Bot new-chat AgentModelPicker
// and shared trigger-badge descriptor helpers for AgentModelPicker.

import type { AgentOptions } from '@shared/agent-host'
import {
  findSpeedOption,
  isSpeedOption,
  modelHasNoSpeeds,
  speedValueForOption,
  translateSpeedValue,
} from '@shared/speed-option'
import { booleanConfigValue, type ConfigOption, type SessionProviderView } from '@shared/thread'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import { isSelect } from '@renderer/features/session/composer/options'
import {
  isContextWindowSelect,
  isSpeedSelect,
  isStandardSpeedChoice,
  isUltrafastChoice,
} from '@renderer/features/session/composer/switch-options'
import { resolveSavedModel } from '@renderer/lib/bot-ui-state'
import type { OptionValues } from '@renderer/stores/agent-options'

/** Whether `option` is a select-based speed tier (`service-tier` or `service_tier`). */
export function isAnySpeedSelect(option: ConfigOption): boolean {
  return isSpeedSelect(option) || (option.type === 'select' && isSpeedOption(option))
}

/**
 * Resolves the speed tier / Fast Mode option offered by `options` for `model` in Bot new-chat
 * mode. Returns undefined when a third-party provider is active, when options are not loaded yet,
 * or when the selected model is known to offer no speed options.
 */
export function botSpeedOptionFor(
  options: AgentOptions | undefined,
  model: string | null | undefined,
  activeProvider: SessionProviderView | null,
): ConfigOption | undefined {
  if (activeProvider !== null || !options) return undefined
  const targetModel = model ?? resolveSavedModel(options, null)
  if (modelHasNoSpeeds(options.noSpeeds, targetModel)) return undefined
  const own = targetModel ? options.speeds?.[targetModel] : undefined
  if (own && isSpeedOption(own)) return own
  return findSpeedOption(options.config)
}

export function botSpeedSelectOption(option: ConfigOption | undefined): SelectOption | undefined {
  return option && isSelect(option) && isAnySpeedSelect(option) ? option : undefined
}

export function botSpeedSwitchOption(option: ConfigOption | undefined): ConfigOption | undefined {
  return option && option.type === 'boolean' && isSpeedOption(option) ? option : undefined
}

/** Resolves the displayed value for a Bot new-chat speed option (`serviceTier` -> remembered -> default). */
export function botSpeedValueFor(
  option: ConfigOption,
  explicitServiceTier: string | null | undefined,
  remembered: OptionValues | undefined,
): string | boolean {
  if (explicitServiceTier) {
    const translated = translateSpeedValue(option, 'service-tier', explicitServiceTier)
    if (translated !== null) return translated
  }
  const saved = speedValueForOption(option, remembered)
  if (saved !== null) return saved
  return option.type === 'boolean' ? booleanConfigValue(option) === true : String(option.value)
}

/**
 * Carries or drops a staged `serviceTier` pick when switching models or agents in Bot new-chat
 * mode so unsupported models or third-party providers never carry a stale speed tier.
 */
export function carryBotServiceTier(params: {
  allowServiceTier: boolean
  wanted: string | null | undefined
  options: AgentOptions | undefined
  model: string | null
  isProvider: boolean
}): { serviceTier?: string | null } {
  if (!params.allowServiceTier) return {}
  const { wanted, options, model, isProvider } = params
  if (isProvider || !wanted) return { serviceTier: null }
  const option = botSpeedOptionFor(options, model, null)
  if (!option) return { serviceTier: null }
  const translated = translateSpeedValue(option, 'service-tier', wanted)
  if (translated === null) return { serviceTier: null }
  if (option.type === 'boolean') return { serviceTier: translated ? 'fast' : 'default' }
  return { serviceTier: String(translated) }
}

export interface TriggerBadgeDescriptor {
  id: string
  active: boolean
  label: string
  tone: 'accent' | 'intense'
  isSpeed: boolean
}

/** Builds trigger badge metadata for speed and context-window select options. */
export function buildTriggerBadgeDescriptors(
  options: readonly SelectOption[],
  valueOf: (option: SelectOption) => string,
  choiceName: (name: string) => string,
): TriggerBadgeDescriptor[] {
  return options.map((o) => {
    const speed = isAnySpeedSelect(o)
    const contextWindow = isContextWindowSelect(o)
    const val = valueOf(o)
    const idx = o.choices.findIndex((c) => c.value === val)
    const choice = idx >= 0 ? o.choices[idx] : undefined
    const activeSpeed = Boolean(choice && speed && !isStandardSpeedChoice(choice.value))
    const intense = Boolean(
      activeSpeed && choice && (isUltrafastChoice(choice.value) || isUltrafastChoice(choice.name)),
    )
    const expandedContext = Boolean(choice && contextWindow && idx > 0)
    return {
      id: o.id,
      active: activeSpeed || expandedContext,
      label: choice ? choiceName(choice.name) : '',
      tone: intense ? 'intense' : 'accent',
      isSpeed: activeSpeed,
    }
  })
}
