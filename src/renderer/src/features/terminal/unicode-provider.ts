// Modern Unicode (v15+) width and grapheme-joining provider for xterm.js, fixing double-width
// emoji, CJK fullwidth characters, variation selectors (VS16), skin-tone modifiers, flags and
// ZWJ sequences without adding external dependencies.

import type { IUnicodeVersionProvider } from '@xterm/xterm'

const KIND_NONE = 0
const KIND_ZWJ = 1
const KIND_EMOJI = 2
const KIND_REGIONAL = 3
const KIND_VS16_TARGET = 4

// Bit layout matching xterm.js UnicodeService:
// bit 0: shouldJoin, bits 1..2: width (0..3), bits 3..26: charKind.
function pack(kind: number, width: number, shouldJoin: boolean): number {
  return ((kind & 0xffffff) << 3) | ((width & 3) << 1) | (shouldJoin ? 1 : 0)
}

function unpackWidth(props: number): number {
  return (props >> 1) & 3
}

function unpackKind(props: number): number {
  return props >> 3
}

type Range = readonly [number, number]

// Combining and default-ignorable zero-width BMP ranges.
const ZERO_WIDTH_BMP: readonly Range[] = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x05bf, 0x05bf],
  [0x05c1, 0x05c2],
  [0x05c4, 0x05c5],
  [0x05c7, 0x05c7],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e4],
  [0x06e7, 0x06e8],
  [0x06ea, 0x06ed],
  [0x0711, 0x0711],
  [0x0730, 0x074a],
  [0x07a6, 0x07b0],
  [0x07eb, 0x07f3],
  [0x0816, 0x0819],
  [0x081b, 0x0823],
  [0x0825, 0x0827],
  [0x0829, 0x082d],
  [0x0859, 0x085b],
  [0x0900, 0x0902],
  [0x093a, 0x093a],
  [0x093c, 0x093c],
  [0x0941, 0x0948],
  [0x094d, 0x094d],
  [0x0951, 0x0957],
  [0x0962, 0x0963],
  [0x0981, 0x0981],
  [0x09bc, 0x09bc],
  [0x09c1, 0x09c4],
  [0x09cd, 0x09cd],
  [0x09e2, 0x09e3],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e],
  [0x1160, 0x11ff],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
  [0xfeff, 0xfeff],
]

// Wide BMP ranges: Hangul, CJK, fullwidth forms, and BMP Emoji_Presentation codepoints.
const WIDE_BMP: readonly Range[] = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0xa4cf],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6b],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
]

// Supplementary-plane zero-width ranges (sorted).
const ZERO_WIDTH_HIGH: readonly Range[] = [
  [0x101fd, 0x101fd],
  [0x1d167, 0x1d169],
  [0x1d173, 0x1d182],
  [0x1d185, 0x1d18b],
  [0x1d1aa, 0x1d1ad],
  [0x1f3fb, 0x1f3ff], // Emoji skin tone modifiers
  [0xe0001, 0xe007f], // Tag characters (used in subdivision flags)
  [0xe0100, 0xe01ef], // Variation selectors supplement
]

// Supplementary-plane wide ranges: emoji blocks and CJK extensions (sorted).
const WIDE_HIGH: readonly Range[] = [
  [0x16fe0, 0x16fe4],
  [0x17000, 0x187f7],
  [0x18800, 0x18cd5],
  [0x18d00, 0x18d08],
  [0x1aff0, 0x1b2fb],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f1e6, 0x1f1ff], // Regional indicator symbols
  [0x1f200, 0x1f251],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb],
  [0x1f7f0, 0x1f7f0],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
]

function inRanges(code: number, ranges: readonly Range[]): boolean {
  let lo = 0
  let hi = ranges.length - 1
  if (code < ranges[0]![0] || code > ranges[hi]![1]) return false
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [start, end] = ranges[mid]!
    if (code > end) lo = mid + 1
    else if (code < start) hi = mid - 1
    else return true
  }
  return false
}

function isEmojiLike(code: number): boolean {
  return (
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x2600 && code <= 0x27bf) ||
    (code >= 0x2300 && code <= 0x23ff) ||
    (code >= 0x2b00 && code <= 0x2bff)
  )
}

let bmpTable: Uint8Array | null = null

function getBmpTable(): Uint8Array {
  if (bmpTable) return bmpTable
  const table = new Uint8Array(65536)
  table.fill(1)
  table.fill(0, 0, 32)
  table.fill(0, 127, 160)
  for (const [start, end] of WIDE_BMP) table.fill(2, start, end + 1)
  for (const [start, end] of ZERO_WIDTH_BMP) table.fill(0, start, end + 1)
  table[0x303f] = 1
  bmpTable = table
  return table
}

function widthOf(code: number): 0 | 1 | 2 {
  if (code < 32) return 0
  if (code < 127) return 1
  if (code < 65536) return getBmpTable()[code] as 0 | 1 | 2
  if (inRanges(code, ZERO_WIDTH_HIGH)) return 0
  return inRanges(code, WIDE_HIGH) ? 2 : 1
}

export const MODERN_UNICODE_VERSION = '15'

/**
 * Unicode 15+ width and grapheme-joining provider for xterm.js.
 * Keeps modern emoji, ZWJ sequences, VS16 symbols, skin tones, and CJK fullwidth glyphs aligned.
 */
export const MODERN_UNICODE_PROVIDER: IUnicodeVersionProvider = {
  version: MODERN_UNICODE_VERSION,

  wcwidth(code: number): 0 | 1 | 2 {
    return widthOf(code)
  },

  charProperties(codepoint: number, preceding: number): number {
    // Fast path for printable ASCII.
    if (codepoint >= 0x20 && codepoint < 0x7f) {
      return pack(KIND_NONE, 1, false)
    }

    const prevKind = unpackKind(preceding)
    const prevWidth = unpackWidth(preceding)

    // Zero-Width Joiner connects the previous glyph with the following emoji/symbol.
    if (codepoint === 0x200d) {
      if (prevWidth > 0) return pack(KIND_ZWJ, prevWidth, true)
      return pack(KIND_NONE, 0, false)
    }

    // Glyph immediately following a ZWJ joins into the existing grapheme cluster.
    if (prevKind === KIND_ZWJ && codepoint >= 0x20) {
      return pack(KIND_EMOJI, prevWidth > 0 ? prevWidth : 2, true)
    }

    // Variation Selector-16 promotes a preceding text symbol (e.g. U+26A0 -> warning sign) to width 2.
    if (codepoint === 0xfe0f) {
      if (prevKind === KIND_VS16_TARGET) return pack(KIND_EMOJI, 2, true)
      if (prevWidth > 0) return pack(KIND_EMOJI, prevWidth, true)
      return pack(KIND_NONE, 0, false)
    }

    // Variation Selector-15 keeps the preceding glyph joined without widening.
    if (codepoint === 0xfe0e) {
      if (prevWidth > 0) return pack(KIND_NONE, prevWidth, true)
      return pack(KIND_NONE, 0, false)
    }

    // Emoji skin tone modifiers (Fitzpatrick) attach to the preceding emoji.
    if (codepoint >= 0x1f3fb && codepoint <= 0x1f3ff) {
      if (prevWidth > 0) return pack(KIND_EMOJI, Math.max(2, prevWidth), true)
      return pack(KIND_EMOJI, 2, false)
    }

    // Regional indicator pairs form a single 2-cell flag glyph.
    if (codepoint >= 0x1f1e6 && codepoint <= 0x1f1ff) {
      if (prevKind === KIND_REGIONAL) return pack(KIND_EMOJI, 2, true)
      return pack(KIND_REGIONAL, 2, false)
    }

    let width: number = widthOf(codepoint)
    let shouldJoin = width === 0 && preceding !== 0
    if (shouldJoin) {
      if (prevWidth === 0) shouldJoin = false
      else if (prevWidth > width) width = prevWidth
    }

    // Track single-width symbols that widen when followed by VS16.
    const kind =
      width === 1 && isEmojiLike(codepoint)
        ? KIND_VS16_TARGET
        : width === 2 && isEmojiLike(codepoint)
          ? KIND_EMOJI
          : KIND_NONE

    return pack(kind, width, shouldJoin)
  },
}
