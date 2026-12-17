import { describe, expect, it } from 'vitest'
import {
  applyOutlineFollow,
  createOutlineHoverFollow,
  type OutlineListView,
} from './outline-hover-follow'

function makeView(initialScroll = 0): OutlineListView {
  return {
    scrollTop: initialScroll,
    style: { translate: '' },
  }
}

function makeScheduler(options?: { reducedMotion?: boolean }) {
  let nextId = 1
  const frames = new Map<number, (now: number) => void>()
  const cancelled: number[] = []
  let reducedMotion = options?.reducedMotion ?? false

  return {
    scheduler: {
      requestFrame: (cb: (now: number) => void) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      cancelFrame: (id: number) => {
        cancelled.push(id)
        frames.delete(id)
      },
      prefersReducedMotion: () => reducedMotion,
    },
    setReducedMotion: (next: boolean) => {
      reducedMotion = next
    },
    pendingCount: () => frames.size,
    cancelled,
    flushOne: (now: number) => {
      const next = frames.entries().next()
      if (next.done) return false
      const [id, cb] = next.value
      frames.delete(id)
      cb(now)
      return true
    },
    flushAll: (startMs = 16, stepMs = 16, maxSteps = 200) => {
      let now = startMs
      let count = 0
      while (frames.size > 0 && count < maxSteps) {
        const entries = [...frames.entries()]
        frames.clear()
        for (const [, cb] of entries) cb(now)
        now += stepMs
        count++
      }
      return count
    },
  }
}

describe('outline-hover-follow', () => {
  it('applies initial scrollTop immediately when a delayed portal/top-layer mounts the list', () => {
    const { scheduler, pendingCount } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    // Matches Issue #6152: 30 rows, 360px viewport, 970px scrollHeight -> bottom dash scrolls to 610px.
    follow.open(-68, { top: 232, scroll: 610 })

    // Simulate Commit 1 useLayoutEffect + passive useEffect while HostPopoverTopLayer/FloatingPortal
    // has not mounted the popup DOM node yet (`view === null`).
    expect(follow.sync()).toBe(false)
    follow.follow(300, () => ({ top: 232, scroll: 610 }))
    expect(pendingCount()).toBe(0)

    // Delayed mount attaches the DOM element with default scrollTop = 0.
    const view = makeView(0)
    follow.attach(view)

    expect(view.scrollTop).toBe(610)
    expect(view.style.translate).toBe('')
    expect(pendingCount()).toBe(0)
    // Already synced for this open cycle.
    expect(follow.sync()).toBe(false)
  })

  it('syncs middle and top dashes accurately across delayed mounts', () => {
    const { scheduler } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    // Direct hover on middle dash (row 15 -> scrollTop 285).
    follow.open(-180, { top: 120, scroll: 285 })
    expect(follow.sync()).toBe(false)
    const middleView = makeView(0)
    follow.attach(middleView)
    expect(middleView.scrollTop).toBe(285)

    // Close and unmount, then hover first dash (row 1 -> scrollTop 0).
    follow.close()
    follow.attach(null)
    follow.open(-16, { top: 284, scroll: 0 })
    const topView = makeView(0)
    follow.attach(topView)
    expect(topView.scrollTop).toBe(0)
  })

  it('tracks pointer updates that arrive before a delayed mount and applies the latest target on mount', () => {
    const { scheduler, pendingCount } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    expect(follow.sync()).toBe(false)

    // Pointer moves up the rail before the top-layer wrapper finishes mounting the list.
    follow.follow(300, () => ({ top: 232, scroll: 400 }))
    expect(pendingCount()).toBe(0)

    const view = makeView(0)
    follow.attach(view)

    expect(view.scrollTop).toBe(400)
    expect(view.style.translate).toBe('')
  })

  it('preserves user manual scrolling inside the list across re-renders, ref re-attaches, and idle settle', () => {
    const { scheduler, pendingCount } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    const view = makeView(0)
    follow.attach(view)
    expect(view.scrollTop).toBe(610)

    // Pointer enters the hover list and user wheels up to scrollTop = 120.
    follow.settle()
    view.scrollTop = 120

    // Re-entering or right-clicking a row while idle must not snap back to 610.
    follow.settle()
    expect(view.scrollTop).toBe(120)

    // Repeated sync calls must be no-ops for the already-synced node.
    expect(follow.sync()).toBe(false)
    expect(view.scrollTop).toBe(120)

    // Base UI merged-ref cleanup + re-attach on the same DOM node must not clobber manual scroll.
    follow.attach(null)
    follow.attach(view)
    expect(view.scrollTop).toBe(120)
    expect(pendingCount()).toBe(0)
  })

  it('smoothly follows along the rail starting from the user manual scrollTop when returning to the rail', () => {
    const { scheduler, pendingCount, flushOne, flushAll } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    const view = makeView(0)
    follow.attach(view)
    expect(view.scrollTop).toBe(610)

    // User enters list and manually scrolls to 120.
    follow.settle()
    view.scrollTop = 120

    // User moves pointer back to rail at row 29 (target scroll 588).
    follow.follow(300, () => ({ top: 232, scroll: 588 }))
    expect(pendingCount()).toBe(1)

    // First animation frame moves monotonically upward from 120 toward 588 (never jumps back to 610).
    flushOne(16)
    expect(view.scrollTop).toBeGreaterThan(120)
    expect(view.scrollTop).toBeLessThan(588)

    // Settling all frames reaches the exact target.
    flushAll(32)
    expect(view.scrollTop).toBe(588)
    expect(pendingCount()).toBe(0)
  })

  it('settles an active follow animation immediately when the pointer enters the list mid-flight', () => {
    const { scheduler, pendingCount, cancelled, flushOne } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    const view = makeView(0)
    follow.attach(view)

    follow.follow(300, () => ({ top: 210, scroll: 540 }))
    expect(pendingCount()).toBe(1)
    flushOne(16)
    expect(view.scrollTop).toBeLessThan(610)
    expect(view.scrollTop).toBeGreaterThan(540)

    // Pointer enters the popup mid-animation: cancels rAF and snaps to target.
    follow.settle()
    expect(pendingCount()).toBe(0)
    expect(cancelled.length).toBeGreaterThan(0)
    expect(view.scrollTop).toBe(540)
    expect(view.style.translate).toBe('0 -22px')
  })

  it('snaps immediately without rAF when reduced motion is enabled', () => {
    const { scheduler, pendingCount } = makeScheduler({ reducedMotion: true })
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    const view = makeView(0)
    follow.attach(view)

    follow.follow(300, () => ({ top: 200, scroll: 420 }))
    expect(pendingCount()).toBe(0)
    expect(view.scrollTop).toBe(420)
    expect(view.style.translate).toBe('0 -32px')
  })

  it('applies new initial scroll when reopened while the previous popup DOM node is still mounted', () => {
    const { scheduler } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    // First open at top dash.
    follow.open(-16, { top: 284, scroll: 0 })
    const view = makeView(0)
    follow.attach(view)
    expect(view.scrollTop).toBe(0)

    // Close starts exit transition; DOM element remains mounted until transition finishes.
    follow.close()
    expect(follow.isOpen()).toBe(false)

    // Reopen on bottom dash before unmount: same DOM node is reused, so useLayoutEffect sync() applies it.
    follow.open(-68, { top: 232, scroll: 610 })
    expect(follow.sync()).toBe(true)
    expect(view.scrollTop).toBe(610)
    expect(view.style.translate).toBe('')
  })

  it('does not apply stale scroll when a delayed mount completes after close or reset', () => {
    const { scheduler, pendingCount } = makeScheduler()
    const follow = createOutlineHoverFollow(scheduler)

    follow.open(-68, { top: 232, scroll: 610 })
    follow.close()
    const lateView = makeView(0)
    follow.attach(lateView)
    expect(lateView.scrollTop).toBe(0)

    // Reset cancels active animation and clears open state.
    follow.open(-68, { top: 232, scroll: 610 })
    const liveView = makeView(0)
    follow.attach(liveView)
    follow.follow(300, () => ({ top: 232, scroll: 100 }))
    expect(pendingCount()).toBe(1)

    follow.reset()
    expect(follow.isOpen()).toBe(false)
    expect(pendingCount()).toBe(0)
    expect(follow.sync()).toBe(false)
  })

  it('clears translate when vertical delta is negligible', () => {
    const view = makeView(0)
    applyOutlineFollow(view, 232, 232.04, 610)
    expect(view.style.translate).toBe('')
    expect(view.scrollTop).toBe(610)

    applyOutlineFollow(view, 232, 240, 500)
    expect(view.style.translate).toBe('0 8px')
    expect(view.scrollTop).toBe(500)
  })
})
