// Room in a composer for the attachments of a message that comes back to it to be edited, whether
// from the queue or from the thread. It is checked before the host is asked, so a message that does
// not fit stays where it is, and again once the host answered, since the draft may have changed.

import { queuedAttachmentOverflow } from '@shared/composer-attachments'
import type { UserContent } from '@shared/thread'
import { useThreadsStore } from '@renderer/stores/threads'
import { draftAttachmentCount } from './attachments'

/** What messages on their way back take, by draft, so two at once do not count the same room. */
const awaited = new Map<string, number>()

function addAwaited(draft: string, delta: number): void {
  const next = (awaited.get(draft) ?? 0) + delta
  if (next > 0) awaited.set(draft, next)
  else awaited.delete(draft)
}

/** How many attachments must leave the draft before `incoming` more fit. */
export function attachmentsOver(draft: string, incoming: number): number {
  return queuedAttachmentOverflow(draftAttachmentCount(draft) + (awaited.get(draft) ?? 0), incoming)
}

export interface AwaitedRoom {
  /** Gives up the room held for the message; it may be called more than once. */
  release(): void
  /** Gives up the room, and tells how many of the `incoming` that came do not fit now. */
  settle(incoming: number): number
}

/** Holds room for a message's attachments until the host gave it back. */
export function awaitAttachments(draft: string, incoming: number): AwaitedRoom {
  addAwaited(draft, incoming)
  let held = true
  const release = () => {
    if (held) addAwaited(draft, -incoming)
    held = false
  }
  return {
    release,
    settle: (came) => {
      release()
      return queuedAttachmentOverflow(draftAttachmentCount(draft), came)
    },
  }
}

/**
 * How many attachments a message of the thread gives back when it is edited: the host adds each
 * picture and file of it again. 0 when the message is not loaded, which the check after covers.
 */
export function sentAttachmentCount(sessionId: string, entryId: string): number {
  const entry = useThreadsStore.getState().replicas[sessionId]?.state?.byId[entryId]
  if (entry?.kind !== 'user') return 0
  const comesBack = (part: UserContent) =>
    part.type === 'ref' && (part.ref.kind === 'attachment' || part.ref.kind === 'image')
  return entry.content.filter(comesBack).length
}
