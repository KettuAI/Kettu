import { describe, expect, it, vi } from 'vitest'
import { createHistoryNavDispatcher, HISTORY_NAV_DEDUPE_MS } from './history-nav'

describe('history-nav cross-source deduplication (#5164)', () => {
  it('suppresses a duplicate command right after mouseup for the same direction', () => {
    let time = 1_000
    const back = vi.fn()
    const forward = vi.fn()
    const nav = createHistoryNavDispatcher({ back, forward, now: () => time })

    expect(nav.trigger('back', 'mouse')).toBe(true)
    time += 20
    expect(nav.trigger('back', 'command')).toBe(false)
    expect(back).toHaveBeenCalledTimes(1)
    expect(forward).not.toHaveBeenCalled()
  })

  it('suppresses a duplicate mouseup right after swipe/app-command for the same direction', () => {
    let time = 2_000
    const back = vi.fn()
    const forward = vi.fn()
    const nav = createHistoryNavDispatcher({ back, forward, now: () => time })

    expect(nav.trigger('forward', 'command')).toBe(true)
    time += 15
    expect(nav.trigger('forward', 'mouse')).toBe(false)
    expect(forward).toHaveBeenCalledTimes(1)
    expect(back).not.toHaveBeenCalled()
  })

  it('does not suppress rapid repeated clicks from the same source', () => {
    let time = 3_000
    const back = vi.fn()
    const forward = vi.fn()
    const nav = createHistoryNavDispatcher({ back, forward, now: () => time })

    expect(nav.trigger('back', 'mouse')).toBe(true)
    time += 30
    expect(nav.trigger('back', 'mouse')).toBe(true)
    expect(back).toHaveBeenCalledTimes(2)

    expect(nav.trigger('forward', 'command')).toBe(true)
    time += 30
    expect(nav.trigger('forward', 'command')).toBe(true)
    expect(forward).toHaveBeenCalledTimes(2)
  })

  it('does not suppress opposite-direction navigation or events after the dedupe window', () => {
    let time = 4_000
    const back = vi.fn()
    const forward = vi.fn()
    const nav = createHistoryNavDispatcher({ back, forward, now: () => time })

    expect(nav.trigger('back', 'mouse')).toBe(true)
    time += 10
    expect(nav.trigger('forward', 'command')).toBe(true)
    time += HISTORY_NAV_DEDUPE_MS + 1
    expect(nav.trigger('forward', 'mouse')).toBe(true)

    expect(back).toHaveBeenCalledTimes(1)
    expect(forward).toHaveBeenCalledTimes(2)
  })
})
