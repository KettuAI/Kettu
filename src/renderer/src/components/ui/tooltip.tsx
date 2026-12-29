'use client'

import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { ThemedPopup } from '@renderer/components/ui/themed-popup'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'
import { cn } from 'cn'
import { hasCaptionButtons, TITLE_ROW } from '@renderer/lib/platform'
import { useOverlayRoot } from '@renderer/stores/overlays'

// The window's own buttons lie over the title row on Windows and Linux, above any page content, so
// a tooltip keeps out of it; the rest stays at Base UI's 5.
const CLEAR_OF_ROW = { top: TITLE_ROW, right: 5, bottom: 5, left: 5 }

interface TooltipPresence {
  open: boolean
  mounted: boolean
}

const TooltipPresenceContext = createContext<TooltipPresence | null>(null)

function TooltipProvider({ delay = 0, ...props }: TooltipPrimitive.Provider.Props) {
  return <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />
}

function Tooltip({
  open,
  defaultOpen,
  disabled,
  onOpenChange,
  onOpenChangeComplete,
  ...props
}: TooltipPrimitive.Root.Props) {
  const [selfOpen, setSelfOpen] = useState(open ?? defaultOpen ?? false)
  const isOpen = !disabled && (open ?? selfOpen)
  const [mounted, setMounted] = useState(isOpen)
  if (isOpen && !mounted) {
    setMounted(true)
  }

  const overlayChange = useOverlayRoot(open, defaultOpen, onOpenChange)
  const handleOpenChange = useCallback<NonNullable<TooltipPrimitive.Root.Props['onOpenChange']>>(
    (next, details) => {
      overlayChange(next, details)
      if (!details.isCanceled) {
        setSelfOpen(next)
        if (next) setMounted(true)
      }
    },
    [overlayChange],
  )
  const handleOpenChangeComplete = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setSelfOpen(false)
        setMounted(false)
      }
      onOpenChangeComplete?.(nextOpen)
    },
    [onOpenChangeComplete],
  )

  const presence = useMemo<TooltipPresence | null>(
    () => (props.handle !== undefined ? null : { open: isOpen, mounted }),
    [props.handle, isOpen, mounted],
  )

  return (
    <TooltipPresenceContext.Provider value={presence}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={open}
        defaultOpen={defaultOpen}
        disabled={disabled}
        onOpenChange={handleOpenChange}
        onOpenChangeComplete={handleOpenChangeComplete}
        {...props}
      />
    </TooltipPresenceContext.Provider>
  )
}

function TooltipTrigger({ ...props }: TooltipPrimitive.Trigger.Props) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

type TooltipContentProps = TooltipPrimitive.Popup.Props &
  Pick<
    TooltipPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'anchor' | 'side' | 'sideOffset'
  > & {
    /** False over a mark too thin to be pointed at by the arrow, such as a chart's bar. */
    arrow?: boolean
  }

function TooltipContent(props: TooltipContentProps) {
  const presence = useContext(TooltipPresenceContext)
  if (presence !== null && !presence.open && !presence.mounted) {
    return null
  }
  return (
    <TooltipContentPortal disableAnchorTracking={presence !== null && !presence.open} {...props} />
  )
}

/**
 * Where the SVG caret sits on each side, with dimensions matching Floating UI's alignment axis.
 * Base UI's arrow middleware computes inline `left`/`top` against Positioner's border-box, while
 * Popup is `relative` with a 1px border, so `-ml-px`/`-mt-px` cancels the 1px padding-box inset.
 */
const ARROW_SIDE =
  'pointer-events-none z-50 flex items-center justify-center data-[side=bottom]:bottom-full data-[side=bottom]:-ml-px data-[side=bottom]:h-1.5 data-[side=bottom]:w-3 data-[side=top]:top-full data-[side=top]:-ml-px data-[side=top]:h-1.5 data-[side=top]:w-3 data-[side=top]:[&_svg]:rotate-180 data-[side=left]:left-full data-[side=left]:-mt-px data-[side=left]:h-3 data-[side=left]:w-1.5 data-[side=left]:[&_svg]:rotate-90 data-[side=inline-start]:left-full data-[side=inline-start]:-mt-px data-[side=inline-start]:h-3 data-[side=inline-start]:w-1.5 data-[side=inline-start]:[&_svg]:rotate-90 data-[side=right]:right-full data-[side=right]:-mt-px data-[side=right]:h-3 data-[side=right]:w-1.5 data-[side=right]:[&_svg]:-rotate-90 data-[side=inline-end]:right-full data-[side=inline-end]:-mt-px data-[side=inline-end]:h-3 data-[side=inline-end]:w-1.5 data-[side=inline-end]:[&_svg]:-rotate-90'

function TooltipArrow({ fill, stroke }: { fill: string; stroke: string }) {
  return (
    <TooltipPrimitive.Arrow className={ARROW_SIDE}>
      <svg
        width="12"
        height="6"
        viewBox="0 0 12 6"
        fill="none"
        aria-hidden="true"
        className="shrink-0 overflow-visible"
      >
        <path d="M0.5 6.5V6L5.3 1.2Q6 0.5 6.7 1.2L11.5 6V6.5Z" fill={fill} />
        <path
          d="M1 5.5L5.3 1.2Q6 0.5 6.7 1.2L11 5.5"
          stroke={stroke}
          strokeWidth="1"
          strokeLinecap="butt"
        />
      </svg>
    </TooltipPrimitive.Arrow>
  )
}

function TooltipContentPortal({
  className,
  side = 'top',
  sideOffset,
  align = 'center',
  alignOffset = 0,
  anchor,
  arrow = true,
  disableAnchorTracking,
  children,
  ...props
}: TooltipContentProps & { disableAnchorTracking?: boolean }) {
  const protectedContainer = useProtectedContainer()
  const themed = useThemedSurface('tooltip.frame')
  const resolvedSideOffset = sideOffset ?? (arrow ? 7 : 4)
  const own = (
    <TooltipPrimitive.Popup
      data-slot="tooltip-content"
      data-kettu-slot="tooltip"
      data-overlay-layer=""
      className={cn(
        'relative z-50 inline-flex w-fit max-w-[calc(20rem*var(--ui-scale))] origin-(--transform-origin) items-center gap-1.5 rounded-tile border border-tooltip-border bg-tooltip-bg px-2 py-1.25 text-caption text-tooltip-fg shadow-sm data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...props}
    >
      {children}
      {arrow && <TooltipArrow fill="var(--tooltip-bg)" stroke="var(--tooltip-border)" />}
    </TooltipPrimitive.Popup>
  )
  return (
    <TooltipPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        <TooltipPrimitive.Positioner
          data-slot="tooltip-positioner"
          align={align}
          alignOffset={alignOffset}
          anchor={anchor}
          side={side}
          sideOffset={resolvedSideOffset}
          arrowPadding={8}
          disableAnchorTracking={disableAnchorTracking}
          collisionPadding={hasCaptionButtons ? CLEAR_OF_ROW : undefined}
          className="isolate z-(--layer-menu)"
        >
          {themed ? (
            <ThemedPopup
              of={themed}
              popup={
                <TooltipPrimitive.Popup
                  data-slot="tooltip-content"
                  data-kettu-slot="tooltip"
                  data-overlay-layer=""
                  {...props}
                />
              }
              className={cn(
                'inline-flex w-fit max-w-[calc(20rem*var(--ui-scale))] items-center gap-1.5 px-2 py-1.25',
                className,
              )}
              arrow={
                arrow && (
                  <TooltipArrow
                    fill="var(--k-arrow, var(--tooltip-bg))"
                    stroke="var(--k-arrow-line, var(--tooltip-border))"
                  />
                )
              }
              fallback={own}
            >
              {children}
            </ThemedPopup>
          ) : (
            own
          )}
        </TooltipPrimitive.Positioner>
      </HostPopoverTopLayer>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
