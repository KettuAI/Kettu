// Masks secrets in what the Requests pane shows, by the rules of Kettu's log.

import { REDACTED } from '@shared/log/redact'

/** Text with its secrets masked, as the log's redactor gives it. */
export type Mask = (text: string) => string

/** A value that only its name can make the redactor mask. */
const PROBE = 'plainvalue'

/** A copy of some JSON with the secrets in its strings masked, by their shape or their name. */
export function maskStrings<T>(value: T, mask: Mask): T {
  const secretNames = new Map<string, boolean>()
  const secret = (name: string): boolean => {
    let known = secretNames.get(name)
    if (known === undefined) {
      const probe = `${name}=${PROBE}`
      known = mask(probe) !== probe
      secretNames.set(name, known)
    }
    return known
  }
  const text = (v: string, name: string | null): string => {
    if (name === null || !secret(name)) return mask(v)
    // Under a secret's name the whole value goes, not only the word the redactor would take; a
    // count or the like stays.
    const named = `${name}=${v}`
    return mask(named) === named ? mask(v) : REDACTED
  }
  const walk = (v: unknown, name: string | null): unknown => {
    if (typeof v === 'string') return text(v, name)
    if (Array.isArray(v)) return v.map((item) => walk(item, name))
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([key, item]) => [key, walk(item, key)]))
    }
    return v
  }
  return walk(value, null) as T
}
