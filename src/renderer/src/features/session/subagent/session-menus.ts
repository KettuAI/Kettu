import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { createSessionMenusCache, type SessionMenus } from '@shared/session-menus-cache'
import { errorMessage, host } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

export type { SessionMenus }

/** A position past the end of any thread, so the read brings no entries. */
const PAST_END = 2 ** 31 - 1

const cache = createSessionMenusCache({
  async fetch(sessionId) {
    const { session } = await host('sessions.snapshot', { sessionId, from: PAST_END })
    return {
      agentId: session.agentId,
      provider: session.provider ?? null,
      config: session.config,
    }
  },
  onError(sessionId, error) {
    console.warn(`Could not read the options of session ${sessionId}: ${errorMessage(error)}`)
  },
})

/**
 * What names the models of a session, from its loaded thread, else read once without its entries;
 * null until then, so a raw model id does not turn into a name.
 */
export function useSessionMenus(sessionId: string): SessionMenus | null {
  const loaded = useThreadsStore((s) => !!s.replicas[sessionId]?.state)
  const agentId = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.agentId ?? null)
  const provider = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.provider ?? null)
  const config = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.config)
  const updatedAt = useSessionsStore((s) =>
    sessionId ? (s.byId[sessionId]?.updatedAt ?? null) : null,
  )
  const subscribe = useCallback(
    (listener: () => void) => cache.subscribe(sessionId, listener),
    [sessionId],
  )
  const getSnapshot = useCallback(() => cache.get(sessionId), [sessionId])
  const read = useSyncExternalStore(subscribe, getSnapshot)

  useEffect(() => {
    if (!sessionId || loaded) return
    return cache.retain(sessionId)
  }, [sessionId, loaded])

  useEffect(() => {
    if (!sessionId || loaded) return
    cache.request(sessionId, updatedAt)
  }, [sessionId, loaded, updatedAt])

  return useMemo(
    () => (loaded ? { agentId, provider, config: config ?? [] } : read),
    [loaded, agentId, provider, config, read],
  )
}
