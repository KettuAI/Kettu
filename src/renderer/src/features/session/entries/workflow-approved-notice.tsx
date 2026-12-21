import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ApprovedWorkflowNotice } from '@shared/thread'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { itemKey } from '@renderer/features/marketplace/model'
import { cn } from '@renderer/lib/utils'
import { openMarketplace } from '@renderer/stores/view'
import { useSessionHost } from './session-host'

/**
 * The line a Full access session leaves when its agent's tool call brought in a workflow version
 * and it was approved without asking: which version, and a link to the workflow's page.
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
  return (
    <Alert variant="success" className={cn('ks-notice py-2', className)}>
      <HugeiconsIcon icon={CheckmarkCircle02Icon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{title}</AlertTitle>
      {description && (
        <AlertDescription className="col-start-2 text-small" data-selectable="">
          {description}
        </AlertDescription>
      )}
      <AlertAction className={description ? 'top-2' : 'top-1/2 -translate-y-1/2'}>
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
    </Alert>
  )
}
