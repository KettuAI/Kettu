import { describe, expect, it } from 'vitest'
import { isSchedule, isTimeZone, type Schedule } from './routines'
import {
  DAY,
  localDateString,
  MINUTE,
  nextRuns,
  occurrencesBetween,
  resolveOnceAt,
  scheduleTimeZone,
  scheduleWords,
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

describe('cron schedules across DST transitions (#7524)', () => {
  it('validates and deduplicates hourly cron across America/New_York spring-forward', () => {
    const hourly: Schedule = {
      kind: 'cron',
      expression: '0 * * * *',
      timeZone: 'America/New_York',
    }
    const macroHourly: Schedule = {
      kind: 'cron',
      expression: '@hourly',
      timeZone: 'America/New_York',
    }

    for (const date of ['2027-03-01', '2027-03-13', '2027-03-14T06:59Z', '2027-03-15']) {
      expect(validateSchedule(hourly, Date.parse(date))).toBeNull()
      expect(validateSchedule(macroHourly, Date.parse(date))).toBeNull()
    }

    const start = Date.parse('2027-03-14T06:59:00Z') // 01:59 EST, 1m before 02:00 -> 03:00 EDT
    const gapEnd = Date.parse('2027-03-14T07:00:00Z') // 03:00 EDT

    expect(nextRuns(hourly, start, { count: 3 })).toEqual([
      { at: gapEnd, shift: 'gap' },
      { at: Date.parse('2027-03-14T08:00:00Z'), shift: null },
      { at: Date.parse('2027-03-14T09:00:00Z'), shift: null },
    ])

    // Stepping one run at a time across the gap produces the exact same sequence as batching.
    const stepped: ReturnType<typeof nextRuns> = []
    let cursor = start
    for (let i = 0; i < 3; i++) {
      const next = nextRuns(hourly, cursor, { count: 1 })[0]!
      stepped.push(next)
      cursor = next.at
    }
    expect(stepped).toEqual(nextRuns(hourly, start, { count: 3 }))

    // Single-window catch-up around the spring-forward boundary counts the merged run once.
    expect(occurrencesBetween(hourly, start, start + 120_000)).toEqual({
      first: { at: gapEnd, shift: 'gap' },
      last: { at: gapEnd, shift: 'gap' },
      count: 1,
    })

    // Multi-day span with spring-forward as a middle day agrees with nextRuns.
    const multiStart = Date.parse('2027-03-12T12:00:00Z')
    const multiEnd = Date.parse('2027-03-16T12:00:00Z')
    const expectedRuns = nextRuns(hourly, multiStart, { count: 500, until: multiEnd })
    expect(expectedRuns.length).toBe(96) // 4 days * 24h elapsed = 96 distinct hourly instants
    expect(occurrencesBetween(hourly, multiStart, multiEnd)).toEqual({
      first: expectedRuns[0],
      last: expectedRuns[expectedRuns.length - 1],
      count: expectedRuns.length,
    })
  })

  it('keeps valid periodic crons savable when DST gaps compress adjacent runs', () => {
    const beforeSpring = Date.parse('2027-03-13T00:00:00Z')
    const validExpressions = [
      '58 * * * *',
      '2 * * * *',
      '*/5 * * * *',
      '1-59/5 * * * *',
      '0,30 2 * * *',
      '0,58 1,3 * * *',
    ]
    for (const expression of validExpressions) {
      expect(
        validateSchedule({ kind: 'cron', expression, timeZone: 'America/New_York' }, beforeSpring),
      ).toBeNull()
    }

    // Multiple gap slots on the same day collapse to a single gap-end instant.
    const twiceInGap: Schedule = {
      kind: 'cron',
      expression: '0,30 2 * * *',
      timeZone: 'America/New_York',
    }
    const start = Date.parse('2027-03-14T06:59:00Z')
    const gapEnd = Date.parse('2027-03-14T07:00:00Z')
    expect(nextRuns(twiceInGap, start, { count: 2 })).toEqual([
      { at: gapEnd, shift: 'gap' },
      { at: Date.parse('2027-03-15T06:00:00Z'), shift: null },
    ])
    expect(occurrencesBetween(twiceInGap, start, Date.parse('2027-03-14T08:00:00Z'))).toEqual({
      first: { at: gapEnd, shift: 'gap' },
      last: { at: gapEnd, shift: 'gap' },
      count: 1,
    })

    // High-frequency valid cron across spring-forward middle day matches nextRuns exactly.
    const everyFive: Schedule = {
      kind: 'cron',
      expression: '*/5 * * * *',
      timeZone: 'America/New_York',
    }
    const spanStart = Date.parse('2027-03-13T05:00:00Z') // 2027-03-13 00:00 EST
    const spanEnd = Date.parse('2027-03-15T04:00:00Z') // 2027-03-15 00:00 EDT (47h elapsed)
    const runs = nextRuns(everyFive, spanStart, { count: 1000, until: spanEnd })
    expect(runs.length).toBe(47 * 12)
    expect(occurrencesBetween(everyFive, spanStart, spanEnd)).toEqual({
      first: runs[0],
      last: runs[runs.length - 1],
      count: runs.length,
    })
  })

  it('handles America/New_York fall-back repeated hour without duplicate runs or false rejections', () => {
    const hourly: Schedule = {
      kind: 'cron',
      expression: '0 * * * *',
      timeZone: 'America/New_York',
    }

    for (const date of ['2027-11-06', '2027-11-07T04:59Z', '2027-11-08']) {
      expect(validateSchedule(hourly, Date.parse(date))).toBeNull()
    }

    const beforeOverlap = Date.parse('2027-11-07T04:59:00Z') // 00:59 EDT
    const firstOneAm = Date.parse('2027-11-07T05:00:00Z') // 01:00 EDT (first pass)
    const twoAm = Date.parse('2027-11-07T07:00:00Z') // 02:00 EST (second 01:00 at 06:00Z skipped)

    expect(nextRuns(hourly, beforeOverlap, { count: 3 })).toEqual([
      { at: firstOneAm, shift: 'overlap' },
      { at: twoAm, shift: null },
      { at: Date.parse('2027-11-07T08:00:00Z'), shift: null },
    ])

    // Repeated 01:00 EST at 06:00Z does not trigger a second run.
    expect(nextRuns(hourly, Date.parse('2027-11-07T06:00:00Z'), { count: 1 })).toEqual([
      { at: twoAm, shift: null },
    ])
    expect(occurrencesBetween(hourly, firstOneAm, Date.parse('2027-11-07T06:30:00Z'))).toBeNull()
    expect(occurrencesBetween(hourly, beforeOverlap, twoAm + 60_000)).toEqual({
      first: { at: firstOneAm, shift: 'overlap' },
      last: { at: twoAm, shift: null },
      count: 2,
    })

    // Multi-day span with fall-back as a middle day agrees with nextRuns.
    const multiStart = Date.parse('2027-11-05T12:00:00Z')
    const multiEnd = Date.parse('2027-11-09T12:00:00Z')
    const expectedRuns = nextRuns(hourly, multiStart, { count: 500, until: multiEnd })
    expect(occurrencesBetween(hourly, multiStart, multiEnd)).toEqual({
      first: expectedRuns[0],
      last: expectedRuns[expectedRuns.length - 1],
      count: expectedRuns.length,
    })
  })

  it('merges cross-day, 30-minute, and 2-hour DST spring-forward gaps consistently', () => {
    // America/Godthab jumps 2027-03-27 22:59 -> 2027-03-28 00:00 (23:00 gap collides with next day 00:00).
    const godthab: Schedule = {
      kind: 'cron',
      expression: '0 * * * *',
      timeZone: 'America/Godthab',
    }
    const godthabBefore = Date.parse('2027-03-28T00:59:00Z') // 2027-03-27 22:59 -02
    const godthabGapEnd = Date.parse('2027-03-28T01:00:00Z') // 2027-03-28 00:00 -01
    expect(validateSchedule(godthab, Date.parse('2027-03-26T00:00:00Z'))).toBeNull()
    expect(nextRuns(godthab, godthabBefore, { count: 2 })).toEqual([
      { at: godthabGapEnd, shift: 'gap' },
      { at: Date.parse('2027-03-28T02:00:00Z'), shift: null },
    ])
    const gStart = Date.parse('2027-03-26T00:00:00Z')
    const gEnd = Date.parse('2027-03-29T12:00:00Z')
    const gRuns = nextRuns(godthab, gStart, { count: 500, until: gEnd })
    expect(occurrencesBetween(godthab, gStart, gEnd)).toEqual({
      first: gRuns[0],
      last: gRuns[gRuns.length - 1],
      count: gRuns.length,
    })

    // Australia/Lord_Howe jumps 30 minutes: 2027-10-03 01:59 -> 02:30.
    const lordHoweHalfHour: Schedule = {
      kind: 'cron',
      expression: '0,30 * * * *',
      timeZone: 'Australia/Lord_Howe',
    }
    const lhBefore = Date.parse('2027-10-02T15:29:00Z') // 2027-10-03 01:59 +10:30
    const lhGapEnd = Date.parse('2027-10-02T15:30:00Z') // 2027-10-03 02:30 +11:00
    expect(validateSchedule(lordHoweHalfHour, Date.parse('2027-10-02T00:00:00Z'))).toBeNull()
    expect(
      validateSchedule(
        { kind: 'cron', expression: '31,58 1,2 * * *', timeZone: 'Australia/Lord_Howe' },
        Date.parse('2027-10-02T00:00:00Z'),
      ),
    ).toBeNull()
    expect(nextRuns(lordHoweHalfHour, lhBefore, { count: 2 })).toEqual([
      { at: lhGapEnd, shift: 'gap' },
      { at: Date.parse('2027-10-02T16:00:00Z'), shift: null },
    ])

    // Antarctica/Troll jumps 2 hours: 2027-03-28 00:59 -> 03:00 (01:00, 02:00, 03:00 all merge).
    const troll: Schedule = {
      kind: 'cron',
      expression: '0 * * * *',
      timeZone: 'Antarctica/Troll',
    }
    const trollBefore = Date.parse('2027-03-28T00:59:00Z')
    const trollGapEnd = Date.parse('2027-03-28T01:00:00Z')
    expect(validateSchedule(troll, Date.parse('2027-03-27T00:00:00Z'))).toBeNull()
    expect(nextRuns(troll, trollBefore, { count: 2 })).toEqual([
      { at: trollGapEnd, shift: 'gap' },
      { at: Date.parse('2027-03-28T02:00:00Z'), shift: null },
    ])
    const tStart = Date.parse('2027-03-27T00:00:00Z')
    const tEnd = Date.parse('2027-03-29T12:00:00Z')
    const tRuns = nextRuns(troll, tStart, { count: 500, until: tEnd })
    expect(occurrencesBetween(troll, tStart, tEnd)).toEqual({
      first: tRuns[0],
      last: tRuns[tRuns.length - 1],
      count: tRuns.length,
    })
  })

  it('still rejects cron expressions whose normal-day cadence is under five minutes', () => {
    const now = Date.parse('2027-03-01T00:00:00Z')
    const dstDay = Date.parse('2027-03-14T00:00:00Z')

    const tooFrequent = [
      '* * * * *',
      '*/4 * * * *',
      '0,4 * * * *',
      '0,56 * * * *',
      '58,2 1,2 * * *',
      '0,56 0,23 * * *',
      '0,56 0,23 * * 0,6',
      '0,56 0,23 1,31 * *',
      '0,56 0,23 28,29 2 *',
      '0,56 0,23 1 * 1',
    ]
    for (const expression of tooFrequent) {
      expect(
        validateSchedule({ kind: 'cron', expression, timeZone: 'America/New_York' }, now),
      ).toEqual({ reason: 'frequent', field: 'minute' })
    }

    // Even when the first occurrence falls inside a spring-forward gap, normal-day cadence < 5m is rejected.
    expect(
      validateSchedule(
        { kind: 'cron', expression: '1,3 2 14 3 *', timeZone: 'America/New_York' },
        dstDay,
      ),
    ).toEqual({ reason: 'frequent', field: 'minute' })

    // Non-consecutive midnight-wrap days stay valid.
    for (const expression of ['0,56 0,23 * * 1,3,5', '0,56 0,23 1,15 * *', '0,56 */2 * * *']) {
      expect(
        validateSchedule({ kind: 'cron', expression, timeZone: 'America/New_York' }, now),
      ).toBeNull()
    }

    // Impossible dates still report `never` rather than `frequent`.
    expect(
      validateSchedule(
        { kind: 'cron', expression: '* * 31 2 *', timeZone: 'America/New_York' },
        now,
      ),
    ).toEqual({ reason: 'never', field: 'expression' })
  })

  it('uses schedule.everyHour for 60-minute intervals and schedule.everyHours for multi-hour intervals (#8318)', () => {
    const from = new Date(2026, 11, 21, 9, 0, 0).getTime()
    const calls: Array<{ key: string; params?: Record<string, string | number> }> = []
    const t = (key: string, params?: Record<string, string | number>) => {
      calls.push({ key, params })
      return key
    }

    expect(scheduleWords({ kind: 'every', minutes: 60, from }, t, 'zh-CN')).toBe(
      'schedule.everyHour',
    )
    expect(scheduleWords({ kind: 'every', minutes: 120, from }, t, 'zh-CN')).toBe(
      'schedule.everyHours',
    )
    expect(calls[0]?.params?.count).toBeUndefined()
    expect(calls[1]?.params?.count).toBe(2)
  })
})

describe('dense cron fast path and single-day polling (#14440)', () => {
  it('matches fractional, extreme, and midnight zones across nextRuns and single-day polls', () => {
    const M = MINUTE
    const cases: Array<[string, string, number, string, number]> = [
      ['Asia/Kathmandu', '2026-06-15T00:00:00Z', 15 * M, '2026-06-15T00:05:00Z', 3],
      ['America/St_Johns', '2027-01-15T03:30:00Z', DAY - 1, '2027-01-15T03:35:00Z', 287],
      ['Pacific/Kiritimati', '2026-06-14T10:00:00Z', DAY - 5 * M, '2026-06-14T10:05:00Z', 287],
      ['Etc/GMT+12', '2026-06-15T12:00:00Z', DAY - 5 * M, '2026-06-15T12:05:00Z', 287],
      ['Asia/Shanghai', '2026-06-14T23:55:00Z', 10 * M, '2026-06-15T00:00:00Z', 2],
      ['Asia/Shanghai', '2026-06-15T15:55:00Z', 10 * M, '2026-06-15T16:00:00Z', 2],
    ]
    for (const [timeZone, fromIso, spanMs, firstIso, count] of cases) {
      const schedule: Schedule = { kind: 'cron', expression: '*/5 * * * *', timeZone }
      const from = Date.parse(fromIso)
      const to = from + spanMs
      const runs = nextRuns(schedule, from, { count: 400, until: to })
      expect(runs.length).toBe(count)
      expect(runs[0]).toEqual({ at: Date.parse(firstIso), shift: null })
      expect(occurrencesBetween(schedule, from, to)).toEqual({
        first: runs[0],
        last: runs[runs.length - 1],
        count,
      })
    }
  })

  it('handles exact, fractional-ms, non-contiguous, and non-matching-day boundaries', () => {
    const cron: Schedule = { kind: 'cron', expression: '5,25,50 2,7,19 * * *', timeZone: 'UTC' }
    const slotAt = Date.parse('2026-06-15T07:25:00.000Z')
    const emptyWindows: Array<[number, number]> = [
      [Date.parse('2026-06-15T00:00:00Z'), Date.parse('2026-06-15T02:04:59.999Z')],
      [Date.parse('2026-06-15T02:25:00Z'), Date.parse('2026-06-15T02:49:59.999Z')],
      [Date.parse('2026-06-15T02:50:00Z'), Date.parse('2026-06-15T07:04:59.999Z')],
      [Date.parse('2026-06-15T19:50:00Z'), Date.parse('2026-06-15T23:59:59.999Z')],
      [slotAt, slotAt + 1],
      [slotAt - 0.5, slotAt - 0.1],
    ]
    for (const [from, to] of emptyWindows) {
      expect(occurrencesBetween(cron, from, to)).toBeNull()
      expect(nextRuns(cron, from, { count: 1, until: to })).toEqual([])
    }
    expect(occurrencesBetween(cron, slotAt - 0.5, slotAt + 0.5)).toEqual({
      first: { at: slotAt, shift: null },
      last: { at: slotAt, shift: null },
      count: 1,
    })
    expect(nextRuns(cron, slotAt - 0.5, { count: 2 })).toEqual([
      { at: slotAt, shift: null },
      { at: Date.parse('2026-06-15T07:50:00Z'), shift: null },
    ])
    expect(nextRuns(cron, slotAt + 0.5, { count: 1 })).toEqual([
      { at: Date.parse('2026-06-15T07:50:00Z'), shift: null },
    ])
    const mondayOnly: Schedule = { kind: 'cron', expression: '*/5 * * * 1', timeZone: 'UTC' }
    const tuesday = Date.parse('2026-06-16T10:00:00Z')
    expect(occurrencesBetween(mondayOnly, tuesday, tuesday + 30 * MINUTE)).toBeNull()
    const morning: Schedule = { kind: 'cron', expression: '*/5 9 * * *', timeZone: 'UTC' }
    expect(nextRuns(morning, Date.parse('2026-06-15T18:00:00Z'))).toEqual([
      { at: Date.parse('2026-06-16T09:00:00Z'), shift: null },
    ])
  })

  it('preserves DST fallback deduplication and sparse-vs-dense threshold agreement', () => {
    const M = MINUTE
    const dstCases: Array<[string, string, number, string, 'gap' | 'overlap', number]> = [
      ['America/New_York', '2027-03-14T06:56:00Z', 9 * M, '2027-03-14T07:00:00Z', 'gap', 2],
      ['America/New_York', '2027-11-07T04:56:00Z', 14 * M, '2027-11-07T05:00:00Z', 'overlap', 3],
      ['America/St_Johns', '2027-03-14T05:26:00Z', 9 * M, '2027-03-14T05:30:00Z', 'gap', 2],
      ['Pacific/Chatham', '2027-09-25T13:56:00Z', 9 * M, '2027-09-25T14:00:00Z', 'gap', 2],
      ['America/Godthab', '2027-03-28T00:56:00Z', 9 * M, '2027-03-28T01:00:00Z', 'gap', 2],
    ]
    for (const [timeZone, fromIso, spanMs, firstIso, shift, count] of dstCases) {
      const schedule: Schedule = { kind: 'cron', expression: '*/5 * * * *', timeZone }
      const from = Date.parse(fromIso)
      const to = from + spanMs
      const runs = nextRuns(schedule, from, { count: 10, until: to })
      expect(runs.length).toBe(count)
      expect(runs[0]).toEqual({ at: Date.parse(firstIso), shift })
      expect(occurrencesBetween(schedule, from, to)).toEqual({
        first: runs[0],
        last: runs[runs.length - 1],
        count,
      })
    }
    const ny: Schedule = { kind: 'cron', expression: '*/5 * * * *', timeZone: 'America/New_York' }
    const repeatStart = Date.parse('2027-11-07T05:56:00Z')
    expect(occurrencesBetween(ny, repeatStart, repeatStart + 63 * M)).toBeNull()

    const from = Date.parse('2027-03-13T12:00:00Z')
    const to = Date.parse('2027-03-16T12:00:00Z')
    for (const expression of ['0 9 * * *', '0 */6 * * *', '0 0,6,12,18,23 * * *']) {
      const schedule: Schedule = { kind: 'cron', expression, timeZone: 'America/New_York' }
      const runs = nextRuns(schedule, from, { count: 50, until: to })
      expect(runs.length).toBeGreaterThan(0)
      expect(occurrencesBetween(schedule, from, to)).toEqual({
        first: runs[0],
        last: runs[runs.length - 1],
        count: runs.length,
      })
    }
  })
})
