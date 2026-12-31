import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import type { TaskStepSummary } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { sendInboxNote } from '@renderer/features/inbox/send-note'
import { stepSessionId } from '@renderer/features/tasks/model'
import { errorMessage } from '@renderer/lib/host'
import { RunFold } from './workflow-run-view'

/** Answers not sent yet, by the step's session, so scrolling away or folding the card keeps them. */
const drafts = new Map<string, string>()

/**
 * The field that opens under a step asking something: its words go to the step's session, as a
 * message written there would. `onDone` hears whether an answer was sent.
 */
export function StepAnswer({
  step,
  sessionId,
  name,
  open,
  onDone,
}: {
  step: Pick<TaskStepSummary, 'hostId'>
  sessionId: string
  name: string
  open: boolean
  onDone: (sent: boolean) => void
}) {
  const { t } = useTranslation(['session', 'common'])
  const field = useRef<HTMLTextAreaElement>(null)
  const [ime] = useState(createImeCompositionGuard)
  const [text, setText] = useState(() => drafts.get(sessionId) ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (open) field.current?.focus({ preventScroll: true })
  }, [open])
  const write = (next: string) => {
    setText(next)
    if (next) drafts.set(sessionId, next)
    else drafts.delete(sessionId)
  }
  const send = async () => {
    const answer = text.trim()
    if (!answer || busy) return
    setBusy(true)
    setError(null)
    try {
      await sendInboxNote(stepSessionId(sessionId, step.hostId), answer)
      write('')
      onDone(true)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="ks-flow__reply">
      <RunFold open={open}>
        <div className="ks-flow__reply-body">
          <textarea
            ref={field}
            rows={1}
            value={text}
            readOnly={busy}
            aria-label={t('workflow.run.answerField', { step: name })}
            placeholder={t('workflow.run.answerField', { step: name })}
            onChange={(event) => write(event.target.value)}
            onCompositionStart={() => ime.onCompositionStart()}
            onCompositionEnd={() => ime.onCompositionEnd()}
            onKeyDown={(event) => {
              const key = event.nativeEvent
              if (shouldSubmitOnEnterKeyDown(key, { imeGuard: ime })) {
                event.preventDefault()
                void send()
              } else if (key.key === 'Escape' && !key.isComposing) {
                event.stopPropagation()
                onDone(false)
              }
            }}
          />
          {error && (
            <p role="alert" className="ks-card-error">
              {error}
            </p>
          )}
          <div className="ks-flow__reply-acts">
            <Button size="compact" variant="ghost" disabled={busy} onClick={() => onDone(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button size="compact" disabled={busy || !text.trim()} onClick={() => void send()}>
              {t('workflow.run.send')}
            </Button>
          </div>
        </div>
      </RunFold>
    </li>
  )
}
