// Messages Claude Code holds for its next step. It says when it reads one; until then a stop takes
// the message back, and the end of its process loses it, so the host has to know which it was.

import type { PromptOptions } from '../connection'
import type { Query } from './sdk'

const unread = new WeakMap<object, Map<string, (read: boolean) => void>>()

function settle(session: object, uuid: string, read: boolean): void {
  const held = unread.get(session)
  const told = held?.get(uuid)
  held?.delete(uuid)
  told?.(read)
}

/** Tells the host what becomes of a message that waits for a step; returns the message's uuid. */
export function followSteer(session: object, uuid: string, options?: PromptOptions): string {
  if ((!options?.betweenSteps && !options?.quickReply) || !options.read) return uuid
  const held = unread.get(session) ?? new Map<string, (read: boolean) => void>()
  unread.set(session, held)
  options.read(new Promise((resolve) => held.set(uuid, resolve)))
  return uuid
}

/** Claude Code read them: it repeats a message as it does, and names those a result answers. */
export function steersRead(session: object, uuids: readonly (string | undefined)[]): void {
  for (const uuid of uuids) if (uuid) settle(session, uuid, true)
}

/** Bind a pending promotion to its own read promise, even if a later turn reuses the uuid. */
export function bindSteer(session: object, uuid: string): (read: boolean) => void {
  const resolve = unread.get(session)?.get(uuid)
  return (read) =>
    unread.get(session)?.get(uuid) === resolve ? settle(session, uuid, read) : resolve?.(read)
}

const waiting = (session: object): string[] => [...(unread.get(session)?.keys() ?? [])]

/** A turn that ran to its end took every message in, also with a version that tells of none. */
export function turnSettled(
  session: object,
  turn: { cancelled: boolean; pendingSteers: Set<string> },
  skip?: ReadonlySet<string>,
): void {
  if (!turn.cancelled) {
    const uuids = skip?.size ? waiting(session).filter((uuid) => !skip.has(uuid)) : waiting(session)
    steersRead(session, uuids)
  }
  turn.pendingSteers.clear()
}

/** Takes back, before a stop, what Claude Code would go on with after it; it reads what it keeps. */
export function withdrawSteers(session: object, query: Query): void {
  for (const uuid of waiting(session)) {
    const withdrawn = query.cancelAsyncMessage?.(uuid) ?? Promise.resolve(false)
    withdrawn.then(
      (cancelled) => settle(session, uuid, !cancelled),
      () => {},
    )
  }
}

/** The process ended, and what it had not read with it. */
export function loseSteers(session: object): void {
  for (const uuid of waiting(session)) settle(session, uuid, false)
}
