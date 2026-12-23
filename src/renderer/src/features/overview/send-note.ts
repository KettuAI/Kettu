import { host, sessionHost } from '@renderer/lib/host'
import { sendOnce } from '@renderer/lib/send-once'

/** Sends a line written on Overview to the session it is about, once however often it is retried. */
export function sendNote(
  sessionId: string,
  text: string,
  onArrived?: (text: string) => void,
): Promise<void> {
  return sendOnce({
    place: 'overview',
    hostId: sessionHost(sessionId),
    scope: sessionId,
    sent: text,
    send: (requestId) =>
      host('sessions.prompt', { sessionId, content: [{ type: 'text', text }], requestId }),
    onArrived: () => onArrived?.(text),
  })
}
