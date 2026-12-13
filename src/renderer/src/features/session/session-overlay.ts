import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'
import { useViewStore } from '@renderer/stores/view'

const SHELL_OVERLAY_SELECTOR =
  '.ui-as-app[data-drawer], .ui-as-app[data-overlay], .ui-as-app[data-overlay-closing], .ui-as-guide[data-open], [data-side-panel][data-maximized], [data-prompt-stash-drawer="open"]'

const ARIA_OVERLAY_SELECTOR =
  '[role="menu"], [role="dialog"]:not(.ui-prc__card), [role="alertdialog"], [role="listbox"]'

function isElementVisible(el: HTMLElement): boolean {
  return typeof el.checkVisibility === 'function'
    ? el.checkVisibility({ visibilityProperty: true })
    : true
}

/**
 * Whether an active overlay, narrow drawer/panel, guide, or inert ancestor is covering the session
 * so session-level keyboard shortcuts (Escape to cancel, number keys for waiting cards) must not
 * fire.
 */
export function isSessionOverlayOpen(container?: HTMLElement | null): boolean {
  if (useViewStore.getState().sidebarDrawer) return true
  if (container?.closest('[inert]') !== null && container?.closest('[inert]') !== undefined) {
    return true
  }
  if (document.querySelector(SHELL_OVERLAY_SELECTOR) !== null) return true
  const candidates = [
    ...document.querySelectorAll<HTMLElement>(ARIA_OVERLAY_SELECTOR),
    ...(queryProtectedOverlayLayers(ARIA_OVERLAY_SELECTOR) as HTMLElement[]),
  ]
  return candidates.some((el) => !el.closest('[inert]') && isElementVisible(el))
}
