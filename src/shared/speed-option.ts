import { isConfigValue, type ConfigOption } from './thread'

const SPEED_OPTION_IDS: ReadonlySet<string> = new Set([
  'service-tier',
  'service_tier',
  'fast-mode',
  'fast_mode',
  'fast',
])

const SELECT_SPEED_IDS: readonly string[] = ['service-tier', 'service_tier']
const BOOLEAN_SPEED_IDS: readonly string[] = ['fast-mode', 'fast_mode', 'fast']

const STANDARD_ALIASES: ReadonlySet<string> = new Set(['default', 'standard', 'off', 'normal'])
const FAST_ALIASES: ReadonlySet<string> = new Set(['fast', 'priority'])
const ULTRAFAST_ALIASES: ReadonlySet<string> = new Set([
  'ultrafast',
  'ultra_fast',
  'ultra-fast',
  'ultra fast',
])

/** Whether `value` names the Ultrafast tier. */
export function isUltrafastSpeed(value: string): boolean {
  return ULTRAFAST_ALIASES.has(value.trim().toLowerCase())
}

/** Whether `optionId` identifies a per-model speed option (`fast-mode` / `service-tier`). */
export function isSpeedOptionId(optionId: string): boolean {
  return SPEED_OPTION_IDS.has(optionId) || /fast/i.test(optionId)
}

/** Whether `option` is a per-model speed tier option (`fast-mode`/`fast` toggle or `service-tier` select). */
export function isSpeedOption(option: ConfigOption): boolean {
  if (option.category !== 'model_config') return false
  if (option.type !== 'select' && option.type !== 'boolean') return false
  return SPEED_OPTION_IDS.has(option.id) || (option.type === 'boolean' && /fast/i.test(option.id))
}

/** Finds the speed tier option in `config`, if any. */
export function findSpeedOption(
  config: readonly ConfigOption[] | undefined,
): ConfigOption | undefined {
  return config?.find(isSpeedOption)
}

/** 判断指定模型是否已被观测为不提供速度档位选项。 */
export function modelHasNoSpeeds(
  noSpeeds: readonly string[] | undefined,
  model: string | null | undefined,
): boolean {
  return typeof model === 'string' && !!noSpeeds?.includes(model)
}

/** Peer speed option ids with the opposite representation (`service-tier` <-> `fast-mode`). */
export function peerSpeedOptionIds(optionId: string): readonly string[] {
  if (optionId === 'service-tier' || optionId === 'service_tier') return BOOLEAN_SPEED_IDS
  if (BOOLEAN_SPEED_IDS.includes(optionId) || /fast/i.test(optionId)) return SELECT_SPEED_IDS
  return []
}

function matchChoice(option: ConfigOption, aliases: ReadonlySet<string>): string | null {
  const match = option.choices?.find(
    (choice) =>
      aliases.has(choice.value.trim().toLowerCase()) ||
      aliases.has(choice.name.trim().toLowerCase()),
  )
  return match?.value ?? null
}

/**
 * Translates a speed option value from `sourceId` onto `target`, handling both same-id alias
 * normalization and cross-representation mapping (`fast-mode` boolean <-> `service-tier` select).
 * Returns null when `value` has no valid equivalent on `target` (e.g. `ultrafast` on a Fast-only toggle).
 */
export function translateSpeedValue(
  target: ConfigOption,
  sourceId: string,
  value: string | boolean,
): string | boolean | null {
  if (sourceId === target.id && isConfigValue(target, value)) return value

  if (target.type === 'select') {
    if (value === false || value === 'off') return matchChoice(target, STANDARD_ALIASES)
    if (value === true || value === 'on') return matchChoice(target, FAST_ALIASES)
    if (typeof value !== 'string') return null
    const norm = value.trim().toLowerCase()
    const exact = target.choices?.find((choice) => choice.value.trim().toLowerCase() === norm)
    if (exact) return exact.value
    if (STANDARD_ALIASES.has(norm)) return matchChoice(target, STANDARD_ALIASES)
    if (FAST_ALIASES.has(norm)) return matchChoice(target, FAST_ALIASES)
    if (ULTRAFAST_ALIASES.has(norm)) return matchChoice(target, ULTRAFAST_ALIASES)
    return null
  }

  if (target.type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (typeof value !== 'string') return null
    const norm = value.trim().toLowerCase()
    if (STANDARD_ALIASES.has(norm)) return false
    if (FAST_ALIASES.has(norm) || norm === 'on') return true
    return null
  }

  return null
}

/**
 * Resolves the effective value for `target` from an option-value map (`picks` or `remembered`),
 * checking `target.id` first and falling back to peer speed option ids (`fast-mode` <-> `service-tier`).
 */
export function speedValueForOption(
  target: ConfigOption,
  values: Readonly<Record<string, string | boolean>> | undefined,
): string | boolean | null {
  if (!values) return null
  if (values[target.id] !== undefined) {
    return translateSpeedValue(target, target.id, values[target.id]!)
  }
  for (const peerId of peerSpeedOptionIds(target.id)) {
    const peerValue = values[peerId]
    if (peerValue === undefined) continue
    const translated = translateSpeedValue(target, peerId, peerValue)
    if (translated !== null) return translated
  }
  return null
}
