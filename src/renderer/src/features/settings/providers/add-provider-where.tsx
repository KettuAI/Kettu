import { useTranslation } from 'react-i18next'
import { resolveProviderRoute, supportsModelProviders } from '@shared/agent-providers'
import type { ProviderEndpoints } from '@shared/providers'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { agentsOn, menuAgents, useAgentsStore } from '@renderer/stores/agents'

const MARKS = 5

/** Whose model menus a provider with these addresses will be in. */
export function WhereItGoes({
  hostId,
  endpoints,
}: {
  hostId: string | null
  endpoints: ProviderEndpoints
}) {
  const { t } = useTranslation('settings')
  const { order, byId } = useAgentsStore((state) => agentsOn(state, hostId))
  const agents = menuAgents(order, byId).filter(
    ({ harnessId }) =>
      supportsModelProviders(harnessId) &&
      resolveProviderRoute(harnessId, { endpoints }, null).kind !== 'unavailable',
  )
  if (agents.length === 0) return null
  return (
    <span className="kmp-where">
      {t('providers.add.whereLead')}
      <span className="kmp-where__marks">
        {agents.slice(0, MARKS).map(({ id, name }) => (
          <span key={id} title={name}>
            <AgentMark agent={id} size={15} hostId={hostId} />
          </span>
        ))}
        {agents.length > MARKS && <small>+{agents.length - MARKS}</small>}
      </span>
      {t('providers.add.whereTail')}
    </span>
  )
}
