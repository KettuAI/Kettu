'use client'

import * as React from 'react'
import { Popover as PopoverPrimitive } from '@base-ui/react/popover'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { ThemedPopup } from '@renderer/components/ui/themed-popup'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'
import { cn } from 'cn'
import { useOverlayControl } from '@renderer/stores/back-layers'
import { OverlayHostContext, useOverlayRoot } from '@renderer/stores/overlays'

interface PopoverContainment {
  onChildChange: (id: string, open: boolean) => void
  markPressInside: () => void
}

const PopoverContainmentContext = React.createContext<PopoverContainment | null>(null)

function Popover({ open, defaultOpen, onOpenChange, ...props }: PopoverPrimitive.Root.Props) {
  const ctrl = useOverlayControl(open, defaultOpen, onOpenChange)
  const change = useOverlayRoot(ctrl.open, undefined, ctrl.onOpenChange, { dismissible: true })

  // Base UI's Popover ignores pointerdowns that begin inside nested portals (e.g. Combobox,
  // Select, Menu) when tracking inside-started presses, and Combobox/Select do not register in
  // Popover's FloatingTree. Track subtree presses across React portals plus open child overlays
  // so interacting with nested dropdowns cannot dismiss the outer popover.
  const openChildrenRef = React.useRef<Set<string> | null>(null)
  const pressStartedInSubtreeRef = React.useRef(false)
  const childOpenAtPressStartRef = React.useRef(false)
  const pointerActiveRef = React.useRef(false)
  const resetTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearResetTimer = React.useCallback(() => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current)
      resetTimerRef.current = null
    }
  }, [])

  const clearGesture = React.useCallback(() => {
    clearResetTimer()
    pressStartedInSubtreeRef.current = false
    childOpenAtPressStartRef.current = false
  }, [clearResetTimer])

  const scheduleGestureClear = React.useCallback(() => {
    clearResetTimer()
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null
      pressStartedInSubtreeRef.current = false
      childOpenAtPressStartRef.current = false
    }, 0)
  }, [clearResetTimer])

  React.useEffect(() => {
    if (!ctrl.open) {
      openChildrenRef.current?.clear()
      pointerActiveRef.current = false
      clearGesture()
      return
    }

    const beginPress = () => {
      clearResetTimer()
      pressStartedInSubtreeRef.current = false
      childOpenAtPressStartRef.current = (openChildrenRef.current?.size ?? 0) > 0
    }
    const onPointerDownCapture = () => {
      pointerActiveRef.current = true
      beginPress()
    }
    const onMouseDownCapture = () => {
      if (pointerActiveRef.current) return
      beginPress()
    }
    const onTouchStartCapture = () => {
      if (pointerActiveRef.current) return
      beginPress()
    }
    const onPointerEndCapture = () => {
      pointerActiveRef.current = false
      scheduleGestureClear()
    }
    const onMouseUpCapture = () => {
      if (pointerActiveRef.current) return
      scheduleGestureClear()
    }

    document.addEventListener('pointerdown', onPointerDownCapture, true)
    document.addEventListener('mousedown', onMouseDownCapture, true)
    document.addEventListener('touchstart', onTouchStartCapture, { capture: true, passive: true })
    document.addEventListener('pointerup', onPointerEndCapture, true)
    document.addEventListener('pointercancel', onPointerEndCapture, true)
    document.addEventListener('mouseup', onMouseUpCapture, true)

    return () => {
      document.removeEventListener('pointerdown', onPointerDownCapture, true)
      document.removeEventListener('mousedown', onMouseDownCapture, true)
      document.removeEventListener('touchstart', onTouchStartCapture, true)
      document.removeEventListener('pointerup', onPointerEndCapture, true)
      document.removeEventListener('pointercancel', onPointerEndCapture, true)
      document.removeEventListener('mouseup', onMouseUpCapture, true)
      pointerActiveRef.current = false
      clearGesture()
    }
  }, [ctrl.open, clearGesture, clearResetTimer, scheduleGestureClear])

  const containment = React.useMemo<PopoverContainment>(
    () => ({
      onChildChange(id, childOpen) {
        let children = openChildrenRef.current
        if (!children) {
          children = new Set()
          openChildrenRef.current = children
        }
        if (childOpen) children.add(id)
        else children.delete(id)
      },
      markPressInside() {
        pressStartedInSubtreeRef.current = true
      },
    }),
    [],
  )

  const guardedChange = React.useCallback<NonNullable<PopoverPrimitive.Root.Props['onOpenChange']>>(
    (next, details) => {
      if (!next) {
        const hasOpenChild = (openChildrenRef.current?.size ?? 0) > 0
        if (details.reason === 'escape-key' && hasOpenChild) {
          details.cancel()
          details.allowPropagation()
          return
        }
        if (details.reason === 'focus-out' && hasOpenChild) {
          details.cancel()
          return
        }
        if (
          details.reason === 'outside-press' &&
          (pressStartedInSubtreeRef.current || childOpenAtPressStartRef.current || hasOpenChild)
        ) {
          details.cancel()
          if (details.event.type === 'click') clearGesture()
          return
        }
      }
      change(next, details)
    },
    [change, clearGesture],
  )

  return (
    <PopoverContainmentContext.Provider value={containment}>
      <PopoverPrimitive.Root
        data-slot="popover"
        open={ctrl.open}
        onOpenChange={guardedChange}
        {...props}
      />
    </PopoverContainmentContext.Provider>
  )
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  className,
  positionerClassName,
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  collisionPadding,
  collisionAvoidance,
  anchor,
  children,
  onPointerDownCapture,
  onMouseDownCapture,
  onTouchStartCapture,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<
    PopoverPrimitive.Positioner.Props,
    | 'align'
    | 'alignOffset'
    | 'side'
    | 'sideOffset'
    | 'collisionPadding'
    | 'collisionAvoidance'
    | 'anchor'
  > & {
    positionerClassName?: string
  }) {
  const containment = React.useContext(PopoverContainmentContext)
  const protectedContainer = useProtectedContainer()
  const themed = useThemedSurface('popover.frame')
  const capture = {
    onPointerDownCapture: (event) => {
      containment?.markPressInside()
      onPointerDownCapture?.(event)
    },
    onMouseDownCapture: (event) => {
      containment?.markPressInside()
      onMouseDownCapture?.(event)
    },
    onTouchStartCapture: (event) => {
      containment?.markPressInside()
      onTouchStartCapture?.(event)
    },
  } satisfies PopoverPrimitive.Popup.Props
  const content = containment ? (
    <OverlayHostContext.Provider value={containment.onChildChange}>
      {children}
    </OverlayHostContext.Provider>
  ) : (
    children
  )
  const own = (
    <PopoverPrimitive.Popup
      data-slot="popover-content"
      data-kettu-slot="popover"
      data-overlay-layer=""
      className={cn(
        'z-50 flex w-72 origin-(--transform-origin) flex-col gap-2.5 rounded-xl bg-popover p-2.5 text-sm text-popover-foreground shadow-menu outline-hidden duration-(--duration-fast) ease-standard data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
        className,
      )}
      {...capture}
      {...props}
    >
      {content}
    </PopoverPrimitive.Popup>
  )
  return (
    <PopoverPrimitive.Portal container={protectedContainer ?? undefined}>
      <HostPopoverTopLayer>
        <PopoverPrimitive.Positioner
          align={align}
          alignOffset={alignOffset}
          side={side}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          collisionAvoidance={collisionAvoidance}
          anchor={anchor}
          className={cn('isolate z-(--layer-menu) app-region-no-drag', positionerClassName)}
        >
          {themed ? (
            <ThemedPopup
              of={themed}
              kind="popover"
              popup={
                <PopoverPrimitive.Popup
                  data-kettu-slot="popover"
                  data-overlay-layer=""
                  {...capture}
                  {...props}
                />
              }
              slot="popover-content"
              className={cn('flex w-72 flex-col gap-2.5 p-2.5 text-sm', className)}
              fallback={own}
            >
              {content}
            </ThemedPopup>
          ) : (
            own
          )}
        </PopoverPrimitive.Positioner>
      </HostPopoverTopLayer>
    </PopoverPrimitive.Portal>
  )
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="popover-header"
      className={cn('flex flex-col gap-0.5 text-sm', className)}
      {...props}
    />
  )
}

function PopoverTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn('font-medium', className)}
      {...props}
    />
  )
}

function PopoverDescription({ className, ...props }: PopoverPrimitive.Description.Props) {
  return (
    <PopoverPrimitive.Description
      data-slot="popover-description"
      className={cn('text-secondary', className)}
      {...props}
    />
  )
}

export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger }
