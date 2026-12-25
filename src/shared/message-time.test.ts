import { describe, expect, it } from 'vitest'
import { formatExactMessageTime } from './message-time'

describe('formatExactMessageTime', () => {
  it('formats full local date and time following zh-CN and en locales', () => {
    // 2026-12-23T07:42:00Z -> 15:42 in Asia/Shanghai (UTC+8), 02:42 in America/New_York (UTC-5)
    const ts = Date.UTC(2026, 11, 23, 7, 42, 0)

    expect(formatExactMessageTime(ts, 'zh-CN', 'Asia/Shanghai')).toBe('2026年12月23日 15:42')
    expect(formatExactMessageTime(ts, 'en', 'Asia/Shanghai')).toBe('Dec 23, 2026, 3:42 PM')

    expect(formatExactMessageTime(ts, 'zh-CN', 'America/New_York')).toBe('2026年12月23日 02:42')
    expect(formatExactMessageTime(ts, 'en', 'America/New_York')).toBe('Dec 23, 2026, 2:42 AM')
  })

  it('converts timestamps accurately across date boundaries in different time zones', () => {
    // 2026-12-23T23:30:00Z -> Dec 24 07:30 in Asia/Shanghai, Dec 23 15:30 in America/Los_Angeles
    const ts = Date.UTC(2026, 11, 23, 23, 30, 0)

    expect(formatExactMessageTime(ts, 'zh-CN', 'Asia/Shanghai')).toBe('2026年12月24日 07:30')
    expect(formatExactMessageTime(ts, 'zh-CN', 'America/Los_Angeles')).toBe('2026年12月23日 15:30')
    expect(formatExactMessageTime(ts, 'en', 'Asia/Shanghai')).toBe('Dec 24, 2026, 7:30 AM')
    expect(formatExactMessageTime(ts, 'en', 'America/Los_Angeles')).toBe('Dec 23, 2026, 3:30 PM')
  })

  it('defaults to the local runtime time zone when timeZone is omitted', () => {
    const ts = Date.UTC(2026, 11, 23, 7, 42, 0)
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone

    expect(formatExactMessageTime(ts, 'zh-CN')).toBe(formatExactMessageTime(ts, 'zh-CN', localZone))
    expect(formatExactMessageTime(ts, 'en')).toBe(formatExactMessageTime(ts, 'en', localZone))
  })

  it('returns an empty string for non-finite timestamps', () => {
    expect(formatExactMessageTime(Number.NaN, 'en', 'UTC')).toBe('')
    expect(formatExactMessageTime(Number.POSITIVE_INFINITY, 'zh-CN', 'UTC')).toBe('')
  })
})
