import { useState } from 'react'
import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ApprovedWorkflowNotice } from '@shared/thread'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { itemKey } from '@renderer/features/marketplace/model'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { openMarketplace } from '@renderer/stores/view'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { useSessionHost } from './session-host'

/**
 * The line a Full access session leaves when its agent's tool call brought in a workflow version
 * and it was approved without asking: which version, a link to the workflow's page and, for one
 * the session saved to the library, Undo, which removes it again.
 */
export function WorkflowApprovedNotice({
  sessionId,
  title,
  description,
  workflow,
  className,
}: {
  sessionId: string
  title: string
  description?: string
  workflow: ApprovedWorkflowNotice
  className?: string
}) {
  const { t } = useTranslation('session')
  const { hostId } = useSessionHost(sessionId)
  const library = useHostWorkflows(hostId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Once the library is read, a workflow no longer in it was undone here or removed since.
  const gone =
    library.loaded && !library.error && !library.entries.some((entry) => entry.id === workflow.id)
  const undo = () => {
    setBusy(true)
    setError(null)
    hostAt(hostId, 'workflows.remove', { workflowId: workflow.id })
      .then(() => useWorkflowsStore.getState().load(hostId))
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false))
  }
  const hasDetail = Boolean(description || error || gone)
  return (
    <Alert variant="success" className={cn('ks-notice py-2', className)}>
      <HugeiconsIcon icon={CheckmarkCircle02Icon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{title}</AlertTitle>
      {description && (
        <AlertDescription className="col-start-2 text-small" data-selectable="">
          {description}
        </AlertDescription>
      )}
      {gone && (
        <AlertDescription className="col-start-2 text-small">
          {t('thread.workflowRemoved')}
        </AlertDescription>
      )}
      {error && (
        <AlertDescription className="col-start-2 text-small text-danger">{error}</AlertDescription>
      )}
      {!gone && (
        <AlertAction
          className={cn('flex gap-1.5', hasDetail ? 'top-2' : 'top-1/2 -translate-y-1/2')}
        >
          {workflow.saved && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={undo}>
              {t('thread.undoWorkflow')}
            </Button>
          )}
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              openMarketplace({
                item: itemKey({ kind: 'workflow', id: workflow.id }),
                tab: 'installed',
                ...(hostId !== null ? { hostId } : {}),
              })
            }
          >
            {t('thread.openWorkflow')}
          </Button>
        </AlertAction>
      )}
    </Alert>
  )
}
