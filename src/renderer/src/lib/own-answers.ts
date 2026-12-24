// Which waiting requests this window answered itself. A request that stops waiting without being
// here was handled somewhere else: on another device, in another window, or by running out of time.

/** How long after the host took an answer its request may still be on the way out of the page. */
const LANDS_WITHIN_MS = 10_000

const answered = new Map<string, number>()

export const requestKey = (requestId: string) => `request:${requestId}`
export const entryKey = (sessionId: string, entryId: string) => `entry:${sessionId}:${entryId}`
export const suggestionKey = (id: string) => `suggestion:${id}`
export const inboxKey = (id: string) => `inbox:${id}`
export const deliveryKey = (requestId: string) => `delivery:${requestId}`
export const reminderKey = (sessionId: string) => `reminder:${sessionId}`
export const channelReplyKey = (replyId: string) => `reply:${replyId}`

// Answers to a thread's card whose names do not say `answer`.
const ENTRY_ANSWERS = new Set([
  'computer.declineSetup',
  'fileAccess.completeFallback',
  'fileAccess.decline',
  'fileAccess.dismissFallback',
  'fileAccess.pickFile',
  'genui.dismiss',
  'genui.submit',
])

function answeredKey(method: string, params: unknown): string | null {
  if (typeof params !== 'object' || params === null) return null
  const given = params as Record<string, unknown>
  const keyed = (name: string, key: (id: string) => string) => {
    const id = given[name]
    return typeof id === 'string' ? key(id) : null
  }
  switch (method) {
    case 'permissions.respond':
      return keyed('requestId', requestKey)
    case 'workflows.answerSuggestion':
      return keyed('id', suggestionKey)
    case 'agentInbox.answer':
    case 'agentInbox.archive':
    case 'agentInbox.later':
      return keyed('id', inboxKey)
    case 'bots.deliveryAction':
      return keyed('requestId', deliveryKey)
    case 'bots.channelReplyAnswer':
      return keyed('replyId', channelReplyKey)
    case 'reminders.cancel':
    case 'reminders.complete':
    case 'reminders.set':
      return keyed('sessionId', reminderKey)
  }
  if (!ENTRY_ANSWERS.has(method) && !/\.answer(?:[A-Z]|$)/.test(method)) return null
  const { sessionId } = given
  return typeof sessionId === 'string' ? keyed('entryId', (id) => entryKey(sessionId, id)) : null
}

/** Counts `key` as answered here while `request` is on its way and shortly after it was taken. */
export function noteOwnAnswer<T>(key: string, request: Promise<T>): Promise<T> {
  const now = performance.now()
  for (const [other, until] of answered) if (until < now) answered.delete(other)
  answered.set(key, Infinity)
  request.then(
    () => answered.set(key, performance.now() + LANDS_WITHIN_MS),
    // It failed, or somebody else had answered first.
    () => answered.delete(key),
  )
  return request
}

/** Notes a request to the host when it answers something that waits for the user. */
export function noteHostRequest<T>(
  method: string,
  params: unknown,
  request: Promise<T>,
): Promise<T> {
  const key = answeredKey(method, params)
  return key === null ? request : noteOwnAnswer(key, request)
}

export function isOwnAnswer(key: string): boolean {
  return (answered.get(key) ?? 0) >= performance.now()
}
