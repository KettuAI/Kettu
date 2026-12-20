import { describe, expect, it } from 'vitest'
import {
  formatActivityBadgeCount,
  resolveActivityPageSignal,
  resolveHiddenPagesBadge,
  resolveNewSessionBadge,
  resolveSettingsBadge,
  type ActivityPageSignalsInput,
} from './sidebar-activity-signals'

const EMPTY_SIGNALS: ActivityPageSignalsInput = {
  overviewWaiting: 0,
  routineSignal: null,
  routineRunningCount: 0,
  marketplaceSignal: null,
  remoteDesktop: { liveCount: 0, pausedCount: 0, agentCount: 0 },
}

describe('sidebar-activity-signals', () => {
  it('formats count pills with 9+ cap above 9', () => {
    expect(formatActivityBadgeCount(0)).toBe('')
    expect(formatActivityBadgeCount(-3)).toBe('')
    expect(formatActivityBadgeCount(1)).toBe('1')
    expect(formatActivityBadgeCount(9)).toBe('9')
    expect(formatActivityBadgeCount(10)).toBe('9+')
    expect(formatActivityBadgeCount(42)).toBe('9+')
  })

  it('maps each page signal to the right corner badge', () => {
    expect(
      resolveActivityPageSignal('overview', { ...EMPTY_SIGNALS, overviewWaiting: 2 })?.badge,
    ).toEqual({ kind: 'count', count: 2, label: '2' })
    expect(
      resolveActivityPageSignal('overview', { ...EMPTY_SIGNALS, overviewWaiting: 12 })?.badge,
    ).toEqual({ kind: 'count', count: 12, label: '9+' })

    // Routines priority: waiting > failed > running > unread
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'waiting', count: 3 },
        routineRunningCount: 2,
      })?.badge,
    ).toEqual({ kind: 'count', count: 3, label: '3' })
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'failed' },
        routineRunningCount: 1,
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'danger' })
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
      })?.badge,
    ).toEqual({ kind: 'running' })
    expect(
      resolveActivityPageSignal('routines', {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'unread' },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'quiet' })

    // Marketplace: attention count vs blue update dot
    expect(
      resolveActivityPageSignal('marketplace', {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'attention', count: 3 },
      })?.badge,
    ).toEqual({ kind: 'count', count: 3, label: '3' })
    expect(
      resolveActivityPageSignal('marketplace', {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'updates', count: 2 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'blue' })

    // Remote Desktop: agent TurnDots > live green dot > paused hollow ring
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 2, pausedCount: 1, agentCount: 1 },
      })?.badge,
    ).toEqual({ kind: 'running' })
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 2, pausedCount: 1, agentCount: 0 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'green' })
    expect(
      resolveActivityPageSignal('remoteDesktop', {
        ...EMPTY_SIGNALS,
        remoteDesktop: { liveCount: 0, pausedCount: 1, agentCount: 0 },
      })?.badge,
    ).toEqual({ kind: 'dot', tone: 'ring' })

    // Usage and Artifacts never draw corner badges
    expect(resolveActivityPageSignal('usage', EMPTY_SIGNALS)).toBeNull()
    expect(resolveActivityPageSignal('artifacts', EMPTY_SIGNALS)).toBeNull()
  })

  it('aggregates hidden page signals for the More button by priority and sums waiting counts', () => {
    expect(resolveHiddenPagesBadge([], EMPTY_SIGNALS)).toBeNull()
    expect(resolveHiddenPagesBadge(['usage', 'artifacts'], EMPTY_SIGNALS)).toBeNull()

    // Sums waiting/attention counts across hidden pages (2 + 3 = 5, and caps at 9+).
    expect(
      resolveHiddenPagesBadge(['overview', 'marketplace', 'routines'], {
        ...EMPTY_SIGNALS,
        overviewWaiting: 2,
        marketplaceSignal: { kind: 'attention', count: 3 },
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
      }),
    ).toEqual({ kind: 'count', count: 5, label: '5' })

    expect(
      resolveHiddenPagesBadge(['overview', 'marketplace'], {
        ...EMPTY_SIGNALS,
        overviewWaiting: 6,
        marketplaceSignal: { kind: 'attention', count: 5 },
      }),
    ).toEqual({ kind: 'count', count: 11, label: '9+' })

    // Without waiting counts, error > running > live > update.
    expect(
      resolveHiddenPagesBadge(['routines', 'marketplace', 'remoteDesktop'], {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'failed' },
        marketplaceSignal: { kind: 'updates', count: 2 },
        remoteDesktop: { liveCount: 1, pausedCount: 0, agentCount: 0 },
      }),
    ).toEqual({ kind: 'dot', tone: 'danger' })

    expect(
      resolveHiddenPagesBadge(['routines', 'marketplace'], {
        ...EMPTY_SIGNALS,
        routineSignal: { kind: 'running' },
        routineRunningCount: 1,
        marketplaceSignal: { kind: 'updates', count: 2 },
      }),
    ).toEqual({ kind: 'running' })

    expect(
      resolveHiddenPagesBadge(['marketplace'], {
        ...EMPTY_SIGNALS,
        marketplaceSignal: { kind: 'updates', count: 1 },
      }),
    ).toEqual({ kind: 'dot', tone: 'blue' })
  })

  it('resolves New session draft dot and Settings update dot', () => {
    expect(resolveNewSessionBadge(false)).toBeNull()
    expect(resolveNewSessionBadge(true)).toEqual({ kind: 'dot', tone: 'quiet' })
    expect(resolveSettingsBadge(false)).toBeNull()
    expect(resolveSettingsBadge(true)).toEqual({ kind: 'dot', tone: 'blue' })
  })
})
