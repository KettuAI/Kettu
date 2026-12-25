import type { ComponentProps, ReactNode } from 'react'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { cn } from '@renderer/lib/utils'
import type { GitContextMenuAnchor } from './context-menu-anchor'
import { GIT_MENU_CLASS } from './menu'

/**
 * Shared controlled context / row-action menu for Git lists (commits, files, branches, stashes).
 * Anchors either to a right-click coordinate (`pointAnchor`) or to a row's More button element
 * so both entry points render the exact same menu items and glide highlight.
 */
export function GitContextMenu({
  open,
  anchor,
  fromPoint = true,
  side,
  align = 'start',
  sideOffset,
  alignOffset,
  finalFocus,
  className,
  onOpenChange,
  onClosed,
  children,
}: {
  open: boolean
  anchor: GitContextMenuAnchor
  /** True when opened from right-click coordinates; false when anchored to a More button. */
  fromPoint?: boolean
  side?: ComponentProps<typeof DropdownMenuContent>['side']
  align?: ComponentProps<typeof DropdownMenuContent>['align']
  sideOffset?: number
  alignOffset?: number
  finalFocus?: ComponentProps<typeof DropdownMenuContent>['finalFocus']
  className?: string
  onOpenChange: (open: boolean) => void
  onClosed?: () => void
  children: ReactNode
}) {
  if (!anchor) return null
  return (
    <DropdownMenu
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed?.()
      }}
    >
      <DropdownMenuContent
        anchor={anchor}
        side={side ?? (fromPoint ? 'right' : 'bottom')}
        sideOffset={sideOffset ?? (fromPoint ? 0 : 4)}
        align={align}
        alignOffset={alignOffset ?? (fromPoint ? 4 : 0)}
        finalFocus={finalFocus}
        className={cn(GIT_MENU_CLASS, className)}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
