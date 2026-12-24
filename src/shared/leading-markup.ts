// What stands before the first element of an HTML or SVG file: spaces, comments and a doctype. Each
// is read once and ends at its first end. One regular expression over a group that repeats them can
// end a comment at any later `-->` as well, and takes twice as long with each comment of a file.

const SPACES = /\s*/y
const HTML_DOCTYPE = /<!doctype[^>]*>/iy
const XML_DECLARATION = /<\?xml[^>]*\?>/iy
/** One with a DTD of its own in brackets ends at the first `]>`. */
const SVG_DOCTYPE = /<!DOCTYPE[^>[]*(?:\[[\s\S]*?\]\s*)?>/iy
const SVG_TAG = /<svg[\s/>]/iy

/** Where `pattern`, a sticky one, ends when it matches at `at`; `at` when it does not. */
function past(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : at
}

/** Where the spaces and comments that start at `at` end. A comment left open is none. */
function pastComments(text: string, at: number): number {
  for (;;) {
    at = past(SPACES, text, at)
    const end = text.startsWith('<!--', at) ? text.indexOf('-->', at + 4) : -1
    if (end < 0) return at
    at = end + 3
  }
}

/** Where the doctype of an HTML page ends, spaces and comments before it included; 0 without one. */
export function doctypeEnd(html: string): number {
  const at = pastComments(html, 0)
  const end = past(HTML_DOCTYPE, html, at)
  return end > at ? end : 0
}

/** Whether the first element is `<svg`, after an XML declaration, comments and doctypes. */
export function startsWithSvg(text: string): boolean {
  let at = past(XML_DECLARATION, text, past(SPACES, text, 0))
  for (;;) {
    at = pastComments(text, at)
    const end = past(SVG_DOCTYPE, text, at)
    if (end === at) return past(SVG_TAG, text, at) > at
    at = end
  }
}
