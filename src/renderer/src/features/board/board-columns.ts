import { useLayoutEffect, type RefObject } from 'react'

/**
 * Lays the cards of a board out in two columns, each under the one before it in its column. A grid
 * has no such layout of its own, so each card spans as many of its 1 px rows as it is high.
 */
export function useTwoColumns(stack: RefObject<HTMLElement | null>, on: boolean, cards: string) {
  useLayoutEffect(() => {
    const list = stack.current?.querySelector<HTMLElement>(':scope > .kb-float-sections')
    if (!on || !list) return
    const gap = Number.parseFloat(getComputedStyle(list).columnGap) || 0
    const slots = [...list.querySelectorAll<HTMLElement>(':scope > .kb-rail-slot')]
    const span = (card: Element, height: number): void => {
      if (card.parentElement)
        card.parentElement.style.gridRowEnd = `span ${Math.ceil(height + gap)}`
    }
    const observer = new ResizeObserver((entries) => {
      for (const { target } of entries) span(target, target.getBoundingClientRect().height)
    })
    for (const { firstElementChild: card } of slots) {
      if (!card) continue
      span(card, card.getBoundingClientRect().height)
      observer.observe(card)
    }
    return () => {
      observer.disconnect()
      for (const slot of slots) slot.style.gridRowEnd = ''
    }
  }, [stack, on, cards])
}
