import { useEffect } from 'react'

export type FootPopoverId = 'account' | 'plan' | 'computers'

interface RegisteredFootPopover {
  pinned: boolean
  close: () => void
}

// Foot popovers (account menu, plan limits, computers) share the same corner and never stack.
const openPopovers = new Map<FootPopoverId, RegisteredFootPopover>()

/** Registers an open foot popover so sibling popovers can avoid stacking or dismiss it on click. */
export function useFootPopover(
  id: FootPopoverId,
  open: boolean,
  close: () => void,
  pinned = true,
): void {
  useEffect(() => {
    if (!open) return
    const entry: RegisteredFootPopover = { pinned, close }
    openPopovers.set(id, entry)
    return () => {
      if (openPopovers.get(id) === entry) openPopovers.delete(id)
    }
  }, [id, open, close, pinned])
}

/** Closes every open foot popover except `except`, if given. */
export function closeFootPopovers(except?: FootPopoverId): void {
  for (const [id, entry] of [...openPopovers]) {
    if (id !== except) entry.close()
  }
}

/** Closes any hover-opened (unpinned) foot popover except `except`. */
export function closeHoverFootPopovers(except?: FootPopoverId): void {
  for (const [id, entry] of [...openPopovers]) {
    if (id !== except && !entry.pinned) entry.close()
  }
}

/** Whether any foot popover other than `except` is currently open (optionally only pinned ones). */
export function hasOtherFootPopoverOpen(except?: FootPopoverId, pinnedOnly = false): boolean {
  for (const [id, entry] of openPopovers) {
    if (id === except) continue
    if (!pinnedOnly || entry.pinned) return true
  }
  return false
}

/** Lets sibling foot popovers close the account menu while it is open. */
export function useMenuClose(close: () => void): void {
  useFootPopover('account', true, close, true)
}

/** Closes the account menu if it is open. */
export function closeAccountMenu(): void {
  openPopovers.get('account')?.close()
}
