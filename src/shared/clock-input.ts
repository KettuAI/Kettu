// Parses user-typed 24-hour clock strings into canonical 'HH:mm'.

const CLOCK_INPUT_RE = /^(?:(\d{1,2})[:\uFF1A](\d{2})|(\d{2})(\d{2}))$/

/**
 * Parses a 24-hour clock string (`H:mm`, `HH:mm`, `HHmm`, with ASCII or fullwidth colon and
 * optional surrounding whitespace) into canonical `'HH:mm'`, or returns `null` when empty,
 * malformed, ambiguous, or out of range (hours 0-23, minutes 0-59).
 */
export function parseClockInput(raw: string): string | null {
  const trimmed = raw.trim()
  const match = CLOCK_INPUT_RE.exec(trimmed)
  if (!match) return null
  const hour = Number(match[1] ?? match[3])
  const minute = Number(match[2] ?? match[4])
  if (hour > 23 || minute > 59) return null
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}
