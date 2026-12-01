import { useEffect, useRef, type RefObject } from 'react'
import { revealFindEntry } from '@renderer/stores/find'
import { REVEAL_TTL_MS, useRevealStore } from '@renderer/stores/reveal'
import { useThreadsStore } from '@renderer/stores/threads'
import type { ThreadJumps } from '../thread'
import { useJumpToMessage } from './use-jump'

// How long the message Search went to stays marked.
const FOUND_MS = 1800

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
    if (Date.now() - target.at > REVEAL_TTL_MS) return
    revealFindEntry(sessionId, target.entryId)
    void jump
      .current({ entryId: target.entryId, pos: target.pos }, { instant: true })
      .then((arrived) => {
        if (!arrived || !content.current) return
        const escaped = CSS.escape(target.entryId)
        const direct = content.current.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
        const nested = direct
          ? null
          : content.current.querySelector<HTMLElement>(`[data-entry-id="${escaped}"]`)
        const message =
          direct ??
          (nested && typeof nested.closest === 'function'
            ? nested.closest<HTMLElement>('[data-message-id]')
            : null) ??
          nested
        if (!message) return
        message.dataset.found = ''
        setTimeout(() => {
          delete message.dataset.found
        }, FOUND_MS)
      })
  }, [sessionId, target, loaded, content])

  return null
}
