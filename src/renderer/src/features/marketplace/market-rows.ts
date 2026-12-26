// How the Marketplace's rows and cards answer to a pointer and to the keyboard.

import type { KeyboardEvent } from 'react'
import { rowGlide } from '@renderer/lib/row-glide'

/** The hover fill that glides over the rows of a list and over the filters. */
export const glideMarketRows = rowGlide(
  ':is(.mkt-row, .mkt-pubrow, .mkt-cmp, .mkt-built, .mkt-need, .mkt-issue)',
)

/** Props that make a card or a row open its page on a click, Enter or Space. */
export function opens(onOpen: () => void): {
  role: 'button'
  tabIndex: 0
  onClick: () => void
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void
} {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      onOpen()
    },
  }
}
