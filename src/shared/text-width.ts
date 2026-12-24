// How much of a line text takes, in cells: two for a full-width character or an emoji, none for a
// mark on the character before it, one for any other.

const PICTURE = '\\p{Extended_Pictographic}(?:\\ufe0f|\\p{Emoji_Modifier})*'
/** An emoji as it is drawn: a flag, a keycap, or pictures that joiners make one. */
const EMOJI = new RegExp(
  `\\p{Regional_Indicator}{2}|[0-9#*]\\ufe0f?\\u20e3|${PICTURE}(?:\\u200d${PICTURE})*`,
  'gu',
)
/** A picture of one character that is drawn as text, such as the copyright sign. */
const DRAWN_AS_TEXT = /^\P{Emoji_Presentation}$/u

// Marks, and the vowels and final consonants of a Korean syllable that is spelled in parts.
const ON_THE_LAST = /[\p{Mn}\p{Me}\u1160-\u11ff\ud7b0-\ud7ff]/gu
// Unicode's wide and full-width characters but the emoji.
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}]/gu

/** The cells a line of text takes. */
export function textWidth(line: string): number {
  let cells = 0
  const rest = line.replace(EMOJI, (emoji) => {
    cells += DRAWN_AS_TEXT.test(emoji) ? 1 : 2
    return ''
  })
  return cells + [...rest.replace(ON_THE_LAST, '').replace(WIDE, '  ')].length
}
