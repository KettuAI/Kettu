// Preset snooze options for the Inbox "Later" menu:
// 1 hour later, Tonight (20:00), Tomorrow morning (9:00), and Next Monday (9:00).

import { wallOf } from '@shared/session-reminders'

const HOUR_MS = 60 * 60_000

export type InboxLaterPresetId = 'oneHour' | 'tonight' | 'tomorrowMorning' | 'nextMonday'

export interface InboxLaterPreset {
  id: InboxLaterPresetId
  at: number
  wall?: string
}

function atLocalDayHour(now: number, addDays: number, hour: number): { at: number; wall: string } {
  const date = new Date(now)
  date.setDate(date.getDate() + addDays)
  date.setHours(hour, 0, 0, 0)
  return { at: date.getTime(), wall: wallOf(date.getTime()) }
}

function daysUntilNextMonday(now: number): number {
  const day = new Date(now).getDay() // 0 = Sun, 1 = Mon, ...
  const diff = (8 - day) % 7
  return diff === 0 ? 7 : diff
}

/** Computes the four Later presets for `now`, omitting Tonight once 20:00 has passed. */
export function inboxLaterPresets(now: number): InboxLaterPreset[] {
  const tonight = atLocalDayHour(now, 0, 20)
  const tomorrow = atLocalDayHour(now, 1, 9)
  const nextMonday = atLocalDayHour(now, daysUntilNextMonday(now), 9)
  return [
    { id: 'oneHour', at: now + HOUR_MS },
    ...(tonight.at > now ? [{ id: 'tonight' as const, ...tonight }] : []),
    { id: 'tomorrowMorning', ...tomorrow },
    { id: 'nextMonday', ...nextMonday },
  ]
}
