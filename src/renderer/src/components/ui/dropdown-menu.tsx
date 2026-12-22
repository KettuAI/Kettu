'use client'

import * as React from 'react'
import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { cn } from 'cn'
import { ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { MenuScrollThumb, useMenuLook } from '@renderer/components/ui/menu-look'

function DropdownMenu({ open, defaultOpen, onOpenChange, ...props }: MenuPrimitive.Root.Props) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { dismissible: true })
  return (
    <MenuPrimitive.Root
      data-slot="dropdown-menu"
      open={ctrl.open}
      onOpenChange={change}
      {...props}
    />
  )
}

function DropdownMenuPortal({ container, children, ...props }: MenuPrimitive.Portal.Props) {
  const protectedContainer = useProtectedContainer()
  return (
    <MenuPrimitive.Portal
      data-slot="dropdown-menu-portal"
      container={container ?? protectedContainer ?? undefined}
      {...props}
    >
      {container === undefined ? <HostPopoverTopLayer>{children}</HostPopoverTopLayer> : children}
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({
  children,
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  anchor,
  restOnChecked,
  className,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'anchor' | 'side' | 'sideOffset'
  > & {
    /** The highlight rests on the checked radio item while no item is highlighted. */
    restOnChecked?: boolean
  }) {
  const protectedContainer = useProtectedContainer()
  const look = useMenuLook()
  return (
    <MenuPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        {/* The portal comes after the page, so its no-drag wins over a top bar's drag region under
            it and a row lying over the bar still takes its clicks. */}
        <MenuPrimitive.Positioner
          className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          anchor={anchor}
          align={align}
          alignOffset={alignOffset}
          side={side}
          sideOffset={sideOffset}
          collisionPadding={menuCollisionPadding}
        >
          <MenuPrimitive.Popup
            data-slot="dropdown-menu-content"
            data-kettu-slot="popover"
            data-menu-look={look === 'kettu' ? 'kettu' : undefined}
            data-overlay-layer=""
            className={cn(
              'relative z-50 max-h-(--available-height) min-w-40 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover p-1.25 text-popover-foreground shadow-menu transition-[opacity,transform] duration-(--duration-fast) ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95',
              className,
            )}
            {...props}
          >
            <GlideHighlight rest={restOnChecked ? '[data-checked]' : undefined} />
            {children}
            {look === 'kettu' && <MenuScrollThumb />}
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </HostPopoverTopLayer>
    </MenuPrimitive.Portal>
  )
}

// Holds the items when other content shares the popup, so a pointer open focuses the list.
function DropdownMenuList({ ...props }: MenuPrimitive.List.Props) {
  return <MenuPrimitive.List data-slot="dropdown-menu-list" {...props} />
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        'flex h-6.5 items-center px-2 text-small font-medium text-muted-foreground data-inset:pl-8.25',
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/dropdown-menu-item relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:text-destructive data-[variant=destructive]:[&>svg:not([class*='text-'])]:text-destructive",
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-kettu-slot="menu-item"
      data-inset={inset}
      className={cn(
        "relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 data-popup-open:bg-selected data-popup-open:text-accent-foreground data-open:bg-selected data-open:text-accent-foreground",
        className,
      )}
      {...props}
    >
      {children}
      <HugeiconsIcon
        icon={ArrowRight01Icon}
        strokeWidth={1.9}
        aria-hidden
        className="ml-auto size-3.5"
      />
    </MenuPrimitive.SubmenuTrigger>
  )
}

// The first item lines up with the parent item, and the submenu clears the menu's edge by 2 px.
function DropdownMenuSubContent({
  align = 'start',
  alignOffset = -5,
  side = 'right',
  sideOffset = 9,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn(
        'w-auto min-w-36 rounded-xl bg-popover p-1.25 text-popover-foreground shadow-menu transition-[opacity,transform] duration-(--duration-fast) ease-standard data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      className={cn(
        "relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 pr-8",
        className,
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute top-0 right-2 flex h-row items-center justify-center [&_svg]:size-3"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} aria-hidden />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  check = true,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
  /** False in a menu whose highlight rests on the checked item (`restOnChecked`). */
  check?: boolean
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      className={cn(
        "relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75",
        check && 'pr-8',
        className,
      )}
      {...props}
    >
      {check && (
        <span
          className="pointer-events-none absolute top-0 right-2 flex h-row items-center justify-center [&_svg]:size-3"
          data-slot="dropdown-menu-radio-item-indicator"
        >
          <MenuPrimitive.RadioItemIndicator>
            <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} aria-hidden />
          </MenuPrimitive.RadioItemIndicator>
        </span>
      )}
      {children}
    </MenuPrimitive.RadioItem>
  )
}

function DropdownMenuSeparator({ className, ...props }: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn('mx-0.75 my-1.25 hairline-x bg-border-soft', className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn('ml-auto pl-4 text-small text-tertiary tabular', className)}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuList,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
