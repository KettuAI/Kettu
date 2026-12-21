import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import type { SessionSummary } from '@shared/agent-host'
import { settleSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sessionTitle } from '@renderer/stores/sessions'
import { markReturning } from './row-exit'
import { settle } from './session-menu-model'

/**
 * Settles one or more sessions and shows an Undo toast matching the archive toast pattern.
 * Unsettling from Undo returns every settled session to the active list.
 */
export function settleWithUndo(summaries: readonly SessionSummary[]): void {
  if (summaries.length === 0) return
  const ids = summaries.map((summary) => summary.id)
  const singleTitle =
    summaries.length === 1
      ? i18n.t('sidebar:row.settled', { title: sessionTitle(summaries[0]!) })
      : i18n.t('sidebar:row.settledCount', { count: summaries.length })
  void settle(ids, (id) => settleSession(id, true)).then(({ done, errors }) => {
    const failure = errors.length > 0 ? errorMessage(errors[0]) : null
    if (done.length === 0) {
      if (failure) toast(failure)
      return
    }
    const label = failure
      ? i18n.t('sidebar:row.settledSome', { done: done.length, total: ids.length, error: failure })
      : done.length === 1 && summaries.length === 1
        ? singleTitle
        : i18n.t('sidebar:row.settledCount', { count: done.length })
    toast(
      label,
      {
        label: i18n.t('sidebar:row.undo'),
        onClick: () => {
          markReturning(done)
          void settle(done, (id) => settleSession(id, false)).then(({ errors: failed }) => {
            if (failed.length > 0) toast(errorMessage(failed[0]))
          })
        },
      },
      { icon: CheckmarkCircle02Icon },
    )
  })
}
