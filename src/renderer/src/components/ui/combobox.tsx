'use client'

import * as React from 'react'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { cn } from 'cn'
import { ArrowDown01Icon, Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { useOverlayRoot } from '@renderer/stores/overlays'
import { followOption } from '@renderer/lib/follow-option'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { ThemedMenuItem } from '@renderer/components/ui/themed-menu-item'
import { THEMED_GLIDE, ThemedPopup } from '@renderer/components/ui/themed-popup'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'

import { Button } from '@renderer/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@renderer/components/ui/input-group'

function Combobox<Value, Multiple extends boolean | undefined = false, Item = Value>({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: ComboboxPrimitive.Root.Props<Value, Multiple, Item>) {
  const inline = Boolean(props.inline)
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const shownOpen = inline ? false : ctrl.open
  const changeHandler = inline ? undefined : ctrl.onOpenChange
  const change = useOverlayRoot(shownOpen, undefined, changeHandler, { dismissible: true })
  return (
    <ComboboxPrimitive.Root
      open={inline ? open : ctrl.open}
      defaultOpen={inline ? defaultOpen : undefined}
      onOpenChange={inline ? onOpenChange : change}
      {...props}
    />
  )
}

const useComboboxFilter = ComboboxPrimitive.useFilter

function ComboboxValue({ ...props }: ComboboxPrimitive.Value.Props) {
  return <ComboboxPrimitive.Value data-slot="combobox-value" {...props} />
}

function ComboboxTrigger({ className, children, ...props }: ComboboxPrimitive.Trigger.Props) {
  return (
    <ComboboxPrimitive.Trigger
      data-slot="combobox-trigger"
      className={cn("[&_svg:not([class*='size-'])]:size-4", className)}
      {...props}
    >
      {children}
      <HugeiconsIcon
        icon={ArrowDown01Icon}
        strokeWidth={1.9}
        aria-hidden
        data-icon="inline-end"
        className="pointer-events-none size-3 text-icon"
      />
    </ComboboxPrimitive.Trigger>
  )
}

function ComboboxClear({ className, ...props }: ComboboxPrimitive.Clear.Props) {
  return (
    <ComboboxPrimitive.Clear
      data-slot="combobox-clear"
      render={<InputGroupButton variant="ghost" size="icon-xs" />}
      className={cn(className)}
      {...props}
    >
      <HugeiconsIcon
        icon={Cancel01Icon}
        strokeWidth={1.9}
        aria-hidden
        className="pointer-events-none"
      />
    </ComboboxPrimitive.Clear>
  )
}

function ComboboxInput({
  className,
  children,
  disabled = false,
  showTrigger = true,
  showClear = false,
  ...props
}: ComboboxPrimitive.Input.Props & {
  showTrigger?: boolean
  showClear?: boolean
}) {
  return (
    <InputGroup className={cn('w-auto', className)}>
      <ComboboxPrimitive.Input render={<InputGroupInput disabled={disabled} />} {...props} />
      <InputGroupAddon align="inline-end">
        {showTrigger && (
          <InputGroupButton
            size="icon-xs"
            variant="ghost"
            render={<ComboboxTrigger />}
            data-slot="input-group-button"
            className="in-[[data-slot=input-group]:has([data-slot=combobox-clear])]:hidden data-pressed:bg-transparent"
            disabled={disabled}
          />
        )}
        {showClear && <ComboboxClear disabled={disabled} />}
      </InputGroupAddon>
      {children}
    </InputGroup>
  )
}

const COMBOBOX_FIELD =
  '*:data-[slot=input-group]:h-(--control-height-lg) *:data-[slot=input-group]:rounded-none *:data-[slot=input-group]:border-0 *:data-[slot=input-group]:bg-transparent *:data-[slot=input-group]:px-1.5 *:data-[slot=input-group]:shadow-[inset_0_calc(var(--hairline)*-1)_0_var(--border-soft)]! *:data-[slot=input-group]:outline-none *:data-[slot=input-group]:**:data-[slot=input-group-control]:px-2 *:data-[slot=input-group]:**:data-[slot=input-group-control]:text-ui'

// Shares the menus' surface. A search field inside it is unboxed, with a hairline under it and no
// focus ring: the hairline is important, since the input group's focus ring outweighs a plain reset
// here and the popup would clip it to a line. The popup fits its content, not the trigger.
function ComboboxContent({
  className,
  side = 'bottom',
  sideOffset = 6,
  align = 'start',
  alignOffset = 0,
  anchor,
  ...props
}: ComboboxPrimitive.Popup.Props &
  Pick<
    ComboboxPrimitive.Positioner.Props,
    'side' | 'align' | 'sideOffset' | 'alignOffset' | 'anchor'
  >) {
  const protectedContainer = useProtectedContainer()
  const themed = useThemedSurface('menu.frame')
  const own = (
    <ComboboxPrimitive.Popup
      data-slot="combobox-content"
      data-kettu-slot="popover"
      data-overlay-layer=""
      data-chips={!!anchor}
      className={cn(
        COMBOBOX_FIELD,
        'group/combobox-content relative max-h-(--available-height) max-w-(--available-width) min-w-40 origin-(--transform-origin) overflow-hidden rounded-xl bg-popover text-popover-foreground shadow-menu transition-[opacity,transform] duration-(--duration-fast) ease-standard outline-none data-[chips=true]:min-w-(--anchor-width) data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...props}
    />
  )
  return (
    <ComboboxPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        <ComboboxPrimitive.Positioner
          side={side}
          sideOffset={sideOffset}
          align={align}
          alignOffset={alignOffset}
          anchor={anchor}
          collisionPadding={menuCollisionPadding}
          className="isolate z-(--layer-menu) outline-none app-region-no-drag"
        >
          {themed ? (
            <ThemedPopup
              of={themed}
              kind="search"
              popup={
                <ComboboxPrimitive.Popup
                  data-slot="combobox-content"
                  data-kettu-slot="popover"
                  data-overlay-layer=""
                  data-chips={!!anchor}
                  {...props}
                />
              }
              motion="group/combobox-content relative"
              className={cn(
                COMBOBOX_FIELD,
                'max-h-[calc(var(--available-height)-24px)] min-w-40 overflow-hidden group-data-[chips=true]/combobox-content:min-w-(--anchor-width)',
                className,
              )}
              fallback={own}
            >
              {props.children}
            </ThemedPopup>
          ) : (
            own
          )}
        </ComboboxPrimitive.Positioner>
      </HostPopoverTopLayer>
    </ComboboxPrimitive.Portal>
  )
}

function ComboboxList({
  className,
  render,
  highlight,
  ref,
  ...props
}: ComboboxPrimitive.List.Props & {
  /** Classes for the highlight that glides between the rows. */
  highlight?: string
}) {
  const themedFrame = useThemedSurface('menu.frame') !== null
  const list = React.useRef<HTMLDivElement>(null)
  React.useImperativeHandle(ref, () => list.current!, [])
  React.useEffect(() => followOption(list.current!), [])
  return (
    <ComboboxPrimitive.List
      ref={list}
      data-slot="combobox-list"
      render={
        render ??
        ((listProps) => (
          <div {...listProps}>
            <GlideHighlight className={themedFrame ? cn(THEMED_GLIDE, highlight) : highlight} />
            {listProps.children}
          </div>
        ))
      }
      className={cn(
        'relative max-h-[min(calc(--spacing(72)---spacing(9)),calc(var(--available-height)---spacing(9)))] scroll-py-1.25 overflow-y-auto overscroll-contain p-1.25 data-empty:p-0',
        className,
      )}
      {...props}
    />
  )
}

function ComboboxItem({ className, children, ...props }: ComboboxPrimitive.Item.Props) {
  const themed = useThemedSurface('menu.item')
  const own = (
    <ComboboxPrimitive.Item
      data-slot="combobox-item"
      data-kettu-slot="menu-item"
      className={cn(
        "relative flex min-h-row w-full cursor-default items-center gap-2.5 rounded-lg py-1 pr-8 pl-2 text-menu outline-hidden select-none data-highlighted:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75",
        className,
      )}
      {...props}
    >
      {children}
      <ComboboxPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute top-0 right-2 flex h-7.5 items-center justify-center [&_svg]:size-3" />
        }
      >
        <HugeiconsIcon
          icon={Tick02Icon}
          strokeWidth={1.9}
          aria-hidden
          className="pointer-events-none"
        />
      </ComboboxPrimitive.ItemIndicator>
    </ComboboxPrimitive.Item>
  )
  if (!themed) return own
  return (
    <ThemedMenuItem
      of={themed}
      kind="option"
      item={
        <ComboboxPrimitive.Item data-slot="combobox-item" data-kettu-slot="menu-item" {...props} />
      }
      className={className}
      disabled={props.disabled}
      check={
        <ComboboxPrimitive.ItemIndicator render={<span className="flex" />}>
          <HugeiconsIcon icon={Tick02Icon} size={14} strokeWidth={1.9} aria-hidden />
        </ComboboxPrimitive.ItemIndicator>
      }
      fallback={own}
    >
      {children}
    </ThemedMenuItem>
  )
}

function ComboboxGroup({ className, ...props }: ComboboxPrimitive.Group.Props) {
  return <ComboboxPrimitive.Group data-slot="combobox-group" className={cn(className)} {...props} />
}

function ComboboxLabel({ className, ...props }: ComboboxPrimitive.GroupLabel.Props) {
  return (
    <ComboboxPrimitive.GroupLabel
      data-slot="combobox-label"
      className={cn(
        'flex h-6.5 items-center px-2 text-small font-medium text-muted-foreground',
        className,
      )}
      {...props}
    />
  )
}

function ComboboxCollection({ ...props }: ComboboxPrimitive.Collection.Props) {
  return <ComboboxPrimitive.Collection data-slot="combobox-collection" {...props} />
}

function ComboboxEmpty({ className, ...props }: ComboboxPrimitive.Empty.Props) {
  return (
    <ComboboxPrimitive.Empty
      data-slot="combobox-empty"
      className={cn(
        'hidden w-full px-3.5 py-2 text-ui text-muted-foreground group-data-empty/combobox-content:flex',
        className,
      )}
      {...props}
    />
  )
}

function ComboboxSeparator({ className, ...props }: ComboboxPrimitive.Separator.Props) {
  return (
    <ComboboxPrimitive.Separator
      data-slot="combobox-separator"
      className={cn('mx-0.75 my-1.25 hairline-x bg-border-soft', className)}
      {...props}
    />
  )
}

function ComboboxChips({
  className,
  ...props
}: React.ComponentPropsWithRef<typeof ComboboxPrimitive.Chips> & ComboboxPrimitive.Chips.Props) {
  return (
    <ComboboxPrimitive.Chips
      data-slot="combobox-chips"
      className={cn(
        'flex min-h-row flex-wrap items-center gap-1 rounded-lg border border-input bg-card bg-clip-padding px-2.75 py-1 text-control shadow-field transition-[border-color,box-shadow] focus-within:border-focused focus-within:shadow-field-focus has-aria-invalid:border-destructive has-aria-invalid:ring-3 has-aria-invalid:ring-destructive/20 has-data-[slot=combobox-chip]:px-1 dark:has-aria-invalid:border-destructive/50 dark:has-aria-invalid:ring-destructive/40',
        className,
      )}
      {...props}
    />
  )
}

function ComboboxChip({
  className,
  children,
  showRemove = true,
  ...props
}: ComboboxPrimitive.Chip.Props & {
  showRemove?: boolean
}) {
  return (
    <ComboboxPrimitive.Chip
      data-slot="combobox-chip"
      className={cn(
        'flex h-[calc(--spacing(5.25))] w-fit items-center justify-center gap-1 rounded-sm bg-muted px-1.5 text-xs font-medium whitespace-nowrap text-foreground has-disabled:pointer-events-none has-disabled:cursor-not-allowed has-disabled:opacity-40 has-data-[slot=combobox-chip-remove]:pr-0',
        className,
      )}
      {...props}
    >
      {children}
      {showRemove && (
        <ComboboxPrimitive.ChipRemove
          render={<Button variant="ghost" size="icon-xs" />}
          className="-ml-1 opacity-50 hover:opacity-100"
          data-slot="combobox-chip-remove"
        >
          <HugeiconsIcon
            icon={Cancel01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="pointer-events-none"
          />
        </ComboboxPrimitive.ChipRemove>
      )}
    </ComboboxPrimitive.Chip>
  )
}

function ComboboxChipsInput({ className, ...props }: ComboboxPrimitive.Input.Props) {
  return (
    <ComboboxPrimitive.Input
      data-slot="combobox-chip-input"
      className={cn('min-w-16 flex-1 outline-none', className)}
      {...props}
    />
  )
}

function useComboboxAnchor() {
  return React.useRef<HTMLDivElement | null>(null)
}

export {
  Combobox,
  ComboboxInput,
  ComboboxContent,
  ComboboxList,
  ComboboxItem,
  ComboboxGroup,
  ComboboxLabel,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxSeparator,
  ComboboxChips,
  ComboboxChip,
  ComboboxChipsInput,
  ComboboxTrigger,
  ComboboxValue,
  useComboboxAnchor,
  useComboboxFilter,
}
