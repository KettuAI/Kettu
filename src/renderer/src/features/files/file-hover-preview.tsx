import {
  cloneElement,
  isValidElement,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import {
  HOVER_COLLISION_AVOIDANCE,
  hoverCollisionPadding,
  resolveHoverCollisionBoundary,
  useOverlayBoundary,
} from '@renderer/features/shell/overlay-boundary'
import { useNoHover } from '@renderer/hooks/use-no-hover'
import { cn } from '@renderer/lib/utils'
import {
  FILE_HOVER_CLOSE_DELAY_MS,
  FILE_HOVER_OPEN_DELAY_MS,
  FILE_HOVER_POPUP_SIZE,
} from './file-hover-model'
import type { FileHoverPreviewCardProps, FileHoverPreviewKind } from './file-hover-preview-card'

export type { FileHoverPreviewCardProps, FileHoverPreviewKind }

const FileHoverPreviewCard = lazyPart(() =>
  import('./file-hover-preview-card').then((m) => ({ default: m.FileHoverPreviewCard })),
)

type HoverAnchor = ComponentProps<typeof HoverCardContent>['anchor']

export interface FileHoverPreviewProps extends FileHoverPreviewCardProps {
  /** Controlled open state; when omitted, the component manages its own open state. */
  open?: boolean
  /** Controlled open state callback. */
  onOpenChange?: (open: boolean) => void
  /** Suppresses the hover card while another overlay such as a context menu is open. */
  suppressed?: boolean
  /** Optional virtual anchor (such as the first line rect of a wrapped inline link). */
  anchor?: HoverAnchor
  /** 可选显式碰撞边界，未提供时在侧边栏打开状态下默认约束在当前会话列内。 */
  collisionBoundary?: Element | null
  /** Trigger element passed to HoverCardTrigger `render`. */
  trigger: ReactElement<Record<string, unknown>>
  /** Trigger children rendered inside `trigger`. */
  children?: ReactNode
}

/**
 * Desktop-only interactive hover preview for thread file references.
 * On touch/no-hover devices (`useNoHover() === true`), renders the trigger directly with no
 * HoverCard wrapper so mobile and touch interactions stay completely untouched.
 */
export function FileHoverPreview({
  open: controlledOpen,
  onOpenChange,
  suppressed = false,
  anchor,
  collisionBoundary: explicitCollisionBoundary,
  trigger,
  children,
  onOpen,
  onOpenEntry,
  ...cardProps
}: FileHoverPreviewProps) {
  const noHover = useNoHover()
  const contextBoundary = useOverlayBoundary()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }

  if (noHover) {
    return children !== undefined && isValidElement(trigger)
      ? cloneElement(trigger, undefined, children)
      : trigger
  }

  const isOpen = open && !suppressed
  const collisionBoundary = resolveHoverCollisionBoundary(
    explicitCollisionBoundary,
    contextBoundary,
    anchor,
  )
  const handleOpen = onOpen
    ? () => {
        setOpen(false)
        onOpen()
      }
    : null
  const handleOpenEntry = onOpenEntry
    ? (entryPath: string, folder: boolean) => {
        setOpen(false)
        onOpenEntry(entryPath, folder)
      }
    : null

  return (
    <HoverCard open={isOpen} onOpenChange={(next) => setOpen(next && !suppressed)}>
      <HoverCardTrigger
        delay={FILE_HOVER_OPEN_DELAY_MS}
        closeDelay={FILE_HOVER_CLOSE_DELAY_MS}
        render={trigger}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        anchor={anchor}
        align="start"
        side="bottom"
        sideOffset={6}
        collisionBoundary={collisionBoundary}
        collisionPadding={hoverCollisionPadding()}
        collisionAvoidance={HOVER_COLLISION_AVOIDANCE}
        className={cn('flex flex-col overflow-hidden p-0', FILE_HOVER_POPUP_SIZE)}
      >
        {isOpen && (
          <PartBoundary>
            <FileHoverPreviewCard
              {...cardProps}
              onOpen={handleOpen}
              onOpenEntry={handleOpenEntry}
            />
          </PartBoundary>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}
