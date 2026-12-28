import { toast } from '@renderer/components/ui/toast'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { rememberCard } from '@renderer/stores/reply-cards'
import { sendSessionMessage } from '../send-with-switch'

/**
 * Sends what the user pressed on a card as their message. The card folds to `shown` at once, and
 * opens again when the message did not go; it stays as it is when `shown` is null.
 */
export function sendFromCard(
  sessionId: string,
  key: string,
  text: string,
  shown: string | null,
): void {
  if (shown !== null) rememberCard(key, { sent: shown, open: false })
  // An answer such as "/api" is words, not one of the agent's commands.
  const said = text.startsWith('/') ? ` ${text}` : text
  sendSessionMessage({
    sessionId,
    content: [{ type: 'text', text: said }],
    method: 'prompt',
    place: 'reply-card',
    sent: [key, said],
    onArrived: () => {
      if (shown !== null) rememberCard(key, { sent: shown })
    },
  }).catch((error: unknown) => {
    rememberCard(key, { saving: undefined, ...(shown !== null ? { sent: undefined } : {}) })
    toast(sendErrorMessage(error), undefined, { tone: 'warning' })
  })
}
