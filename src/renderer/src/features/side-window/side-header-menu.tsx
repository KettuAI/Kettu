// Header button for a session's side chats; its dropdown menu body loads lazily via `lazySoon`.

import { useState } from 'react'
import { Chatting01Icon } from '@hugeicons/core-free-icons'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { AwayCorner, PaneIcon } from '@renderer/features/shell/panel-button'
import { useWindowAction } from '@renderer/features/shell/window-actions'
import { drawnKey } from '@renderer/features/theme-components/hooks'
import { cn } from '@renderer/lib/utils'
import { useThreadsStore } from '@renderer/stores/threads'
import { openNewSide } from './side-actions'

const SideHeaderMenuBody = lazyPart(() =>
  import('./side-header-menu-body').then((module) => ({ default: module.SideHeaderMenuBody })),
)

export interface SideToolState {
  label: string
  open: boolean
  /** No float is open, and one of them is in a window of its own. */
  away: boolean
  floatCount: number
  hasAny: boolean
  canTidy: boolean
  running: boolean
  dot?: 'news' | 'needs'
}

/**
 * The side chat button in a session's top bar.
 * When the session has zero open or past side chats, clicking directly opens a new side chat;
 * otherwise clicking opens the lazily loaded side chat list.
 */
export function SideHeaderButton({
  sessionId,
  side,
  shortcut,
  onFocusPane,
}: {
  sessionId: string
  side: SideToolState
  shortcut?: string
  onFocusPane?: () => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [tipOpen, setTipOpen] = useState(false)
  const draw = useWindowAction()
  const old = useThreadsStore(
    (s) => (s.replicas[sessionId]?.state?.session.sideChat?.entries.length ?? 0) > 0,
  )

  const showCount = side.floatCount > 1
  const dotNode = side.dot ? (
    <span
      aria-hidden
      data-tool="side"
      className={side.dot === 'needs' ? 'kp-bar-dot kp-bar-dot--needs' : 'kp-bar-dot'}
    />
  ) : null

  const iconNode = side.running ? (
    <TurnDots phase="working" className="size-3.5 text-(--control-on)" />
  ) : (
    <PaneIcon icon={Chatting01Icon} size={16} />
  )

  const pressed = side.open || menuOpen
  const away = side.away && !menuOpen
  const hasMenu = side.hasAny || old
  const preloadMenu = () => {
    if (hasMenu) void SideHeaderMenuBody.preload().catch(() => {})
  }

  const rawButton = (
    <button
      type="button"
      aria-label={side.label}
      aria-pressed={pressed}
      data-away={away || undefined}
      className={cn('kp-tool', showCount && 'kp-tool--count')}
      onPointerEnter={preloadMenu}
      onFocus={preloadMenu}
      onClick={
        hasMenu
          ? onFocusPane
          : () => {
              onFocusPane?.()
              openNewSide(sessionId)
            }
      }
    />
  )
  const { button } = draw(
    rawButton,
    { id: 'side', place: 'page', label: side.label, pressed, mark: side.dot },
    (size = 16) => <PaneIcon icon={Chatting01Icon} size={size} />,
  )

  const buttonBody = (
    <>
      {iconNode}
      {away && <AwayCorner />}
      {showCount && <span>{side.floatCount}</span>}
      {dotNode}
    </>
  )

  const tooltipText = (
    <TooltipContent>
      <span>
        {side.label}
        {shortcut && (
          <>
            {' '}
            <span className="opacity-60">{shortcut}</span>
          </>
        )}
      </span>
    </TooltipContent>
  )

  if (!hasMenu) {
    return (
      <Tooltip key={drawnKey(button)}>
        <TooltipTrigger render={button}>{buttonBody}</TooltipTrigger>
        {tooltipText}
      </Tooltip>
    )
  }

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip key={drawnKey(button)} open={tipOpen && !menuOpen} onOpenChange={setTipOpen}>
        <TooltipTrigger render={<DropdownMenuTrigger render={button} />}>
          {buttonBody}
        </TooltipTrigger>
        {tooltipText}
      </Tooltip>
      <DropdownMenuContent align="end" className="ks-side-menu w-79.5">
        {menuOpen && (
          <PartBoundary>
            <SideHeaderMenuBody
              sessionId={sessionId}
              side={side}
              shortcut={shortcut}
              old={old}
              onClose={() => setMenuOpen(false)}
            />
          </PartBoundary>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
