import type { KeyboardEvent, MouseEvent, SyntheticEvent } from 'react'

const OWN_PRESS =
  '[data-kc-action], a[href], button, input, textarea, select, [role="button"], [role="switch"], [role="checkbox"], [role="menuitem"]'

/** Whether a press on a card is the card's own, not one on a control in it or in a menu it opened. */
function isCards(event: SyntheticEvent<HTMLElement>): boolean {
  const { currentTarget: card, target } = event
  if (!(target instanceof Element) || !card.contains(target)) return false
  const nearest = target.closest(OWN_PRESS)
  return nearest === null || nearest === card || !card.contains(nearest)
}

/** For the element a template is drawn in: a press on it opens it, with the mouse and the keys. */
export function opensOnPress(
  open: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void,
  role = 'button',
) {
  return {
    role,
    tabIndex: 0,
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (isCards(event)) open(event)
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      open(event)
    },
  }
}
