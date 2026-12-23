// The agents a model provider is on for: a section of its page, and a field of the Add dialog.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { errorMessage } from '@renderer/lib/host'
import { loadHostModelProviders, useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { SetButton, Skel } from '../controls'
import { Notice } from '../rows'
import { formatNameList } from './helpers'
import { isOnFor, setProviderForAgents, useAgentsFor } from './provider-agents'

function AgentChips({
  agents,
  isOn,
  disabled,
  onToggle,
}: {
  agents: readonly AgentStatus[]
  isOn: (agent: AgentStatus) => boolean
  disabled?: boolean
  onToggle: (agent: AgentStatus, on: boolean) => void
}) {
  const { hostId } = useHostScope()
  return (
    <div className="kmp-chips" data-single="">
      {agents.map((agent) => {
        const on = isOn(agent)
        return (
          <button
            key={agent.id}
            type="button"
            className="kmp-chip"
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onToggle(agent, !on)}
          >
            <span className="kmp-chip__name">{agent.name}</span>
            <span className="kmp-chip__mark" aria-hidden="true">
              <AgentMark agent={agent.id} size={14} hostId={hostId} />
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** On a provider's page: every agent that can use it, one click each or all at once. */
export function ProviderAgentsSection({
  provider,
  onError,
}: {
  provider: ModelProvider
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId, request } = useHostScope()
  const sources = useHostModelProviders(hostId)
  const agents = useAgentsFor(provider.endpoints)
  const [settingAll, setSettingAll] = useState(false)

  const isOn = (agent: AgentStatus) => isOnFor(agent, provider, sources.configs[agent.id])
  const onCount = agents.filter(isOn).length
  const allOn = agents.length > 0 && onCount === agents.length

  const set = async (chosen: readonly AgentStatus[], on: boolean) => {
    onError(null)
    try {
      const failure = await setProviderForAgents(
        hostId,
        provider,
        chosen.map((agent) => agent.id),
        on,
        request,
      )
      if (!failure) return
      onError(
        t(on ? 'providers.agents.turnOnFailed' : 'providers.agents.turnOffFailed', {
          agents: formatNameList(failure.agentIds.map((id) => agentName(id, hostId))),
          error: failure.reason,
        }),
      )
    } catch (e) {
      onError(errorMessage(e))
    }
  }

  const setAll = async () => {
    setSettingAll(true)
    await set(allOn ? agents : agents.filter((agent) => !isOn(agent)), !allOn)
    setSettingAll(false)
  }

  return (
    <section className="kmp-sec" aria-label={t('providers.agents.title')}>
      <div className="kmp-sec__h">
        <h2>
          {t('providers.agents.title')}
          {sources.loaded && agents.length > 0 && (
            <small>
              {t('providers.agents.count', { selected: onCount, count: agents.length })}
            </small>
          )}
        </h2>
        {sources.loaded && agents.length > 1 && (
          <SetButton variant="ghost" size="sm" loading={settingAll} onClick={() => void setAll()}>
            {t(allOn ? 'providers.agents.turnOffAll' : 'providers.agents.turnOnAll')}
          </SetButton>
        )}
      </div>
      {!sources.loaded && sources.error && !sources.loading ? (
        <Notice
          variant={sources.unsupported ? 'info' : 'error'}
          title={t('agents.modelProviders.readFailed.title')}
          action={
            <SetButton
              size="sm"
              onClick={() => void loadHostModelProviders(hostId, { force: true })}
            >
              {t('common:actions.retry')}
            </SetButton>
          }
        >
          {sources.unsupported ? t('agents.modelProviders.readFailed.tooOld') : sources.error}
        </Notice>
      ) : (
        <div className="kmp-card">
          {!sources.loaded ? (
            <div
              className="kmp-chips"
              data-single=""
              role="status"
              aria-label={t('agents.modelProviders.reading')}
            >
              {[118, 84, 102].map((width) => (
                <Skel key={width} width={width} className="kmp-chip__skel" />
              ))}
            </div>
          ) : agents.length === 0 ? (
            <p className="kmp-models__empty">{t('providers.agents.none')}</p>
          ) : (
            <AgentChips
              agents={agents}
              isOn={isOn}
              disabled={settingAll}
              onToggle={(agent, on) => void set([agent], on)}
            />
          )}
        </div>
      )}
    </section>
  )
}

/** While adding a provider: the agents to turn it on for, none at first. */
export function ProviderAgentsField({
  agents,
  chosen,
  disabled,
  onChange,
}: {
  agents: readonly AgentStatus[]
  chosen: readonly AgentId[]
  disabled: boolean
  onChange: (chosen: AgentId[]) => void
}) {
  const { t } = useTranslation('settings')
  if (agents.length === 0) return null
  const allChosen = agents.every((agent) => chosen.includes(agent.id))
  return (
    <section className="kmp-m5-sec" aria-label={t('providers.agents.title')}>
      <div className="kmp-m5-h">
        <h3>
          {t('providers.agents.title')}
          <small>{t('providers.agents.addHint')}</small>
        </h3>
        {agents.length > 1 && (
          <button
            type="button"
            className="kmp-vendor__all"
            disabled={disabled}
            onClick={() => onChange(allChosen ? [] : agents.map((agent) => agent.id))}
          >
            {t(allChosen ? 'providers.models.selectNone' : 'providers.models.selectAll')}
          </button>
        )}
      </div>
      <div className="kmp-m5-models">
        <AgentChips
          agents={agents}
          isOn={(agent) => chosen.includes(agent.id)}
          disabled={disabled}
          onToggle={(agent, on) =>
            onChange(on ? [...chosen, agent.id] : chosen.filter((id) => id !== agent.id))
          }
        />
      </div>
    </section>
  )
}
