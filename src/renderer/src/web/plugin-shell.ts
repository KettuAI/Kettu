// Whether this page may draw plugins' own pages, which it finds out before it says hello: a host
// gives their HTML only to a device that says so, and the plain view the plugin declares to others.

import { SANDBOX_FRAME_PATHS } from '@shared/artifact-policy'
import { NO_CONNECTIONS } from '@shared/plugin-frame/policy'

/** How long the page waits for its server's answer before it goes without. */
const WAIT_MS = 3_000

/**
 * Asks the server of this page for the shell those pages are written into. Only its answer can
 * refuse them every connection, so a server that does not know the address, or whose answer lost
 * the header on the way, gets no such page to show. The browser must also be able to keep frames
 * out of the page (trusted types).
 */
export async function hasPluginShell(): Promise<boolean> {
  if (!('trustedTypes' in globalThis)) return false
  try {
    const answer = await fetch(SANDBOX_FRAME_PATHS.strict, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(WAIT_MS),
    })
    const walls = Object.entries(NO_CONNECTIONS)
    return answer.ok && walls.every(([name, value]) => answer.headers.get(name) === value)
  } catch {
    return false
  }
}
