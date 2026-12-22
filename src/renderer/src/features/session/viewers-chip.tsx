import { ViewIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useHeaderChip } from './header-chip'
import { useSessionViewers, type SessionViewersState } from './use-session-viewers'

/**
 * In the top bar, the other devices that have the session in front right now, the first by name
 * and all of them in the tooltip; nothing while the session's host is not connected.
 */
export function ViewersChip({
  sessionId,
  projectPath,
  viewersState: providedState,
}: {
  sessionId: string
  projectPath: string
  viewersState?: SessionViewersState | null
}) {
  const ownState = useSessionViewers(sessionId, projectPath)
  const state = providedState !== undefined ? providedState : ownState
  const chip = useHeaderChip()
  if (!state) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={chip(
          <span
            role="img"
            aria-label={state.allLabel}
            className="ks-chip ks-viewers-chip app-region-no-drag"
          />,
          { id: 'viewers', label: state.allLabel, count: String(state.names.length) },
          (size = 13) => (
            <HugeiconsIcon icon={ViewIcon} strokeWidth={1.9} aria-hidden size={size} />
          ),
        )}
      >
        <HugeiconsIcon
          icon={ViewIcon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.25 shrink-0"
        />
        <span className="ks-chip__text ks-chip__full">{state.shortText}</span>
        <span aria-hidden className="ks-chip__num ks-chip__short tabular">
          {state.names.length}
        </span>
      </TooltipTrigger>
      <TooltipContent>{state.allLabel}</TooltipContent>
    </Tooltip>
  )
}
