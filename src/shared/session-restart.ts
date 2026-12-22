import type { AgentStatus } from './agent-host'
import { hostIsSince } from './project-menu'

/** First host version that implements `sessions.restart`. */
export const RESTART_SESSION_SINCE = '0.1.97'

/** Whether a host reporting `version` can restart a session in place. */
export function hostRestartsSessions(version: string | null | undefined): boolean {
  return hostIsSince(version, RESTART_SESSION_SINCE)
}

/**
 * Whether the agent can end a session and open it again. True until it has started once, since only
 * then its capabilities are known; the host checks again.
 */
export function canRestartWithAgent(
  capabilities: Pick<
    AgentStatus['capabilities'],
    'loadSession' | 'resumeSession' | 'closeSession' | 'prompt'
  >,
): boolean {
  const { loadSession, resumeSession, closeSession, prompt } = capabilities
  return prompt === null || (closeSession && (loadSession || resumeSession))
}
