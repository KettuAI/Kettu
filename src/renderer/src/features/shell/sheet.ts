// Drag regions are inherited, and where two boxes overlap the later one wins. So the desk and what
// lies on it mark a pseudo-element covering them instead of themselves: their content keeps no
// region, and an overlay in it, even a transparent one, cannot cancel a drag bar it covers.

/** What the columns lie on, which drags the window where nothing covers it. */
export const DESK =
  'relative before:pointer-events-none before:absolute before:inset-0 before:app-region-drag'

/** Something on the desk that does not drag the window, except where a bar on it is a drag region. */
export const ON_DESK =
  'relative before:pointer-events-none before:absolute before:inset-0 before:app-region-no-drag'

/**
 * A sheet laid on the desk: the main area, a page or a side pane. Its card starts under the
 * window's title row and its head lies in the row, on the desk (`.kettu-sheet` in affect.css).
 */
export const SHEET = `${ON_DESK} kettu-sheet`

/** What holds a sheet below another, whose head lies on the card instead of in the title row. */
export const SHEET_BELOW = 'kettu-sheet-below'

/** A sheet's head, which `h-top-bar` gives the row's height. */
export const SHEET_HEAD = 'kettu-sheet-head'

/**
 * The ref of a sheet's head. It marks the element after it, whichever that is, for the rule that
 * cuts it to the card's rounded top (globals.css). Were the rule's subject any element after a
 * head, Chromium would expect it in every parent of the page, and restyle the neighbors of each
 * element that comes or goes anywhere.
 */
export function sheetHeadRef(head: HTMLElement | null): (() => void) | undefined {
  const parent = head?.parentNode
  if (!head || !parent) return
  const mark = (): void => {
    head.nextElementSibling?.toggleAttribute('data-under-head', true)
  }
  mark()
  const siblings = new MutationObserver(mark)
  siblings.observe(parent, { childList: true })
  return () => siblings.disconnect()
}

/** What fills a sheet's card under its head, cut to the card's rounded top. */
export const SHEET_BODY = 'kettu-sheet-body'

/** The corners of a layer over a sheet's whole inside, flush with its rounded 1 px border. */
export const SHEET_INSIDE = 'rounded-[calc(var(--radius-card)-1px)] phone:rounded-none'

/** The radius of those corners, for a style. */
export const SHEET_INSIDE_RADIUS = 'var(--sheet-inside-radius)'

/** The pane in focus in a split view, whose outline is a step deeper. */
export const SHEET_FOCUSED = 'kettu-sheet-focused'

/**
 * The style of a resizable panel, or a group of them, that holds a sheet, whose ring and shadow
 * it would clip.
 */
export const SHEET_PANEL = { overflow: 'visible' } as const
