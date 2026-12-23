import { useSessionHost } from '@renderer/features/session/entries/session-host'
import { textSubject, useSlotActions } from './slot-actions'
import { SlotButtons } from './slot-buttons'

/** Plugins' actions on one message, at the end of its toolbar's buttons, and their menu items. */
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
  const place = { hostId, subject: () => textSubject(text()), sessionId }
  const actions = useSlotActions('message.action', { ...place, facts: { from, on: 'message' } })
  const items = useSlotActions('menu.item', { ...place, facts: { in: 'message' } })
  return <SlotButtons bar="message" actions={actions} items={items} />
}
