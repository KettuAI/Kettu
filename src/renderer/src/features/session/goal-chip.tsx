import { useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionGoal } from '@shared/session-goal'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { useHeaderChip, type HeaderChip } from './header-chip'
import { TurnDots } from './turn-dots'

const LazyGoalPanel = lazySoon(() =>
  import('./goal-panel').then((module) => ({ default: module.GoalPanel })),
)

export function GoalStatusMark({ status }: { status: SessionGoal['status'] }) {
  return (
    <span className="ks-goal-chip__mark" aria-hidden>
      {status === 'active' ? (
        <TurnDots phase="working" className="ks-goal-chip__dots" />
      ) : status === 'complete' ? (
        <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className="ks-goal-chip__tick" />
      ) : (
        <i className="ks-goal-chip__dot" />
      )}
    </span>
  )
}

/** Lazy-loaded 356 px Goal popover body, shared by GoalChip and SessionHeaderOverflow. */
export function GoalChipPopoverContent({
  sessionId,
  goal,
  open,
  onClose,
}: {
  sessionId: string
  goal: SessionGoal
  open: boolean
  onClose: () => void
}) {
  return (
    <PartBoundary>
      <LazyGoalPanel sessionId={sessionId} goal={goal} open={open} onClose={onClose} />
    </PartBoundary>
  )
}

/**
 * Top-bar Goal status chip for Kimi Code native goals. Opens a 356 px popover showing the
 * objective, completion criteria or budget progress meter, live metrics, and goal actions.
 */
export function GoalChip({ sessionId, goal }: { sessionId: string; goal: SessionGoal }) {
  const { t } = useTranslation('session')
  const draw = useHeaderChip()
  const [open, setOpen] = useState(false)

  const statusText = t(`goalChip.status.${goal.status}`)
  const label = t('goalChip.chipLabel', { status: statusText, objective: goal.objective })
  const count =
    goal.status === 'active' && goal.turnsUsed > 0
      ? t('goalChip.activeTurns', { count: goal.turnsUsed })
      : statusText
  const tone =
    goal.status === 'active' ? 'running' : goal.status === 'complete' ? 'ended' : 'waiting'
  const look: HeaderChip = { id: 'goal', label, tone, text: goal.objective, count }
  const mark = <GoalStatusMark status={goal.status} />

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={label}
        data-testid="goal-chip-trigger"
        data-status={goal.status}
        className="ks-chip ks-goal-chip app-region-no-drag"
        render={draw(<button type="button" />, look, mark)}
      >
        {mark}
        <span className="ks-chip__text ks-goal-chip__text">{goal.objective}</span>
        <span className="ks-goal-chip__status">{count}</span>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        alignOffset={0}
        sideOffset={8}
        collisionPadding={8}
        className="ks-goal-pop app-region-no-drag"
      >
        {open && (
          <GoalChipPopoverContent
            sessionId={sessionId}
            goal={goal}
            open={open}
            onClose={() => setOpen(false)}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
