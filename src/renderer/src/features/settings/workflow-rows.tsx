// The rows of Settings › Agents › workflow.

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentId } from '@shared/thread'
import {
  canRunWorkflowSteps,
  DEFAULT_WORKFLOW_STEP_AGENT,
  WORKING_STEP_LIMITS,
  type WorkflowDefaultStepAgent,
  type WorkingStepLimit,
} from '@shared/workflow'
import { AgentMark, AgentTile } from '@renderer/components/agents/agent-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { splitChoiceName } from '@renderer/features/session/composer/model-list'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { errorMessage } from '@renderer/lib/host'
import { agentKey, optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName, menuAgents } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { workflowsKey, useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { ControlError, SelectFace, SetButton, SettingSelect, SettingSwitch } from './controls'
import { ItemLine, RowLine, RowText, Thing } from './rows'
import { modelGroups, modelName, pinnedValue } from './model-picker-options'
import { useApply } from './use-apply'
import { changedAgents, changeWorkflowSettings } from './workflow-data'

const STEP_LIMITS = WORKING_STEP_LIMITS.map((n) => ({ value: String(n), label: String(n) }))

/** Default agent strategy for workflow steps without an explicit pin or role. */
export function DefaultStepAgentChoice({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore, useAgentsStore } = useHostScope()
  // A host older than this setting omits it and behaves as Auto.
  const value: WorkflowDefaultStepAgent = useSettingsStore(
    (s) => s.settings.workflow.defaultStepAgent ?? DEFAULT_WORKFLOW_STEP_AGENT,
  )
  const [apply, error] = useApply()
  const options = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const firstReads = useAgentOptionsStore((s) => s.firstReads)
  const agentsLoaded = useAgentsStore((s) => s.loaded || s.order.length > 0)
  const agentsById = useAgentsStore((s) => s.byId)
  const stepAgents = useAgentsStore(
    useShallow((s) =>
      menuAgents(s.order, s.byId).filter(
        (agent) =>
          !agent.uninstalled &&
          agent.id !== 'fake-agent' &&
          canRunWorkflowSteps(agent.id) &&
          agent.kettuServer?.runs !== false,
      ),
    ),
  )

  const pinned = value.mode === 'pinned' ? value : null
  const current = pinned ? pinnedValue(pinned.agentId, pinned.model) : value.mode
  const displayAgentName = (id: AgentId) => agentsById[id]?.name ?? agentName(id, hostId)
  const shown = pinned
    ? `${displayAgentName(pinned.agentId)} · ${modelName(options[pinned.agentId], pinned.model) ?? pinned.model}`
    : t(`agents.workflow.defaultStepAgent.${value.mode}`)

  const pinnedAgentListed =
    pinned !== null && stepAgents.some((agent) => agent.id === pinned.agentId)
  const pinnedGroups = pinned ? modelGroups(options[pinned.agentId]) : []
  const unavailable =
    pinned && agentsLoaded && !pinnedAgentListed
      ? t('agents.workflow.defaultStepAgent.unavailableAgent', {
          agent: displayAgentName(pinned.agentId),
        })
      : pinned &&
          pinnedAgentListed &&
          pinnedGroups.length > 0 &&
          modelName(options[pinned.agentId], pinned.model) === null
        ? t('agents.workflow.defaultStepAgent.unavailableModel', {
            agent: displayAgentName(pinned.agentId),
            model: pinned.model,
          })
        : null

  const choose = (next: WorkflowDefaultStepAgent) => {
    if (JSON.stringify(next) !== JSON.stringify(value)) {
      apply({ workflow: { defaultStepAgent: next } })
    }
  }

  return (
    <>
      <ControlError error={error ?? unavailable} />
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) for (const agent of stepAgents) void readFirstOptions(hostId, agent.id)
        }}
      >
        <DropdownMenuTrigger className="ui-ss-select k-select" aria-label={label}>
          <SelectFace
            mark={pinned ? <AgentMark agent={pinned.agentId} hostId={hostId} /> : undefined}
            value={shown}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuRadioGroup
            value={current}
            onValueChange={(mode: 'auto' | 'session') => choose({ mode })}
          >
            {(['auto', 'session'] as const).map((mode) => (
              <DropdownMenuRadioItem key={mode} value={mode}>
                <span className="flex min-w-0 flex-col">
                  <span>{t(`agents.workflow.defaultStepAgent.${mode}`)}</span>
                  <span className="text-hint text-tertiary">
                    {t(`agents.workflow.defaultStepAgent.${mode}Hint`)}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('agents.workflow.defaultStepAgent.pinned')}</DropdownMenuLabel>
            {stepAgents.length === 0 ? (
              <DropdownMenuItem disabled>
                {t('agents.workflow.defaultStepAgent.noStepAgents')}
              </DropdownMenuItem>
            ) : (
              stepAgents.map((agent) => {
                const groups = modelGroups(options[agent.id])
                const mark = <AgentMark agent={agent.id} size={15} hostId={hostId} />
                if (groups.length === 0) {
                  const reading = firstReads[agentKey(hostId, agent.id)]?.reading === true
                  return (
                    <DropdownMenuItem key={agent.id} disabled>
                      {mark}
                      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                      <span className="shrink-0 pl-4 text-hint text-tertiary">
                        {t(reading ? 'general.lightModel.reading' : 'general.lightModel.noModels')}
                      </span>
                    </DropdownMenuItem>
                  )
                }
                return (
                  <DropdownMenuSub key={agent.id}>
                    <DropdownMenuSubTrigger>
                      {mark}
                      <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-w-80">
                      <DropdownMenuRadioGroup
                        value={current}
                        onValueChange={(picked: string) =>
                          choose({
                            mode: 'pinned',
                            agentId: agent.id,
                            model: picked.slice(agent.id.length + 1),
                          })
                        }
                      >
                        {groups.map(({ group, models }) => (
                          <DropdownMenuGroup key={group ?? ''}>
                            {group !== null && groups.length > 1 && (
                              <DropdownMenuLabel>{group}</DropdownMenuLabel>
                            )}
                            {models.map((model) => (
                              <DropdownMenuRadioItem
                                key={model.value}
                                value={pinnedValue(agent.id, model.value)}
                              >
                                <span className="min-w-0 truncate">
                                  {group !== null && groups.length > 1
                                    ? splitChoiceName(model)[1]
                                    : model.name}
                                </span>
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuGroup>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )
              })
            )}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

/** How many step sessions work at once across the host's tasks. */
export function StepLimitSelect({ label }: { label: string }) {
  const { useSettingsStore } = useHostScope()
  const limit = useSettingsStore((s) => s.settings.workflow.maxWorkingSteps)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={label}
        value={String(limit)}
        options={STEP_LIMITS}
        onChange={(value) =>
          apply({ workflow: { maxWorkingSteps: Number(value) as WorkingStepLimit } })
        }
      />
    </>
  )
}

/** Agents can suggest a workflow: read again each time the page shows, as agents come and go. */
export function SuggestSwitch() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const { hostId } = scope
  const suggest = useWorkflowsStore(
    (s) => s.byHost[workflowsKey(hostId)]?.settings?.suggest ?? null,
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void useWorkflowsStore.getState().load(hostId)
  }, [hostId])
  if (suggest === null) return <Skeleton className="h-5 w-9 rounded-md" />
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('agents.workflow.suggest.name')}
        checked={suggest}
        disabled={busy}
        onChange={(next) => {
          setBusy(true)
          setError(null)
          changeWorkflowSettings(scope, { suggest: next })
            .catch((failure: unknown) => setError(errorMessage(failure)))
            .finally(() => setBusy(false))
        }}
      />
    </>
  )
}

export function AutoPickRow({
  agentId,
  name,
  account,
  allowed,
  byDefault,
}: {
  agentId: AgentId
  name: string
  account: { label: string; email?: string | null } | null
  allowed: boolean
  byDefault: boolean
}) {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const line = [
    account?.label.trim() || null,
    account?.email?.trim() || null,
    byDefault ? null : t('agents.workflow.auto.offByDefault'),
  ].filter(Boolean)
  return (
    <div className="ui-sg-row">
      <Thing
        mark={<AgentTile agent={agentId} size={24} />}
        name={<span className="k-name">{name}</span>}
      >
        {line.length > 0 && <ItemLine>{line.join(' · ')}</ItemLine>}
      </Thing>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <SettingSwitch
          label={t('agents.workflow.auto.switch', { agent: name })}
          checked={allowed}
          disabled={busy}
          onChange={(next) => {
            setBusy(true)
            setError(null)
            changeWorkflowSettings(scope, { autoPick: { [agentId]: next } })
              .catch((failure: unknown) => setError(errorMessage(failure)))
              .finally(() => setBusy(false))
          }}
        />
      </span>
    </div>
  )
}

/** Back to the default for every agent: subscriptions on, API keys off. */
export function ResetAuto() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const settings = useHostWorkflows(scope.hostId).settings
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reset = () => {
    const autoPick = Object.fromEntries(changedAgents(settings).map((id) => [id, null]))
    setBusy(true)
    setError(null)
    changeWorkflowSettings(scope, { autoPick })
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <ControlError error={error} />
      <SetButton size="sm" variant="ghost" loading={busy} onClick={reset}>
        {t('agents.workflow.auto.reset')}
      </SetButton>
    </>
  )
}

export function AgentsLoading() {
  return (
    <div className="ui-sg-row" aria-hidden>
      <Skeleton className="h-6 w-48 rounded-md" />
      <Skeleton className="h-5 w-9 rounded-md" />
    </div>
  )
}

export function ReadFailed({ error }: { error: string }) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()
  const [busy, setBusy] = useState(false)
  return (
    <RowLine
      text={
        <RowText
          name={t('agents.workflow.auto.readFailed')}
          description={<span className="k-error">{error}</span>}
        />
      }
    >
      <SetButton
        loading={busy}
        onClick={() => {
          setBusy(true)
          void useWorkflowsStore
            .getState()
            .load(hostId)
            .finally(() => setBusy(false))
        }}
      >
        {t('common:actions.retry')}
      </SetButton>
    </RowLine>
  )
}
