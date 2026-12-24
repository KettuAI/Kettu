// How many rows the island's request card takes to draw a text. The helper cuts a card's text
// without telling, so main works out beforehand whether it fits. Every width here is rounded up and
// the card's rounded down: a text this is wrong about counts as one that does not fit.

interface Style {
  /** The room a row has, in points. */
  width: number
  /** The most rows the helper draws. */
  rows: number
  /** A character's width in points. */
  ascii(char: string): number
  other: number
}

/** `RequestCard` in the island's Views.swift: 11.5 pt monospaced in a box, else 12.5 pt. */
const CODE: Style = { width: 350, rows: 3, ascii: () => 7.2, other: 12 }
const PLAIN: Style = {
  width: 370,
  rows: 4,
  ascii: (char) => (/[WM%@m]/.test(char) ? 12.5 : /[A-Z&w]/.test(char) ? 10 : 8.3),
  other: 13,
}
const EMOJI_WIDTH = 18.5
const TAB_WIDTH = 60

const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u20e3/u
const IN_EMOJI = /\u200d|\ufe0f/
/** Characters whose glyphs are known to be no wider than `other`; some others take a whole row. */
const KNOWN =
  /[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Hebrew}\p{sc=Thai}\p{sc=Devanagari}\p{Mn}\u00a0-\u00ff\u0600-\u06ff\u2010-\u2027\u2030-\u205e\u2190-\u22ff\u3000-\u303f\uff00-\uffef]/u

/** Blanks and what stays together after them: no row starts with closing punctuation. */
const WORD = /(\s*)(\S+(?:(?:(?<=[\p{Ps}\p{Pi}"'])\s+|\s+(?=[\p{Pe}\p{Pf}\p{Po}]))\S+)*)/gu

function widthOf(text: string, style: Style): number {
  let width = 0
  for (const char of text) {
    if (char === '\t') width += TAB_WIDTH
    else if (char <= '~') width += style.ascii(char)
    else if (IN_EMOJI.test(char)) continue
    else if (EMOJI.test(char)) width += EMOJI_WIDTH
    else width += KNOWN.test(char) ? style.other : Infinity
  }
  return width
}

function rowsOf(line: string, style: Style): number {
  let rows = 1
  let used = 0
  // Rows break at blanks only, and not at all of them. The helper may break elsewhere too, which
  // takes no more rows for a word that fits in one.
  for (const [, blanks, word] of line.matchAll(WORD)) {
    const width = widthOf(word!, style)
    const total = used + widthOf(blanks!, style) + width
    if (total <= style.width) {
      used = total
      continue
    }
    if (used > 0) rows += 1
    if (width <= style.width) {
      used = width
      continue
    }
    // The helper breaks a longer word at its own hyphens and slashes too, which leaves rows partly
    // empty: two that follow each other hold more than one row's worth, and no more is certain.
    rows += Math.ceil((2 * width) / (style.width - EMOJI_WIDTH)) - 1
    used = style.width
  }
  return rows
}

/** Whether the card draws all of these lines. */
export function fitsCard(lines: readonly string[], code: boolean): boolean {
  const style = code ? CODE : PLAIN
  let rows = 0
  for (const line of lines) {
    rows += rowsOf(line, style)
    if (!(rows <= style.rows)) return false
  }
  return true
}
