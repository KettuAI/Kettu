// The gateway an agent's own configuration names, on the agent's page: which of its models are in
// the agent's menu, and what happens with new ones.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentGateway, AgentGatewayModels, AgentGatewayUpdate } from '@shared/agent-gateway'
import type { AgentStatus } from '@shared/agent-host'
import { applyProviderModelsBatchSet } from '@shared/provider-mutation-queue'
import { isLoopbackUrl } from '@shared/providers'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import {
  gatewayProblemOf,
  gatewayRefreshPhase,
  refreshAgentGateway,
} from '@renderer/features/agents/menu-gateway'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { AgentSourceRow } from './agent-source-row'
import { SetButton, SettingSwitch } from './controls'
import { compactHomePath } from './home-path'
import { enabledModelsCount } from './providers/helpers'
import { ModelMakerPicker } from './providers/model-maker-picker'
import { useModelsReadLabel } from './providers/models-read-label'
import { NewModelsRow } from './providers/new-models-row'
import { ProviderProblemLabel } from './providers/provider-problem'

type GatewayChange = Omit<AgentGatewayUpdate, 'agentId'>

const changed = (list: AgentGatewayModels, { ticks, newModels }: GatewayChange) => ({
  models: ticks ? applyProviderModelsBatchSet(list.models, ticks.ids, ticks.enabled) : list.models,
  newModels: newModels ?? list.newModels,
})

/** The gateway's models as the host keeps them, with a change shown before the host answers. */
function useGatewayModels(
  agentId: AgentStatus['id'],
  revision: number,
  onError: (message: string | null) => void,
) {
  const { request } = useHostScope()
  const [list, setList] = useState<AgentGatewayModels | null>(null)
  const latest = useRef(0)

  // Only the last question's answer counts: an earlier one lacks the change made since.
  const ask = useCallback(async (answer: Promise<AgentGatewayModels>) => {
    const turn = ++latest.current
    const next = await answer
    if (latest.current === turn) setList(next)
  }, [])
  const read = useCallback(
    () => ask(request('agents.gatewayModels', { agentId })),
    [agentId, ask, request],
  )

  useEffect(() => {
    void read().catch(() => {})
    return () => {
      latest.current += 1
    }
  }, [read, revision])

  const change = (update: GatewayChange) => {
    onError(null)
    setList((now) => now && changed(now, update))
    void ask(request('agents.updateGateway', { agentId, ...update })).catch((error: unknown) => {
      onError(errorMessage(error))
      void read().catch(() => {})
    })
  }
  return { list, change }
}

export function AgentGatewayRow({
  status,
  gateway,
  open,
  on,
  busy,
  onOpenChange,
  onToggle,
  onError,
}: {
  status: AgentStatus
  gateway: AgentGateway
  open: boolean
  on: boolean
  busy: boolean
  onOpenChange: (open: boolean) => void
  onToggle: (on: boolean) => void
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const { run, phase } = useRefresh()
  const updated = useModelsReadLabel(gateway.checkedAt, phase)
  const { list, change } = useGatewayModels(status.id, gateway.revision, onError)

  useEffect(() => {
    void refreshAgentGateway(hostId, status.id, false).catch(() => {})
  }, [hostId, status.id])

  const title = t('agents.gateway.title')
  const problem = gatewayProblemOf(gateway)
  const models = list?.models ?? []
  return (
    <AgentSourceRow
      open={open}
      off={!on}
      mark={
        <span className="kmp-arow__mark" aria-hidden="true">
          <ProviderMark
            id="gateway"
            name={title}
            plain
            isLocal={isLoopbackUrl(`http://${gateway.address}`)}
            size={20}
            boxSize={20}
          />
        </span>
      }
      name={title}
      about={
        <span className="kmp-arow__address" data-selectable="" title={gateway.address}>
          {gateway.address}
        </span>
      }
      end={
        <>
          {problem ? (
            <ProviderProblemLabel problem={problem} />
          ) : (
            !open &&
            models.length > 0 && (
              <span className="kmp-arow__count">
                {t('agents.modelProviders.modelCount', { count: enabledModelsCount(models) })}
              </span>
            )
          )}
          {open && (
            <SetButton
              variant="ghost"
              size="sm"
              title={t('providers.models.update')}
              icon={
                <RefreshIcon phase={gatewayRefreshPhase(phase, gateway)} className="size-3.5" />
              }
              onClick={() => {
                onError(null)
                run(() => refreshAgentGateway(hostId, status.id, true)).catch((error: unknown) =>
                  onError(errorMessage(error)),
                )
              }}
            >
              {updated}
            </SetButton>
          )}
          <SettingSwitch label={title} checked={on} disabled={busy} onChange={onToggle} />
        </>
      }
      onOpenChange={onOpenChange}
    >
      {open && list && (
        <div className="kmp-arow__body">
          {models.length === 0 ? (
            <p className="kmp-models__empty">
              {t('agents.gateway.unlisted', { agent: status.name })}
            </p>
          ) : (
            <ModelMakerPicker
              models={models}
              onToggle={(id, enabled) => change({ ticks: { ids: [id], enabled } })}
              onSetMany={(ids, enabled) => change({ ticks: { ids: [...ids], enabled } })}
            >
              <NewModelsRow
                policy={list.newModels}
                onChange={(newModels) => change({ newModels })}
              />
            </ModelMakerPicker>
          )}
        </div>
      )}
    </AgentSourceRow>
  )
}

/** Where Kettu found the gateway, and that it leaves the file alone while it writes nothing there. */
export function GatewayFootnote({ file, writes }: { file: string | null; writes: boolean }) {
  const { t } = useTranslation('settings')
  return (
    <p className="kmp-agent-foot">
      <span>
        {file === null
          ? t('agents.gateway.fromEnvironment')
          : t(writes ? 'agents.gateway.fromFile' : 'agents.gateway.fromFileUntouched', {
              file: compactHomePath(file),
            })}
      </span>
    </p>
  )
}
