// Which agents take a SOCKS address in their proxy variables, as far as Kettu has seen.

import { harnessOf } from './agents'
import type { AgentId } from './thread'

const READS = new Set<string>(['codex'])
/** They end or fail every request at one, instead of ignoring it and connecting directly. */
const REFUSES = new Set<string>(['claude-code', 'cursor'])

export const readsSocksProxy = (agentId: AgentId): boolean => READS.has(harnessOf(agentId))

/** Whether the agent cannot connect at all through the proxy `url`. */
export const refusesProxy = (agentId: AgentId, url: string): boolean =>
  /^\s*socks/i.test(url) && REFUSES.has(harnessOf(agentId))
