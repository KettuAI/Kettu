// What typing in the formula bar does to a cell's text. The bar's text box shows every line break
// as a line feed, so an edit is put back into the text the cell holds rather than taken as it is.

import { SHEET_LIMITS } from './artifact-sheet'

/** Excel's plain number: no space around it, no plus, no leading zero, which an id would lose. */
const PLAIN_NUMBER = /^-?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const LINE_BREAK = /\r\n?|\n/g

/** A cell's text as the bar's text box shows it. */
export function shownCellText(held: string): string {
  return held.replace(LINE_BREAK, '\n')
}

/** The line breaks a text uses, the one it uses most first; as many of each, the one it has first. */
function lineBreaks(text: string): string[] {
  const counts = new Map<string, number>()
  for (const [found] of text.matchAll(LINE_BREAK)) counts.set(found, (counts.get(found) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1]).map(([found]) => found)
}

/**
 * The text a cell holds after the bar showed `held` and now reads `typed`: what lies before and
 * after the edit stays exactly as it was, and breaks typed in it are written as the cell's own.
 * A cell that mixed them gets one kind throughout, or a CR typed before an LF would read as one.
 */
export function editedCellText(held: string, typed: string): string {
  const shown = shownCellText(held)
  if (typed === shown) return held
  if (shown === held) return typed
  const [lineBreak = '\n', ...others] = lineBreaks(held)
  if (others.length > 0) return typed.replace(LINE_BREAK, () => lineBreak)
  const most = Math.min(shown.length, typed.length)
  let start = 0
  while (start < most && shown[start] === typed[start]) start++
  let end = 0
  while (end < most - start && shown.at(-1 - end) === typed.at(-1 - end)) end++
  // Where each shown character starts in the text held, whose breaks may take two.
  const places: number[] = []
  for (let i = 0; i < held.length; i++) {
    places.push(i)
    if (held[i] === '\r' && held[i + 1] === '\n') i++
  }
  places.push(held.length)
  return (
    held.slice(0, places[start]) +
    typed.slice(start, typed.length - end).replace(/\n/g, () => lineBreak) +
    held.slice(places[shown.length - end])
  )
}

/** Text longer than a cell holds: how long it is and the most it may be. */
export interface OverCell {
  length: number
  max: number
}

/** How far text is past what a cell holds, a formula or any other text; null when it fits. */
export function overCell(text: string): OverCell | null {
  const max = text.startsWith('=') ? SHEET_LIMITS.formula : SHEET_LIMITS.text
  return text.length > max ? { length: text.length, max } : null
}

/** The number typed text is; null when a cell keeps it as text so nothing of it is lost. */
export function typedNumber(text: string): number | null {
  if (!PLAIN_NUMBER.test(text)) return null
  const n = Number(text)
  // Past the safe integers a double no longer tells neighbors apart.
  const exact = /e/i.test(text) || Math.abs(n) <= Number.MAX_SAFE_INTEGER
  return exact && Number.isFinite(n) ? n : null
}
