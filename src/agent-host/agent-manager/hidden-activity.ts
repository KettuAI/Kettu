// Counts active hidden sessions per live runtime so idle stops and idle restarts wait for them.

import type { HiddenRuntime } from '../reports'
import type { AgentRuntime, AgentSessionHooks } from './deps'
import type { Slot } from './slot'

const activeHidden = new WeakMap<AgentRuntime, Set<symbol>>()
/** Where hidden sessions were opened since `anyHiddenSession` last found none there. */
const hiddenSlots = new Set<Slot>()

/** Active hidden sessions currently running on `slot`'s live runtime. */
export function hiddenSessionCount(slot: Slot): number {
  return slot.runtime ? (activeHidden.get(slot.runtime)?.size ?? 0) : 0
}

/** Whether any agent works in a hidden session, as for a title or a commit message. */
export function anyHiddenSession(): boolean {
  for (const slot of hiddenSlots) {
    if (hiddenSessionCount(slot) > 0) return true
    hiddenSlots.delete(slot)
  }
  return false
}

/** Connected user sessions plus active hidden sessions running on `slot`. */
export function liveSessionCount(slot: Slot, hooks: AgentSessionHooks): number {
  return hooks.liveSessions(slot.id) + hiddenSessionCount(slot)
}

/** Active user sessions (excluding un-adopted prepared drafts) plus active hidden sessions. */
export function activeSessionCount(slot: Slot, hooks: AgentSessionHooks): number {
  return (hooks.activeSessions ?? hooks.liveSessions)(slot.id) + hiddenSessionCount(slot)
}

/** Busy user sessions plus active hidden sessions running on `slot`. */
export function busySessionCount(slot: Slot, hooks: AgentSessionHooks): number {
  return (hooks.busySessions ?? hooks.liveSessions)(slot.id) + hiddenSessionCount(slot)
}

/** Tracks one hidden session on `runtime` until released, notifying `onChange` on each transition. */
export function trackHiddenSession(
  slot: Slot,
  runtime: AgentRuntime,
  onChange: () => void,
): () => void {
  if (slot.runtime !== runtime) return () => {}
  let active = activeHidden.get(runtime)
  if (!active) {
    active = new Set<symbol>()
    activeHidden.set(runtime, active)
  }
  const token = Symbol('hidden-session')
  active.add(token)
  hiddenSlots.add(slot)
  onChange()
  let released = false
  return () => {
    if (released) return
    released = true
    if (!active.delete(token)) return
    if (slot.runtime !== runtime) return
    onChange()
  }
}

/** Runs `work` while holding an active hidden-session lease on `runtime`. */
export async function withHiddenSession<T>(
  runtime: Pick<HiddenRuntime, 'beginHiddenSession'>,
  work: () => Promise<T>,
): Promise<T> {
  const release = runtime.beginHiddenSession?.()
  try {
    return await work()
  } finally {
    release?.()
  }
}

/** Opens a hidden session, runs `work` with its id, and closes it while holding the runtime active. */
export function runInHiddenSession<T>(
  runtime: AgentRuntime,
  cwd: string,
  kind: 'limits' | 'options',
  work: (sessionId: string) => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  return withHiddenSession(runtime, async () => {
    let openedSessionId: string | null = null
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const run = async (): Promise<T> => {
      const { sessionId } = await runtime.connection.newSession(cwd, { hidden: kind })
      if (timedOut) {
        void runtime.connection.closeSession(sessionId).catch(() => {})
        throw new Error(`Hidden ${kind} session timed out`)
      }
      openedSessionId = sessionId
      return await work(sessionId)
    }

    const active = run()
    try {
      if (!timeoutMs || timeoutMs <= 0) return await active
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          active.catch(() => {})
          reject(new Error(`Hidden ${kind} session timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      })
      return await Promise.race([active, timeout])
    } finally {
      if (timer) clearTimeout(timer)
      if (openedSessionId !== null) {
        if (timedOut) {
          void runtime.connection.closeSession(openedSessionId).catch(() => {})
        } else {
          await runtime.connection.closeSession(openedSessionId).catch(() => {})
        }
      }
    }
  })
}
