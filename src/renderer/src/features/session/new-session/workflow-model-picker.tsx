import { useState } from 'react'
import { ArrowDown01Icon, SparklesIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { agentName, agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { canStart, menuAgents } from './start-options'
import {
  chooseWorkflowModelPolicy,
  useWorkflowChoice,
  type WorkflowModelPolicy,
} from './workflow-choice'
import { runsSteps } from './workflow-picks'

/**
 * Tray model-scheduling trigger for Workflow mode: defaults to Auto (agents pick models per step
 * based on prompt complexity, step hint and plan limits) with an inline Auto account-pool toggle
 * list and one-click manual first-step override.
 */
export function WorkflowModelPicker({
  hostId,
  agentId,
  onChooseManual,
}: {
  hostId: string | null
  agentId: AgentId | null
  onChooseManual: (agentId: AgentId) => void
}) {
  const { t } = useTranslation('session')
  const modelPolicy = useWorkflowChoice((s) => s.modelPolicy)
  const workflows = useHostWorkflows(hostId)
  const [open, setOpen] = useState(false)
  const [savingId, setSavingId] = useState<AgentId | null>(null)

  const stepAgents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return menuAgents(usableAgents(order, byId)).filter((a) => canStart(a) && runsSteps(a))
    }),
  )

  const poolAgents = workflows.settings?.agents ?? []
  const allowedCount = poolAgents.filter((a) => a.allowed).length

  const togglePoolAgent = async (targetId: AgentId, allowed: boolean) => {
    setSavingId(targetId)
    try {
      await hostAt(hostId, 'workflows.setSettings', { autoPick: { [targetId]: allowed } })
      await useWorkflowsStore.getState().load(hostId)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSavingId(null)
    }
  }

  const pickPolicy = (policy: WorkflowModelPolicy, manualId?: AgentId) => {
    chooseWorkflowModelPolicy(policy)
    if (policy === 'manual' && manualId) onChooseManual(manualId)
    setOpen(false)
  }

  const manualName = agentId ? agentName(agentId, hostId) : null

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              'ui-as-tray-link kettu-tray-link--workflow-model',
              modelPolicy === 'auto' &&
                'bg-[color-mix(in_srgb,var(--agent-violet)_10%,transparent)] font-medium text-(--agent-violet) hover:bg-[color-mix(in_srgb,var(--agent-violet)_15%,transparent)] hover:text-(--agent-violet)',
            )}
          />
        }
      >
        {modelPolicy === 'auto' ? (
          <>
            <Glyph icon={SparklesIcon} size={13} className="shrink-0 text-(--agent-violet)" />
            <span className="kettu-tray-link__text">
              {t('newSession.workflow.autoModelTrigger')}
            </span>
          </>
        ) : (
          <>
            {agentId && <AgentMark agent={agentId} size={13} hostId={hostId} />}
            <span className="kettu-tray-link__text">
              {manualName ?? t('newSession.chooseAgent')}
            </span>
          </>
        )}
        <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 opacity-70" />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={8}
        className="w-[348px] max-w-[90vw] p-2 shadow-(--thread-float-shadow)"
      >
        <div className="flex flex-col gap-1">
          <div className="px-2 py-1 text-small font-semibold text-tertiary">
            {t('newSession.workflow.modelPolicyHeading')}
          </div>
          <button
            type="button"
            onClick={() => pickPolicy('auto')}
            className={cn(
              'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover',
              modelPolicy === 'auto' && 'bg-(--control-on-tint)',
            )}
          >
            <Glyph
              icon={SparklesIcon}
              size={15}
              className="mt-0.5 shrink-0 text-(--agent-violet)"
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2 text-ui font-medium text-primary">
                <span>{t('newSession.workflow.autoModelTitle')}</span>
                {modelPolicy === 'auto' && (
                  <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-(--control-on)" />
                )}
              </span>
              <span className="mt-0.5 block text-meta leading-snug text-secondary">
                {t('newSession.workflow.autoModelDesc')}
              </span>
            </span>
          </button>

          {poolAgents.length > 0 && (
            <div className="mx-1 my-1 flex flex-col gap-1.5 rounded-lg bg-subtle px-2.5 py-2">
              <div className="text-small font-medium text-tertiary">
                {t('newSession.workflow.autoPoolHeading', { count: allowedCount })}
              </div>
              {poolAgents.map((entry) => {
                const label = agentName(entry.agentId, hostId)
                return (
                  <div
                    key={entry.agentId}
                    className="flex items-center justify-between gap-2 text-meta text-primary"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <AgentMark agent={entry.agentId} size={13} hostId={hostId} />
                      <span className="truncate">{label}</span>
                      {!entry.byDefault && (
                        <span className="shrink-0 text-small text-tertiary">
                          {t('newSession.workflow.apiKeyTag')}
                        </span>
                      )}
                    </span>
                    <Switch
                      size="sm"
                      checked={entry.allowed}
                      disabled={savingId === entry.agentId}
                      aria-label={label}
                      onCheckedChange={(checked) => void togglePoolAgent(entry.agentId, checked)}
                    />
                  </div>
                )
              })}
            </div>
          )}

          {stepAgents.length > 0 && (
            <>
              <div className="px-2 pt-1.5 pb-0.5 text-small font-semibold text-tertiary">
                {t('newSession.workflow.manualFirstHeading')}
              </div>
              <div className="flex flex-col gap-0.5">
                {stepAgents.map((agent) => {
                  const active = modelPolicy === 'manual' && agentId === agent.id
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => pickPolicy('manual', agent.id)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui transition-colors hover:bg-hover',
                        active && 'bg-(--control-on-tint)',
                      )}
                    >
                      <AgentMark agent={agent.id} size={14} hostId={hostId} />
                      <span className="min-w-0 flex-1 truncate text-primary">{agent.name}</span>
                      {active && (
                        <Glyph
                          icon={Tick02Icon}
                          size={13}
                          className="shrink-0 text-(--control-on)"
                        />
                      )}
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
