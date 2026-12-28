import { describe, expect, it } from 'vitest'
import {
  HOVER_SESSION_PREFETCH_DELAY_MS,
  MAX_CONCURRENT_PREFETCHES,
  planPrefetchEvictions,
  shouldPrefetchOnPointerDown,
  shouldStartSessionPrefetch,
} from './thread-prefetch'

describe('thread-prefetch policy', () => {
  it('keeps hover prefetch debounce within the 70-100ms window', () => {
    expect(HOVER_SESSION_PREFETCH_DELAY_MS).toBeGreaterThanOrEqual(70)
    expect(HOVER_SESSION_PREFETCH_DELAY_MS).toBeLessThanOrEqual(100)
  })

  it('allows primary mouse/pen pointerdown and rejects touch, secondary buttons, and modifiers', () => {
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 0 })).toBe(true)
    expect(shouldPrefetchOnPointerDown({ pointerType: 'pen', button: 0 })).toBe(true)
    expect(shouldPrefetchOnPointerDown({ pointerType: 'touch', button: 0 })).toBe(false)
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 2 })).toBe(false)
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 0, metaKey: true })).toBe(
      false,
    )
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 0, ctrlKey: true })).toBe(
      false,
    )
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 0, shiftKey: true })).toBe(
      false,
    )
    expect(shouldPrefetchOnPointerDown({ pointerType: 'mouse', button: 0, altKey: true })).toBe(
      false,
    )
  })

  it('skips ready, loading, in-flight, tracked, offline, and over-concurrency sessions', () => {
    const base = {
      sessionId: 'sess-1',
      hostOnline: true,
      isTracked: false,
      replicaStatus: null as 'loading' | 'ready' | 'error' | null,
      hasInFlightSnapshot: false,
      inFlightPrefetches: 0,
    }
    expect(shouldStartSessionPrefetch(base)).toBe('start')
    expect(shouldStartSessionPrefetch({ ...base, sessionId: '' })).toBe('skip')
    expect(shouldStartSessionPrefetch({ ...base, replicaStatus: 'ready' })).toBe('touch')
    expect(shouldStartSessionPrefetch({ ...base, replicaStatus: 'ready', isTracked: true })).toBe(
      'skip',
    )
    expect(shouldStartSessionPrefetch({ ...base, replicaStatus: 'loading' })).toBe('skip')
    expect(shouldStartSessionPrefetch({ ...base, hasInFlightSnapshot: true })).toBe('skip')
    expect(shouldStartSessionPrefetch({ ...base, isTracked: true })).toBe('skip')
    expect(shouldStartSessionPrefetch({ ...base, hostOnline: false })).toBe('skip')
    expect(
      shouldStartSessionPrefetch({ ...base, inFlightPrefetches: MAX_CONCURRENT_PREFETCHES }),
    ).toBe('skip')
    expect(
      shouldStartSessionPrefetch({ ...base, inFlightPrefetches: MAX_CONCURRENT_PREFETCHES - 1 }),
    ).toBe('start')
  })

  it('evicts oldest prefetched entries beyond limit without touching protected sessions', () => {
    const dropped = planPrefetchEvictions(
      ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'],
      4,
      (id) => id === 'p1' || id === 'p3',
    )
    expect([...dropped]).toEqual(['p2', 'p4'])
    expect(planPrefetchEvictions(['p1', 'p2'], 4, () => false).size).toBe(0)
  })
})
