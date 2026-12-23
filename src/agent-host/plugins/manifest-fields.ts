// How the fields of a plugin's manifest are read: the shapes every part of it shares, and the
// error that names a field that does not fit.

import type { PluginTexts } from '@shared/plugins'
import { HostError } from '../errors'
import { t } from '../i18n'

export const MAX_TEXT = 2_000
export const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Why a package is not installed, as the request's error. */
export function refusal(reason: string): HostError {
  return new HostError('invalid_params', t('plugins.invalid', { reason }))
}

export function badField(field: string): HostError {
  return refusal(t('plugins.field', { field }))
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/**
 * A path a manifest names inside the package: `./` and parts with `/` between them, none of them
 * empty, `.` or `..`. Returns it without the `./`, or null when it could leave the package.
 */
export function packagePath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('./') || value.length > 512) return null
  const inner = value.slice(2)
  if (inner === '' || /[\\:*?"<>|]/.test(inner) || /\p{Cc}/u.test(inner)) return null
  const parts = inner.split('/')
  return parts.every(
    (part) =>
      part !== '' &&
      part !== '.' &&
      part !== '..' &&
      !/[. ]$/.test(part) &&
      !WINDOWS_RESERVED.test(part),
  )
    ? inner
    : null
}

export function texts(value: unknown, field: string): PluginTexts {
  if (value === undefined) return {}
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) throw badField(field)
    return { en: value }
  }
  if (!isRecord(value)) throw badField(field)
  const out: PluginTexts = {}
  for (const [language, text] of Object.entries(value)) {
    if (!LANGUAGE.test(language) || typeof text !== 'string' || text.length > MAX_TEXT) {
      throw badField(`${field}.${language}`)
    }
    out[language] = text
  }
  return out
}

/** A text by language whose every language is within `max`. */
export function shortTexts(value: unknown, field: string, max: number): PluginTexts {
  const out = texts(value, field)
  for (const [language, text] of Object.entries(out)) {
    if (text.length > max) throw badField(`${field}.${language}`)
  }
  return out
}
