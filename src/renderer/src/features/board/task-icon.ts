import {
  Clock01Icon,
  ComputerTerminal01Icon,
  Timer02Icon,
  ViewIcon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import type { BackgroundTaskView } from '@shared/thread'

/** The icon a running background task carries on the board and in the live dock. */
export function taskIcon(task: Pick<BackgroundTaskView, 'kind' | 'schedule'>) {
  if (task.schedule?.mode === 'timer') return Timer02Icon
  if (task.schedule?.mode === 'cron') return Clock01Icon
  if (task.kind === 'monitor') return ViewIcon
  if (task.kind === 'workflow') return WorkflowSquare01Icon
  return ComputerTerminal01Icon
}
