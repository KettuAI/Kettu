// The deck as the viewer works on it: its colors on a slide, and the user's edits of its text and
// of where things lie.

import type { CSSProperties } from 'react'
import { DECK_PALETTES, type Deck } from '@shared/artifact-slides'

/** Where a text lies in the deck, as the keys and indexes that lead to it. */
export type TextPath = (string | number)[]

/** The deck's colors as the slide's custom properties, from the format's own palette. */
export function deckStyle(deck: Deck): CSSProperties {
  const palette = DECK_PALETTES[deck.theme ?? 'light']
  return {
    '--slide-background': palette.background,
    '--slide-text': palette.text,
    '--slide-muted': palette.muted,
    '--slide-accent': palette.accent,
    '--slide-surface': palette.surface,
    '--slide-line': palette.line,
  } as CSSProperties
}

/** The deck with the value at `path` replaced. */
export function withValue(deck: Deck, path: TextPath, value: unknown): Deck {
  const copy = structuredClone(deck) as unknown as Record<string | number, unknown>
  let at = copy
  for (const key of path.slice(0, -1)) at = at[key] as Record<string | number, unknown>
  at[path.at(-1)!] = structuredClone(value)
  return copy as unknown as Deck
}

/** The path to the first text of a slide that holds `words`, or null when none does. */
export function textHolding(deck: Deck, slide: number, words: string): TextPath | null {
  const walk = (value: unknown, path: TextPath): TextPath | null => {
    if (typeof value === 'string') return value.includes(words) ? path : null
    if (typeof value !== 'object' || value === null) return null
    for (const [key, child] of Object.entries(value)) {
      const found = walk(child, [...path, Array.isArray(value) ? Number(key) : key])
      if (found) return found
    }
    return null
  }
  return words ? walk(deck.slides[slide], ['slides', slide]) : null
}

/** The deck with the text at `path` replaced. */
export function withText(deck: Deck, path: TextPath, text: string): Deck {
  return withValue(deck, path, text)
}

/** The value at `path`, or undefined where the deck has none. */
export function valueAt(deck: Deck, path: TextPath): unknown {
  let at: unknown = deck
  for (const key of path) {
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, key)) return undefined
    at = (at as Record<string | number, unknown>)[key]
  }
  return at
}

/** Whether `path` leads to a place in the deck a value can be set at. */
export function canSet(deck: Deck, path: TextPath): boolean {
  const parent = valueAt(deck, path.slice(0, -1))
  return typeof parent === 'object' && parent !== null
}
