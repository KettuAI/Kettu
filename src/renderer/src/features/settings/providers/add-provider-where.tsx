import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { agentName } from '@renderer/stores/agents'

/** Whose model menu a provider added from an agent's page will be in. */
export function WhereItGoes({ hostId, agentId }: { hostId: string | null; agentId: AgentId }) {
  const { t } = useTranslation('settings')
  return (
    <span className="kmp-where">
      {t('providers.add.whereLead')}
      <span className="kmp-where__marks" title={agentName(agentId, hostId)}>
        <AgentMark agent={agentId} size={15} hostId={hostId} />
      </span>
      {t('providers.add.whereTail')}
    </span>
  )
}
