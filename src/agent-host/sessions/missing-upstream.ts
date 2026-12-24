// The agents that turned out to have nothing of a session Kettu archived, restored or deleted,
// gathered for the request that asked, so the user hears that only Kettu's own copy changed.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { SessionChangeOutcome } from '@shared/session-change'

const asked = new AsyncLocalStorage<Set<string>>()

/** Notes that `agent` had nothing of the session; without a request that asked, nobody is told. */
export function noteMissingUpstream(agent: string): void {
  asked.getStore()?.add(agent)
}

export async function withMissingUpstream(
  run: () => Promise<unknown>,
): Promise<SessionChangeOutcome> {
  const agents = new Set<string>()
  await asked.run(agents, run)
  return agents.size > 0 ? { notFoundIn: [...agents] } : {}
}
