// What the task's row and page change on its host.

import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { TaskSummary } from '@shared/workflow'
import { Archive01Icon } from '@hugeicons/core-free-icons'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage, host } from '@renderer/lib/host'
import { useTasksStore } from '@renderer/stores/tasks'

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
    const view = await host('tasks.update', { taskId, ...change })
    useTasksStore.getState().receive(view, useTasksStore.getState().hosts[taskId] ?? null)
  } catch (error) {
    toast(errorMessage(error))
    throw error
  }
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
