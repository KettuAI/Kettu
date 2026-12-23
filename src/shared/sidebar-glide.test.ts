import { describe, expect, it } from 'vitest'
import {
  glideFillBox,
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

describe('where a glide fill goes', () => {
  const layout = (width: number, rest: object = {}) => ({
    offsetWidth: width,
    clientWidth: width,
    clientLeft: 0,
    clientTop: 0,
    scrollLeft: 0,
    scrollTop: 0,
    ...rest,
  })
  const box = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
  })

  it('never passes the edge of a list whose width is a fraction of a pixel (#10221)', () => {
    // At 110% the list is 700.36 or 699.64 pixels wide, and `offsetWidth` says 700 for both.
    for (const width of [700.36, 699.64]) {
      const list = box(20, 10, width, 60)
      const fill = glideFillBox(box(20, 40, width, 30), list, layout(700))
      expect(fill.x).toBe(0)
      expect(fill.y).toBe(30)
      expect(fill.width).toBeLessThanOrEqual(Math.min(width, 700))
      expect(fill.height).toBe(30)
    }
  })

  it('covers a row wider than the list, and measures a scaled menu in its own pixels', () => {
    const wide = glideFillBox(box(-80, 0, 900, 30), box(20, 0, 300, 60), {
      ...layout(300),
      scrollLeft: 100,
    })
    expect(wide).toEqual({ x: 0, y: 0, width: 900, height: 30 })
    const menu = glideFillBox(box(105, 110, 90, 20), box(100, 100, 100, 100), layout(200))
    expect(menu).toEqual({ x: 10, y: 20, width: 180, height: 40 })
  })
})
