// Shared blockquote formatting and inline quote character limit used by both reply comments and
// file passage quotes.

/** How much of a passage a quote keeps inline before summarizing or clipping. */
export const QUOTE_LIMIT = 2000

/** A passage as a blockquote; a line of its own that starts with `>` stays text in the quote. */
export function quoteBlock(passage: string): string {
  let quoted = passage
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (quoted.length > QUOTE_LIMIT) quoted = `${quoted.slice(0, QUOTE_LIMIT).trimEnd()}…`
  return quoted
    .split('\n')
    .map((line) => (line ? `> ${line.replace(/^( {0,3})>/, '$1\\>')}` : '>'))
    .join('\n')
}
