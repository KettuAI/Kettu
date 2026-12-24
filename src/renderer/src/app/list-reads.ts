// The lists the window reads when a connection to a host opens. A read that fails while the
// connection stays open is tried again until it works, and the sidebar says so meanwhile.

import { create } from 'zustand'
import { KeepTrying } from '@renderer/lib/keep-trying'

/** Sessions and projects, the agents, and what menus do without until it is read. */
type ListKind = 'lists' | 'agents' | 'options' | 'order'

const KINDS: readonly ListKind[] = ['lists', 'agents', 'options', 'order']

/** By host id, with '' for the host this window belongs to: its lists that could not be read. */
export const useListReads = create<{ failed: Record<string, readonly ListKind[]> }>()(() => ({
  failed: {},
}))

const tries = new KeepTrying()

const hostKey = (hostId: string | null): string => hostId ?? ''

const taskKey = (hostId: string | null, kind: ListKind): string => `${kind}:${hostKey(hostId)}`

function setFailed(hostId: string | null, kind: ListKind, failed: boolean): void {
  useListReads.setState((state) => {
    const before = state.failed[hostKey(hostId)] ?? []
    if (before.includes(kind) === failed) return state
    const now = failed ? [...before, kind] : before.filter((item) => item !== kind)
    const next = { ...state.failed, [hostKey(hostId)]: now }
    if (now.length === 0) delete next[hostKey(hostId)]
    return { failed: next }
  })
}

/** Reads one of a host's lists until it works; the promise settles after the first try. */
export function readList(
  hostId: string | null,
  kind: ListKind,
  read: (current: () => boolean) => Promise<unknown>,
  told: { done?: () => void; failed?: () => void } = {},
): Promise<void> {
  const shown = kind === 'lists' || kind === 'agents'
  return tries.start(taskKey(hostId, kind), read, {
    done: () => {
      setFailed(hostId, kind, false)
      told.done?.()
    },
    failed: (error) => {
      console.warn(`Could not read the ${kind} of host ${hostId ?? 'this window'}`, error)
      if (shown) setFailed(hostId, kind, true)
      told.failed?.()
    },
  })
}

/** Whether a list of the host could not be read, and is still being tried. */
export function listFailed(hostId: string | null, kind: ListKind): boolean {
  return useListReads.getState().failed[hostKey(hostId)]?.includes(kind) === true
}

/** Reads what is missing of a host now, as its Retry asks. */
export async function retryLists(hostId: string | null): Promise<void> {
  await Promise.all(KINDS.map((kind) => tries.now(taskKey(hostId, kind))))
}

/** The connection to the host ended, or the host is gone: nothing of it is read any more. */
export function stopLists(hostId: string | null): void {
  for (const kind of KINDS) {
    tries.stop(taskKey(hostId, kind))
    setFailed(hostId, kind, false)
  }
}
