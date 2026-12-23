// Text of whole characters. A JavaScript string is UTF-16, where an emoji takes two units, so a cut
// by length can leave half of one. JSON writes such a half as a lone `\ud83d`, which strict parsers
// such as the phone apps' refuse together with everything else in the message.

const LONE_HALF = /[\ud800-\udfff]/gu
// An escaped half in what JSON.stringify wrote, or any other escape, so that an escaped backslash
// is stepped over and never read as the start of the text after it.
const ESCAPE = /\\(u[dD][89a-fA-F][0-9a-fA-F]{2}|[^])/g

export function endsInFirstHalf(text: string): boolean {
  const unit = text.charCodeAt(text.length - 1)
  return unit >= 0xd800 && unit <= 0xdbff
}

/** The first `max` units of a text as `slice(0, max)` gives them, without half a character last. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  return endsInFirstHalf(cut) ? cut.slice(0, -1) : cut
}

/** A short text an older version cut: a half at its end goes, one elsewhere becomes U+FFFD. */
export function repairCutText(text: string): string {
  return (endsInFirstHalf(text) ? text.slice(0, -1) : text).replace(LONE_HALF, '\ufffd')
}

/**
 * JSON for another device, each lone half in it as U+FFFD. `JSON.stringify` escapes only lone
 * halves as `\ud...`, so nearly every message costs one search of its text.
 */
export function wholeJson(json: string): string {
  if (!json.includes('\\ud')) return json
  return json.replace(ESCAPE, (escape: string, kind: string) =>
    kind.length > 1 ? '\ufffd' : escape,
  )
}
