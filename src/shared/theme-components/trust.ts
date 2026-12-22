// In an approval, a sign-in or another surface that asks for trust, every word is Kettu's. Marks
// such as `[` or `▸` stay; words a template writes itself, or makes by cutting Kettu's, do not.

import type { Expression } from './expression'
import type { Mixed } from './template'

const WORDS = /[\p{L}\p{N}]/u
/** Formats that write a value differently and never say less or something else. */
const FAITHFUL = new Set(
  'percent round number tokens money bytes clock span short time date ago upper lower'.split(' '),
)

const isKettus = (part: string | Expression): boolean => {
  if (typeof part === 'string') return !WORDS.test(part)
  switch (part.type) {
    case 'value':
      return typeof part.value !== 'string' || !WORDS.test(part.value)
    case 'field':
    case 'member':
    case 'index':
      return true
    case 'choice':
      return isKettus(part.yes) && isKettus(part.no)
    case 'format':
      return FAITHFUL.has(part.name) && isKettus(part.of)
    default:
      return false
  }
}

/** What of `value` may show there, or null for nothing. */
export function trustedText(value: Mixed): Mixed | null {
  if (typeof value === 'string' || !Array.isArray(value)) {
    return isKettus(value as string | Expression) ? value : null
  }
  const kept = (value as readonly (string | Expression)[]).filter(isKettus)
  return kept.length === value.length ? value : kept.length > 0 ? kept : null
}
