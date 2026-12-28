// Short, human-readable timestamps for Inbox rows, message headers, Later times, and Earlier entries.

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function formatInboxClock(at: number, locale: string): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(at))
}

/**
 * Compact timestamp for Inbox / Overview list rows:
 * - Within 1 hour: `2 分钟` / `2 min`
 * - Earlier today: `03:00` (2-digit hour)
 * - Yesterday: `昨天` / `Yesterday`
 * - 2-6 days ago: short weekday (`周五` / `Fri`)
 * - Older: short month + day (with year if different)
 */
export function formatInboxTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const isZh = locale.toLowerCase().startsWith('zh')
  const diffMs = now - at
  // Tolerate small future skew (e.g. brand-new live events arriving between 60s `useNow` ticks).
  if (diffMs > -5 * 60_000 && diffMs < HOUR_MS) {
    const mins = Math.max(1, Math.floor(Math.max(0, diffMs) / 60_000))
    return isZh ? `${mins} 分钟` : `${mins} min`
  }
  const date = new Date(at)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return formatInboxClock(at, locale)
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  if (diffDays === 1) return isZh ? '昨天' : 'Yesterday'
  if (diffDays > 1 && diffDays < 7) {
    return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date)
}

/**
 * Full timestamp shown above the reading pane H1:
 * - Within 1 hour: `2 分钟前` / `2 min ago`
 * - Earlier today: `今天 03:00` / `Today 03:00`
 * - Yesterday: `昨天 03:00` / `Yesterday 03:00`
 * - 2-6 days ago: `周五 03:00` / `Fri 03:00`
 * - Older: `Dec 20, 03:00` / `12月20日 03:00`
 */
export function formatInboxDetailTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const isZh = locale.toLowerCase().startsWith('zh')
  const diffMs = now - at
  if (diffMs > -5 * 60_000 && diffMs < HOUR_MS) {
    const mins = Math.max(1, Math.floor(Math.max(0, diffMs) / 60_000))
    return isZh ? `${mins} 分钟前` : `${mins} min ago`
  }
  const date = new Date(at)
  const clock = formatInboxClock(at, locale)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return isZh ? `今天 ${clock}` : `Today ${clock}`
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  if (diffDays === 1) return isZh ? `昨天 ${clock}` : `Yesterday ${clock}`
  if (diffDays > 1 && diffDays < 7) {
    const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
    return `${day} ${clock}`
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  const md = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date)
  return isZh ? `${md} ${clock}` : `${md}, ${clock}`
}

/** Day + clock timestamp for routine run rows (`03:00`, `昨天 03:00`, `周五 03:00`). */
export function formatRoutineRunTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const clock = formatInboxClock(at, locale)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return clock
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  const isZh = locale.toLowerCase().startsWith('zh')
  if (diffDays === 1) return isZh ? `昨天 ${clock}` : `Yesterday ${clock}`
  if (diffDays > 1 && diffDays < 7) {
    const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
    return `${day} ${clock}`
  }
  const md = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
  return `${md} ${clock}`
}

/** Future target time for snoozed rows and undo notices: `20:00`, `Tomorrow 9:00`, `Mon 9:00`. */
export function formatLaterTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const clock = formatInboxClock(at, locale)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  const diffDays = Math.round((dayStart - todayStart) / DAY_MS)
  const isZh = locale.toLowerCase().startsWith('zh')
  if (diffDays === 0) return clock
  if (diffDays === 1) return isZh ? `明天 ${clock}` : `Tomorrow ${clock}`
  if (diffDays > 1 && diffDays < 7) {
    const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
    return `${day} ${clock}`
  }
  const md = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date)
  return `${md} ${clock}`
}

/** Compact timestamp for Earlier rows: `9:29` today, `Yesterday 21:10`, `Fri 18:04`, `Dec 20`. */
export function formatEarlierTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return formatInboxClock(at, locale)
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  const isZh = locale.toLowerCase().startsWith('zh')
  if (diffDays === 1) {
    return `${isZh ? '昨天' : 'Yesterday'} ${formatInboxClock(at, locale)}`
  }
  if (diffDays > 1 && diffDays < 7) {
    const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
    return `${day} ${formatInboxClock(at, locale)}`
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
  }).format(date)
}

/** Human-friendly duration for the message header: `4 s`, `6 min`, `1 h 12 min`. */
export function formatInboxDuration(ms: number, locale: string): string {
  const isZh = locale.toLowerCase().startsWith('zh')
  const totalSeconds = Math.max(1, Math.round(ms / 1_000))
  if (totalSeconds < 60) {
    return isZh ? `${totalSeconds} 秒` : `${totalSeconds} s`
  }
  const totalMinutes = Math.round(totalSeconds / 60)
  if (totalMinutes < 60) {
    return isZh ? `${totalMinutes} 分钟` : `${totalMinutes} min`
  }
  const hours = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  if (mins === 0) return isZh ? `${hours} 小时` : `${hours} h`
  return isZh ? `${hours} 小时 ${mins} 分钟` : `${hours} h ${mins} min`
}
