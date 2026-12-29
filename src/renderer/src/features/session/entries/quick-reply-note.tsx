import { useState } from 'react'
import { FlashIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { UserQuickReply } from '@shared/quick-reply'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { dispatchInterruptSteer } from '@renderer/lib/remote-session-compat'
import { Markdown } from '../markdown'
import { ReplyContext } from '../markdown/live'
import { EntryIdContext, SessionIdContext } from '../media/grants'

/**
 * Short immediate reply shown under a steered user message while the main turn keeps running.
 * Distinct from main-turn assistant prose, with an "Interrupt now" action while the main turn
 * has not yet read the message.
 */
export function QuickReplyNote({
  sessionId,
  entryId,
  quickReply,
}: {
  sessionId: string
  entryId: string
  quickReply: UserQuickReply
}) {
  const { t } = useTranslation('session')
  const [interrupting, setInterrupting] = useState(false)
  const text = quickReply.text?.trim() ?? ''
  const pendingRead = quickReply.pendingRead === true
  const pendingReply = quickReply.pendingReply === true

  if (!text && !pendingRead && !pendingReply) return null

  const interruptNow = async (): Promise<void> => {
    if (interrupting || !pendingRead) return
    setInterrupting(true)
    try {
      await dispatchInterruptSteer(sessionId, entryId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setInterrupting(false)
    }
  }

  return (
    <div
      className="ks-quick-reply"
      data-kettu-slot="quick-reply"
      data-pending={pendingRead ? '' : undefined}
    >
      <div className="ks-quick-reply__head">
        <span className="ks-quick-reply__label">
          <HugeiconsIcon
            icon={FlashIcon}
            aria-hidden
            strokeWidth={1.9}
            className="size-3 shrink-0"
          />
          <span>{t('quickReply.label')}</span>
          {pendingRead && (
            <>
              <span aria-hidden>·</span>
              <span className="ks-quick-reply__status">{t('quickReply.waitingMain')}</span>
            </>
          )}
        </span>
        {pendingRead && (
          <button
            type="button"
            className="ks-quick-reply__interrupt"
            disabled={interrupting}
            onClick={() => void interruptNow()}
          >
            {interrupting && (
              <Spinner
                className="size-3 shrink-0"
                aria-hidden
                role={undefined}
                aria-label={undefined}
              />
            )}
            <span>{t('quickReply.interruptNow')}</span>
          </button>
        )}
      </div>
      {text ? (
        <div className="ks-quick-reply__body" data-search-body="" data-selectable="">
          <SessionIdContext value={sessionId}>
            <EntryIdContext value={entryId}>
              <ReplyContext value={sessionId}>
                <Markdown markdown={text} streaming={false} bareJson />
              </ReplyContext>
            </EntryIdContext>
          </SessionIdContext>
        </div>
      ) : (
        pendingReply && (
          <div className="ks-quick-reply__pending">
            <Spinner
              className="size-3 shrink-0"
              aria-hidden
              role={undefined}
              aria-label={undefined}
            />
            <span>{t('quickReply.replying')}</span>
          </div>
        )
      )}
    </div>
  )
}
