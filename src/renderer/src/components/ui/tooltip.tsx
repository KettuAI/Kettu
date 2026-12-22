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

/** Where the arrow sits on each side, and which of its edges show there. */
const ARROW_SIDE =
  'data-[side=bottom]:-top-[4.5px] data-[side=bottom]:rounded-tl-[2px] data-[side=bottom]:border-t data-[side=bottom]:border-l data-[side=inline-end]:top-1/2! data-[side=inline-end]:-left-[4.5px] data-[side=inline-end]:-translate-y-1/2 data-[side=inline-end]:rounded-bl-[2px] data-[side=inline-end]:border-b data-[side=inline-end]:border-l data-[side=inline-start]:top-1/2! data-[side=inline-start]:-right-[4.5px] data-[side=inline-start]:-translate-y-1/2 data-[side=inline-start]:rounded-tr-[2px] data-[side=inline-start]:border-t data-[side=inline-start]:border-r data-[side=left]:top-1/2! data-[side=left]:-right-[4.5px] data-[side=left]:-translate-y-1/2 data-[side=left]:rounded-tr-[2px] data-[side=left]:border-t data-[side=left]:border-r data-[side=right]:top-1/2! data-[side=right]:-left-[4.5px] data-[side=right]:-translate-y-1/2 data-[side=right]:rounded-bl-[2px] data-[side=right]:border-b data-[side=right]:border-l data-[side=top]:-bottom-[4.5px] data-[side=top]:rounded-br-[2px] data-[side=top]:border-r data-[side=top]:border-b'

function TooltipContentPortal({
  className,
  side = 'top',
  sideOffset = 4,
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
  const own = (
    <TooltipPrimitive.Popup
      data-slot="tooltip-content"
      data-kettu-slot="tooltip"
      data-overlay-layer=""
      className={cn(
        'z-50 inline-flex w-fit max-w-[calc(20rem*var(--ui-scale))] origin-(--transform-origin) items-center gap-1.5 rounded-tile border border-tooltip-border bg-tooltip-bg px-2 py-1.25 text-caption text-tooltip-fg shadow-sm data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...props}
    >
      {children}
      {/* 旋转菱形中心对齐浮层 1px 描边中线，仅绘制外露两条边与尖端圆角，避免暗色下内伸毛刺 */}
      {arrow && (
        <TooltipPrimitive.Arrow
          className={cn(
            'z-50 size-2 rotate-45 border-tooltip-border bg-tooltip-bg fill-tooltip-bg',
            ARROW_SIDE,
          )}
        />
      )}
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
          sideOffset={sideOffset}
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
                  <TooltipPrimitive.Arrow
                    className={cn(
                      'z-50 size-2 rotate-45 border-[var(--k-arrow-line,var(--tooltip-border))] bg-[var(--k-arrow,var(--tooltip-bg))]',
                      ARROW_SIDE,
                    )}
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
