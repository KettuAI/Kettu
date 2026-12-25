// The parts of the model menu that only a user's own providers and gateway bring.

import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { ModelProvider } from '@shared/providers'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { gatewayRefreshPhase, refreshAgentGateway } from '@renderer/features/agents/menu-gateway'
import { useModelsReadLabel } from '@renderer/features/settings/providers/models-read-label'
import { refreshHostProviderModels } from '@renderer/stores/agent-providers'

/** When the providers' and the gateway's models were last read, and a button that reads them now. */
export function MoreModelsFoot({
  hostId,
  providers,
  gatewayOf,
}: {
  hostId: string | null
  providers: readonly ModelProvider[]
  /** The agent whose own models come from a gateway. */
  gatewayOf?: AgentStatus | undefined
}) {
  const { t } = useTranslation('settings')
  const { run, phase } = useRefresh()
  const read = [
    ...providers.map(({ modelsCheckedAt }) => modelsCheckedAt),
    gatewayOf?.gateway?.checkedAt,
  ].flatMap((at) => at ?? [])
  const label = useModelsReadLabel(read.length > 0 ? Math.min(...read) : null, phase)
  const readAgain = async () => {
    await Promise.all([
      providers.length > 0 &&
        refreshHostProviderModels(
          hostId,
          providers.map(({ id }) => id),
          true,
        ),
      gatewayOf && refreshAgentGateway(hostId, gatewayOf.id, true),
    ])
  }
  return (
    <span className="kmp-fly-foot">
      <span>{label}</span>
      <button
        type="button"
        aria-label={t('providers.models.update')}
        title={t('providers.models.update')}
        onClick={() => void run(readAgain).catch(() => {})}
      >
        <RefreshIcon phase={gatewayRefreshPhase(phase, gatewayOf?.gateway)} className="size-3.5" />
      </button>
    </span>
  )
}

export function NoModelFound({ query, onFind }: { query: string; onFind: () => void }) {
  const { t } = useTranslation('composer')
  return (
    <div className="kmp-fly-none">
      <b>{t('agentPicker.noModelNamed', { query })}</b>
      <span>
        {t('agentPicker.noModelNamedHint')}
        <button type="button" className="kmp-link" onClick={onFind}>
          {t('agentPicker.findProvider')}
        </button>
      </span>
    </div>
  )
}
