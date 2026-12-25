// How a message built from comments reads in a session's queue.

/** How a message of comments reads in the queue: how many, and the text or else the first one. */
export interface QueuedComments {
  count: number
  text: string
}

/** The most characters of a queued message's comment summary. */
export const QUEUED_COMMENTS_TEXT = 500

export function isQueuedComments(value: unknown): value is QueuedComments {
  if (typeof value !== 'object' || value === null) return false
  const { count, text } = value as Record<string, unknown>
  return (
    typeof count === 'number' &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    typeof text === 'string' &&
    text.length > 0 &&
    text.length <= QUEUED_COMMENTS_TEXT
  )
}
