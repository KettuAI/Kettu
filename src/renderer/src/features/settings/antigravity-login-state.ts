// One-shot handoff state for opening the Antigravity login dialog right after adding an agent.

import type { AgentId } from '@shared/thread'

let pendingLoginAgentId: AgentId | null = null

/** Requests that the agent's page open the Antigravity login dialog on mount. */
export function requestAgyLoginDialog(agentId: AgentId): void {
  pendingLoginAgentId = agentId
}

/** Consumes a pending auto-open request for `agentId`. */
export function consumePendingAgyLogin(agentId: AgentId): boolean {
  if (pendingLoginAgentId !== agentId) return false
  pendingLoginAgentId = null
  return true
}
