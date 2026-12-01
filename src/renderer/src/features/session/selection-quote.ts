// Markdown blockquote formatting for quoting a selected message passage into the composer.

/**
 * Formats a selected passage as a Markdown blockquote with a trailing blank line so the user can
 * type immediately underneath, or returns an empty string for blank input.
 */
export function formatSelectionQuote(text: string): string {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!normalized) return ''
  const quoted = normalized
    .split('\n')
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n')
  return `${quoted}\n\n`
}
