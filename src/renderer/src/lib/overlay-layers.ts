import { isOutOfReach } from '@renderer/lib/covered'
import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'

/**
 * Whether one of these shows over the window. The composer keeps its menus and model picker
 * mounted while closed, inert and hidden, and a permission card is a dialog of the thread's own.
 */
export function hasVisibleOverlay(selector: string): boolean {
  if (typeof document === 'undefined') return false
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(selector),
    ...(queryProtectedOverlayLayers(selector) as HTMLElement[]),
  ]
  return candidates.some(
    (el) =>
      !el.matches('.ui-prc__card') &&
      !isOutOfReach(el) &&
      el.checkVisibility({ visibilityProperty: true }),
  )
}

/**
 * Whether a dialog or menu is open, closing included: Esc is its own, and Base UI leaves the event
 * unprevented. Focus can be on the body by then, after the button it went back to was disabled.
 */
export function layerOpen(): boolean {
  return hasVisibleOverlay('[role=dialog], [role=alertdialog], [role=menu]')
}

/** A dialog other than the Settings modal, which keeps Back, Close and the shortcuts list. */
export function dialogOpen(): boolean {
  return hasVisibleOverlay('[role=dialog]:not([data-settings-dialog]), [role=alertdialog]')
}

/** A dialog or menu other than the Settings modal. */
export function popupOpen(): boolean {
  return dialogOpen() || hasVisibleOverlay('[role=menu]')
}
