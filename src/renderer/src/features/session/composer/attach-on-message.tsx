import { useEffect, useRef } from 'react'
import { host } from '@renderer/lib/host'
import { useBoxText, type BoxText } from './use-prompt-box'

const ATTACH_AGAIN_MS = 60_000
const attachAsked = new Map<string, number>()

/**
 * Asks the host to attach a session whose agent was let go, as the user starts writing to it, so
 * the message need not wait for the agent to start. The host does it only for an agent that gains
 * from it, and lets the agent go again when no message follows.
 */
function attachWhileTyping(sessionId: string): void {
  const now = Date.now()
  if (now - (attachAsked.get(sessionId) ?? -Infinity) < ATTACH_AGAIN_MS) return
  attachAsked.set(sessionId, now)
  // The send attaches it all the same, and says what failed.
  host('sessions.attachEarly', { sessionId }).catch(() => {})
}

/** Attaches a closed session as a message is started, not as it opens with a draft in it. */
export function AttachOnMessage({
  box,
  read,
  attaches,
  opening,
  sessionId,
}: {
  box: { source: BoxText }
  read: (text: string) => boolean
  attaches: boolean
  /** The session is not here yet, so a message started now counts once it is. */
  opening: boolean
  sessionId: string
}) {
  const holds = useBoxText(box, read)
  const held = useRef(holds)
  useEffect(() => {
    if (opening) return
    const began = holds && !held.current
    held.current = holds
    if (began && attaches) attachWhileTyping(sessionId)
  }, [holds, attaches, opening, sessionId])
  return null
}
