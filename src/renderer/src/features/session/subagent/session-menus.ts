import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { SessionView } from '@shared/thread'
import { errorMessage, host } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

/** What names a session's models: its agent, the provider it is on and its options. */
export interface SessionMenus {
  agentId: SessionView['agentId'] | null
  provider: SessionView['provider'] | null
  config: SessionView['config']
}

interface Read {
  /** The session's update time when it was read; null after a read that failed. */
  updatedAt: number | null
  menus: SessionMenus
}

const NONE: SessionMenus = { agentId: null, provider: null, config: [] }
const READS_KEPT = 50
/** A position past the end of any thread, so the read brings no entries. */
const PAST_END = 2 ** 31 - 1

const reads = new Map<string, Read>()
const reading = new Set<string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

async function readMenus(sessionId: string, updatedAt: number | null): Promise<void> {
  const kept = reads.get(sessionId)
  if (reading.has(sessionId) || (kept?.updatedAt != null && kept.updatedAt === updatedAt)) return
  reading.add(sessionId)
  let next: Read = { updatedAt: null, menus: kept?.menus ?? NONE }
  try {
    const { session } = await host('sessions.snapshot', { sessionId, from: PAST_END })
    next = {
      updatedAt,
      menus: {
        agentId: session.agentId,
        provider: session.provider ?? null,
        config: session.config,
      },
    }
  } catch (error) {
    console.warn(`Could not read the options of session ${sessionId}: ${errorMessage(error)}`)
  }
  reading.delete(sessionId)
  reads.delete(sessionId)
  reads.set(sessionId, next)
  // The oldest read goes first: a Map keeps the order of insertion.
  for (const id of reads.keys()) {
    if (reads.size <= READS_KEPT) break
    reads.delete(id)
  }
  for (const listener of listeners) listener()
}

/**
 * What names the models of a session, from its loaded thread, else read once without its entries;
 * null until then, so a raw model id does not turn into a name.
 */
export function useSessionMenus(sessionId: string): SessionMenus | null {
  const loaded = useThreadsStore((s) => !!s.replicas[sessionId]?.state)
  const agentId = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.agentId ?? null)
  const provider = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.provider ?? null)
  const config = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.config)
  const read = useSyncExternalStore(subscribe, () => reads.get(sessionId))
  useEffect(() => {
    if (!sessionId || loaded) return
    void readMenus(sessionId, useSessionsStore.getState().byId[sessionId]?.updatedAt ?? null)
  }, [sessionId, loaded])
  return useMemo(
    () => (loaded ? { agentId, provider, config: config ?? [] } : (read?.menus ?? null)),
    [loaded, agentId, provider, config, read],
  )
}
