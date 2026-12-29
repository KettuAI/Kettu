import { host } from '@renderer/lib/host'
import { sendSessionMessage } from '@renderer/features/session/send-with-switch'

/**
 * Sends a line written in Inbox to the session it belongs to, once however often it is retried.
 * Routes through `sendSessionMessage` so staged agent switches and provider handoffs are honored,
 * queues via `sessions.queue` otherwise so replies reach both idle sessions and turns already
 * running, then attempts `sessions.steer` when queued so steering agents receive the line
 * immediately while non-steering agents keep it visibly queued.
 */
export async function sendInboxNote(
  sessionId: string,
  text: string,
  onArrivedOrOptions?:
    ((text: string) => void) | { onArrived?: (text: string) => void; unarchive?: boolean },
): Promise<void> {
  const onArrived =
    typeof onArrivedOrOptions === 'function' ? onArrivedOrOptions : onArrivedOrOptions?.onArrived
  const unarchive =
    typeof onArrivedOrOptions === 'object' ? onArrivedOrOptions.unarchive : undefined
  const result = await sendSessionMessage({
    sessionId,
    content: [{ type: 'text', text }],
    method: 'queue',
    place: 'overview',
    sent: text,
    ...(unarchive !== undefined ? { unarchive } : {}),
    onArrived: () => onArrived?.(text),
  })
  if (result?.itemId) {
    // Once queued, a failed steer (agent cannot steer, turn already finished, or item already
    // drained) leaves the line safely in the queue rather than losing it.
    await host('sessions.steer', { sessionId, itemId: result.itemId }).catch(() => {})
  }
}
