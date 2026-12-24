// Text that does not read as it is: characters that draw nothing or reorder what stands around
// them, and blanks that push the rest out of sight. The phone apps go by the same rules.

/** Longer runs of blanks than this can push what follows them out of sight. */
const LONG_BLANKS = /[\t\p{Zs}]{16,}/u

// Controls but the tab, formats (which hold the bidirectional controls), line and paragraph
// separators and lone halves, then the characters that draw nothing although Unicode does not
// class them as any of these. No letter of a right-to-left script is among them.
const DRAWS_NOTHING =
  /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]|\u034f|[\u115f\u1160\u2065\u2800\u3164\uffa0\ufff0-\ufff8]|[\u17b4\u17b5]|[\u180b-\u180f]|[\ufe00-\ufe0f]|[\u{e0000}-\u{e0fff}]/u

// The one selector or joiner inside an emoji changes how it looks and hides nothing; a keycap is a
// digit, the selector and U+20E3.
const PICTOGRAPH = '[\\p{So}\\u{1f3fb}-\\u{1f3ff}]'
const IN_EMOJI = new RegExp(
  `(?<=${PICTOGRAPH})\\ufe0f|(?<=[0-9#*])\\ufe0f(?=\\u20e3)|(?<=${PICTOGRAPH}\\ufe0f?)\\u200d(?=${PICTOGRAPH})`,
  'gu',
)

/** Whether a line of text holds something its reader would not see, or see elsewhere. */
export function hidesText(line: string): boolean {
  return LONG_BLANKS.test(line) || DRAWS_NOTHING.test(line.replace(IN_EMOJI, ''))
}
