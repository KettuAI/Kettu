import { NOT_QUEUED } from '@shared/agent-host'
import { errorCode } from '@renderer/lib/host'
import { catchUpSession, useThreadsStore } from '@renderer/stores/threads'

/** How long an action's outcome waits for the queue to catch up with the host. */
const CATCH_UP_MS = 2_000

/** Reads the session's queue again; false when the host does not answer in time. */
export async function refreshQueue(sessionId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), CATCH_UP_MS)
  })
  try {
    return await Promise.race([catchUpSession(sessionId), late])
  } finally {
    clearTimeout(timer)
  }
}

function saysNotQueued(error: unknown): boolean {
  if (errorCode(error) !== 'not_found') return false
  const { data } = error as { data?: unknown }
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { reason?: unknown }).reason === NOT_QUEUED
  )
}

/**
 * Awaits a request about one queued message. False when the message had already left the queue,
 * sent or taken out, which is no error. Any other failure is thrown once the queue is up to date,
 * so a change the request made before it failed does not clear the error it is shown with.
 */
export async function settleQueuedRequest(
  sessionId: string,
  itemId: string,
  request: Promise<unknown>,
): Promise<boolean> {
  try {
    await request
    return true
  } catch (error) {
    const refreshed = await refreshQueue(sessionId)
    if (saysNotQueued(error)) return false
    // Older hosts give no reason: the message is gone when the session answers without it.
    if (refreshed && errorCode(error) === 'not_found') {
      const queue = useThreadsStore.getState().replicas[sessionId]?.state?.session.queue
      if (queue && !queue.some((item) => item.id === itemId)) return false
    }
    throw error
  }
}
