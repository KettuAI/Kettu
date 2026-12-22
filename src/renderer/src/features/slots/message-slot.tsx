import { useSessionHost } from '@renderer/features/session/entries/session-host'
import { textSubject, useSlotActions } from './slot-actions'
import { SlotButtons } from './slot-buttons'

/** Plugins' actions on one message, at the end of its toolbar's buttons. */
export function MessageSlot({
  sessionId,
  from,
  text,
}: {
  sessionId: string
  from: 'user' | 'agent'
  /** The message's text, read when an action is clicked. */
  text: () => string
}) {
  const { hostId } = useSessionHost(sessionId)
  const actions = useSlotActions('message.action', {
    hostId,
    facts: { from, on: 'message' },
    subject: () => textSubject(text()),
    sessionId,
  })
  return <SlotButtons bar="message" actions={actions} />
}
