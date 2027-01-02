// A session's composer before its conversation is read. The user can write at once; what the
// composer has to know of the session to send, and the controls that show it, come with the session.

import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { DraftAttachment } from '@renderer/stores/attachments'
import { useThreadsStore } from '@renderer/stores/threads'
import { useSteadySummary } from '../session-head'
import type { ComposerSessionSlice } from './composer-state'
import type { BoxText } from './use-prompt-box'

/** What the session list says of a session that is not read yet, as the composer takes it. */
export function useOpeningSession(sessionId: string | null): ComposerSessionSlice | null {
  const summary = useSteadySummary(sessionId)
  const failed = useThreadsStore(
    (s) => sessionId !== null && s.replicas[sessionId]?.status === 'error',
  )
  return useMemo(
    () =>
      summary
        ? {
            opening: failed ? 'failed' : 'reading',
            id: summary.id,
            origin: summary.origin,
            agentId: summary.agentId,
            projectPath: summary.projectPath,
            // An agent that starts for the session keeps nobody from writing to it meanwhile.
            status: summary.status === 'starting' ? 'closed' : summary.status,
            heldOutside: undefined,
            waitingBackground: summary.phase === 'waiting_background',
            parentId: summary.parentId,
            title: summary.title,
            commands: [],
            config: [],
            bot: summary.bot,
            pendingProvider: null,
            provider: summary.provider,
            role: null,
            suggestion: null,
            rewound: null,
            hasOptimisticSending: false,
            turnStartedAt: null,
            subagentModel: undefined,
            subagentCanCancel: undefined,
          }
        : null,
    [summary, failed],
  )
}

/**
 * A message sent to a session that still opens. It stays in the box and goes once the session is
 * there, or as the user leaves it. A change of the text or the attachments takes it back, and so
 * does a session that cannot be read.
 */
export function useSendOnOpen({
  opening,
  source,
  attachments,
  send,
}: {
  opening: ComposerSessionSlice['opening']
  source: BoxText
  attachments: readonly DraftAttachment[]
  /** `secondary`: it was sent with the other send key. */
  send: (secondary: boolean) => void
}): { held: boolean; hold: (secondary: boolean) => void } {
  const message = useRef<{ text: string; keys: string; secondary: boolean } | null>(null)
  const keys = attachments.map((item) => item.key).join(' ')
  // The attachments of the message that waits; null while none does.
  const [held, setHeld] = useState<string | null>(null)
  if (held !== null && (held !== keys || opening !== 'reading')) setHeld(null)
  const go = useEffectEvent(send)
  useEffect(
    () =>
      source.subscribe(() => {
        if (message.current === null || message.current.text === source.text) return
        message.current = null
        setHeld(null)
      }),
    [source],
  )
  useEffect(() => {
    const waiting = message.current
    if (waiting === null || (opening === 'reading' && waiting.keys === keys)) return
    message.current = null
    if (opening === null && waiting.keys === keys) go(waiting.secondary)
  }, [opening, keys])
  useEffect(
    () => () => {
      const waiting = message.current
      message.current = null
      if (waiting) go(waiting.secondary)
    },
    [],
  )
  const hold = (secondary: boolean) => {
    message.current = { text: source.text, keys, secondary }
    setHeld(keys)
  }
  return { held: held !== null, hold }
}
