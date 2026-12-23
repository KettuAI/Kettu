// How a plugin runs without anyone opening it: with Kettu from the start, or woken on a schedule.

/** The token that wakes a plugin's script for its schedules, or to load it with Kettu. */
export const BACKGROUND_TRIGGER = 'background'
/** The event a schedule wakes the script with. */
export const PLUGIN_WAKE_EVENT = 'background.wake'
/** The schedule that `every` in the manifest makes. */
export const DEFAULT_SCHEDULE = 'default'
export const PLUGIN_SCHEDULE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** The shortest time between two wakes, and how soon a wake at a set time may be. */
export const MIN_WAKE_MS = 60_000
export const MAX_WAKE_MS = 366 * 86_400_000

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export interface PluginScheduleDecl {
  name: string
  /** In milliseconds. */
  every: number
}

export interface PluginBackgroundDecl {
  /** The script loads with Kettu and stays loaded. */
  start: boolean
  schedules: PluginScheduleDecl[]
}

/** One of a plugin's schedules, as its page shows it. */
export interface PluginScheduleInfo {
  name: string
  /** In milliseconds; null for one that wakes it once. */
  every: number | null
  nextAt: number
}

export interface PluginBackgroundInfo {
  start: boolean
  lastWokeAt: number | null
  schedules: PluginScheduleInfo[]
}

/** An interval such as `15m` or `2h` in milliseconds; null for another text or one out of range. */
export function everyMs(value: unknown): number | null {
  const parts = typeof value === 'string' ? /^([1-9]\d{0,5})(m|h)$/.exec(value) : null
  if (!parts) return null
  const ms = Number(parts[1]) * (parts[2] === 'h' ? HOUR : MINUTE)
  return ms >= MIN_WAKE_MS && ms <= MAX_WAKE_MS ? ms : null
}

/** The interval as a script or a manifest writes it. */
export function everyText(ms: number): string {
  return ms % HOUR === 0 ? `${ms / HOUR}h` : `${Math.round(ms / MINUTE)}m`
}
