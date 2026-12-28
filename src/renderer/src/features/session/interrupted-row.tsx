import { useState } from 'react'
import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionInterrupted } from '@shared/thread'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { remoteSessionActionError } from '@renderer/lib/remote-session-compat'
import { dismissInterruptedSession, resumeInterruptedSession } from '@renderer/stores/sessions'
import { StateRow } from './tray-state'
import { TurnDots } from './turn-dots'

/**
 * The tray's row for a session that was running when Kettu restarted, updated or exited. It never
 * runs on its own: the user continues or dismisses it.
 */
export function InterruptedRow({
  sessionId,
  interrupted,
  canResume,
}: {
  sessionId: string
  interrupted: SessionInterrupted
  /** False when the session cannot start a turn now, such as a missing worktree or a disabled agent. */
  canResume: boolean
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
        : interrupted.hostOnly
          ? 'view.interrupted.titleHost'
          : 'view.interrupted.titleRestart'
  const noteKey = interrupted.waitingForUser
    ? 'view.interrupted.noteWaiting'
    : interrupted.scheduled
      ? 'view.interrupted.noteScheduled'
      : 'view.interrupted.note'

  const handleContinue = () => {
    if (busy || !canResume) return
    setResuming(true)
    setError(null)
    void resumeInterruptedSession(sessionId)
      .then((result) => {
        if (!result.resumed) setResuming(false)
      })
      .catch((cause: unknown) => {
        setError(remoteSessionActionError('sessions.resumeInterrupted', sessionId, cause))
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
    <StateRow
      kind="interrupted"
      tone="amber"
      data-state="interrupted"
      data-interrupted-banner=""
      data-interrupted-reason={interrupted.reason}
      mark={<Glyph icon={AlertCircleIcon} size={15} />}
      title={t(titleKey)}
      note={t(noteKey)}
      error={error}
      hint={`${t(titleKey)} · ${error ?? t(noteKey)}`}
      busy={busy}
      actions={[
        {
          id: 'dismiss',
          label: t('view.interrupted.dismiss'),
          variant: 'ghost',
          disabled: busy,
          onPress: handleDismiss,
          own: { 'data-interrupted-dismiss': '' },
        },
        ...(canResume
          ? [
              {
                id: 'continue',
                label: t(resuming ? 'view.interrupted.continuing' : 'view.interrupted.continue'),
                variant: 'amber' as const,
                main: true,
                disabled: busy,
                onPress: handleContinue,
                lead: resuming && <TurnDots phase="thinking" className="ks-row__dots" />,
                own: { 'data-interrupted-continue': '' },
              },
            ]
          : []),
      ]}
    />
  )
}
