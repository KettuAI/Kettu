import { useState } from 'react'
import { Clock01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { failedTurnRetryContent, isLatestLimitContinueNotice } from '@shared/thread'
import { retryTurn } from '@renderer/app/actions'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { limitPhrase, resetTime } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { openProvidersSettings } from '@renderer/stores/agent-providers'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { FailedActions } from '../session-states'

/**
 * Retry and Report a problem under the notice of a failed turn, while it ends the latest turn and
 * the session is free. Retry sends the turn's message again under its own entry (or continues in
 * place when the loaded page was cut after the turn's opening prompt).
 */
export function FailedTurnActions({
  sessionId,
  entryId,
  error,
}: {
  sessionId: string
  entryId: string
  /** What the report carries as the error. */
  error: string
}) {
  const content = useThreadsStore((s) => failedTurnRetryContent(s.replicas[sessionId], entryId))
  const agentId = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.agentId)
  const hostId = useSessionsStore((s) => {
    const summary = s.byId[sessionId]
    return summary ? hostOfSession(summary) : null
  })
  const [retrying, setRetrying] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  if (!content) return null
  const retry = () => {
    setRetrying(true)
    setFailed(null)
    // Held after a success: the actions go once the turn that starts reaches the replica.
    retryTurn(sessionId, content).catch((e: unknown) => {
      setFailed(errorMessage(e))
      setRetrying(false)
    })
  }
  return (
    <>
      <FailedActions
        className="col-start-2 mt-2 min-w-0"
        onRetry={retry}
        retrying={retrying}
        report={{ hostId, sessionId, ...(agentId ? { agentId } : {}) }}
        origin="turn"
        error={error}
      />
      {failed && (
        <p className="col-start-2 mt-1 min-w-0 text-small wrap-anywhere text-danger">{failed}</p>
      )}
    </>
  )
}

/**
 * Actions under a protocol conversion failure notice: "Use another provider" and "Retry".
 */
export function ProtocolConversionFailedActions({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation(['session', 'common'])
  const content = useThreadsStore((s) => failedTurnRetryContent(s.replicas[sessionId], entryId))
  const [retrying, setRetrying] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  if (!content) return null
  const retry = (): void => {
    setRetrying(true)
    setFailed(null)
    retryTurn(sessionId, content).catch((e: unknown) => {
      setFailed(errorMessage(e))
      setRetrying(false)
    })
  }
  const useAnotherProvider = (): void => {
    const trigger = document.querySelector<HTMLElement>('[data-model-picker-trigger]')
    if (trigger) {
      trigger.click()
      return
    }
    openProvidersSettings()
  }
  return (
    <>
      <div className="col-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
        <Button type="button" size="compact" onClick={useAnotherProvider}>
          {t('protocolConversion.useAnotherProvider')}
        </Button>
        <Button type="button" size="compact" variant="outline" disabled={retrying} onClick={retry}>
          {retrying ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <HugeiconsIcon
              icon={RefreshIcon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-start"
            />
          )}
          {t('common:actions.retry')}
        </Button>
      </div>
      {failed && (
        <p className="col-start-2 mt-1 min-w-0 text-small wrap-anywhere text-danger">{failed}</p>
      )}
    </>
  )
}

/**
 * Under the notice of a turn that a used-up plan window stopped: when Kettu sends the session a
 * message to carry on, or that the user stopped it. Only the thread's last error notice shows it.
 */
export function LimitContinueLine({ sessionId, entryId }: { sessionId: string; entryId: string }) {
  const { t } = useTranslation('session')
  const lastTurn = useSessionsStore((s) => s.byId[sessionId]?.lastTurn)
  const latest = useThreadsStore((s) =>
    isLatestLimitContinueNotice(s.replicas[sessionId]?.state, entryId),
  )
  const [stopping, setStopping] = useState(false)
  const at = lastTurn?.reason === 'limit' ? lastTurn.continuesAt : undefined
  if (!latest || at === undefined) return null
  const limit = lastTurn?.limit ? limitPhrase(lastTurn.limit) : ''
  const planned = typeof at === 'number'
  const statusText = planned
    ? limit
      ? t('continueLimit.plannedWithLimit', { time: resetTime(at), limit })
      : t('continueLimit.planned', { time: resetTime(at) })
    : t('continueLimit.off')
  const stop = (): void => {
    setStopping(true)
    host('sessions.cancelContinue', { sessionId })
      .catch(() => toast(t('continueLimit.cancelFailed')))
      .finally(() => setStopping(false))
  }
  return (
    <div
      className={cn(
        'col-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-small',
        planned ? 'text-foreground' : 'text-secondary',
      )}
    >
      <span className="inline-flex min-w-0 items-start gap-1.5" data-selectable="">
        <HugeiconsIcon
          icon={Clock01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0"
        />
        <span className={cn('min-w-0 wrap-anywhere tabular', planned && 'font-medium')}>
          {statusText}
        </span>
      </span>
      {planned && (
        <Button type="button" variant="outline" size="xs" disabled={stopping} onClick={stop}>
          {t('continueLimit.cancel')}
        </Button>
      )}
    </div>
  )
}
