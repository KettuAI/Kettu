import type { TFunction } from 'i18next'
import { archiveSession, unarchiveSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'

const inFlightFinished = new Set<string>()

/**
 * Archives the finished sessions `ids` together, and says how many it archived in one toast whose
 * Undo brings them all back. Overlapping triggers skip sessions already being archived.
 */
export function archiveFinishedSessions(ids: readonly string[], t: TFunction<'sidebar'>): void {
  const targets = [...new Set(ids)].filter((id) => id.length > 0 && !inFlightFinished.has(id))
  if (targets.length === 0) return
  for (const id of targets) inFlightFinished.add(id)
  void Promise.allSettled(targets.map((id) => archiveSession(id, true)))
    .then((results) => {
      const done: string[] = []
      let firstError: string | null = null
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') done.push(targets[idx]!)
        else if (firstError === null) firstError = errorMessage(res.reason)
      })
      if (done.length === 0) {
        if (firstError) toast(firstError, undefined, { tone: 'warning' })
        return
      }
      const message = firstError
        ? t('row.archivedSome', { done: done.length, total: targets.length, error: firstError })
        : t('project.archivedFinished', { count: done.length })
      toast(
        message,
        {
          label: t('project.archivedFinishedUndo'),
          onClick: () => {
            void Promise.allSettled(done.map((id) => unarchiveSession(id))).then((undoRes) => {
              const failed = undoRes.find(
                (item): item is PromiseRejectedResult => item.status === 'rejected',
              )
              if (failed) toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
            })
          },
        },
        firstError ? { tone: 'warning' } : undefined,
      )
    })
    .finally(() => {
      for (const id of targets) inFlightFinished.delete(id)
    })
}
