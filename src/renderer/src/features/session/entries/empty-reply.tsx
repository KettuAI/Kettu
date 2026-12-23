import { useRef, useState } from 'react'
import { InformationCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { emptyReplyPrompt, emptyReplyRetry } from '@shared/empty-reply'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { errorCode, host, sessionHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { sendErrorMessage, sendOnce } from '@renderer/lib/send-once'
import { cn } from '@renderer/lib/utils'
import { sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { lastUserEntryId } from '../turn-phase'
import { useEntryAnimation } from '../use-thread'

/**
 * Under a turn that ended normally though the agent gave nothing: says so, and while the turn is
 * the latest, **Retry** sends its message again. Kettu never does so by itself, since a turn of
 * long thinking costs much of a plan.
 */
export function EmptyReply({
  sessionId,
  endId,
  replyId,
}: {
  sessionId: string
  endId: string
  /** The last message of the turn's reply, which most often tells at once that it is not empty. */
  replyId?: string
}) {
  const { t } = useTranslation('session')
  const animation = useEntryAnimation(sessionId, endId)
  const empty = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    if (!state) return false
    const reply = replyId === undefined ? undefined : state.byId[replyId]
    if (reply?.kind === 'agent' && reply.markdown.trim() !== '') return false
    const prompt = emptyReplyPrompt(state, endId)
    if (!prompt) return false
    // The latest turn is still open while its background work runs, and can go on with a reply.
    return !state.session.waitingBackground || lastUserEntryId(state) !== prompt.id
  })
  const retryable = useThreadsStore((s) => {
    const state = empty ? s.replicas[sessionId]?.state : null
    return !!state && emptyReplyRetry(state, endId) !== null
  })
  const archived = useSessionsStore((s) => sessionArchived(s.byId, sessionId))
  const [error, setError] = useState<string | null>(null)
  if (!empty) return null
  const offered = retryable && !archived
  return (
    <Alert role="status" className={cn('ks-notice my-1 py-2', animation)}>
      <HugeiconsIcon icon={InformationCircleIcon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{t('thread.emptyReply.title')}</AlertTitle>
      {offered && error && (
        <AlertDescription className="col-start-2 text-small">{error}</AlertDescription>
      )}
      {offered && (
        <AlertAction className={error ? 'top-2' : 'top-1/2 -translate-y-1/2'}>
          <Retry sessionId={sessionId} endId={endId} onError={setError} />
        </AlertAction>
      )}
    </Alert>
  )
}

function Retry({
  sessionId,
  endId,
  onError,
}: {
  sessionId: string
  endId: string
  onError: (error: string | null) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const free = useThreadsStore((s) => {
    const session = s.replicas[sessionId]?.state?.session
    return !!session && !session.heldOutside && ['ready', 'closed'].includes(session.status)
  })
  const [sending, setSending] = useState(false)
  // At once, where the state would let a second press of the same frame through.
  const pressed = useRef(false)
  const retry = () => {
    if (pressed.current) return
    pressed.current = true
    setSending(true)
    onError(null)
    const language = i18n.language || undefined
    // Held after a success: the button goes once the turn that starts reaches the replica.
    sendOnce({
      place: 'empty-reply',
      hostId: sessionHost(sessionId),
      scope: sessionId,
      sent: endId,
      send: (requestId) =>
        host('sessions.retryEmpty', {
          sessionId,
          entryId: endId,
          ...(language ? { language } : {}),
          requestId,
        }),
      onArrived: () => onError(null),
    }).catch((e: unknown) => {
      onError(
        errorCode(e) === 'unknown_method'
          ? t('session:thread.emptyReply.hostTooOld')
          : sendErrorMessage(e),
      )
      pressed.current = false
      setSending(false)
    })
  }
  return (
    <Button size="xs" variant="outline" disabled={sending || !free} onClick={retry}>
      {t('common:actions.retry')}
    </Button>
  )
}
