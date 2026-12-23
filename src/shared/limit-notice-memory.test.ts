import { describe, expect, it } from 'vitest'
import type { PlanLimit } from './agent-host'
import {
  currentLimitNotices,
  showsLimitNotice,
  withLimitNotice,
  withMutedLimit,
  withoutResetLimits,
  type LimitNoticeRef,
} from './limit-notice-memory'

const NOW = Date.UTC(2026, 11, 9, 10, 0, 0)
const HOUR = 60 * 60_000

const ref = (over: Partial<LimitNoticeRef> = {}): LimitNoticeRef => ({
  account: 'devin\n#one',
  window: '1_day',
  kind: 'stopped',
  resetsAt: NOW + 2 * HOUR,
  by: 'session-a',
  ...over,
})

const windowAt = (usedPercent: number): PlanLimit => ({
  window: '1_day',
  label: 'Daily',
  usedPercent,
  resetsAt: NOW + 26 * HOUR,
  state: usedPercent >= 100 ? 'reached' : 'ok',
  observedAt: NOW,
})

describe('the memory of shown limit notices', () => {
  it('shows one limit once per period, by account and window', () => {
    const shown = withLimitNotice({}, ref(), NOW)
    expect(showsLimitNotice(shown, ref(), NOW)).toBe(true)
    expect(showsLimitNotice(shown, ref({ by: 'session-b' }), NOW)).toBe(false)
    expect(showsLimitNotice(shown, ref({ by: 'session-b', resetsAt: null }), NOW)).toBe(false)
    expect(showsLimitNotice(shown, ref({ by: 'session-b', account: 'devin\n#two' }), NOW)).toBe(
      true,
    )
    expect(showsLimitNotice(shown, ref({ by: 'session-b', window: 'seven_day' }), NOW)).toBe(true)
    expect(withLimitNotice(shown, ref({ by: 'session-b' }), NOW)).toBe(shown)
  })

  it('keeps a muted limit quiet until it resets, also after a restart', () => {
    const stored: unknown = JSON.parse(JSON.stringify(withMutedLimit({}, ref(), NOW)))
    const shown = currentLimitNotices(stored, NOW + HOUR)
    expect(showsLimitNotice(shown, ref(), NOW + HOUR)).toBe(false)
    expect(showsLimitNotice(shown, ref({ kind: 'other_models' }), NOW + HOUR)).toBe(false)

    const next = ref({ resetsAt: NOW + 26 * HOUR })
    expect(showsLimitNotice(shown, next, NOW + 3 * HOUR)).toBe(true)
    expect(currentLimitNotices(stored, NOW + 3 * HOUR)).toEqual({})
  })

  it('forgets a window that has room again before its reset time', () => {
    const shown = withMutedLimit({}, ref({ resetsAt: null }), NOW)
    expect(withoutResetLimits(shown, ref().account, [windowAt(100)])).toBe(shown)
    expect(withoutResetLimits(shown, 'devin\n#two', [windowAt(3)])).toBe(shown)
    expect(withoutResetLimits(shown, ref().account, [windowAt(3)])).toEqual({})
  })

  it('drops malformed records', () => {
    expect(currentLimitNotices([1], NOW)).toEqual({})
    expect(currentLimitNotices({ a: 1, b: { resetsAt: 'x', at: NOW, by: 's' } }, NOW)).toEqual({})
  })
})
