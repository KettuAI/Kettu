import { describe, expect, it } from 'vitest'
import { formatCompactAgo, shouldShowSessionRowTime } from './sidebar-activity-time'

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY

describe('formatCompactAgo', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)

  it('uses the localized now label below one minute, including future clock skew', () => {
    expect(formatCompactAgo(now, now, 'now')).toBe('now')
    expect(formatCompactAgo(now + 30 * SECOND, now, 'now')).toBe('now')
    expect(formatCompactAgo(now - 59_999, now, 'now')).toBe('now')
    expect(formatCompactAgo(now - 10 * SECOND, now, '刚刚')).toBe('刚刚')
  })

  it('formats minutes, hours, days, weeks, and years without localizing unit suffixes', () => {
    expect(formatCompactAgo(now - MINUTE, now, '刚刚')).toBe('1m')
    expect(formatCompactAgo(now - 5 * MINUTE, now, '刚刚')).toBe('5m')
    expect(formatCompactAgo(now - (HOUR - 1), now, 'now')).toBe('59m')

    expect(formatCompactAgo(now - HOUR, now, 'now')).toBe('1h')
    expect(formatCompactAgo(now - 2 * HOUR, now, '刚刚')).toBe('2h')
    expect(formatCompactAgo(now - (DAY - 1), now, 'now')).toBe('23h')

    expect(formatCompactAgo(now - DAY, now, 'now')).toBe('1d')
    expect(formatCompactAgo(now - 3 * DAY, now, '刚刚')).toBe('3d')
    expect(formatCompactAgo(now - (WEEK - 1), now, 'now')).toBe('6d')

    expect(formatCompactAgo(now - WEEK, now, 'now')).toBe('1w')
    expect(formatCompactAgo(now - 2 * WEEK, now, '刚刚')).toBe('2w')
    expect(formatCompactAgo(now - (52 * WEEK - 1), now, 'now')).toBe('51w')

    expect(formatCompactAgo(now - 52 * WEEK, now, 'now')).toBe('1y')
    expect(formatCompactAgo(now - 365 * DAY, now, '刚刚')).toBe('1y')
    expect(formatCompactAgo(now - 730 * DAY, now, 'now')).toBe('2y')
  })
})

describe('shouldShowSessionRowTime', () => {
  it('shows only when enabled, online, idle (no status mark), and updatedAt is valid', () => {
    expect(
      shouldShowSessionRowTime({
        enabled: true,
        away: false,
        hasIndicator: false,
        updatedAt: 1_700_000_000_000,
      }),
    ).toBe(true)

    expect(
      shouldShowSessionRowTime({
        enabled: false,
        away: false,
        hasIndicator: false,
        updatedAt: 1_700_000_000_000,
      }),
    ).toBe(false)

    expect(
      shouldShowSessionRowTime({
        enabled: true,
        away: true,
        hasIndicator: false,
        updatedAt: 1_700_000_000_000,
      }),
    ).toBe(false)

    expect(
      shouldShowSessionRowTime({
        enabled: true,
        away: false,
        hasIndicator: true,
        updatedAt: 1_700_000_000_000,
      }),
    ).toBe(false)

    for (const updatedAt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      expect(
        shouldShowSessionRowTime({
          enabled: true,
          away: false,
          hasIndicator: false,
          updatedAt,
        }),
      ).toBe(false)
    }
  })
})
