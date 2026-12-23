// The times a reminder is offered for, and how one reads.

import { pickedMoment, wallOf, wallTime } from '@shared/session-reminders'
import { calendarDate, clockTime, daysBefore, monthDay } from '@renderer/lib/format'
import { currentLocale, i18n } from '@renderer/lib/i18n'

const MINUTE = 60_000

export interface TimeChoice {
  at: number
  /** The clock time picked, which stays the same in another time zone. */
  wall?: string
  note?: string
}

export type PresetId = 'soon' | 'hours' | 'tonight' | 'tomorrow'

export interface TimePreset extends TimeChoice {
  id: PresetId
}

function onDay(now: number, days: number, hour: number): TimeChoice {
  const date = new Date(now)
  date.setDate(date.getDate() + days)
  date.setHours(hour, 0, 0, 0)
  return { at: date.getTime(), wall: wallOf(date.getTime()) }
}

/** The times to pick from at `now`; tonight's goes once it has passed. */
export function timePresets(now: number): TimePreset[] {
  const tonight = onDay(now, 0, 20)
  return [
    { id: 'soon', at: now + 30 * MINUTE },
    { id: 'hours', at: now + 120 * MINUTE },
    ...(tonight.at > now ? [{ id: 'tonight' as const, ...tonight }] : []),
    { id: 'tomorrow', ...onDay(now, 1, 9) },
  ]
}

/** What the custom time starts at: tomorrow, at the time it is now. */
export function customStart(now: number): { date: string; time: string } {
  const date = new Date(now)
  date.setDate(date.getDate() + 1)
  return partsOf(date.getTime())
}

export function partsOf(at: number): { date: string; time: string } {
  const [date = '', time = ''] = wallOf(at).split('T')
  return { date, time }
}

/** The start of a day; null while it is incomplete. */
export function dayStart(date: string): number | null {
  return wallTime(`${date}T00:00`)
}

/** What a day and a clock time are saved as over the time `kept`; null while incomplete. */
export function choiceOf(
  { date, time }: { date: string; time: string },
  kept?: TimeChoice,
): TimeChoice | null {
  return pickedMoment(`${date}T${time}`, kept)
}

const weekday = (at: number): string =>
  new Intl.DateTimeFormat(currentLocale(), { weekday: 'short' }).format(at)

/** The day a reminder is on: "today", "tomorrow", "Fri", "Oct 3". */
function dayOf(at: number, now: number): string {
  const days = -daysBefore(at, now)
  if (days === 0) return i18n.t('sidebar:remind.day.today')
  if (days === 1) return i18n.t('sidebar:remind.day.tomorrow')
  if (days === -1) return i18n.t('sidebar:remind.day.yesterday')
  if (days > 1 && days < 7) return weekday(at)
  return new Date(at).getFullYear() === new Date(now).getFullYear()
    ? monthDay(at)
    : calendarDate(at)
}

/** A reminder's time with its day: "tomorrow at 9:00 AM", "明天 9:00". */
export function reminderTime(at: number, now = Date.now()): string {
  return i18n.t('sidebar:remind.at', { day: dayOf(at, now), time: clockTime(at) })
}

/** The time alone when it is today. */
export function reminderTimeShort(at: number, now = Date.now()): string {
  return daysBefore(at, now) === 0 ? clockTime(at) : reminderTime(at, now)
}

/** The day the dialog's date field says: "Thu, Dec 24", "12月24日 周四", with another year's year. */
export function reminderDate(at: number, now = Date.now()): string {
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear()
  const date = sameYear ? monthDay(at) : calendarDate(at)
  return i18n.t('sidebar:remind.dateOn', { day: weekday(at), date })
}
