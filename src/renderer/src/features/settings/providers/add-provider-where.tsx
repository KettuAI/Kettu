import { useTranslation } from 'react-i18next'
import { resolveProviderRoute, supportsModelProviders } from '@shared/agent-providers'
import type { ProviderEndpoints } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { agentsOn, menuAgents, useAgentsStore } from '@renderer/stores/agents'

const MARKS = 5

/**
 * The agents a provider with these addresses can be turned on for, or the one it is added from,
 * whose model menu it will be in.
 */
export function WhereItGoes({
  hostId,
  endpoints,
  agentId,
}: {
  hostId: string | null
  endpoints: ProviderEndpoints
  agentId: AgentId | null
}) {
  const { t } = useTranslation('settings')
  const { order, byId } = useAgentsStore((state) => agentsOn(state, hostId))
  const agents = menuAgents(order, byId).filter(
    ({ id, harnessId }) =>
      (agentId === null || id === agentId) &&
      supportsModelProviders(harnessId) &&
      resolveProviderRoute(harnessId, { endpoints }, null).kind !== 'unavailable',
  )
  if (agents.length === 0) return null
  return (
    <span className="kmp-where">
      {t(agentId ? 'providers.add.whereLead' : 'providers.add.canTurnOnLead')}
      <span className="kmp-where__marks">
        {agents.slice(0, MARKS).map(({ id, name }) => (
          <span key={id} title={name}>
            <AgentMark agent={id} size={15} hostId={hostId} />
          </span>
        ))}
        {agents.length > MARKS && <small>+{agents.length - MARKS}</small>}
      </span>
      {t(agentId ? 'providers.add.whereTail' : 'providers.add.canTurnOnTail')}
    </span>
  )
}
