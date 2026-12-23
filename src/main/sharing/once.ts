// Sends a request that must never be sent twice. Chromium sends a request again by itself, a POST
// too, when a connection it kept open from an earlier request closes without an answer, up to three
// times in all. It never does so on a new connection, so each request here gets one.

import type { ProxyConfig } from 'electron'
import type { Fetch } from './kettu'

/** What this needs of an Electron session. */
export interface OnceSession {
  setProxy(config: ProxyConfig): Promise<void>
  closeAllConnections(): Promise<void>
  fetch: Fetch
}

/**
 * A fetch that sends each request once. Closing connections ends what is under way on them, so a
 * request has a session to itself until its whole answer is there; there are only as many sessions
 * as there were requests at one time.
 */
export function onceFetch(open: (index: number) => OnceSession, proxy: () => ProxyConfig): Fetch {
  const idle: OnceSession[] = []
  let opened = 0
  return async (url, init) => {
    const session = idle.pop() ?? open(opened++)
    try {
      await session.setProxy(proxy())
      await session.closeAllConnections()
      const response = await session.fetch(url, init)
      const { status, headers } = response
      const body = await response.arrayBuffer().catch((error: unknown) => {
        // A refusal still says no without its body.
        if (response.ok) throw error
        return null
      })
      return new Response(body?.byteLength ? body : null, { status, headers })
    } finally {
      idle.push(session)
    }
  }
}
