const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY
const YEAR_WEEKS = 52 * WEEK
const YEAR = 365 * DAY

/**
 * Formats an activity timestamp into a compact relative age for sidebar rows.
 * Only the `< 1 min` bucket is localized via `nowLabel`; larger units stay terse (`5m`, `2h`,
 * `3d`, `2w`, `1y`) so narrow sidebars never lose title space to localized unit words.
 */
export function formatCompactAgo(at: number, now: number, nowLabel: string): string {
  const delta = Math.max(0, now - at)
  if (delta < MINUTE) return nowLabel
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`
  if (delta < WEEK) return `${Math.floor(delta / DAY)}d`
  if (delta < YEAR_WEEKS) return `${Math.floor(delta / WEEK)}w`
  return `${Math.max(1, Math.floor(delta / YEAR))}y`
}

/**
 * Whether a sidebar session row should render its compact activity time in the trailing status
 * slot. Active status marks always win over the idle timestamp.
 */
export function shouldShowSessionRowTime(params: {
  enabled: boolean
  away: boolean
  hasIndicator: boolean
  updatedAt: number | null | undefined
}): boolean {
  return (
    params.enabled &&
    !params.away &&
    !params.hasIndicator &&
    typeof params.updatedAt === 'number' &&
    Number.isFinite(params.updatedAt) &&
    params.updatedAt > 0
  )
}
