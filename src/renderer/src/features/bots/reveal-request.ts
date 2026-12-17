import type { BotRequest } from '@shared/bots'
import type { ThreadEntry } from '@shared/thread'
import { revealMessage } from '@renderer/stores/reveal'
import { loadThrough, useThreadsStore } from '@renderer/stores/threads'

// How long a chat just opened may take to load its latest page before the jump is given up.
const LOAD_WAIT_MS = 10_000

/** The card a request has in a chat's thread: what it waits on, its delivery, its notice or its row. */
function requestCard(
  byId: Record<string, ThreadEntry>,
  request: Pick<BotRequest, 'id'>,
): string | null {
  let delivery: string | null = null
  let notice: string | null = null
  let row: string | null = null
  for (const entry of Object.values(byId)) {
    if (entry.kind === 'bot_delivery' && entry.requestId === request.id) delivery = entry.id
    else if (entry.kind === 'bot_notice' && entry.requestId === request.id) notice = entry.id
    else if (
      (entry.kind === 'bot_receipt' && entry.jobs.some((job) => job.requestId === request.id)) ||
      (entry.kind === 'bot_dispatch' && entry.requestId === request.id)
    ) {
      row = entry.id
    }
  }
  return delivery ?? notice ?? row
}

function loadedCard(sessionId: string, request: Pick<BotRequest, 'id'>): string | null {
  const byId = useThreadsStore.getState().replicas[sessionId]?.state?.byId
  return byId ? requestCard(byId, request) : null
}

function threadLoaded(sessionId: string): Promise<boolean> {
  const loaded = (): boolean => Boolean(useThreadsStore.getState().replicas[sessionId]?.state)
  if (loaded()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (value: boolean): void => {
      clearTimeout(timer)
      stop()
      resolve(value)
    }
    const timer = setTimeout(() => done(false), LOAD_WAIT_MS)
    const stop = useThreadsStore.subscribe(() => {
      if (loaded()) done(true)
    })
  })
}

/**
 * Jumps the chat `sessionId` to the card of `request`, through the thread's own jump, which loads
 * older pages and stops following the latest output. Call before showing the chat, so a chat
 * that opens with the card already loaded opens on it.
 */
export async function revealBotRequest(
  sessionId: string,
  request: Pick<BotRequest, 'id' | 'escalatedEntryId' | 'escalatedSessionId'>,
): Promise<void> {
  if (request.escalatedEntryId && request.escalatedSessionId === sessionId) {
    revealMessage({ sessionId, entryId: request.escalatedEntryId, pos: null })
    return
  }
  let entryId = loadedCard(sessionId, request)
  if (!entryId) {
    if (!(await threadLoaded(sessionId))) return
    entryId = loadedCard(sessionId, request)
  }
  // A card older than the loaded pages: page back in bounded chunks and stop as soon as found.
  if (
    !entryId &&
    (await loadThrough(sessionId, 0, () => loadedCard(sessionId, request) !== null))
  ) {
    entryId = loadedCard(sessionId, request)
  }
  if (entryId) revealMessage({ sessionId, entryId, pos: null })
}
