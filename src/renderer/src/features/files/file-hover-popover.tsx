import { Popover } from '@base-ui/react/popover'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import {
  HOVER_COLLISION_AVOIDANCE,
  hoverCollisionPadding,
} from '@renderer/features/shell/overlay-boundary'
import { cn } from '@renderer/lib/utils'
import { useOverlayPresence } from '@renderer/stores/overlays'
import type { AnchoredFileHoverController } from './file-hover-anchor'
import { FILE_HOVER_POPUP_SIZE } from './file-hover-model'

const FileHoverPreviewCard = lazyPart(() =>
  import('./file-hover-preview-card').then((m) => ({ default: m.FileHoverPreviewCard })),
)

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
  const activeTarget = target && target.element.isConnected ? target : null
  useOverlayPresence(!!activeTarget)

  const handleOpen = activeTarget?.onOpen
    ? () => {
        const open = activeTarget.onOpen
        clear()
        open?.()
      }
    : null

  return (
    <Popover.Root open={!!activeTarget}>
      <Popover.Portal>
        <HostPopoverTopLayer>
          <Popover.Positioner
            anchor={activeTarget?.element}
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
              {activeTarget && (
                <PartBoundary>
                  <FileHoverPreviewCard
                    source={activeTarget.source}
                    path={activeTarget.path}
                    kind={activeTarget.kind}
                    range={activeTarget.range}
                    onOpen={handleOpen}
                  />
                </PartBoundary>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </HostPopoverTopLayer>
      </Popover.Portal>
    </Popover.Root>
  )
}
