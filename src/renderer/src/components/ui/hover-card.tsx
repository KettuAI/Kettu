import { PreviewCard as PreviewCardPrimitive } from '@base-ui/react/preview-card'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { ThemedPopup } from '@renderer/components/ui/themed-popup'
import { useThemedSurface } from '@renderer/components/ui/themed-surface'
import { cn } from 'cn'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useOverlayRoot } from '@renderer/stores/overlays'

function HoverCard({ open, defaultOpen, onOpenChange, ...props }: PreviewCardPrimitive.Root.Props) {
  const change = useOverlayRoot(open, defaultOpen, onOpenChange)
  return (
    <PreviewCardPrimitive.Root
      data-slot="hover-card"
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={change}
      {...props}
    />
  )
}

function HoverCardTrigger({ ...props }: PreviewCardPrimitive.Trigger.Props) {
  return <PreviewCardPrimitive.Trigger data-slot="hover-card-trigger" {...props} />
}

function HoverCardContent({
  className,
  side = 'bottom',
  sideOffset = 4,
  align = 'center',
  alignOffset = 4,
  anchor,
  collisionBoundary,
  collisionPadding,
  collisionAvoidance,
  ...props
}: PreviewCardPrimitive.Popup.Props &
  Pick<
    PreviewCardPrimitive.Positioner.Props,
    | 'align'
    | 'alignOffset'
    | 'side'
    | 'sideOffset'
    | 'anchor'
    | 'collisionBoundary'
    | 'collisionPadding'
    | 'collisionAvoidance'
  >) {
  const protectedContainer = useProtectedContainer()
  const themed = useThemedSurface('popover.frame')
  const own = (
    <PreviewCardPrimitive.Popup
      data-slot="hover-card-content"
      data-kettu-slot="popover"
      data-overlay-layer=""
      className={cn(
        'z-50 w-64 origin-(--transform-origin) rounded-xl bg-popover p-2.5 text-sm text-popover-foreground shadow-menu outline-hidden transition-[opacity,transform] duration-(--duration-frame-rise) ease-out-quint data-[ending-style]:duration-(--duration-fast) data-[ending-style]:ease-standard data-[side=bottom]:[--hover-y:-4px] data-[side=inline-end]:[--hover-x:-4px] data-[side=inline-start]:[--hover-x:4px] data-[side=left]:[--hover-x:4px] data-[side=right]:[--hover-x:-4px] data-[side=top]:[--hover-y:4px] data-[starting-style]:opacity-0 data-[starting-style]:[transform:translate3d(var(--hover-x,0px),var(--hover-y,0px),0)_scale(0.985)] data-[ending-style]:opacity-0 data-[ending-style]:[transform:translate3d(var(--hover-x,0px),var(--hover-y,0px),0)_scale(0.985)] motion-reduce:transition-none motion-reduce:data-[starting-style]:[transform:none] motion-reduce:data-[ending-style]:[transform:none]',
        className,
      )}
      {...props}
    />
  )
  return (
    <PreviewCardPrimitive.Portal
      data-slot="hover-card-portal"
      container={protectedContainer ?? undefined}
    >
      <HostPopoverTopLayer>
        {/* The portal comes after the page, so its no-drag wins over a top bar's drag region under
            it and clicks on the card never drag the window. */}
        <PreviewCardPrimitive.Positioner
          anchor={anchor}
          align={align}
          alignOffset={alignOffset}
          side={side}
          sideOffset={sideOffset}
          collisionBoundary={collisionBoundary}
          collisionPadding={collisionPadding ?? menuCollisionPadding}
          collisionAvoidance={collisionAvoidance}
          className="isolate z-(--layer-menu) has-[>.pointer-events-none]:pointer-events-none app-region-no-drag"
        >
          {themed ? (
            <ThemedPopup
              of={themed}
              kind="card"
              popup={
                <PreviewCardPrimitive.Popup
                  data-kettu-slot="popover"
                  data-overlay-layer=""
                  {...props}
                />
              }
              slot="hover-card-content"
              className={cn('w-64 p-2.5 text-sm', className)}
              fallback={own}
            >
              {props.children}
            </ThemedPopup>
          ) : (
            own
          )}
        </PreviewCardPrimitive.Positioner>
      </HostPopoverTopLayer>
    </PreviewCardPrimitive.Portal>
  )
}

export { HoverCard, HoverCardTrigger, HoverCardContent }
