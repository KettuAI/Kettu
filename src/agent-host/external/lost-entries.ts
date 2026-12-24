// What Kettu remembers of a conversation is written at once and the thread a little later, so a crash
// can leave the thread without the last messages it is said to hold. They are told here when the
// session opens again, and read once more.

import type { ThreadState } from '@shared/thread'
import type { SessionTarget } from '../connection'
import type { ExternalChat } from './chats'
import { entryIdOf } from './entries'
import type { ExternalRead } from './types'

/** The user's message that is about to be sent, which is the last one in the thread. */
export function lastSent(thread: ThreadState): string | undefined {
  return thread.order.findLast((id) => {
    const entry = thread.byId[id]
    return entry?.kind === 'user' && !entry.external
  })
}

/** Whether the entry is there; a lost one's id may belong to one of another kind by now. */
export function holds(target: SessionTarget, entryId: string, user: boolean): boolean {
  const { hasEntry, thread } = target.context()
  const entry = thread.byId[entryId]
  return entry ? (entry.kind === 'user') === user : (hasEntry?.(entryId) ?? false)
}

/** The latest messages that were put into the thread and are not there. */
export function lostMessages(
  target: SessionTarget,
  chat: ExternalChat,
  read: ExternalRead,
): string[] {
  const lost: string[] = []
  for (const { id, kind } of read.messages.toReversed()) {
    if (!chat.seen.has(id)) continue
    if (holds(target, chat.entries.get(id) ?? entryIdOf(id), kind === 'user')) break
    lost.push(id)
  }
  return lost
}
