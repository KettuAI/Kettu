// Locale-aware exact message timestamp formatting using the user's local time zone by default.

const exactFormatters = new Map<string, Intl.DateTimeFormat>()

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
  } catch {
    return ''
  }
}

function getExactFormatter(locale: string, timeZone?: string): Intl.DateTimeFormat {
  const resolvedZone = timeZone ?? localTimeZone()
  const key = `${locale}\0${resolvedZone}`
  let formatter = exactFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone ? { timeZone } : {}),
    })
    exactFormatters.set(key, formatter)
  }
  return formatter
}

/**
 * Formats an epoch millisecond timestamp as a full date and time in `locale`, using the user's
 * local time zone unless `timeZone` is explicitly provided.
 * Examples: "2026年12月23日 15:42" (zh-CN), "Dec 23, 2026, 3:42 PM" (en).
 */
export function formatExactMessageTime(at: number, locale: string, timeZone?: string): string {
  if (!Number.isFinite(at)) return ''
  return getExactFormatter(locale, timeZone).format(at)
}
