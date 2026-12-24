// What the rows of a Git list share outside their components: the hover fill, height and keys.

import type { KeyboardEvent } from 'react'
import { rowGlide, virtualGaps } from '@renderer/lib/row-glide'

const ROW = '.kg-row'
const OWN_FILL = '[data-selected], :has(:focus-visible)'

/** The hover fill of a Git list, for the element that holds its rows. */
export const gitRowsGlide = rowGlide(ROW, OWN_FILL)
/** The same for `VirtualRows`, whose rows are drawn as they scroll in. */
export const gitVirtualRowsGlide = rowGlide(ROW, OWN_FILL, virtualGaps)

/** A Git row's height at the default interface text size, for `VirtualRows`. */
export const GIT_ROW_HEIGHT = 26

/** Up and Down move the focus, and with it the selection, between the rows of a `kg-list`. */
export function moveInGitList(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  if (event.defaultPrevented || event.nativeEvent.isComposing) return
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
  const from = event.target instanceof Element ? event.target.closest(ROW) : null
  if (!from) return
  const rows = Array.from(event.currentTarget.querySelectorAll(ROW))
  const next = rows[rows.indexOf(from) + (event.key === 'ArrowDown' ? 1 : -1)]
  event.preventDefault()
  const main = next?.querySelector<HTMLElement>('.kg-row__main')
  main?.focus({ preventScroll: true })
  next?.scrollIntoView({ block: 'nearest' })
}
