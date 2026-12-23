'use client'

import * as React from 'react'
import { Select as SelectPrimitive } from '@base-ui/react/select'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { cn } from 'cn'
import { ArrowDown01Icon, ArrowUp01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { ThemedMenuItem } from '@renderer/components/ui/themed-menu-item'
import { THEMED_GLIDE, ThemedPopup } from '@renderer/components/ui/themed-popup'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'

function Select<Value, Multiple extends boolean | undefined = false>({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: SelectPrimitive.Root.Props<Value, Multiple>) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { dismissible: true })
  return <SelectPrimitive.Root open={ctrl.open} onOpenChange={change} {...props} />
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn('scroll-my-1.25 p-1.25', className)}
      {...props}
    />
  )
}

function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      className={cn('flex flex-1 text-left', className)}
      {...props}
    />
  )
}

function SelectTrigger({
  className,
  size = 'default',
  variant = 'default',
  children,
  ...props
}: SelectPrimitive.Trigger.Props & {
  size?: 'sm' | 'default'
  // quiet: no frame at rest, a fill under the pointer and while open, as Settings rows use it.
  variant?: 'default' | 'quiet'
}) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-kettu-slot="select"
      data-size={size}
      data-variant={variant}
      className={cn(
        "flex w-fit items-center justify-between gap-1.5 rounded-lg bg-card py-2 pr-2.5 pl-2.75 text-control shadow-outline whitespace-nowrap data-[variant=quiet]:bg-transparent data-[variant=quiet]:shadow-none data-[variant=quiet]:hover:bg-accent data-[variant=quiet]:data-popup-open:bg-selected transition-colors outline-none select-none focus-ring disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-placeholder:text-placeholder data-[size=default]:h-(--button-height) data-[size=sm]:h-control-sm *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon
        render={
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            strokeWidth={1.9}
            className="pointer-events-none size-3 text-icon"
          />
        }
      />
    </SelectPrimitive.Trigger>
  )
}

function SelectContent({
  className,
  children,
  side = 'bottom',
  sideOffset = 4,
  align = 'start',
  alignOffset = 0,
  alignItemWithTrigger = false,
  ...props
}: SelectPrimitive.Popup.Props &
  Pick<
    SelectPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'side' | 'sideOffset' | 'alignItemWithTrigger'
  >) {
  const protectedContainer = useProtectedContainer()
  const themed = useThemedSurface('menu.frame')
  const own = (
    <SelectPrimitive.Popup
      data-slot="select-content"
      data-kettu-slot="popover"
      data-overlay-layer=""
      data-align-trigger={alignItemWithTrigger}
      className={cn(
        'relative isolate z-50 max-h-(--available-height) max-w-(--available-width) min-w-(--anchor-width) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-xl bg-popover text-popover-foreground shadow-menu transition-[opacity,transform] duration-(--duration-fast) ease-standard data-[align-trigger=true]:animate-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...props}
    >
      <GlideHighlight />
      <SelectScrollUpButton />
      <SelectPrimitive.List>{children}</SelectPrimitive.List>
      <SelectScrollDownButton />
    </SelectPrimitive.Popup>
  )
  return (
    <SelectPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        <SelectPrimitive.Positioner
          side={side}
          sideOffset={sideOffset}
          align={align}
          alignOffset={alignOffset}
          alignItemWithTrigger={alignItemWithTrigger}
          className="isolate z-(--layer-menu) app-region-no-drag"
        >
          {themed ? (
            <ThemedPopup
              of={themed}
              kind="select"
              popup={
                <SelectPrimitive.Popup
                  data-slot="select-content"
                  data-kettu-slot="popover"
                  data-overlay-layer=""
                  data-align-trigger={alignItemWithTrigger}
                  {...props}
                />
              }
              motion="relative isolate max-h-(--available-height) overflow-x-hidden overflow-y-auto data-[align-trigger=true]:animate-none"
              className={cn('relative min-w-(--anchor-width)', className)}
              fallback={own}
            >
              <GlideHighlight className={THEMED_GLIDE} />
              <SelectScrollUpButton />
              <SelectPrimitive.List>{children}</SelectPrimitive.List>
              <SelectScrollDownButton />
            </ThemedPopup>
          ) : (
            own
          )}
        </SelectPrimitive.Positioner>
      </HostPopoverTopLayer>
    </SelectPrimitive.Portal>
  )
}

function SelectLabel({ className, ...props }: SelectPrimitive.GroupLabel.Props) {
  return (
    <SelectPrimitive.GroupLabel
      data-slot="select-label"
      className={cn(
        'flex h-6.5 items-center px-2 text-small font-medium text-muted-foreground',
        className,
      )}
      {...props}
    />
  )
}

/** A plain text label ends in an ellipsis before the check mark; its title has it in full. */
function SelectItem({ className, children, ...props }: SelectPrimitive.Item.Props) {
  const text = typeof children === 'string' ? children : undefined
  const themed = useThemedSurface('menu.item')
  const own = (
    <SelectPrimitive.Item
      data-slot="select-item"
      title={text}
      data-kettu-slot="menu-item"
      className={cn(
        "relative flex w-full cursor-default items-center gap-2.5 min-h-row rounded-lg py-1 pr-8 pl-2 text-menu outline-hidden select-none focus:text-accent-foreground not-data-[variant=destructive]:focus:[&_.text-tertiary]:text-accent-foreground not-data-[variant=destructive]:focus:[&_.text-icon]:text-accent-foreground not-data-[variant=destructive]:focus:[&_.text-muted-foreground]:text-accent-foreground not-data-[variant=destructive]:focus:[&_.text-secondary]:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
        {text === undefined ? children : <span className="truncate">{text}</span>}
      </SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />
        }
      >
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="pointer-events-none size-3.5"
        />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  )
  if (!themed) return own
  return (
    <ThemedMenuItem
      of={themed}
      kind="option"
      item={
        <SelectPrimitive.Item
          data-slot="select-item"
          data-kettu-slot="menu-item"
          title={text}
          {...props}
        />
      }
      className={className}
      disabled={props.disabled}
      check={
        <SelectPrimitive.ItemIndicator render={<span className="flex" />}>
          <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={1.9} aria-hidden />
        </SelectPrimitive.ItemIndicator>
      }
      fallback={own}
    >
      <SelectPrimitive.ItemText className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
        {text === undefined ? children : <span className="truncate">{text}</span>}
      </SelectPrimitive.ItemText>
    </ThemedMenuItem>
  )
}

function SelectSeparator({ className, ...props }: SelectPrimitive.Separator.Props) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn('pointer-events-none mx-0.75 my-1.25 hairline-x bg-border-soft', className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpArrow>) {
  return (
    <SelectPrimitive.ScrollUpArrow
      data-slot="select-scroll-up-button"
      className={cn(
        "top-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
    </SelectPrimitive.ScrollUpArrow>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownArrow>) {
  return (
    <SelectPrimitive.ScrollDownArrow
      data-slot="select-scroll-down-button"
      className={cn(
        "bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    >
      <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
    </SelectPrimitive.ScrollDownArrow>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
