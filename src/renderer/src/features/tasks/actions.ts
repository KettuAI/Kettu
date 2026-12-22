// What the task's row and page change on its host.

import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { TaskSummary } from '@shared/workflow'
import { Archive01Icon } from '@hugeicons/core-free-icons'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { useTasksStore } from '@renderer/stores/tasks'
import { taskRowStatus } from './model'

type TaskChange = {
  title?: string
  pinned?: boolean
  archived?: boolean
  unread?: boolean
  permissionMode?: WorkflowPermissionMode
}

/** Changes the task on its host and takes the view it returns; a failure shows as a toast. */
export async function updateTask(taskId: string, change: TaskChange): Promise<void> {
  try {
    await useTasksStore
      .getState()
      .request(taskHost(taskId), () => host('tasks.update', { taskId, ...change }))
  } catch (error) {
    toast(errorMessage(error))
    throw error
  }
}

/**
 * Takes back the user's own unread mark on a task they just opened. A wait or a failure that hides
 * the mark keeps it, to show once that is dealt with.
 */
export function noteTaskOpened(taskId: string): void {
  const task = useTasksStore.getState().summaries[taskId]
  if (!task?.manualUnread) return
  const { waiting, failed } = taskRowStatus(task, [], false)
  if (waiting === 0 && !failed) void updateTask(taskId, { unread: false }).catch(() => {})
}

/** Archives or brings back one of several tasks; the caller reports a failure with the rest. */
export async function setTaskArchived(taskId: string, archived: boolean): Promise<void> {
  await useTasksStore
    .getState()
    .request(taskHost(taskId), () => host('tasks.update', { taskId, archived }))
}

/** Archives with a toast that undoes it. */
export function archiveTask(task: TaskSummary): void {
  void updateTask(task.id, { archived: true }).then(
    () =>
      toast(
        i18n.t('tasks:menu.archived', { title: task.title }),
        {
          label: i18n.t('sidebar:row.undo'),
          onClick: () => void updateTask(task.id, { archived: false }).catch(() => {}),
        },
        { icon: Archive01Icon },
      ),
    () => {},
  )
}
