import * as React from 'react'
import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { cn } from 'cn'
import { ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { MenuScrollThumb, useMenuLook } from '@renderer/components/ui/menu-look'

function ContextMenu({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: ContextMenuPrimitive.Root.Props) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { dismissible: true })
  return (
    <ContextMenuPrimitive.Root
      data-slot="context-menu"
      open={ctrl.open}
      onOpenChange={change}
      {...props}
    />
  )
}

function ContextMenuPortal({ container, children, ...props }: ContextMenuPrimitive.Portal.Props) {
  const protectedContainer = useProtectedContainer()
  return (
    <ContextMenuPrimitive.Portal
      data-slot="context-menu-portal"
      container={container ?? protectedContainer ?? undefined}
      {...props}
    >
      {container === undefined ? <HostPopoverTopLayer>{children}</HostPopoverTopLayer> : children}
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuTrigger({ className, ...props }: ContextMenuPrimitive.Trigger.Props) {
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      className={cn('select-none', className)}
      {...props}
    />
  )
}

function ContextMenuContent({
  children,
  className,
  align = 'start',
  alignOffset = 4,
  side = 'right',
  sideOffset = 0,
  ...props
}: ContextMenuPrimitive.Popup.Props &
  Pick<ContextMenuPrimitive.Positioner.Props, 'align' | 'alignOffset' | 'side' | 'sideOffset'>) {
  const protectedContainer = useProtectedContainer()
  const look = useMenuLook()
  return (
    <ContextMenuPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        <ContextMenuPrimitive.Positioner
          className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          align={align}
          alignOffset={alignOffset}
          side={side}
          sideOffset={sideOffset}
        >
          <ContextMenuPrimitive.Popup
            data-slot="context-menu-content"
            data-kettu-slot="popover"
            data-menu-look={look === 'kettu' ? 'kettu' : undefined}
            data-overlay-layer=""
            className={cn(
              'relative z-50 max-h-(--available-height) min-w-40 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover p-1.25 text-popover-foreground shadow-menu transition-[opacity,transform] duration-(--duration-fast) ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
              className,
            )}
            {...props}
          >
            <GlideHighlight />
            {children}
            {look === 'kettu' && <MenuScrollThumb />}
          </ContextMenuPrimitive.Popup>
        </ContextMenuPrimitive.Positioner>
      </HostPopoverTopLayer>
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuGroup({ ...props }: ContextMenuPrimitive.Group.Props) {
  return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />
}

function ContextMenuLabel({
  className,
  inset,
  ...props
}: ContextMenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.GroupLabel
      data-slot="context-menu-label"
      data-inset={inset}
      className={cn(
        'flex h-6.5 items-center px-2 text-small font-medium text-muted-foreground data-inset:pl-8.25',
        className,
      )}
      {...props}
    />
  )
}

function ContextMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: ContextMenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/context-menu-item relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:text-destructive data-[variant=destructive]:[&>svg:not([class*='text-'])]:text-destructive",
        className,
      )}
      {...props}
    />
  )
}

function ContextMenuSub({ ...props }: ContextMenuPrimitive.SubmenuRoot.Props) {
  return <ContextMenuPrimitive.SubmenuRoot data-slot="context-menu-sub" {...props} />
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: ContextMenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.SubmenuTrigger
      data-slot="context-menu-sub-trigger"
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
    </ContextMenuPrimitive.SubmenuTrigger>
  )
}

// The first item lines up with the parent item, and the submenu clears the menu's edge by 2 px.
function ContextMenuSubContent({
  alignOffset = -5,
  sideOffset = 9,
  ...props
}: React.ComponentProps<typeof ContextMenuContent>) {
  return (
    <ContextMenuContent
      data-slot="context-menu-sub-content"
      side="right"
      alignOffset={alignOffset}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function ContextMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: ContextMenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.CheckboxItem
      data-slot="context-menu-checkbox-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      className={cn(
        "relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 pr-8",
        className,
      )}
      checked={checked}
      {...props}
    >
      <span className="pointer-events-none absolute top-0 right-2 flex h-row items-center justify-center [&_svg]:size-3">
        <ContextMenuPrimitive.CheckboxItemIndicator>
          <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} aria-hidden />
        </ContextMenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  )
}

function ContextMenuRadioGroup({ ...props }: ContextMenuPrimitive.RadioGroup.Props) {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />
}

function ContextMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: ContextMenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      data-kettu-slot="menu-item"
      data-inset={inset}
      className={cn(
        "relative flex min-h-row cursor-default items-center gap-2.5 rounded-lg px-2 py-1 text-menu outline-hidden select-none focus:text-accent-foreground data-inset:pl-8.25 data-disabled:pointer-events-none data-disabled:opacity-40 [&>svg:not([class*='text-'])]:text-icon [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 pr-8",
        className,
      )}
      {...props}
    >
      <span className="pointer-events-none absolute top-0 right-2 flex h-row items-center justify-center [&_svg]:size-3">
        <ContextMenuPrimitive.RadioItemIndicator>
          <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} aria-hidden />
        </ContextMenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  )
}

function ContextMenuSeparator({ className, ...props }: ContextMenuPrimitive.Separator.Props) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn('mx-0.75 my-1.25 hairline-x bg-border-soft', className)}
      {...props}
    />
  )
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="context-menu-shortcut"
      className={cn('ml-auto pl-4 text-small text-tertiary tabular', className)}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
}
