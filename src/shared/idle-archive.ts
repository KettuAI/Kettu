/** How long a session may sit without activity before Kettu archives it, in days. */
export const IDLE_ARCHIVE_DAYS = [7, 14, 30, 90] as const
export type IdleArchiveDays = (typeof IDLE_ARCHIVE_DAYS)[number]

export function isIdleArchiveDays(value: unknown): value is IdleArchiveDays {
  return (IDLE_ARCHIVE_DAYS as readonly unknown[]).includes(value)
}

/**
 * The days a host archives by; null while it archives nothing. The choice syncs between computers,
 * but each archives only once its own user saw how many sessions go: `confirmed` is the shortest
 * time agreed to there, so a shorter one from elsewhere waits for a new answer.
 */
export function effectiveIdleArchiveDays(
  days: number | null | undefined,
  confirmed: number | null | undefined,
): IdleArchiveDays | null {
  if (!isIdleArchiveDays(days) || !isIdleArchiveDays(confirmed)) return null
  return days >= confirmed ? days : null
}

/**
 * Whether the user has to see how many sessions go before a choice applies: turning it on here, or
 * a shorter time than the one in effect.
 */
export function asksBeforeIdleArchive(
  current: { days: number | null | undefined; confirmed: number | null | undefined },
  choice: IdleArchiveDays,
): 'always' | 'if-any' | 'no' {
  const effective = effectiveIdleArchiveDays(current.days, current.confirmed)
  if (effective === null) return 'always'
  return choice < effective ? 'if-any' : 'no'
}
