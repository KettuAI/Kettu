import type { ReactNode, RefObject } from 'react'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'

/**
 * A menu of a row the theme draws, at the template's button for it, or at the row where the
 * template has none. It stands beside the row, so a press in it is none on the row.
 */
export function ThemedRowMenu({
  open,
  onOpenChange,
  onClosed,
  at,
  row,
  finalFocus,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onClosed: () => void
  at: RefObject<HTMLElement | null>
  row: RefObject<HTMLElement | null>
  finalFocus?: React.ComponentProps<typeof DropdownMenuContent>['finalFocus']
  /** Its items, or nothing while it was never opened. */
  children: ReactNode
}) {
  return (
    <DropdownMenu
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed()
      }}
    >
      {children && (
        <DropdownMenuContent
          align="start"
          anchor={() => at.current ?? row.current}
          finalFocus={finalFocus}
        >
          {children}
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
