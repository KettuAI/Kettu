// Lightweight startup gate for the docked Request Bar. Stays mounted in the sidebar so
// pending requests appear immediately, while lazy-loading the bar body and RequestCard
// only when a request is actually waiting or the card / undo bar is active.

import { hasOwnBlockingTaskNeed } from '@shared/home-inbox'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useSessionsStore, waitingSessionSummaries } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'
import { useInboxUiStore } from './inbox-store'

const LazyRequestBarBody = lazyPart(() => import('./request-bar-body'))

export function RequestBar({
  variant = 'activity',
}: {
  variant?: 'activity' | 'classic' | 'narrow'
}) {
  const isOverviewPageOpen = useViewStore((s) => s.main.kind === 'overview' && !s.settings.open)
  const overviewTab = useOverviewUiStore((s) => s.tab)
  const isOverviewTabOpen = isOverviewPageOpen && overviewTab === 'overview'
  const hasWaitingSessions = useSessionsStore((s) => waitingSessionSummaries(s.byId).length > 0)
  const hasWaitingTasks = useTasksStore((s) => {
    for (const task of Object.values(s.summaries)) {
      if (hasOwnBlockingTaskNeed(task)) return true
    }
    return false
  })
  const open = useInboxUiStore((s) => s.requestCardOpen)
  const hasUndo = useInboxUiStore((s) => s.requestCardHasUndo)

  if (isOverviewTabOpen && !open && !hasUndo) return null
  if (!hasWaitingSessions && !hasWaitingTasks && !open && !hasUndo) return null

  return (
    <PartBoundary>
      <LazyRequestBarBody variant={variant} />
    </PartBoundary>
  )
}
