import { describe, expect, it } from 'vitest'
import {
  resetGlideFillBox,
  resetSidebarScrollForHostFilter,
  resolveGlideFillFallbackAction,
  shouldResetSidebarScrollOnHostFilterChange,
  type GlideFillStyleTarget,
} from './sidebar-glide'

describe('sidebar glide fill & host filter scroll reset (#5875)', () => {
  it('clears transform, dimensions, and glide transition when hiding the glide fill', () => {
    const fill: GlideFillStyleTarget = {
      dataset: { glide: 'true' },
      style: {
        opacity: '1',
        transform: 'translate(8px, 2480px)',
        width: '236px',
        height: '32px',
        borderRadius: '8px',
      },
    }

    resetGlideFillBox(fill)

    expect(fill.dataset.glide).toBe('false')
    expect(fill.style.opacity).toBe('0')
    expect(fill.style.transform).toBe('')
    expect(fill.style.width).toBe('0px')
    expect(fill.style.height).toBe('0px')
    expect(fill.style.borderRadius).toBe('')
  })

  it('hides when the previous row disconnects and repositions when it remains connected', () => {
    expect(resolveGlideFillFallbackAction(false)).toBe('hide')
    expect(resolveGlideFillFallbackAction(true)).toBe('reposition')
  })

  it('resets sidebar scrollTop to 0 only when hostFilter actually changes', () => {
    const scroller = { scrollTop: 1420 }

    expect(shouldResetSidebarScrollOnHostFilterChange(null, null)).toBe(false)
    expect(resetSidebarScrollForHostFilter(null, null, scroller)).toBe(false)
    expect(scroller.scrollTop).toBe(1420)

    expect(shouldResetSidebarScrollOnHostFilterChange(null, 'host-remote-1')).toBe(true)
    expect(resetSidebarScrollForHostFilter(null, 'host-remote-1', scroller)).toBe(true)
    expect(scroller.scrollTop).toBe(0)

    scroller.scrollTop = 360
    expect(resetSidebarScrollForHostFilter('host-remote-1', 'host-remote-1', scroller)).toBe(false)
    expect(scroller.scrollTop).toBe(360)

    expect(resetSidebarScrollForHostFilter('host-remote-1', '__this__', scroller)).toBe(true)
    expect(scroller.scrollTop).toBe(0)

    expect(resetSidebarScrollForHostFilter('__this__', null, null)).toBe(false)
  })
})
