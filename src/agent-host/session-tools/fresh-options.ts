import type { AgentId } from '@shared/agents'
import type { SessionToolsDeps } from './types'

/** Reads an agent's options when Kettu has none, or stale ones. */
export async function readFreshOptions(deps: SessionToolsDeps, agentId: AgentId): Promise<void> {
  const status = deps.agents().find((candidate) => candidate.id === agentId)
  if (status?.officialDisabled === true || status?.signIn === 'required') return
  const hasCached = deps.hasRawOptions
    ? deps.hasRawOptions(agentId)
    : deps.agentOptions(agentId) !== null
  if (hasCached && !(await deps.optionsStale?.(agentId))) return
  await deps.readOptions(agentId).catch(() => {})
}
