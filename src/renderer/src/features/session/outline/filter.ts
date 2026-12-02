// The outline card's filter: which messages hold every word, and the parts of a line to mark.

import { daysBefore, clockTime, monthDay } from '@renderer/lib/format'
import type { OutlineRow } from './use-outline'

// How much of a message's text a snippet shows before its first match.
const SNIPPET_BEFORE = 12
const SNIPPET_CHARS = 80

/** The words of a filter, lowercased; empty when it has none. */
export function queryWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean)
}

/** A message the filter kept, with a line of its text when a word is not in its title. */
export interface OutlineMatch {
  index: number
  snippet: string | null
}

/** The messages that hold every word in their title or text, in order. */
export function filterOutline(
  rows: readonly OutlineRow[],
  words: readonly string[],
): OutlineMatch[] {
  const out: OutlineMatch[] = []
  rows.forEach((row, index) => {
    const title = row.label.toLowerCase()
    const text = row.text.toLowerCase()
    if (!words.every((word) => title.includes(word) || text.includes(word))) return
    const missing = words.find((word) => !title.includes(word))
    out.push({ index, snippet: missing === undefined ? null : snippetOf(row.text, missing) })
  })
  return out
}

function snippetOf(text: string, word: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const at = flat.toLowerCase().indexOf(word)
  const chars = Array.from(flat)
  // The match's place in code points, so a cut never splits a character.
  const atChar = Array.from(flat.slice(0, Math.max(0, at))).length
  let from = Math.max(0, atChar - SNIPPET_BEFORE)
  // Where the text has spaces, start on a word rather than in the middle of one.
  const space = from > 0 ? chars.slice(from, atChar).indexOf(' ') : -1
  if (space >= 0) from += space + 1
  const line = chars.slice(from, from + SNIPPET_CHARS).join('')
  return from > 0 ? `…${line}` : line
}

/** `text` cut into the parts that hold a word and those that do not, in order. */
export function markParts(
  text: string,
  words: readonly string[],
): { text: string; marked: boolean }[] {
  if (words.length === 0 || text === '') return [{ text, marked: false }]
  const lower = text.toLowerCase()
  // A few characters change length when lowercased; their places would not line up.
  if (lower.length !== text.length) return [{ text, marked: false }]
  const marked = new Array<boolean>(text.length).fill(false)
  for (const word of words) {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + word.length)) {
      marked.fill(true, at, at + word.length)
    }
  }
  const parts: { text: string; marked: boolean }[] = []
  for (let i = 0; i < text.length;) {
    let end = i
    while (end < text.length && marked[end] === marked[i]) end++
    parts.push({ text: text.slice(i, end), marked: marked[i]! })
    i = end
  }
  return parts
}

/** When a message was sent, as its row ends: the clock time today, the day before that. */
export function rowTime(at: number, now = Date.now()): string {
  return daysBefore(at, now) === 0 ? clockTime(at) : monthDay(at)
}
