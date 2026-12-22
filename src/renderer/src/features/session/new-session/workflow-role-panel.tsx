import { Alert02Icon, CheckmarkCircle02Icon, ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import type { RoleCheckStep, StepPick, Workflow } from '@shared/workflow'
import { roleFixes, type RoleFix } from '@shared/workflow-draft-overrides'
import { Button } from '@renderer/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { pinOf, pinValues } from '@renderer/features/marketplace/workflow-model'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { useLocalHostLabel, useOtherHosts, useResolvedHostLabel } from '@renderer/stores/hosts'
import { openWorkflowEditor } from '@renderer/stores/view'
import { AgentMenu } from './agent-menu'
import { applyMenuModelChoice } from './start-options'
import {
  getWorkflowDraftOverrides,
  setDraftStepPin,
  setDraftStepRoles,
  useWorkflowChoice,
} from './workflow-choice'
import { localStepName, runsSteps } from './workflow-picks'

/** Not a role's reference, which starts with a letter or a digit. */
const NO_ROLE = '-'

/** What the look for missing roles found as Start was pressed, and what to do about each. */
export function WorkflowRolePanel({
  workflow,
  workflowId,
  hostId,
  draftScopeKey,
  workflowPins,
  onShowStep,
}: {
  /** As it is written, without the roles chosen for this launch. */
  workflow: Workflow
  workflowId: string | null
  hostId: string | null
  draftScopeKey: string | null
  workflowPins: Record<string, StepPick>
  onShowStep: (stepId: string) => void
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const check = useWorkflowChoice((s) => (draftScopeKey ? s.roleChecks[draftScopeKey] : undefined))
  const stepRoles = useWorkflowChoice(
    (s) => getWorkflowDraftOverrides(s.draftOverrides, draftScopeKey).stepRoles,
  )
  const localLabel = useLocalHostLabel(t('tasks:pin.thisComputer'))
  const remoteLabel = useResolvedHostLabel(hostId)
  const ownLabel = hostId === null ? localLabel : remoteLabel
  if (!check) return null

  const fixes = roleFixes(check, workflow, stepRoles)
  const known = new Set(workflow.steps.map((step) => step.id))
  const unchecked = check.unchecked.filter((item) => item.steps.some(({ id }) => known.has(id)))
  if (fixes.length === 0 && unchecked.length === 0) return null
  const open = fixes.some((fix) => fix.choice === undefined)

  return (
    <section
      aria-label={t('newSession.workflow.roles.title')}
      className="mt-3.5 flex w-full flex-col gap-3 rounded-2xl bg-surface p-3.5 text-small shadow-(--thread-card-shadow)"
    >
      {fixes.length > 0 && (
        <>
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2">
              <Glyph
                icon={open ? Alert02Icon : CheckmarkCircle02Icon}
                size={14}
                className={cn('mt-0.5 shrink-0', open ? 'text-warning' : 'text-success')}
              />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span role="status" className="text-meta font-medium text-primary">
                  {open
                    ? t('newSession.workflow.roles.title')
                    : t('newSession.workflow.roles.ready')}
                </span>
                <span className="text-secondary">{t('newSession.workflow.roles.hint')}</span>
              </div>
            </div>
            {workflowId !== null && (
              <Button
                size="xs"
                variant="quiet"
                className="shrink-0"
                onClick={() => openWorkflowEditor(workflowId, hostId)}
              >
                {t('newSession.workflow.roles.edit')}
              </Button>
            )}
          </div>
          <ul className="flex flex-col gap-3">
            {fixes.map((fix) => (
              <MissingRoleRow
                key={`${fix.role}:${fix.steps[0]!.id}`}
                fix={fix}
                workflow={workflow}
                hostId={hostId}
                draftScopeKey={draftScopeKey}
                workflowPins={workflowPins}
                onShowStep={onShowStep}
              />
            ))}
          </ul>
        </>
      )}
      {unchecked.map((item) => (
        <div
          key={`${item.host ?? ''}:${item.steps[0]!.id}`}
          className={cn(
            'flex items-start gap-2',
            fixes.length > 0 && 'border-t border-(--thread-line) pt-3',
          )}
        >
          <Glyph icon={ComputerIcon} size={14} className="mt-0.5 shrink-0 text-icon" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span role="status" className="text-meta font-medium text-primary">
              {t('newSession.workflow.roles.unchecked', { host: item.host ?? ownLabel })}
            </span>
            <span className="text-secondary">
              {t(`newSession.workflow.roles.why.${item.why}`)}
              {!open && ` ${t('newSession.workflow.roles.startAnyway')}`}
            </span>
            <StepChips steps={item.steps} workflow={workflow} onShowStep={onShowStep} />
          </div>
        </div>
      ))}
    </section>
  )
}

function StepChips({
  steps,
  workflow,
  onShowStep,
}: {
  steps: readonly RoleCheckStep[]
  workflow: Workflow
  onShowStep: (stepId: string) => void
}) {
  const index = new Map(workflow.steps.map((step, at) => [step.id, at + 1]))
  return (
    <span className="flex flex-wrap gap-1">
      {steps
        .filter(({ id }) => index.has(id))
        .map(({ id, host }) => {
          const name = localStepName(workflow, id)
          return (
            <button
              key={id}
              type="button"
              title={host === null ? name : `${name} · ${host}`}
              onClick={() => onShowStep(id)}
              className="inline-flex h-6 max-w-56 items-center gap-1 rounded-full bg-subtle px-2 text-secondary transition-colors outline-none hover:text-primary focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
            >
              <span className="shrink-0 text-tertiary tabular-nums">{index.get(id)}</span>
              <span className="truncate">{name}</span>
              {host !== null && <span className="max-w-24 truncate text-tertiary">{host}</span>}
            </button>
          )
        })}
    </span>
  )
}

function MissingRoleRow({
  fix,
  workflow,
  hostId,
  draftScopeKey,
  workflowPins,
  onShowStep,
}: {
  fix: RoleFix
  workflow: Workflow
  hostId: string | null
  draftScopeKey: string | null
  workflowPins: Record<string, StepPick>
  onShowStep: (stepId: string) => void
}) {
  const { t } = useTranslation('session')
  const noRole = t('newSession.workflow.roles.none')
  const items = [
    ...fix.roles.map(({ ref, title }) => ({ value: ref, label: title })),
    { value: NO_ROLE, label: t('newSession.workflow.roles.noneChosen') },
  ]
  return (
    <li className="flex flex-col gap-2 border-t border-(--thread-line) pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 truncate text-meta font-medium text-primary" title={fix.role}>
          {fix.role}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={fix.choice === undefined ? null : (fix.choice ?? NO_ROLE)}
            items={items}
            onValueChange={(next) => {
              if (next === null) return
              setDraftStepRoles(draftScopeKey, fix.steps, next === NO_ROLE ? null : next)
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t('newSession.workflow.roles.chooseFor', { role: fix.role })}
              className="max-w-56"
            >
              <SelectValue placeholder={t('newSession.workflow.roles.choose')} />
            </SelectTrigger>
            <SelectContent align="end">
              {fix.roles.length > 0 && (
                <>
                  <SelectGroup>
                    {fix.roles.map(({ ref, title }) => (
                      <SelectItem key={ref} value={ref} title={ref}>
                        <span className="truncate">{title}</span>
                        {ref !== title && (
                          <span className="truncate text-small text-tertiary">{ref}</span>
                        )}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                  <SelectSeparator />
                </>
              )}
              <SelectGroup>
                <SelectItem value={NO_ROLE}>{noRole}</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
          {fix.choice === null && (
            <StepsAgent
              steps={fix.steps}
              hostId={hostId}
              draftScopeKey={draftScopeKey}
              workflowPins={workflowPins}
            />
          )}
        </span>
      </div>
      <StepChips steps={fix.steps} workflow={workflow} onShowStep={onShowStep} />
      {fix.sameNameAgent !== null && fix.choice === undefined && (
        <span className="text-secondary">
          {t('newSession.workflow.roles.sameName', { agent: fix.sameNameAgent })}
        </span>
      )}
    </li>
  )
}

/** Pins one agent on every step given, keeping each step's own computer and permission. */
function StepsAgent({
  steps,
  hostId,
  draftScopeKey,
  workflowPins,
}: {
  steps: readonly RoleCheckStep[]
  hostId: string | null
  draftScopeKey: string | null
  workflowPins: Record<string, StepPick>
}) {
  const { t } = useTranslation('session')
  const others = useOtherHosts()
  const draftPins = useWorkflowChoice(
    (s) => getWorkflowDraftOverrides(s.draftOverrides, draftScopeKey).stepPins,
  )
  const target = steps[0]!.hostId
  const shared = steps.every((step) => step.hostId === target)
  const reachable = target === null || (hostId === null && others.some(({ id }) => id === target))
  const menuHost = target ?? hostId
  const pick = draftPins[steps[0]!.id] ?? null
  const entry = useAgentOptionsStore((s) =>
    pick ? optionsOn(s, menuHost)[pick.agentId] : undefined,
  )
  // The agents of two computers are not the same ones, so each step then gets its own.
  if (!shared || !reachable) {
    return (
      <span className="text-tertiary">{t('newSession.workflow.roles.chooseAgentPerStep')}</span>
    )
  }
  const values = pick ? pinValues(entry, pick) : {}

  const pin = (agentId: AgentId, next: OptionValues, model: string | null = null) => {
    const options = optionsOn(useAgentOptionsStore.getState(), menuHost)[agentId]
    const chosen = pinOf(options, agentId, next, model)
    for (const { id } of steps) {
      const held = draftPins[id] ?? workflowPins[id]
      setDraftStepPin(draftScopeKey, id, {
        ...chosen,
        ...(held?.host !== undefined ? { host: held.host } : {}),
        ...(held?.project !== undefined ? { project: held.project } : {}),
        ...(held?.permissionMode !== undefined ? { permissionMode: held.permissionMode } : {}),
      })
    }
  }

  return (
    <AgentMenu
      only={runsSteps}
      agentId={pick?.agentId ?? null}
      values={values}
      hostId={menuHost}
      emptyLabel={t('newSession.workflow.roles.chooseAgent')}
      onChoose={(id, model) => {
        const state = useAgentOptionsStore.getState()
        const seed = id === pick?.agentId ? values : (picksOf(state, menuHost, id) ?? {})
        const settled = applyMenuModelChoice(optionsOn(state, menuHost)[id], id, { ...seed }, model)
        pin(id, settled, model)
      }}
      onValues={(optionId, value) => {
        if (pick) pin(pick.agentId, { ...values, [optionId]: value })
      }}
    />
  )
}
