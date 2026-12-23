// A reminder beside a session: when to tell the user of it again, and what they noted. It is a
// record of its own, never a state of the session, and wakes no agent. The session's computer
// keeps it, and tells of it once when its time comes.

import { cutText } from './whole-text'

/** The first host version that keeps reminders. */
export const SESSION_REMINDERS_SINCE = '0.1.99'

export const REMINDER_LIMITS = {
  maxIdChars: 200,
  maxNoteChars: 200,
  /** How far ahead one may be set. */
  maxAheadMs: 5 * 366 * 24 * 60 * 60_000,
  /** Handled reminders kept for the overview's history. */
  maxDone: 100,
} as const

/** `pending` before its time, `due` once told and until handled, then `done`. */
export type SessionReminderStatus = 'pending' | 'due' | 'done'

export type SessionReminderHow = 'opened' | 'done'

export interface SessionReminder {
  id: string
  sessionId: string
  /** When it tells, epoch ms. */
  at: number
  /** The clock time it was set for, `YYYY-MM-DDTHH:mm`, kept when the time zone changes. */
  wall?: string
  note?: string
  setAt: number
  /** Grows with each change, so an undo takes back only what it was offered for. */
  updatedAt: number
  status: SessionReminderStatus
  dueAt?: number
  doneAt?: number
  how?: SessionReminderHow
}

export interface SetReminderParams {
  sessionId: string
  at: number
  wall?: string
  /** Left out, the note of the reminder it changes stays; empty, it goes. */
  note?: string
  /** The due reminder put off, which is refused once someone handled it. */
  id?: string
  /**
   * The open reminder the user saw as they picked, null for none; the change is refused when it is
   * another by now. Left out, as by an older client, the last change wins.
   */
  expected?: ExpectedReminder | null
}

export type ExpectedReminder = Pick<SessionReminder, 'at' | 'wall' | 'note'>

/** The host error reason for a reminder someone else handled first. */
export const REMINDER_HANDLED = 'reminder_handled'
/** The host error reason for one changed since the user saw it; the error's data has `reminder`. */
export const REMINDER_CHANGED = 'reminder_changed'

const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

const pad = (value: number): string => String(value).padStart(2, '0')

/** The local clock time of a moment, to the minute. */
export function wallOf(at: number): string {
  const date = new Date(at)
  const day = `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The moment a local clock time is; null when it names none. */
export function wallTime(wall: string): number | null {
  const match = WALL.exec(wall)
  if (!match) return null
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
  const date = new Date(year, month - 1, day, hour, minute)
  return date.getMonth() === month - 1 && date.getDate() === day ? date.getTime() : null
}

/**
 * What a form that shows `kept` to the minute saves for the clock time in it. Until that is
 * changed it is the very moment kept: the clock time alone means the earlier of two in the hour
 * that comes twice as the clocks go back.
 */
export function pickedMoment(
  wall: string,
  kept?: Pick<SessionReminder, 'at' | 'wall'>,
): Pick<SessionReminder, 'at' | 'wall'> | null {
  if (kept && wallOf(kept.at) === wall) {
    return { at: kept.at, ...(kept.wall !== undefined ? { wall: kept.wall } : {}) }
  }
  const at = wallTime(wall)
  return at === null ? null : { at, wall }
}

/** Whether a reminder is still as the user saw it. The time zone may have moved its moment. */
export function isExpectedReminder(item: SessionReminder, expected: ExpectedReminder): boolean {
  const sameTime =
    item.at === expected.at || (item.wall !== undefined && item.wall === expected.wall)
  return sameTime && item.note === reminderNote(expected.note)
}

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= REMINDER_LIMITS.maxIdChars

/** One line of a note, within its limit; undefined when nothing is left. */
export function reminderNote(note: string | undefined): string | undefined {
  const line = cutText(note?.replace(/\s+/g, ' ').trim() ?? '', REMINDER_LIMITS.maxNoteChars)
  return line || undefined
}

/** A reminder read from disk or from another computer; null when it is not one. */
export function parseSessionReminder(value: unknown): SessionReminder | null {
  if (typeof value !== 'object' || value === null) return null
  const o = value as Record<string, unknown>
  if (!isId(o.id) || !isId(o.sessionId) || !isTime(o.at) || !isTime(o.setAt)) return null
  if (o.status !== 'pending' && o.status !== 'due' && o.status !== 'done') return null
  const note = typeof o.note === 'string' ? reminderNote(o.note) : undefined
  return {
    id: o.id,
    sessionId: o.sessionId,
    at: o.at,
    ...(typeof o.wall === 'string' && wallTime(o.wall) !== null ? { wall: o.wall } : {}),
    ...(note ? { note } : {}),
    setAt: o.setAt,
    updatedAt: isTime(o.updatedAt) ? o.updatedAt : o.setAt,
    status: o.status,
    ...(isTime(o.dueAt) ? { dueAt: o.dueAt } : {}),
    ...(isTime(o.doneAt) ? { doneAt: o.doneAt } : {}),
    ...(o.how === 'opened' || o.how === 'done' ? { how: o.how } : {}),
  }
}
