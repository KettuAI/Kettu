// The settings a plugin declares: their types, what each may hold, and which of them show. The
// plugin's page draws them, the settings catalog lists them for agents, and the script reads what
// they hold with `settings.get`.

import { customUrlOrigin } from './plugin-bot-channels'
import { pluginShortcut } from './plugin-system'

export const PLUGIN_SETTING_TYPES = [
  'boolean',
  'string',
  'text',
  'url',
  'secret',
  'number',
  'select',
  'multiselect',
  'folder',
  'file',
  'model',
  'agent',
  'color',
  'shortcut',
  'date',
] as const
export type PluginSettingType = (typeof PLUGIN_SETTING_TYPES)[number]

/** How long what a setting holds may be, in characters. */
export const PLUGIN_SETTING_CHARS = 2_048
export const PLUGIN_TEXT_SETTING_CHARS = 50_000
export const PLUGIN_PATH_SETTING_CHARS = 4_096
/** Where the system's color picker starts while no color is set. */
export const PLUGIN_COLOR_START = '#808080'
const REF_CHARS = 256
const UNIT_CHARS = 24
export const PLUGIN_SETTING_LIMITS = { unit: UNIT_CHARS, ref: REF_CHARS } as const

/** One of the user's models: a model provider's, or one an agent offers. */
export type PluginModelChoice =
  { provider: string; model: string } | { agent: string; model: string }

/** What a setting holds; null for a number or a model that is not set. */
export type PluginSettingValue = string | boolean | number | string[] | PluginModelChoice | null

/**
 * What a folder or file in a setting opens to the plugin's file calls: it, nothing since it is too
 * wide, or nothing since it is a default the user did not choose.
 */
export type PluginSettingReach = 'open' | 'nothing' | 'unchosen'

type SettingTexts = Record<string, string>

/** Shows a setting only while an earlier one holds a value, or one of several. */
export interface PluginSettingCondition {
  key: string
  is: (string | number | boolean)[]
}

/** A setting the plugin declares: drawn on its page and listed in the settings catalog. */
export interface PluginSetting {
  key: string
  type: PluginSettingType
  /** English, or the one language written; `titles` holds every language when given by language. */
  title: string
  titles?: SettingTexts
  description?: string
  descriptions?: SettingTexts
  default?: string | boolean | number | string[]
  options?: { value: string; title: string; titles?: SettingTexts }[]
  /** The plugin cannot work without it: while it is empty the plugin needs setup. */
  required?: true
  /** For a number. */
  min?: number
  max?: number
  step?: number
  unit?: string
  units?: SettingTexts
  showWhen?: PluginSettingCondition
}

/** A heading over the settings from `before` on, up to the next heading. */
export interface PluginSettingSection {
  /** The key of the first setting under it. */
  before: string
  title: string
  titles?: SettingTexts
  description?: string
  descriptions?: SettingTexts
}

/** The part of a package's contents its settings are in. */
export interface DeclaredSettings {
  /**
   * What a client that knows only the first types can draw: over the wire, a newer type that is
   * a short text goes as `string` and the others are left out.
   */
  settings: PluginSetting[]
  /** Every setting as declared; absent when `settings` already is that, and from older hosts. */
  allSettings?: PluginSetting[]
  /** The headings between them; absent without any, and from older hosts. */
  settingSections?: PluginSettingSection[]
}

/** The types the first clients draw; one that does not know a type draws a text field or nothing. */
const FIRST_TYPES: ReadonlySet<PluginSettingType> = new Set([
  'boolean',
  'string',
  'select',
  'secret',
  'url',
])
/** The newer types that a plain text field can hold, whose value the host still checks. */
const SHORT_TEXTS: ReadonlySet<PluginSettingType> = new Set(['folder', 'file', 'color', 'date'])
/** The types with a path, an agent or a combination of one computer, which do not go to others. */
const OF_THIS_COMPUTER: ReadonlySet<PluginSettingType> = new Set([
  'folder',
  'file',
  'model',
  'agent',
  'shortcut',
])
/** The types that can be left empty, so may be required. */
const CAN_BE_EMPTY: ReadonlySet<PluginSettingType> = new Set(
  PLUGIN_SETTING_TYPES.filter((type) => type !== 'boolean' && type !== 'select'),
)

export function isPluginSettingType(value: unknown): value is PluginSettingType {
  return (PLUGIN_SETTING_TYPES as readonly unknown[]).includes(value)
}

export function settingCanBeEmpty(type: PluginSettingType): boolean {
  return CAN_BE_EMPTY.has(type)
}

/** Whether a setting's value means the same on another computer of the user's. */
export function settingTravels(type: PluginSettingType): boolean {
  return type !== 'secret' && !OF_THIS_COMPUTER.has(type)
}

/** Every setting a package declares, with the types this app knows. */
export function declaredSettings(contents: DeclaredSettings): PluginSetting[] {
  return contents.allSettings ?? contents.settings
}

/** A package's contents as they go to clients, so one that knows fewer types still draws them. */
export function settingsForClients<T extends DeclaredSettings>(contents: T): T {
  if (contents.settings.every((setting) => FIRST_TYPES.has(setting.type))) return contents
  return {
    ...contents,
    allSettings: contents.settings,
    settings: contents.settings.flatMap((setting) => {
      if (FIRST_TYPES.has(setting.type)) return [setting]
      return SHORT_TEXTS.has(setting.type) ? [{ ...setting, type: 'string' as const }] : []
    }),
  }
}

const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const ABSOLUTE = /^(?:\/|~(?:[\\/]|$)|[A-Za-z]:[\\/]|\\\\[^\\/])/

function isDate(value: string): boolean {
  const parts = DATE.exec(value)
  if (!parts) return false
  const [year, month, day] = parts.slice(1).map(Number) as [number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year >= 1000
}

/** The model a value names, or null when it does not name one. */
export function modelChoice(value: unknown): PluginModelChoice | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { provider, agent, model, ...rest } = value as Record<string, unknown>
  const named = (item: unknown): item is string =>
    typeof item === 'string' && item.trim() !== '' && item.length <= REF_CHARS
  if (Object.keys(rest).length > 0 || !named(model)) return null
  if (named(provider) && agent === undefined) return { provider, model }
  if (named(agent) && provider === undefined) return { agent, model }
  return null
}

/** What a type holds with nothing set and no default. */
function emptyValue(setting: PluginSetting): PluginSettingValue {
  switch (setting.type) {
    case 'boolean':
      return false
    case 'select':
      return setting.options?.[0]?.value ?? ''
    case 'multiselect':
      return []
    case 'number':
    case 'model':
    case 'secret':
      return null
    default:
      return ''
  }
}

/**
 * What a setting holds now: the value set when it still fits the declaration, else the default,
 * else the type's own (off, empty, a select's first option, or null for a number or model). A
 * secret gives null: its value only ever lives in the key store.
 */
export function effectiveSetting(setting: PluginSetting, stored: unknown): PluginSettingValue {
  const fits = (value: unknown): boolean => {
    if (value === undefined || value === null) return false
    // An address typed before a rule changed still shows, so the user can correct it.
    if (setting.type === 'string' || setting.type === 'url') return typeof value === 'string'
    return !('error' in checkSetting(setting, value))
  }
  if (setting.type === 'secret') return null
  if (fits(stored)) return stored as PluginSettingValue
  if (fits(setting.default)) return setting.default as PluginSettingValue
  return emptyValue(setting)
}

export function isEmptySetting(value: PluginSettingValue | undefined): boolean {
  if (value === undefined || value === null) return true
  if (Array.isArray(value)) return value.length === 0
  return typeof value === 'string' && value.trim() === ''
}

export function sameSettingValue(a: PluginSettingValue, b: PluginSettingValue): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

type Checked = { value: PluginSettingValue } | { error: string }

function checkText(value: unknown, max: number, what: string): Checked {
  if (typeof value !== 'string') return { error: `It takes ${what}.` }
  return value.length <= max ? { value } : { error: `It takes at most ${max} characters.` }
}

function checkNumber(setting: PluginSetting, value: unknown): Checked {
  if (value === null) return { value: null }
  if (typeof value !== 'number' || !Number.isFinite(value)) return { error: 'It takes a number.' }
  const { min, max, step } = setting
  if (min !== undefined && value < min) return { error: `It takes a number of at least ${min}.` }
  if (max !== undefined && value > max) return { error: `It takes a number of at most ${max}.` }
  if (step !== undefined) {
    const steps = (value - (min ?? 0)) / step
    if (Math.abs(steps - Math.round(steps)) > 1e-6) {
      return { error: `It takes a number in steps of ${step} from ${min ?? 0}.` }
    }
  }
  return { value }
}

/** A value for a setting as the declaration takes it, or why not. An empty one clears it. */
export function checkSetting(setting: PluginSetting, value: unknown): Checked {
  const values = (setting.options ?? []).map((option) => option.value)
  const listed = values.map((item) => JSON.stringify(item)).join(', ')
  switch (setting.type) {
    case 'secret':
      return { error: 'A secret is set apart from the other settings.' }
    case 'boolean':
      return typeof value === 'boolean' ? { value } : { error: 'It takes true or false.' }
    case 'string':
      return checkText(value, PLUGIN_SETTING_CHARS, 'a text')
    case 'text':
      return checkText(value, PLUGIN_TEXT_SETTING_CHARS, 'a text')
    case 'url': {
      const text = checkText(value, PLUGIN_SETTING_CHARS + 64, 'a URL')
      if ('error' in text) return text
      const trimmed = (text.value as string).trim()
      if (trimmed.length > PLUGIN_SETTING_CHARS) {
        return { error: `It takes at most ${PLUGIN_SETTING_CHARS} characters.` }
      }
      if (trimmed !== '' && !customUrlOrigin(trimmed)) {
        return { error: 'Enter a valid http(s):// or ws(s):// URL without embedded credentials.' }
      }
      return { value: trimmed }
    }
    case 'number':
      return checkNumber(setting, value)
    case 'select':
      return typeof value === 'string' && values.includes(value)
        ? { value }
        : { error: `It takes one of ${listed}.` }
    case 'multiselect':
      return Array.isArray(value) && value.every((item) => values.includes(item as string))
        ? { value: values.filter((item) => value.includes(item)) }
        : { error: `It takes a list of any of ${listed}.` }
    case 'folder':
    case 'file': {
      const text = checkText(value, PLUGIN_PATH_SETTING_CHARS, `the path of a ${setting.type}`)
      if ('error' in text || text.value === '') return text
      const path = text.value as string
      // eslint-disable-next-line no-control-regex
      return ABSOLUTE.test(path) && !/[\u0000-\u001f]/.test(path)
        ? text
        : { error: `It takes the whole path of a ${setting.type}.` }
    }
    case 'model': {
      if (value === null) return { value: null }
      const choice = modelChoice(value)
      return choice
        ? { value: choice }
        : { error: 'It takes { provider, model } or { agent, model }, or null for none.' }
    }
    case 'agent':
      return checkText(value, REF_CHARS, 'the id of an agent')
    case 'color': {
      if (value === '') return { value }
      if (typeof value !== 'string' || !COLOR.test(value)) {
        return { error: 'It takes a color such as #3b82f6.' }
      }
      const hex = value.slice(1).toLowerCase()
      return { value: `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}` }
    }
    case 'shortcut': {
      if (value === '') return { value }
      const checked = pluginShortcut(value)
      return 'shortcut' in checked ? { value: checked.shortcut } : checked
    }
    case 'date':
      return value === '' || (typeof value === 'string' && isDate(value))
        ? { value }
        : { error: 'It takes a date written as 2026-12-31.' }
  }
}

/** Whether a condition is met by what the setting it names holds. */
function met(condition: PluginSettingCondition, value: PluginSettingValue): boolean {
  const held: readonly unknown[] = Array.isArray(value) ? value : [value]
  return condition.is.some((wanted) => held.includes(wanted))
}

/**
 * The settings that show for the values held: one under a condition only while it is met and the
 * setting it names shows itself.
 */
export function shownSettings(
  settings: readonly PluginSetting[],
  values: Readonly<Record<string, unknown>>,
): PluginSetting[] {
  const shown = new Map<string, PluginSettingValue>()
  return settings.filter((setting) => {
    const { showWhen } = setting
    if (showWhen) {
      const held = shown.get(showWhen.key)
      if (held === undefined || !met(showWhen, held)) return false
    }
    shown.set(setting.key, effectiveSetting(setting, values[setting.key]))
    return true
  })
}

/** The required settings that show and are empty: nothing but spaces, a secret not set. */
export function emptyRequired(
  settings: readonly PluginSetting[],
  values: Readonly<Record<string, unknown>>,
  secretsSet: readonly string[],
): PluginSetting[] {
  return shownSettings(settings, values).filter((setting) => {
    if (!setting.required) return false
    if (setting.type === 'secret') return !secretsSet.includes(setting.key)
    return isEmptySetting(effectiveSetting(setting, values[setting.key]))
  })
}

/** A value as agents' settings tools carry it: a list and a model as JSON text. */
export function settingScalar(value: PluginSettingValue): string | number | boolean | null {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : value
}

/** Reads a value agents' settings tools carry, and checks it. */
export function settingFromScalar(setting: PluginSetting, value: unknown): Checked {
  let read = value
  if (typeof value === 'string') {
    const text = value.trim()
    if (setting.type === 'number' && text !== '') read = Number(text)
    if (setting.type === 'boolean' && /^(?:true|on|false|off)$/.test(text)) {
      read = text === 'true' || text === 'on'
    }
    if (setting.type === 'multiselect' || setting.type === 'model') {
      try {
        read = text === '' ? null : (JSON.parse(text) as unknown)
      } catch {
        // Told what it takes below.
      }
    }
  }
  // Nothing at all clears what can be empty.
  if (read === null && setting.type !== 'boolean') read = emptyValue(setting)
  return checkSetting(setting, read)
}

/** What a setting takes from agents' settings tools, in words. */
export function settingTakes(setting: PluginSetting): string {
  switch (setting.type) {
    case 'number': {
      const { min, max, step, unit } = setting
      return [
        'a number',
        min === undefined ? null : `from ${min}`,
        max === undefined ? null : `to ${max}`,
        step === undefined ? null : `in steps of ${step}`,
        unit === undefined ? null : `(${unit})`,
        'or null for its default',
      ]
        .filter((part) => part !== null)
        .join(' ')
    }
    case 'multiselect':
      return `a JSON list as text, such as "[]", of any of ${(setting.options ?? [])
        .map((option) => `${JSON.stringify(option.value)} (${option.title})`)
        .join(', ')}`
    case 'model':
      return (
        'JSON as text, {"provider": "<id>", "model": "<id>"} or {"agent": "<id>", "model": "<id>"}, ' +
        'or null for none'
      )
    case 'agent':
      return 'the id of an agent, "" for none'
    case 'color':
      return 'a color such as "#3b82f6", "" for none'
    case 'date':
      return 'a date such as "2026-12-31", "" for none'
    case 'shortcut':
      return 'a key combination such as "Mod+Shift+K", "" for none'
    case 'folder':
    case 'file':
      return `the whole path of a ${setting.type}, "" for none`
    case 'text':
      return `a text of at most ${PLUGIN_TEXT_SETTING_CHARS} characters, "" to clear it`
    default:
      return `a text of at most ${PLUGIN_SETTING_CHARS} characters, "" to clear it`
  }
}
