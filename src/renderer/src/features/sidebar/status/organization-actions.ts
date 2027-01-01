import { ArrowTurnBackwardIcon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionOrganizationReceipt } from '@shared/session-organization'
import { isSettled, supportsSettle } from '@shared/session-organization'
import { toast, undoToast } from '@renderer/components/ui/toast'
import { quietStatusPreview } from './preview-intent'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { hostSupportsSessionOrganization } from '@renderer/stores/hosts'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'

/** Whether the session can be settled or moved back to active from this window now. */
export function canOrganize(summary: SessionSummary | undefined): summary is SessionSummary {
  return (
    summary !== undefined &&
    supportsSettle(summary) &&
    hostSupportsSessionOrganization(hostOfSession(summary))
  )
}

/**
 * Settles the sessions, or moves them back to active, with a toast whose Undo puts each back as it
 * was, as long as nothing else changed it on the way. A session already where it was asked to go
 * is left alone.
 */
export async function organizeSessions(ids: readonly string[], settled: boolean): Promise<void> {
  const { byId } = useSessionsStore.getState()
  const picked = ids.flatMap((id) => {
    const summary = byId[id]
    return canOrganize(summary) && isSettled(summary) !== settled ? [summary] : []
  })
  if (picked.length === 0) return
  // Rows move now and again once the host answers, under a pointer that may not have moved.
  quietStatusPreview()
  const results = await Promise.allSettled(
    picked.map((summary) =>
      host('sessions.settle', {
        sessionId: summary.id,
        settled,
        expectedRevision: summary.organizationRevision ?? 0,
      }),
    ),
  )
  const receipts: SessionOrganizationReceipt[] = []
  let failure: unknown = null
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failure ??= result.reason
      return
    }
    // A remote host answers with its own id; the window keeps the one it names that host's by.
    if (result.value.operationId !== null) {
      receipts.push({ ...result.value, sessionId: picked[index]!.id })
    }
  })
  quietStatusPreview()
  if (receipts.length === 0) {
    if (failure !== null) toast(errorMessage(failure), undefined, { tone: 'warning' })
    return
  }
  const first = picked.find((summary) => summary.id === receipts[0]!.sessionId)
  const title =
    receipts.length === 1 && first
      ? i18n.t(settled ? 'sidebar:status.settledTitle' : 'sidebar:status.activeTitle', {
          title: sessionTitle(first),
        })
      : i18n.t(settled ? 'sidebar:status.settledCount' : 'sidebar:status.activeCount', {
          count: receipts.length,
        })
  undoToast(
    {
      title,
      ...(failure !== null ? { description: errorMessage(failure) } : {}),
    },
    {
      label: i18n.t('sidebar:row.undo'),
      onClick: () => void undoOrganization(receipts),
    },
    { icon: settled ? CheckmarkCircle02Icon : ArrowTurnBackwardIcon },
  )
}

async function undoOrganization(receipts: readonly SessionOrganizationReceipt[]): Promise<void> {
  quietStatusPreview()
  const results = await Promise.allSettled(
    receipts.map((receipt) =>
      host('sessions.undoOrganization', {
        sessionId: receipt.sessionId,
        operationId: receipt.operationId!,
        expectedRevision: receipt.revision,
      }),
    ),
  )
  quietStatusPreview()
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
}
