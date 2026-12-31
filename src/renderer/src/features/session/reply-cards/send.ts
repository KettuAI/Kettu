import { toast } from '@renderer/components/ui/toast'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { rememberCard, useReplyCardsStore, type CardValue } from '@renderer/stores/reply-cards'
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
  deliveredValues?: Readonly<Record<string, CardValue>>,
): void {
  const before = useReplyCardsStore.getState().byKey[key]
  const previousUnsent = before?.unsent
  const previousDelivered = before?.deliveredValues
  const updatesDelivered = deliveredValues !== undefined
  rememberCard(key, {
    unsent: undefined,
    ...(updatesDelivered ? { deliveredValues } : {}),
    ...(shown !== null ? { sent: shown, open: false } : {}),
  })
  const sentRev = useReplyCardsStore.getState().byKey[key]?.rev ?? 0
  let restoredRev: number | null = null
  // An answer such as "/api" is words, not one of the agent's commands.
  const said = text.startsWith('/') ? ` ${text}` : text
  sendSessionMessage({
    sessionId,
    content: [{ type: 'text', text: said }],
    method: 'prompt',
    place: 'reply-card',
    sent: [key, said],
    onArrived: () => {
      const current = useReplyCardsStore.getState().byKey[key]
      const clearRestored =
        restoredRev !== null &&
        current !== undefined &&
        current.restoredFromRev === sentRev &&
        (current.rev ?? 0) === restoredRev
      if (shown !== null || clearRestored) {
        rememberCard(key, {
          ...(shown !== null ? { sent: shown } : {}),
          ...(clearRestored
            ? {
                unsent: undefined,
                restoredFromRev: undefined,
                ...(updatesDelivered ? { deliveredValues } : {}),
              }
            : {}),
        })
      }
    },
  }).catch((error: unknown) => {
    const current = useReplyCardsStore.getState().byKey[key]
    const untouched = current !== undefined && (current.rev ?? 0) === sentRev
    const restoreUnsent = untouched && previousUnsent !== undefined && current.unsent === undefined
    rememberCard(key, {
      saving: undefined,
      ...(shown !== null ? { sent: undefined } : {}),
      ...(untouched && updatesDelivered ? { deliveredValues: previousDelivered } : {}),
      ...(restoreUnsent ? { unsent: previousUnsent, restoredFromRev: sentRev } : {}),
    })
    if (restoreUnsent) {
      restoredRev = useReplyCardsStore.getState().byKey[key]?.rev ?? null
    }
    toast(sendErrorMessage(error), undefined, { tone: 'warning' })
  })
}
