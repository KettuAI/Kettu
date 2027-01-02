import { useEffect, useRef, type RefObject } from 'react'
import { revealFindEntry } from '@renderer/stores/find'
import { REVEAL_TTL_MS, useRevealStore } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import type { ThreadJumps } from '../thread'
import { markFound } from './found'
import { useJumpToMessage } from './use-jump'

/**
 * Takes the thread to the message Search opened this session for, once the thread holds its
 * latest page, and marks the message for a moment. Inside the message scroller.
 */
export function RevealTarget({
  sessionId,
  viewport,
  content,
  jumps,
}: {
  sessionId: string
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  jumps: ThreadJumps
}) {
  const target = useRevealStore((s) => (s.target?.sessionId === sessionId ? s.target : null))
  const loaded = useThreadsStore((s) => Boolean(s.replicas[sessionId]?.state))
  const { jumpTo } = useJumpToMessage(sessionId, viewport, content, jumps)
  const jump = useRef(jumpTo)
  useEffect(() => {
    jump.current = jumpTo
  })

  useEffect(() => {
    if (!target || !loaded) return
    useRevealStore.setState({ target: null })
    if (Date.now() - target.at > REVEAL_TTL_MS || target.signal?.aborted) return
    const isCurrent = (allowMissing = false): boolean => {
      if (!target.pendingFolder) return true
      if (
        target.signal?.aborted ||
        useSessionsStore.getState().byId[sessionId]?.folderAsk !== 'here'
      ) {
        return false
      }
      const entry = useThreadsStore.getState().replicas[sessionId]?.state?.byId[target.entryId]
      if (!entry) return allowMissing
      return entry.kind === 'project_mcp' && entry.decision === null
    }
    if (!target.pendingFolder) revealFindEntry(sessionId, target.entryId)
    void jump.current(target, { instant: true, isCurrent }).then((arrived) => {
      if (arrived && content.current && isCurrent()) markFound(content.current, target.entryId)
    })
  }, [sessionId, target, loaded, content])

  return null
}
