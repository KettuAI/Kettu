// The model menu's button that reads the agent's models again, and its hint that a newer version of
// the agent may bring models it does not list yet.

import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { gatewayRefreshPhase } from '@renderer/features/agents/menu-gateway'
import { openHarnessPage } from '@renderer/features/agents/problem-fix'
import { openAgentSession } from '@renderer/features/agents/open-agent-session'
import { useModelRefresh } from '@renderer/features/agents/use-model-refresh'
import { useModelsNeedSession } from '@renderer/features/agents/use-models-need-session'
import { useModelsWithheld } from '@renderer/features/agents/use-models-withheld'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { confirmCliUpdate } from '@renderer/features/updates/command-confirm-model'
import { cn } from '@renderer/lib/utils'

/** The button at the end of the model menu's head. */
export function ModelRefreshButton({
  hostId,
  status,
}: {
  hostId: string | null
  status: AgentStatus
}) {
  const { t } = useTranslation('composer')
  const models = useModelRefresh(hostId, status)
  if (!models) return null
  const label = t(
    models.phase === 'turning' ? 'agentPicker.refresh.reading' : 'agentPicker.refresh.label',
  )
  return (
    <button
      type="button"
      className="kettu-agent-picker__refresh"
      aria-label={label}
      title={label}
      aria-busy={models.phase === 'turning'}
      onClick={models.refresh}
    >
      <RefreshIcon phase={gatewayRefreshPhase(models.phase, status.gateway)} className="size-3.5" />
    </button>
  )
}

/**
 * Says that a newer version of the agent may bring models: under the last of its models, wherever
 * the menu lists that.
 */
export function ModelsNeedUpdate({
  hostId,
  status,
  version,
  onLeave,
  className,
}: {
  hostId: string | null
  status: AgentStatus
  version: string
  onLeave: () => void
  className?: string
}) {
  const { t } = useTranslation('composer')
  const updating = status.task?.kind === 'update' && status.task.state === 'running'
  const text = updating
    ? t('agentPicker.newer.updating', { agent: status.harnessName })
    : t('agentPicker.newer.text', { agent: status.harnessName, version })
  return (
    <div className={cn('flex items-center gap-2.5 text-muted-foreground', className)}>
      <span className="min-w-0 flex-1 truncate text-left" title={text}>
        {text}
      </span>
      {!updating && (
        <button
          type="button"
          className="kmp-link shrink-0"
          onClick={() => {
            onLeave()
            if (hostId === null && status.cli?.update) void confirmCliUpdate(status)
            else openHarnessPage(status, hostId)
          }}
        >
          {t('agentPicker.newer.update')}
        </button>
      )}
    </div>
  )
}

/** Says that the agent's new models appear once a session is opened, with a button that opens one. */
export function ModelsNeedSession({
  hostId,
  status,
  onLeave,
  className,
}: {
  hostId: string | null
  status: AgentStatus
  onLeave: () => void
  className?: string
}) {
  const { t } = useTranslation('composer')
  if (!useModelsNeedSession(hostId, status)) return null
  const text = t('agentPicker.needSession.text', { agent: status.harnessName })
  return (
    <div className={cn('flex items-center gap-2.5 text-muted-foreground', className)}>
      <span className="min-w-0 flex-1 truncate text-left" title={text}>
        {text}
      </span>
      <button
        type="button"
        className="kmp-link shrink-0"
        onClick={() => {
          onLeave()
          openAgentSession(status.id, hostId)
        }}
      >
        {t('agentPicker.needSession.open')}
      </button>
    </div>
  )
}

/**
 * Says that the agent left out whole vendors for where it connects from, with a button to the
 * proxy it connects through.
 */
export function ModelsWithheld({
  hostId,
  status,
  onLeave,
  className,
}: {
  hostId: string | null
  status: AgentStatus
  onLeave: () => void
  className?: string
}) {
  const { t } = useTranslation('composer')
  if (!useModelsWithheld(hostId, status)) return null
  return (
    <div className={cn('flex items-center gap-2.5 text-muted-foreground', className)}>
      <span
        className="min-w-0 flex-1 truncate text-left"
        title={t('agentPicker.withheld.hint', { agent: status.harnessName })}
      >
        {t('agentPicker.withheld.text')}
      </span>
      <button
        type="button"
        className="kmp-link shrink-0"
        onClick={() => {
          onLeave()
          openHostSettingsRow(hostId, 'agents', status.id, 'proxy')
        }}
      >
        {t('agentPicker.withheld.open')}
      </button>
    </div>
  )
}
