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

/** The highlight of a row `row` px wide by its rounded offset width, in a list `list` px wide. */
async function highlightOf(list: number, row: number): Promise<HTMLElement> {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(list)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(row)
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(0)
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
})
