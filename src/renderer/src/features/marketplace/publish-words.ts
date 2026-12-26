// The words of publishing: names in a sentence, what a reason comes down to, and how a license or a
// category is called.

import { currentLocale } from '@renderer/lib/i18n'
import { useTranslation } from 'react-i18next'

/** Names in a sentence of the interface language, with the space Chinese has around Latin words. */
export function listed(names: readonly string[], locale = currentLocale()): string {
  return spaced(new Intl.ListFormat(locale, { type: 'conjunction' }).format(names), locale)
}

/** `text` with the space Chinese has around Latin words, where a name stands in it. */
export function spaced(text: string, locale = currentLocale()): string {
  if (!locale.startsWith('zh')) return text
  return text
    .replace(/([A-Za-z0-9])(?=[\u3400-\u9fff])/g, '$1 ')
    .replace(/([\u3400-\u9fff])(?=[A-Za-z0-9])/g, '$1 ')
}

const SENTENCE_END = /[。！？](?=.)|[.!?](?=\s+\S)|\n+/

/** What a reason comes down to in a row: its first sentence, without the stop. */
export function firstSentence(reason: string): string {
  const text = reason.trim()
  const end = SENTENCE_END.exec(text)
  return (end ? text.slice(0, end.index) : text).replace(/[.。]$/, '')
}

/**
 * A reason in two parts, for a title and the line under it: its first sentence, or what comes
 * before its first comma when that sentence is long.
 */
export function splitReason(reason: string): { title: string; line: string | null } {
  const text = reason.trim()
  const upper = (rest: string) => rest.charAt(0).toUpperCase() + rest.slice(1)
  const end = SENTENCE_END.exec(text)
  const first = end ? text.slice(0, end.index) : text
  const long = [...first].length > (/[\u3040-\u9fff]/.test(first) ? 26 : 52)
  const comma = long ? /，|,\s/.exec(first) : null
  if (comma && comma.index >= 4) {
    const rest = text.slice(comma.index + comma[0].length).trim()
    return { title: text.slice(0, comma.index), line: upper(rest) }
  }
  if (!end) return { title: text.replace(/[.。]$/, ''), line: null }
  return { title: first, line: upper(text.slice(end.index + 1).trim()) }
}

/** A file's opening block of settings, and what comes after it. */
export function splitFront(text: string): { front: string[]; body: string } {
  const found = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!found) return { front: [], body: text }
  return { front: found[1]!.split(/\r?\n/), body: text.slice(found[0].length).trim() }
}

/** A category's name, from the same list Skills groups by. */
export function useCategoryName(): (slug: string) => string {
  const { t } = useTranslation('marketplace')
  return (slug) => t(`skills.categories.${slug}`, { defaultValue: slug })
}

/** The licenses most things use, by the names people know them under. */
export const LICENSES: readonly { id: string; name: string }[] = [
  { id: 'MIT', name: 'MIT' },
  { id: 'Apache-2.0', name: 'Apache-2.0' },
  { id: 'CC-BY-4.0', name: 'CC BY 4.0' },
]

export function licenseName(id: string): string {
  return LICENSES.find((each) => each.id === id)?.name ?? id
}
