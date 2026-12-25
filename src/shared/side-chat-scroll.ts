// Scroll-to-bottom decision for the side-chat rail: follows newly sent user questions by last
// entry ID (independent of the 50-entry retention cap) without pulling away readers scrolled up
// while an answer streams.

export interface SideChatScrollInput {
  /** Last entry ID seen on the previous layout pass for this session; null on initial open. */
  prevLastId: string | null
  /** Last entry ID currently rendered; null when empty. */
  lastId: string | null
  /** True when the user just initiated a side question from this client. */
  userSentPending: boolean
  /** True when the scroll container is already within the bottom follow threshold. */
  nearBottom: boolean
}

export interface SideChatScrollDecision {
  scroll: boolean
  cancelReturn: boolean
  consumeUserSent: boolean
  nextLastId: string | null
}

/**
 * Decides whether the side-chat scroll container should jump to the bottom on a layout pass.
 */
export function decideSideChatScroll(input: SideChatScrollInput): SideChatScrollDecision {
  const { prevLastId, lastId, userSentPending, nearBottom } = input
  if (lastId === null) {
    return { scroll: false, cancelReturn: false, consumeUserSent: false, nextLastId: null }
  }
  if (prevLastId === null) {
    return {
      scroll: true,
      cancelReturn: false,
      consumeUserSent: userSentPending,
      nextLastId: lastId,
    }
  }
  if (lastId !== prevLastId && userSentPending) {
    return { scroll: true, cancelReturn: true, consumeUserSent: true, nextLastId: lastId }
  }
  return { scroll: nearBottom, cancelReturn: false, consumeUserSent: false, nextLastId: lastId }
}
