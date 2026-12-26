import { host, sessionHost } from '@renderer/lib/host'
import { sendOnce } from '@renderer/lib/send-once'

/**
 * Sends a line written in Inbox to the session it belongs to, once however often it is retried.
 * Queues via `sessions.queue` so replies reach both idle sessions and turns already running (such
 * as right after answering a permission), then attempts `sessions.steer` when queued so steering
 * agents receive the line immediately while non-steering agents keep it visibly queued.
 */
export async function sendInboxNote(
  sessionId: string,
  text: string,
  onArrived?: (text: string) => void,
): Promise<void> {
  const result = await sendOnce({
    place: 'overview',
    hostId: sessionHost(sessionId),
    scope: sessionId,
    sent: text,
    send: (requestId) =>
      host('sessions.queue', { sessionId, content: [{ type: 'text', text }], requestId }),
    onArrived: () => onArrived?.(text),
  })
  if (result?.itemId) {
    // Once queued, a failed steer (agent cannot steer, turn already finished, or item already
    // drained) leaves the line safely in the queue rather than losing it.
    await host('sessions.steer', { sessionId, itemId: result.itemId }).catch(() => {})
  }
}
