import { Popover } from '@base-ui/react/popover'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import {
  HOVER_COLLISION_AVOIDANCE,
  hoverCollisionPadding,
} from '@renderer/features/shell/overlay-boundary'
import { cn } from '@renderer/lib/utils'
import { useOverlayPresence } from '@renderer/stores/overlays'
import type { AnchoredFileHoverController } from './file-hover-anchor'
import { FILE_HOVER_POPUP_SIZE } from './file-hover-model'
import { FileHoverPreviewCard } from './file-hover-preview'

/**
 * Single anchored scrollable `FileHoverPreviewCard` popover shared across a file tree, filtered
 * list, or open file tab strip. Stays interactive so the user can move into the card and scroll.
 */
export function AnchoredFileHoverPopover({
  hover,
  side = 'left',
  align = 'start',
}: {
  hover: AnchoredFileHoverController
  side?: 'left' | 'right' | 'top' | 'bottom'
  align?: 'start' | 'center' | 'end'
}) {
  const { target, clear, popupHandlers } = hover
  useOverlayPresence(!!target)

  const handleOpen = target?.onOpen
    ? () => {
        const open = target.onOpen
        clear()
        open?.()
      }
    : null

  return (
    <Popover.Root open={!!target}>
      <Popover.Portal>
        <HostPopoverTopLayer>
          <Popover.Positioner
            anchor={target?.element}
            side={side}
            align={align}
            sideOffset={8}
            collisionPadding={hoverCollisionPadding()}
            collisionAvoidance={HOVER_COLLISION_AVOIDANCE}
            className="isolate z-(--layer-menu) outline-none"
          >
            <Popover.Popup
              data-kettu-slot="popover"
              data-overlay-layer=""
              initialFocus={false}
              finalFocus={false}
              onPointerEnter={popupHandlers.onPointerEnter}
              onPointerLeave={popupHandlers.onPointerLeave}
              className={cn(
                'flex origin-(--transform-origin) flex-col overflow-hidden rounded-xl bg-popover p-0 text-popover-foreground shadow-menu outline-none [animation-duration:calc(100ms*var(--motion-scale))] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:animate-none',
                FILE_HOVER_POPUP_SIZE,
              )}
            >
              {target && (
                <FileHoverPreviewCard
                  source={target.source}
                  path={target.path}
                  kind={target.kind}
                  range={target.range}
                  onOpen={handleOpen}
                />
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </HostPopoverTopLayer>
      </Popover.Portal>
    </Popover.Root>
  )
}
