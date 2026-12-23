import type { KeyboardEvent, MouseEvent, SyntheticEvent } from 'react'

// In a part of Kettu's, whatever takes the focus is a control, and `data-own-press` marks a whole
// one that has room around what it is pressed on, such as the strip of a routine's runs.
const OWN_PRESS =
  '[data-kc-action], a[href], button, input, textarea, select, [role="button"], [role="link"], [role="switch"], [role="checkbox"], [role="menuitem"], [data-kc-part] [tabindex], [data-own-press]'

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
