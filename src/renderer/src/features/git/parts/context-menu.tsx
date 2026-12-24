import type { ComponentProps, ReactNode } from 'react'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'

/** Virtual anchor at a viewport pointer coordinate for right-click context menus. */
export interface PointAnchor {
  getBoundingClientRect: () => DOMRect
}

export type GitContextMenuAnchor = PointAnchor | HTMLElement | null

/** Creates a zero-size virtual anchor at a pointer coordinate for `GitContextMenu`. */
export function pointAnchor(x: number, y: number): PointAnchor {
  return {
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
  }
}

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
        className={className}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
