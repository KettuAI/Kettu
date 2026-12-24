// Which of the viewer's side cards a fitted canvas or diagram keeps clear of. A fit counts the
// cards open as it is made; until the next one the view fits the same way at every width, whatever
// opens or closes meanwhile.

/** The cards at the content's sides. */
export interface SideCards {
  /** null while the view has no room for the left card beside the content, so none can say. */
  left: boolean | null
  /** Open, at the side or at the bottom of a narrow view. */
  right: boolean
}

export interface SideRoom {
  left: number
  right: number
}

/**
 * The cards a fit counts: those open now for a new fit (`last` is null), else the last fit's. A
 * left card that had no side to stand at then is counted once the view first has room for it.
 */
export function countCards(last: SideCards | null, open: SideCards): SideCards {
  if (!last) return open
  return last.left === null && open.left !== null ? { ...last, left: open.left } : last
}

/** The room the counted cards take, where `sides` is what an open card takes at the view's width. */
export function roomBeside(cards: SideCards, sides: SideRoom): SideRoom {
  return { left: cards.left ? sides.left : 0, right: cards.right ? sides.right : 0 }
}
