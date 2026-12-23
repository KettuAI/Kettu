import { REMINDER_LIMITS, wallTime, type ExpectedReminder } from '@shared/session-reminders'
import { invalidParams } from '../../errors'
import { fields, none, string, type Fields } from '../fields'
import type { ValidatorsOf } from './types'

const id = (o: Fields, key: string): string => string(o, key, REMINDER_LIMITS.maxIdChars)

function time(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidParams(`${key} must be a positive timestamp`)
  }
  return value
}

/** A clock time and a note, as a reminder has them. */
function details({ wall, note }: Fields): { wall?: string; note?: string } {
  if (wall !== undefined && (typeof wall !== 'string' || wallTime(wall) === null)) {
    throw invalidParams('wall must be a local time, YYYY-MM-DDTHH:mm')
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > 1000)) {
    throw invalidParams('note must be a short text')
  }
  return { ...(wall !== undefined ? { wall } : {}), ...(note !== undefined ? { note } : {}) }
}

function expected(value: unknown): ExpectedReminder | null {
  if (value === null) return null
  const o = fields(value)
  return { at: time(o, 'at'), ...details(o) }
}

export const remindersValidators: ValidatorsOf<'reminders'> = {
  'reminders.list': (params) => {
    none(params)
    return {}
  },
  'reminders.set': (params) => {
    const o = fields(params)
    return {
      sessionId: id(o, 'sessionId'),
      at: time(o, 'at'),
      ...details(o),
      ...(o.id !== undefined ? { id: id(o, 'id') } : {}),
      ...(o.expected !== undefined ? { expected: expected(o.expected) } : {}),
    }
  },
  'reminders.cancel': (params) => ({ sessionId: id(fields(params), 'sessionId') }),
  'reminders.lastReply': (params) => ({ sessionId: id(fields(params), 'sessionId') }),
  'reminders.complete': (params) => {
    const o = fields(params)
    if (o.how !== 'opened' && o.how !== 'done') throw invalidParams('how must be opened or done')
    return { sessionId: id(o, 'sessionId'), id: id(o, 'id'), how: o.how }
  },
  'reminders.undo': (params) => {
    const o = fields(params)
    return { sessionId: id(o, 'sessionId'), id: id(o, 'id'), updatedAt: time(o, 'updatedAt') }
  },
}
