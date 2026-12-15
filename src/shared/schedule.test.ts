import { describe, expect, it } from 'vitest'
import { isSchedule, isTimeZone, type Schedule } from './routines'
import {
  localDateString,
  nextRuns,
  occurrencesBetween,
  resolveOnceAt,
  scheduleTimeZone,
  validateSchedule,
  withScheduleTimeZone,
} from './schedule'

describe('schedule time zones (#5979)', () => {
  it('validates IANA time zones and preserves backwards compatibility when omitted', () => {
    expect(isTimeZone('UTC')).toBe(true)
    expect(isTimeZone('Asia/Shanghai')).toBe(true)
    expect(isTimeZone('America/New_York')).toBe(true)
    expect(isTimeZone('')).toBe(false)
    expect(isTimeZone(' UTC')).toBe(false)
    expect(isTimeZone('Mars/Olympus')).toBe(false)
    expect(isTimeZone(123)).toBe(false)

    // Legacy schedules without timeZone remain valid.
    expect(isSchedule({ kind: 'once', at: '2026-12-15T09:00' })).toBe(true)
    expect(isSchedule({ kind: 'weekly', days: [1, 3, 5], time: '09:00' })).toBe(true)
    expect(isSchedule({ kind: 'cron', expression: '0 9 * * 1-5' })).toBe(true)
    expect(isSchedule({ kind: 'every', minutes: 60, from: 0 })).toBe(true)

    // Explicit valid timeZone is accepted on civil-time schedules.
    expect(isSchedule({ kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' })).toBe(true)
    expect(
      isSchedule({ kind: 'weekly', days: [1], time: '09:00', timeZone: 'Asia/Shanghai' }),
    ).toBe(true)
    expect(isSchedule({ kind: 'cron', expression: '0 9 * * 1-5', timeZone: 'UTC' })).toBe(true)

    // Invalid timeZone or timeZone on elapsed `every` schedules is rejected.
    expect(isSchedule({ kind: 'once', at: '2026-12-15T09:00', timeZone: 'Mars/Olympus' })).toBe(
      false,
    )
    expect(isSchedule({ kind: 'weekly', days: [1], time: '09:00', timeZone: '' })).toBe(false)
    expect(isSchedule({ kind: 'cron', expression: '0 9 * * *', timeZone: 'Not/Real' })).toBe(false)
    expect(isSchedule({ kind: 'every', minutes: 60, from: 0, timeZone: 'UTC' })).toBe(false)
  })

  it('evaluates once, weekly, and cron schedules identically across client and host time zones when schedule.timeZone is set', () => {
    const now = Date.parse('2026-12-15T08:59:00Z')
    const expectedOnce = Date.parse('2026-12-15T09:00:00Z')
    const once: Schedule = { kind: 'once', at: '2026-12-15T09:00', timeZone: 'UTC' }

    // Client in UTC and host in Asia/Shanghai both evaluate against schedule.timeZone ('UTC').
    expect(validateSchedule(once, now, 'UTC')).toBeNull()
    expect(validateSchedule(once, now, 'Asia/Shanghai')).toBeNull()
    expect(nextRuns(once, now, { count: 1, timeZone: 'UTC' })[0]?.at).toBe(expectedOnce)
    expect(nextRuns(once, now, { count: 1, timeZone: 'Asia/Shanghai' })[0]?.at).toBe(expectedOnce)
    expect(occurrencesBetween(once, now, expectedOnce, 'Asia/Shanghai')).toEqual({
      first: { at: expectedOnce, shift: null },
      last: { at: expectedOnce, shift: null },
      count: 1,
    })
    expect(resolveOnceAt(once, 'Asia/Shanghai')).toBe(expectedOnce)

    // Repeat schedules (weekly and cron) agree between client and host without offset drift.
    const weekly: Schedule = { kind: 'weekly', days: [2], time: '09:00', timeZone: 'UTC' }
    expect(nextRuns(weekly, now, { count: 2, timeZone: 'UTC' })).toEqual(
      nextRuns(weekly, now, { count: 2, timeZone: 'Asia/Shanghai' }),
    )
    expect(nextRuns(weekly, now, { count: 1, timeZone: 'Asia/Shanghai' })[0]?.at).toBe(expectedOnce)

    const cron: Schedule = { kind: 'cron', expression: '0 9 * * 2', timeZone: 'UTC' }
    expect(nextRuns(cron, now, { count: 2, timeZone: 'UTC' })).toEqual(
      nextRuns(cron, now, { count: 2, timeZone: 'Asia/Shanghai' }),
    )
    expect(nextRuns(cron, now, { count: 1, timeZone: 'Asia/Shanghai' })[0]?.at).toBe(expectedOnce)
  })

  it('falls back to the provided host time zone for legacy schedules without timeZone and rejects past one-offs', () => {
    const now = Date.parse('2026-12-15T08:59:00Z') // 16:59 in Asia/Shanghai
    const legacyPastInShanghai: Schedule = { kind: 'once', at: '2026-12-15T09:00' }

    expect(scheduleTimeZone(legacyPastInShanghai, 'Asia/Shanghai')).toBe('Asia/Shanghai')
    expect(validateSchedule(legacyPastInShanghai, now, 'Asia/Shanghai')).toEqual({
      reason: 'past',
      field: 'time',
    })
    expect(nextRuns(legacyPastInShanghai, now, { count: 1, timeZone: 'Asia/Shanghai' })).toEqual([])

    const legacyFutureInShanghai: Schedule = { kind: 'once', at: '2026-12-15T17:00' }
    expect(validateSchedule(legacyFutureInShanghai, now, 'Asia/Shanghai')).toBeNull()
    expect(
      nextRuns(legacyFutureInShanghai, now, { count: 1, timeZone: 'Asia/Shanghai' })[0]?.at,
    ).toBe(Date.parse('2026-12-15T09:00:00Z'))
  })

  it('handles helpers safely for invalid zones, zone attachment, and date formatting', () => {
    expect(withScheduleTimeZone({ kind: 'once', at: '2026-12-15T09:00' }, 'UTC')).toEqual({
      kind: 'once',
      at: '2026-12-15T09:00',
      timeZone: 'UTC',
    })
    // Existing explicit timeZone is preserved rather than overwritten.
    expect(
      withScheduleTimeZone(
        { kind: 'weekly', days: [1], time: '09:00', timeZone: 'Asia/Shanghai' },
        'UTC',
      ),
    ).toEqual({
      kind: 'weekly',
      days: [1],
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    })
    const every: Schedule = { kind: 'every', minutes: 30, from: 1_000 }
    expect(withScheduleTimeZone(every, 'UTC')).toBe(every)

    // Date rollover across time zones.
    const lateUtc = Date.parse('2026-12-15T20:00:00Z')
    expect(localDateString(lateUtc, 'UTC')).toBe('2026-12-15')
    expect(localDateString(lateUtc, 'Asia/Shanghai')).toBe('2026-12-16')

    // Invalid time zone on schedule fails gracefully without throwing RangeError.
    const bad: Schedule = { kind: 'once', at: '2026-12-15T09:00', timeZone: 'Invalid/Zone' }
    expect(validateSchedule(bad, Date.parse('2026-12-15T08:59:00Z'))).toMatchObject({
      reason: 'format',
      field: 'time',
    })
    expect(nextRuns(bad, Date.parse('2026-12-15T08:59:00Z'))).toEqual([])
    expect(
      occurrencesBetween(
        bad,
        Date.parse('2026-12-15T08:59:00Z'),
        Date.parse('2026-12-16T00:00:00Z'),
      ),
    ).toBeNull()
    expect(resolveOnceAt(bad)).toBeNull()
  })
})
