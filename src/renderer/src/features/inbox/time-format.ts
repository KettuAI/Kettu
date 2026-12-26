// Short, human-readable timestamps for Inbox rows, message headers, and Earlier entries.

const DAY_MS = 24 * 60 * 60 * 1000

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function formatClock(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

/** Short timestamp for a sender row and the current message header: `9:29`, `Fri`, `Dec 20`. */
export function formatInboxTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return formatClock(date, locale)
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  if (diffDays > 0 && diffDays < 7) {
    return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
  }
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date)
}

/** Compact timestamp for Earlier rows: `9:29` today, `Fri 18:04` this week, `Dec 20` older. */
export function formatEarlierTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const todayStart = startOfDay(new Date(now))
  const dayStart = startOfDay(date)
  if (dayStart === todayStart) return formatClock(date, locale)
  const diffDays = Math.round((todayStart - dayStart) / DAY_MS)
  if (diffDays > 0 && diffDays < 7) {
    const day = new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date)
    return `${day} ${formatClock(date, locale)}`
  }
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
  }).format(date)
}

/** Human-friendly duration for Full session / Last run: `4 s`, `38 min`, `1 h 12 min`. */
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
