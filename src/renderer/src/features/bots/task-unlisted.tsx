import { useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { retryTaskLists, useTaskAbsence } from '@renderer/stores/task-absence'

/** A Bot's workflow task that is on no list: its list loads, failed, its computer is away, or it is gone. */
export function TaskUnlisted({ taskId }: { taskId: string }) {
  const { t } = useTranslation(['bots', 'tasks'])
  const absence = useTaskAbsence(taskId)
  useLayoutEffect(() => retryTaskLists(taskId), [taskId])
  if (absence.kind === 'gone') return <div className="kbp-none">{t('tasks.gone')}</div>
  if (absence.kind === 'loading') {
    return (
      <div className="kbp-td">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-24" />
      </div>
    )
  }
  return (
    <div className="kbp-none-v">
      <span>{t('tasks:page.unavailable')}</span>
      <span>{absence.kind === 'away' ? t('tasks:page.hostAway') : absence.error}</span>
      {absence.kind === 'failed' && (
        <Button size="sm" variant="outline" onClick={() => retryTaskLists(taskId)}>
          {t('tasks:page.retry')}
        </Button>
      )}
    </div>
  )
}
