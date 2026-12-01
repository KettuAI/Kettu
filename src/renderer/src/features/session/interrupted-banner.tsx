import { useState } from 'react'
import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionInterrupted } from '@shared/thread'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { dismissInterruptedSession, resumeInterruptedSession } from '@renderer/stores/sessions'
import { TurnDots } from './turn-dots'

/**
 * Restrained Kettu-native banner shown above the composer when a session was interrupted while
 * running during a Kettu restart, update, or unexpected exit. Never auto-runs: the user chooses
 * explicitly whether to continue or dismiss.
 */
export function InterruptedBanner({
  sessionId,
  interrupted,
  canResume,
  className,
}: {
  sessionId: string
  interrupted: SessionInterrupted
  /** False when the session cannot immediately start a turn (e.g. missing worktree or disabled agent). */
  canResume: boolean
  className?: string
}) {
  const { t } = useTranslation('session')
  const [resuming, setResuming] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busy = resuming || dismissing

  const titleKey =
    interrupted.reason === 'update'
      ? 'view.interrupted.titleUpdate'
      : interrupted.reason === 'crash'
        ? 'view.interrupted.titleCrash'
        : 'view.interrupted.titleRestart'
  const bodyKey = interrupted.waitingForUser
    ? 'view.interrupted.bodyWaiting'
    : 'view.interrupted.body'

  const handleContinue = () => {
    if (busy || !canResume) return
    setResuming(true)
    setError(null)
    void resumeInterruptedSession(sessionId)
      .then((result) => {
        if (!result.resumed) setResuming(false)
      })
      .catch((cause: unknown) => {
        setError(errorMessage(cause))
        setResuming(false)
      })
  }

  const handleDismiss = () => {
    if (busy) return
    setDismissing(true)
    setError(null)
    void dismissInterruptedSession(sessionId).catch((cause: unknown) => {
      setError(errorMessage(cause))
      setDismissing(false)
    })
  }

  return (
    <Alert
      variant="warning"
      data-interrupted-banner=""
      data-interrupted-reason={interrupted.reason}
      className={cn('py-2.5', className)}
    >
      <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{t(titleKey)}</AlertTitle>
      <AlertDescription>{t(bodyKey)}</AlertDescription>
      {error && (
        <AlertDescription className="col-start-2 text-danger" data-interrupted-error="">
          {error}
        </AlertDescription>
      )}
      <div className="col-start-2 mt-2 flex flex-wrap items-center gap-1.5">
        {canResume && (
          <Button
            size="xs"
            data-interrupted-continue=""
            disabled={busy}
            onClick={handleContinue}
            className="gap-1.5"
          >
            {resuming && <TurnDots phase="thinking" />}
            <span>{t(resuming ? 'view.interrupted.continuing' : 'view.interrupted.continue')}</span>
          </Button>
        )}
        <Button
          size="xs"
          variant="outline"
          data-interrupted-dismiss=""
          disabled={busy}
          onClick={handleDismiss}
        >
          {t('view.interrupted.dismiss')}
        </Button>
      </div>
    </Alert>
  )
}
