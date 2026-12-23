// The settings a manifest declares, and the headings between them.

import {
  PLUGIN_SETTING_KEY,
  checkSetting,
  type PluginSetting,
  type PluginTexts,
} from '@shared/plugins'
import {
  PLUGIN_SETTING_LIMITS,
  isPluginSettingType,
  settingCanBeEmpty,
  type PluginSettingCondition,
  type PluginSettingSection,
  type PluginSettingType,
} from '@shared/plugin-settings'
import { t } from '../i18n'
import { badField, isRecord, MAX_TEXT, texts } from './manifest-fields'

const MAX_LIST = 64
const SETTING_FIELDS = new Set([
  'key',
  'type',
  'title',
  'description',
  'default',
  'options',
  'required',
  'min',
  'max',
  'step',
  'unit',
  'showWhen',
])
const SECTION_FIELDS = new Set(['type', 'title', 'description'])
/** The types whose choice is the user's own, so a package cannot make it for them. */
const NO_DEFAULT: ReadonlySet<PluginSettingType> = new Set(['secret', 'model'])

/**
 * A text written once or by language: the English text (or the only one written) and, when given
 * by language, every language. Null when left out.
 */
function textOrTexts(
  value: unknown,
  field: string,
  byLanguage: boolean,
): { text: string; texts?: PluginTexts } | null {
  if (value === undefined) return null
  if (typeof value === 'string' || !byLanguage) {
    if (typeof value !== 'string' || value.length > MAX_TEXT) throw badField(field)
    return { text: value }
  }
  const all = texts(value, field)
  const text = all.en ?? Object.values(all).find((item) => item.trim() !== '')
  if (text === undefined) throw badField(field)
  return { text, texts: all }
}

function titled(
  raw: Record<string, unknown>,
  at: string,
  byLanguage: boolean,
): Pick<PluginSetting, 'title' | 'titles' | 'description' | 'descriptions'> {
  const title = textOrTexts(raw.title, `${at}.title`, byLanguage)
  if (title === null || title.text.trim() === '') throw badField(`${at}.title`)
  const description = textOrTexts(raw.description, `${at}.description`, byLanguage)
  return {
    title: title.text,
    ...(title.texts ? { titles: title.texts } : {}),
    ...(description === null ? {} : { description: description.text }),
    ...(description?.texts ? { descriptions: description.texts } : {}),
  }
}

function options(value: unknown, at: string, byLanguage: boolean): PluginSetting['options'] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LIST) throw badField(at)
  return value.map((option: unknown, n) => {
    if (!isRecord(option) || typeof option.value !== 'string' || option.value.length > MAX_TEXT) {
      throw badField(`${at}[${n}]`)
    }
    const title = textOrTexts(option.title, `${at}[${n}]`, byLanguage)
    if (title === null) throw badField(`${at}[${n}]`)
    return {
      value: option.value,
      title: title.text,
      ...(title.texts ? { titles: title.texts } : {}),
    }
  })
}

function numberFields(
  raw: Record<string, unknown>,
  at: string,
  type: PluginSettingType,
  byLanguage: boolean,
): Pick<PluginSetting, 'min' | 'max' | 'step' | 'unit' | 'units'> {
  const out: ReturnType<typeof numberFields> = {}
  for (const name of ['min', 'max', 'step'] as const) {
    const value = raw[name]
    if (value === undefined) continue
    if (type !== 'number' || typeof value !== 'number' || !Number.isFinite(value)) {
      throw badField(`${at}.${name}`)
    }
    out[name] = value
  }
  if (out.step !== undefined && out.step <= 0) throw badField(`${at}.step`)
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) {
    throw badField(`${at}.max`)
  }
  const unit = textOrTexts(raw.unit, `${at}.unit`, byLanguage)
  if (unit !== null) {
    const all = [unit.text, ...Object.values(unit.texts ?? {})]
    if (type !== 'number' || all.some((text) => text.length > PLUGIN_SETTING_LIMITS.unit)) {
      throw badField(`${at}.unit`)
    }
    out.unit = unit.text
    if (unit.texts) out.units = unit.texts
  }
  return out
}

/** The condition a setting shows under, which names a setting before it with values it may hold. */
function condition(
  value: unknown,
  at: string,
  before: ReadonlyMap<string, PluginSetting>,
): PluginSettingCondition {
  if (!isRecord(value)) throw badField(at)
  const setting = typeof value.key === 'string' ? before.get(value.key) : undefined
  if (!setting || setting.type === 'secret' || setting.type === 'model') throw badField(`${at}.key`)
  for (const name of Object.keys(value)) {
    if (name !== 'key' && name !== 'is') throw badField(`${at}.${name.slice(0, 100)}`)
  }
  const wanted: unknown[] = Array.isArray(value.is) ? value.is : [value.is]
  if (wanted.length === 0 || wanted.length > MAX_LIST) throw badField(`${at}.is`)
  const is = wanted.map((item): string | number | boolean => {
    const given = setting.type === 'multiselect' ? [item] : item
    const checked = checkSetting(setting, given)
    if ('error' in checked || item === null || item === undefined) throw badField(`${at}.is`)
    // As the setting holds it, such as a color in small letters.
    const held = checked.value
    return (Array.isArray(held) ? held[0] : held) as string | number | boolean
  })
  return { key: setting.key, is }
}

/**
 * The settings a manifest declares. A field a later Kettu may add is passed over with a warning;
 * `required` is taken only by the types that can be left empty. With `byLanguage`, texts may also
 * be written by language.
 */
export function parseSettings(
  value: unknown,
  field: string,
  warnings: string[],
  byLanguage = false,
): { settings: PluginSetting[]; sections: PluginSettingSection[] } {
  if (value === undefined) return { settings: [], sections: [] }
  if (!Array.isArray(value) || value.length > MAX_LIST) throw badField(field)
  const byKey = new Map<string, PluginSetting>()
  const sections: PluginSettingSection[] = []
  // A heading waits for the setting it stands over; one with none under it is left out.
  let heading: Omit<PluginSettingSection, 'before'> | null = null
  value.forEach((raw: unknown, index) => {
    const at = `${field}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { key, type } = raw
    const unknownFields = (known: ReadonlySet<string>, name: string): void => {
      for (const each of Object.keys(raw)) {
        if (known.has(each)) continue
        warnings.push(t('plugins.warn.settingField', { setting: name, field: each.slice(0, 100) }))
      }
    }
    if (type === 'section') {
      heading = titled(raw, at, byLanguage)
      unknownFields(SECTION_FIELDS, heading.title)
      return
    }
    if (typeof key !== 'string' || !PLUGIN_SETTING_KEY.test(key) || byKey.has(key)) {
      throw badField(`${at}.key`)
    }
    if (!isPluginSettingType(type)) throw badField(`${at}.type`)
    unknownFields(SETTING_FIELDS, key)
    const setting: PluginSetting = {
      key,
      type,
      ...titled(raw, at, byLanguage),
      ...numberFields(raw, at, type, byLanguage),
    }
    if (type === 'select' || type === 'multiselect') {
      setting.options = options(raw.options, `${at}.options`, byLanguage)
    } else if (raw.options !== undefined) {
      throw badField(`${at}.options`)
    }
    if (raw.default !== undefined) {
      setting.default = defaultOf(setting, raw.default, `${at}.default`)
    }
    if (raw.required !== undefined) {
      if (typeof raw.required !== 'boolean') throw badField(`${at}.required`)
      if (raw.required) {
        if (!settingCanBeEmpty(type)) throw badField(`${at}.required`)
        setting.required = true
      }
    }
    if (raw.showWhen !== undefined) {
      setting.showWhen = condition(raw.showWhen, `${at}.showWhen`, byKey)
    }
    if (heading) sections.push({ before: key, ...heading })
    heading = null
    byKey.set(key, setting)
  })
  return { settings: [...byKey.values()], sections }
}

function defaultOf(
  setting: PluginSetting,
  value: unknown,
  at: string,
): NonNullable<PluginSetting['default']> {
  if (NO_DEFAULT.has(setting.type)) throw badField(at)
  // The first types take any default of their kind, as they always did.
  if (setting.type === 'boolean') {
    if (typeof value !== 'boolean') throw badField(at)
    return value
  }
  if (setting.type === 'string' || setting.type === 'url' || setting.type === 'select') {
    if (typeof value !== 'string') throw badField(at)
    return value
  }
  const checked = checkSetting(setting, value)
  if ('error' in checked || checked.value === null) throw badField(at)
  return checked.value as NonNullable<PluginSetting['default']>
}
