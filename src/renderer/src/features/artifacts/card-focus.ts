// The arrow keys of a grid that is one Tab stop.

import type { KeyboardEvent } from 'react'

/**
 * `←` `→` move through what `selector` matches in reading order, `↑` `↓` to the nearest one in the
 * row above or below, `Home` and `End` to the first and last.
 */
export function moveFocusAmong(event: KeyboardEvent<HTMLElement>, selector: string): void {
  const from = event.target as HTMLElement
  if (!from.matches(selector) || event.altKey || event.metaKey || event.ctrlKey) return
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(selector))
  const at = items.indexOf(from)
  let to: HTMLElement | undefined
  switch (event.key) {
    case 'ArrowLeft':
      to = items[at - 1]
      break
    case 'ArrowRight':
      to = items[at + 1]
      break
    case 'Home':
      to = items[0]
      break
    case 'End':
      to = items.at(-1)
      break
    case 'ArrowUp':
    case 'ArrowDown':
      to = nearestInNextRow(items, from, event.key === 'ArrowUp' ? -1 : 1)
      break
    default:
      return
  }
  event.preventDefault()
  to?.focus()
}

function nearestInNextRow(
  items: HTMLElement[],
  from: HTMLElement,
  direction: -1 | 1,
): HTMLElement | undefined {
  const origin = from.getBoundingClientRect()
  const centre = origin.left + origin.width / 2
  let row: number | null = null
  let best: { item: HTMLElement; distance: number } | undefined
  for (const item of items) {
    const box = item.getBoundingClientRect()
    const ahead = direction < 0 ? box.top < origin.top - 1 : box.top > origin.top + 1
    if (!ahead) continue
    // The nearest row first, then the one closest to the same column.
    const closer = row === null || (direction < 0 ? box.top > row + 1 : box.top < row - 1)
    if (closer) {
      row = box.top
      best = undefined
    } else if (Math.abs(box.top - row!) > 1) {
      continue
    }
    const distance = Math.abs(box.left + box.width / 2 - centre)
    if (!best || distance < best.distance) best = { item, distance }
  }
  return best?.item
}
