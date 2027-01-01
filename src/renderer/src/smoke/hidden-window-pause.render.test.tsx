// Regression tests for #13470: pausing rAF loops, beat timers, and frame flushes while hidden.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BEAT_MS, clearBeat, holdBeat, nextLoopFrame, setBeatInterval } from '@renderer/lib/beat'
import {
  followPageVisibility,
  isPageHidden,
  setHostWindowHidden,
} from '@renderer/lib/page-visibility'
import {
  flushFrame,
  registerThreadFrameFlush,
  scheduleFrameFlush,
} from '@renderer/stores/frame-batch'

describe('hidden window renderer rAF and DOMTimer pause (#13470)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setHostWindowHidden(false)
  })

  afterEach(() => {
    setHostWindowHidden(false)
    flushFrame('all')
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('mirrors window-hidden onto data-page-hidden and pauses beat intervals and nextLoopFrame even when document.hidden stays false', () => {
    const stopFollow = followPageVisibility()
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame')
    const intervalTicks = vi.fn()
    const loopTicks = vi.fn()

    const beatId = setBeatInterval(intervalTicks, BEAT_MS)
    let cancelLoop: (() => void) | undefined
    const stepLoop = (): void => {
      loopTicks()
      cancelLoop = nextLoopFrame(stepLoop)
    }
    cancelLoop = nextLoopFrame(stepLoop)

    try {
      // Active while visible.
      vi.advanceTimersByTime(BEAT_MS * 3)
      expect(intervalTicks.mock.calls.length).toBeGreaterThan(0)
      expect(loopTicks.mock.calls.length).toBeGreaterThan(0)

      // Host signals window-hidden (macOS hide / hideOnClose where document.hidden can stay false).
      setHostWindowHidden(true)
      expect(isPageHidden()).toBe(true)
      expect(document.documentElement.hasAttribute('data-page-hidden')).toBe(true)

      const intervalCountBefore = intervalTicks.mock.calls.length
      const loopCountBefore = loopTicks.mock.calls.length
      const rafCallsBefore = rafSpy.mock.calls.length

      // Holding the beat (active running task) must also stay silent while hidden.
      const releaseHold = holdBeat()
      try {
        vi.advanceTimersByTime(10_000)
        expect(intervalTicks.mock.calls.length).toBe(intervalCountBefore)
        expect(loopTicks.mock.calls.length).toBe(loopCountBefore)
        expect(rafSpy.mock.calls.length).toBe(rafCallsBefore)
      } finally {
        releaseHold()
      }

      // Showing the window resumes timers and loop frames cleanly without burst-replaying missed beats.
      setHostWindowHidden(false)
      expect(isPageHidden()).toBe(false)
      expect(document.documentElement.hasAttribute('data-page-hidden')).toBe(false)

      vi.advanceTimersByTime(BEAT_MS * 2)
      expect(intervalTicks.mock.calls.length).toBeGreaterThan(intervalCountBefore)
      expect(loopTicks.mock.calls.length).toBeGreaterThan(loopCountBefore)
    } finally {
      cancelLoop?.()
      clearBeat(beatId)
      stopFollow()
    }
  })

  it('defers frame-batch requestAnimationFrame flushes while hidden and flushes once visible again', () => {
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame')
    const flushed: string[] = []
    registerThreadFrameFlush((mode) => flushed.push(mode))

    setHostWindowHidden(true)
    const rafBefore = rafSpy.mock.calls.length

    scheduleFrameFlush()
    scheduleFrameFlush()
    vi.advanceTimersByTime(5_000)

    expect(rafSpy.mock.calls.length).toBe(rafBefore)
    expect(flushed).toEqual([])

    // What is in view, before the rest.
    setHostWindowHidden(false)
    expect(flushed).toEqual(['frame'])
  })
})
