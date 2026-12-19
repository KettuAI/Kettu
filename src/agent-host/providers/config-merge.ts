// Lays Kettu's keys over a settings file of the user's, for the overlay of a mirrored folder: the
// copy a harness reads in the mirror carries the user's own settings along with the endpoint of the
// model provider, and the user's file is only read.

import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { parse as parseJsonc } from 'jsonc-parser'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

export type ConfigFormat = 'json' | 'toml' | 'yaml'

export type ConfigObject = Record<string, unknown>

export function isConfigObject(value: unknown): value is ConfigObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `patch` laid over `base`: objects merge key by key, and anything else is replaced. */
export function mergeDeep(base: ConfigObject, patch: ConfigObject): ConfigObject {
  const merged: ConfigObject = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key]
    merged[key] =
      isConfigObject(current) && isConfigObject(value) ? mergeDeep(current, value) : value
  }
  return merged
}

/** The settings in a file's text; none when it has no text or cannot be read as `format`. */
export function readConfig(format: ConfigFormat, text: string | null): ConfigObject {
  if (text === null || text.trim() === '') return {}
  try {
    const parsed: unknown =
      format === 'json'
        ? parseJsonc(text, [], { allowTrailingComma: true })
        : format === 'toml'
          ? parseToml(text)
          : parseYaml(text)
    return isConfigObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeConfig(format: ConfigFormat, settings: ConfigObject): string {
  if (format === 'json') return `${JSON.stringify(settings, null, 2)}\n`
  if (format === 'toml') return `${stringifyToml(settings)}\n`
  return stringifyYaml(settings)
}

/**
 * The overlay for a settings file: the user's own settings, changed by `change`, written in the
 * same format. `change` gets a copy it may return as it is or build on.
 */
export function layered(
  format: ConfigFormat,
  change: ConfigObject | ((user: ConfigObject) => ConfigObject),
): (current: string | null) => string {
  return (current) => {
    const user = readConfig(format, current)
    return writeConfig(
      format,
      typeof change === 'function' ? change(user) : mergeDeep(user, change),
    )
  }
}
