// @vitest-environment happy-dom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlideHighlight } from '@renderer/components/glide-highlight'

// happy-dom has no offsetParent.
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement
    },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent')
})

/** The highlight of a row `row` px wide at `left` px offset, in a list `list` px wide. */
async function highlightOf(list: number, row: number, left = 0): Promise<HTMLElement> {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(list)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(row)
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(left)
  const { container } = render(
    <div>
      <GlideHighlight />
      <div data-highlighted="">Row</div>
    </div>,
  )
  await act(async () => {})
  return container.querySelector<HTMLElement>('[aria-hidden]')!
}

describe('GlideHighlight', () => {
  // At 125% a list of 441.5 px has rows of 442 by their offset width: the half pixel over the edge
  // gave the list a horizontal scrollbar, which came and went on every frame.
  it('ends at the edge of its list, whatever its row was rounded to', async () => {
    const highlight = await highlightOf(442, 442)
    expect(highlight.style.width).toBe('442px')
    expect(highlight.style.maxWidth).toBe('calc(100% - 0px)')
  })

  it('stays as wide as a row the list scrolls sideways to', async () => {
    const highlight = await highlightOf(300, 442)
    expect(highlight.style.width).toBe('442px')
    expect(highlight.style.maxWidth).toBe('')
  })

  // Reply-card rows (.rc-row) bleed symmetrically past their GlideList by negative margin-inline
  // (-10px). Cap maxWidth to 100% + 2 * bleed so fractional DPI rounding cannot overflow an
  // enlarged dialog's scroll container and oscillate ResizeObserver (#12662).
  it('caps negative-margin bleed rows to the symmetric bleed width even when rounded up', async () => {
    const exact = await highlightOf(442, 462, -10)
    expect(exact.style.width).toBe('462px')
    expect(exact.style.maxWidth).toBe('calc(100% + 20px)')
    cleanup()

    const roundedUp = await highlightOf(442, 463, -10)
    expect(roundedUp.style.width).toBe('463px')
    expect(roundedUp.style.maxWidth).toBe('calc(100% + 20px)')
    cleanup()

    const leftBleedOnly = await highlightOf(442, 452, -10)
    expect(leftBleedOnly.style.maxWidth).toBe('calc(100% + 10px)')
    cleanup()

    const trulyOverflowing = await highlightOf(442, 600, -10)
    expect(trulyOverflowing.style.maxWidth).toBe('')
  })

  it('does not re-render or oscillate when ResizeObserver reports unchanged bleed dimensions', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(620)
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(-10)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(42)

    const callbacks: ResizeObserverCallback[] = []
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const previousResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    })

    try {
      let renders = 0
      function TrackedHighlight() {
        renders += 1
        return <GlideHighlight className="-z-1 bg-hover" />
      }

      const { container } = render(
        <div className="relative isolate">
          <TrackedHighlight />
          <div className="rc-row" data-highlighted="">
            Row 1
          </div>
          <div className="rc-row">Row 2</div>
        </div>,
      )
      await act(async () => {})
      const settledRenders = renders
      const highlight = container.querySelector<HTMLElement>('[aria-hidden]')!
      expect(highlight.style.maxWidth).toBe('calc(100% + 20px)')

      await act(async () => {
        for (const cb of callbacks) cb([], {} as ResizeObserver)
        for (const cb of callbacks) cb([], {} as ResizeObserver)
      })
      expect(renders).toBe(settledRenders)
    } finally {
      if (previousResizeObserver) {
        Object.defineProperty(globalThis, 'ResizeObserver', previousResizeObserver)
      } else {
        Reflect.deleteProperty(globalThis, 'ResizeObserver')
      }
    }
  })
})
