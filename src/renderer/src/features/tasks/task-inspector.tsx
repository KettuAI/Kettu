import { useState } from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  File01Icon,
  LinkSquare02Icon,
  PinIcon,
  Shield01Icon,
  SparklesIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isFullAccessMode } from '@shared/agents'
import {
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { AutoModelCandidate, TaskView } from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Markdown } from '@renderer/features/session/markdown'
import { useAutoPoolCatalog } from '@renderer/features/session/new-session/workflow-auto-pool'
import { AutoModelPoolPicker } from '@renderer/features/session/new-session/workflow-auto-pool-picker'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { NoDrag } from '@renderer/features/shell/top-bar'
import { runningFor } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { taskPanel } from '@renderer/stores/view'
import { updateTask } from './actions'
import { DeliverableRows } from './deliverables'
import {
  latestRound,
  openStepSession,
  outcomeTitle,
  pickedByText,
  pickLine,
  stepHostLabel,
  stepTitle,
  stepWord,
  useModelText,
  whoPicksText,
} from './model'
import { NeedCards } from './needs'
import { PinEditor } from './pin-editor'
import { DocumentChip } from './timeline'

export type TaskInspectorTab = 'step' | 'needs' | 'deliverables' | 'pin'

/**
 * Right-hand independent SHEET inspector for the Plan A dual-sheet Task workbench:
 * flush 52px header with 4 focused tabs (Step detail / Needs you / Deliverables / Host & Pin).
 */
export function TaskInspector({
  view,
  selectedStepId,
  tab,
  onTabChange,
  onClose,
}: {
  view: TaskView
  selectedStepId: string
  tab: TaskInspectorTab
  onTabChange: (tab: TaskInspectorTab) => void
  onClose: () => void
}) {
  const { t } = useTranslation(['tasks', 'common'])
  const needCount = view.status === 'running' ? view.needs.length : 0
  const deliverables = view.deliverables ?? []

  const tabs: { id: TaskInspectorTab; label: string; badge?: number; tone?: 'attention' }[] = [
    { id: 'step', label: t('inspector.tabs.step') },
    {
      id: 'needs',
      label: t('inspector.tabs.needs'),
      badge: needCount > 0 ? needCount : undefined,
      tone: 'attention',
    },
    {
      id: 'deliverables',
      label: t('inspector.tabs.deliverables'),
      badge: deliverables.length > 0 ? deliverables.length : undefined,
    },
    { id: 'pin', label: t('inspector.tabs.pin') },
  ]

  return (
    <aside aria-label={t('inspector.label')} className="flex h-full min-h-0 flex-col bg-app">
      {/* 52px flush top bar aligned with the left sheet's TopBar */}
      <header className="kp-head flex h-(--top-bar) shrink-0 items-center gap-1 border-b border-(--border-subtle) px-2.5 app-region-drag">
        <NoDrag className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {tabs.map((item) => {
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={cn(
                  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-meta whitespace-nowrap transition-colors',
                  active
                    ? 'bg-hover font-medium text-primary'
                    : 'text-secondary hover:bg-hover hover:text-primary',
                )}
              >
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span
                    className={cn(
                      'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums',
                      item.tone === 'attention'
                        ? 'bg-[color-mix(in_srgb,var(--attention)_14%,transparent)] text-(--attention)'
                        : 'bg-subtle text-secondary',
                    )}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            )
          })}
        </NoDrag>
        <NoDrag className="shrink-0">
          <Button
            variant="quiet"
            size="icon-sm"
            aria-label={t('common:actions.close')}
            title={t('common:actions.close')}
            onClick={onClose}
          >
            <Glyph icon={Cancel01Icon} size={14} />
          </Button>
        </NoDrag>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3.5">
        {tab === 'step' && (
          <StepDetailBody
            view={view}
            stepId={selectedStepId}
            onOpenNeeds={() => onTabChange('needs')}
            onOpenPin={() => onTabChange('pin')}
          />
        )}
        {tab === 'needs' && <NeedsBody view={view} />}
        {tab === 'deliverables' && <DeliverablesBody view={view} />}
        {tab === 'pin' && <PinBody view={view} stepId={selectedStepId} />}
      </div>
    </aside>
  )
}

function StepDetailBody({
  view,
  stepId,
  onOpenNeeds,
  onOpenPin,
}: {
  view: TaskView
  stepId: string
  onOpenNeeds: () => void
  onOpenPin: () => void
}) {
  const { t } = useTranslation(['tasks', 'session', 'common'])
  const now = useNow()
  const step = view.workflow.steps.find((s) => s.id === stepId) ?? view.workflow.steps[0]
  const summary = step ? view.steps.find((s) => s.id === step.id) : undefined
  const round = step ? latestRound(view, step.id) : undefined
  const waiting = step ? view.waiting.find((w) => w.stepId === step.id) : undefined
  const taskHostId = hostOfPath(view.projectPath)
  const effectiveHostId = round?.hostId ?? taskHostId
  const { modelLabel } = useAutoPoolCatalog(taskHostId)
  const taskAutoPool: AutoModelCandidate[] | null =
    view.stepModel?.mode === 'auto' && view.stepModel.pool !== undefined
      ? view.stepModel.pool
      : (view.autoPool ?? null)
  const taskAutoPoolSource =
    (view.stepModel?.mode === 'auto' ? view.stepModel.poolSource : undefined) ??
    view.autoPoolSource ??
    null
  const [poolOpen, setPoolOpen] = useState(false)
  const [draftPool, setDraftPool] = useState<AutoModelCandidate[] | null>(taskAutoPool)
  const [poolBusy, setPoolBusy] = useState(false)
  const pick =
    (round && round.state !== 'stopped' ? round.by : null) ??
    waiting?.pick?.by ??
    (step ? view.pins[step.id] : null) ??
    round?.by ??
    null
  const models = useModelText(effectiveHostId, pick)
  const session = useSessionsStore((s) => (round?.sessionId ? s.byId[round.sessionId] : undefined))

  if (!step || !summary) return null

  const title = stepTitle(view.workflow, step.id)
  const remoteHost = stepHostLabel(view, step.id)
  const word = stepWord(summary, view)
  const canOpenSession = Boolean(round?.sessionId && (session || round.hostId))
  const elapsed =
    round?.startedAt != null ? runningFor((round.endedAt ?? now) - round.startedAt) : null
  const pickedReason = round?.reason ?? waiting?.pick?.reason ?? null
  const pickedSource =
    step.by === 'you'
      ? t('flow.yourCall')
      : round
        ? pickedByText(round.pickedBy, view)
        : waiting?.pick
          ? pickedByText(waiting.pick.pickedBy, view)
          : whoPicksText(view, step.id)
  const stepNeeds = view.status === 'running' ? view.needs.filter((n) => n.stepId === step.id) : []
  const cb = view.circuitBreaker
  const hasBreaker = cb != null && (cb.maxRounds !== null || cb.maxDurationMinutes !== null)
  const breakerElapsedMs =
    cb && cb.maxDurationMinutes !== null
      ? Math.max(
          0,
          (cb.tripped ? cb.tripped.at : (view.endedAt ?? now)) - view.createdAt - cb.pausedMs,
        )
      : 0
  const breakerParts = cb
    ? [
        cb.maxRounds !== null
          ? `${view.rounds.length}/${cb.maxRounds} ${t('circuitBreaker.roundsShort', { count: cb.maxRounds }).replace(String(cb.maxRounds), '').trim()}`.trim()
          : null,
        cb.maxDurationMinutes !== null
          ? `${runningFor(breakerElapsedMs)} / ${t('circuitBreaker.durationShort', { count: cb.maxDurationMinutes })}`
          : null,
      ].filter(Boolean)
    : []
  const taskPermissionLevel: WorkflowPermissionMode | null = view.permission?.level ?? null
  const stepPermissionOverride: WorkflowPermissionMode | null =
    view.pins[step.id]?.permissionMode ?? null
  const effectivePermissionLevel = stepPermissionOverride ?? taskPermissionLevel
  const effectivePermissionLook = effectivePermissionLevel
    ? modeLook(effectivePermissionLevel)
    : modeLook(view.permission?.mode)
  const effectivePermissionFull =
    effectivePermissionLevel === 'full-access' ||
    (effectivePermissionLevel === null && isFullAccessMode(view.permission?.mode))
  const permissionText = stepPermissionOverride
    ? t('inspector.permissionStepOverride', {
        mode: t(`session:workflow.permission.modes.${stepPermissionOverride}.name`),
      })
    : taskPermissionLevel
      ? t(`session:workflow.permission.modes.${taskPermissionLevel}.name`)
      : (view.permission?.mode ?? t('inspector.permissionDefault'))
  const variant =
    summary.state === 'done'
      ? 'success'
      : summary.state === 'running'
        ? 'info'
        : summary.state === 'error'
          ? 'error'
          : summary.state === 'needs_you'
            ? 'warning'
            : 'neutral'

  return (
    <div className="flex flex-col gap-3">
      {/* Header card with step state and 2x2 runtime metadata */}
      <div className="flex flex-col gap-2.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {summary.state === 'running' ? (
              <TurnDots phase="working" className="shrink-0" />
            ) : step.by === 'you' ? (
              <Glyph icon={UserIcon} size={15} className="shrink-0 text-(--attention)" />
            ) : (
              <Glyph icon={CheckmarkCircle02Icon} size={15} className="shrink-0 text-icon" />
            )}
            <h2 className="truncate text-ui font-semibold text-primary">{title}</h2>
          </div>
          <Badge variant={variant} className="shrink-0">
            {word ? t(`state.${word}`) : t('flow.notStarted')}
          </Badge>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[10.5px] text-tertiary">{t('inspector.executor')}</div>
            <div className="mt-0.5 flex items-center gap-1.5 truncate text-meta font-medium text-primary">
              {step.by === 'you' ? (
                <>
                  <Glyph icon={UserIcon} size={12} className="text-(--attention)" />
                  <span>{t('flow.you')}</span>
                </>
              ) : pick ? (
                <>
                  <AgentMark agent={pick.agentId} size={12} hostId={effectiveHostId} />
                  <span className="truncate">{agentName(pick.agentId, effectiveHostId)}</span>
                </>
              ) : (
                <>
                  <Glyph icon={SparklesIcon} size={12} className="text-(--agent-violet)" />
                  <span>{t('flow.auto')}</span>
                </>
              )}
            </div>
          </div>

          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[10.5px] text-tertiary">{t('inspector.modelAndEffort')}</div>
            <div className="mt-0.5 truncate text-meta font-medium text-primary">
              {step.by === 'you'
                ? t('flow.yourCall')
                : pick
                  ? (models.model ?? pickLine(pick, effectiveHostId, models))
                  : t('flow.picksAtStart')}
            </div>
          </div>

          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[10.5px] text-tertiary">{t('inspector.host')}</div>
            <div className="mt-0.5 flex items-center gap-1 truncate text-meta font-medium text-primary">
              <Glyph
                icon={ComputerIcon}
                size={12}
                className={cn('shrink-0', remoteHost ? 'text-(--control-on)' : 'text-icon')}
              />
              <span className="truncate">{remoteHost ?? t('pin.thisComputer')}</span>
            </div>
          </div>

          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[10.5px] text-tertiary">{t('inspector.roundAndTime')}</div>
            <div className="mt-0.5 truncate text-meta font-medium text-primary tabular-nums">
              {round
                ? `${t('round', { n: round.n })}${elapsed ? ` · ${elapsed}` : ''}`
                : t('steps.notRun')}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-2.5 py-1.5 text-small">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Glyph
              icon={MODE_GLYPH[effectivePermissionLook]}
              size={12}
              className={cn('shrink-0', effectivePermissionFull ? 'text-danger' : 'text-icon')}
            />
            <span className="shrink-0 text-tertiary">{t('inspector.permission')}</span>
            <span
              className={cn(
                'truncate font-medium',
                effectivePermissionFull ? 'text-danger' : 'text-primary',
              )}
            >
              {permissionText}
            </span>
          </span>
          {view.status === 'running' && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={t('inspector.permission')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--thread-line) bg-surface px-1.5 py-0.5 text-[11px] font-medium text-secondary transition-colors hover:text-primary"
                  />
                }
              >
                <span>
                  {taskPermissionLevel
                    ? t(`session:workflow.permission.modes.${taskPermissionLevel}.name`)
                    : t('inspector.permissionDefault')}
                </span>
                <Glyph icon={ArrowDown01Icon} size={10} className="shrink-0 text-tertiary" />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="bottom" align="end" sideOffset={6} className="w-72">
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="flex flex-col gap-0.5">
                    <span>{t('inspector.permission')}</span>
                    <span className="text-[11px] font-normal text-tertiary">
                      {t('inspector.permissionHint')}
                    </span>
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={taskPermissionLevel ?? ''}
                    onValueChange={(next) => {
                      const str = String(next)
                      if (isWorkflowPermissionMode(str)) {
                        void updateTask(view.id, { permissionMode: str }).catch(() => undefined)
                      }
                    }}
                  >
                    {WORKFLOW_PERMISSION_MODES.map((level) => {
                      const look = modeLook(level)
                      const danger = look === 'full'
                      return (
                        <DropdownMenuRadioItem
                          key={level}
                          value={level}
                          closeOnClick
                          className="py-1.5"
                        >
                          <Glyph
                            icon={MODE_GLYPH[look]}
                            size={14}
                            className={cn(
                              'mt-0.5 shrink-0 self-start',
                              danger ? 'text-danger' : 'text-icon',
                            )}
                          />
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className={cn('truncate font-medium', danger && 'text-danger')}>
                              {t(`session:workflow.permission.modes.${level}.name`)}
                            </span>
                            <span className="truncate text-meta text-tertiary">
                              {t(`session:workflow.permission.modes.${level}.description`)}
                            </span>
                          </span>
                        </DropdownMenuRadioItem>
                      )
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className="text-small leading-relaxed text-secondary">
          <span>{pickedSource}</span>
          {pickedReason && <span> · {pickedReason}</span>}
        </div>

        {remoteHost && (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-(--control-on-tint) px-2.5 py-2 text-small text-(--control-on)">
            <span className="min-w-0 truncate">
              {t('inspector.remoteBanner', { host: remoteHost })}
            </span>
            {view.status === 'running' && (
              <Button size="xs" variant="ghost" onClick={onOpenPin}>
                {t('inspector.reassign')}
              </Button>
            )}
          </div>
        )}
        {hasBreaker && breakerParts.length > 0 && (
          <div
            className={cn(
              'flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-small',
              cb?.tripped
                ? 'bg-[color-mix(in_srgb,var(--attention)_12%,transparent)] text-(--attention)'
                : 'bg-subtle text-secondary',
            )}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Glyph icon={Shield01Icon} size={12} className="shrink-0" />
              <span className="shrink-0 font-medium">{t('circuitBreaker.badgeLabel')}</span>
              <span className="truncate tabular-nums">{breakerParts.join(t('separator'))}</span>
            </span>
            {cb?.tripped && (
              <button
                type="button"
                onClick={onOpenNeeds}
                className="shrink-0 font-medium hover:underline"
              >
                {t('circuitBreaker.pausedBadge')}
              </button>
            )}
          </div>
        )}
        {taskAutoPool !== null && (
          <div className="flex flex-col gap-1.5 rounded-lg bg-subtle px-2.5 py-2 text-small">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-secondary">
                <Glyph icon={SparklesIcon} size={12} className="shrink-0 text-(--control-on)" />
                <span className="font-medium text-primary">{t('inspector.autoPool.title')}</span>
                {taskAutoPoolSource && (
                  <span className="truncate text-tertiary">
                    · {t(`inspector.autoPool.source.${taskAutoPoolSource}`)}
                  </span>
                )}
              </span>
              {view.status === 'running' && (
                <Popover
                  open={poolOpen}
                  onOpenChange={(nextOpen) => {
                    if (nextOpen) {
                      setDraftPool(taskAutoPool.map((c) => ({ ...c })))
                    }
                    setPoolOpen(nextOpen)
                  }}
                >
                  <PopoverTrigger
                    render={
                      <button
                        type="button"
                        className="shrink-0 font-medium text-link hover:underline"
                      />
                    }
                  >
                    {t('inspector.autoPool.adjust')}
                  </PopoverTrigger>
                  <PopoverContent align="end" sideOffset={6} className="w-80 gap-2.5 p-3">
                    <AutoModelPoolPicker
                      hostId={taskHostId}
                      value={draftPool}
                      onChange={setDraftPool}
                      workflow={view.workflow}
                      workflowPins={view.pins}
                      disabled={poolBusy}
                      compact
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={poolBusy}
                        onClick={() => setPoolOpen(false)}
                      >
                        {t('common:actions.cancel')}
                      </Button>
                      <Button
                        size="xs"
                        disabled={poolBusy}
                        onClick={() => {
                          setPoolBusy(true)
                          void host('tasks.setAutoPool', { taskId: view.id, pool: draftPool })
                            .then((nextView) => {
                              useTasksStore
                                .getState()
                                .receive(nextView, useTasksStore.getState().hosts[view.id] ?? null)
                              setPoolOpen(false)
                            })
                            .finally(() => setPoolBusy(false))
                        }}
                      >
                        {t('blocked.applyPool')}
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>
            {taskAutoPool.length === 0 ? (
              <span className="text-warning">{t('inspector.autoPool.empty')}</span>
            ) : (
              <div className="flex flex-wrap gap-1">
                {taskAutoPool.map((candidate) => (
                  <span
                    key={`${candidate.agentId}:${candidate.model}`}
                    className="inline-flex max-w-full items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] text-primary shadow-[inset_0_0_0_0.5px_var(--border-subtle)]"
                  >
                    <AgentMark agent={candidate.agentId} size={10} hostId={taskHostId} />
                    <span className="truncate font-medium">
                      {agentName(candidate.agentId, taskHostId)}
                    </span>
                    <span className="text-tertiary">·</span>
                    <span className="max-w-28 truncate text-secondary">
                      {modelLabel(candidate.agentId, candidate.model)}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Attention shortcut when this step currently needs user action */}
      {stepNeeds.length > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[color-mix(in_srgb,var(--attention)_10%,transparent)] px-3 py-2.5 text-small text-(--attention)">
          <span className="font-medium">{t('inspector.stepNeedsAction')}</span>
          <Button size="xs" onClick={onOpenNeeds}>
            {t('inspector.handleNow')}
          </Button>
        </div>
      )}

      {/* Handed-in document chip */}
      {round?.document && (
        <div className="flex flex-col gap-1.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
          <div className="text-small font-medium text-tertiary">{t('inspector.document')}</div>
          <DocumentChip
            taskId={view.id}
            artifactId={round.document.artifactId}
            label={round.document.title}
            className="w-full rounded-lg px-2.5 py-2"
          >
            <span className="flex min-w-0 flex-col text-left">
              <span className="truncate text-meta font-medium text-primary">
                {round.document.title}
              </span>
              <span className="text-small text-tertiary">
                {t('review.version', { version: round.document.version })}
              </span>
            </span>
          </DocumentChip>
        </div>
      )}

      {/* Step report note or prompt preview */}
      <div className="flex flex-col gap-1.5 rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
        <div className="flex items-center justify-between text-small font-medium text-tertiary">
          <span>{round?.note ? t('inspector.stepReport') : t('inspector.stepPrompt')}</span>
          {round?.outcome && (
            <span className="font-normal text-secondary">
              {outcomeTitle(view.workflow, step.id, round.outcome)}
            </span>
          )}
        </div>
        <div className="text-meta leading-relaxed text-secondary" data-selectable="">
          <Markdown markdown={round?.note?.trim() ? round.note : step.prompt} />
        </div>
      </div>

      {/* Direct action bar */}
      <div className="flex flex-wrap items-center gap-2">
        {canOpenSession && round?.sessionId && (
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            onClick={() =>
              openStepSession(round.sessionId!, view.projectPath, round.hostId, round.projectPath)
            }
          >
            <Glyph icon={LinkSquare02Icon} size={13} />
            <span>
              {round.hostId ? t('inspector.openRemoteSession') : t('inspector.openStepSession')}
            </span>
          </Button>
        )}
        {view.status === 'running' && step.by === 'agent' && (
          <Button size="sm" variant="ghost" onClick={onOpenPin}>
            <Glyph icon={PinIcon} size={13} />
            <span>{t('inspector.tabs.pin')}</span>
          </Button>
        )}
      </div>
    </div>
  )
}

function NeedsBody({ view }: { view: TaskView }) {
  const { t } = useTranslation(['tasks', 'session'])
  if (view.status !== 'running' || view.needs.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl bg-surface px-4 py-8 text-center shadow-(--thread-card-shadow)">
        <Glyph icon={CheckmarkCircle02Icon} size={22} className="text-success" />
        <p className="text-ui font-medium text-primary">{t('inspector.noNeedsTitle')}</p>
        <p className="text-small text-tertiary">{t('inspector.noNeedsDesc')}</p>
      </div>
    )
  }
  return <NeedCards view={view} />
}

function DeliverablesBody({ view }: { view: TaskView }) {
  const { t } = useTranslation(['tasks', 'session'])
  const deliverables = view.deliverables ?? []
  const local = hostOfPath(view.projectPath) === null
  const folder = view.worktreePath ?? view.projectPath
  if (deliverables.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl bg-surface px-4 py-8 text-center shadow-(--thread-card-shadow)">
        <Glyph icon={File01Icon} size={20} className="text-tertiary" />
        <p className="text-ui font-medium text-primary">{t('inspector.noDeliverablesTitle')}</p>
        <p className="text-small text-tertiary">{t('inspector.noDeliverablesDesc')}</p>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2.5">
      <div className="text-small font-medium text-tertiary">
        {t('inspector.deliverablesCount', { count: deliverables.length })}
      </div>
      <div className="rounded-xl bg-surface p-3 shadow-(--thread-card-shadow)">
        <DeliverableRows
          deliverables={deliverables}
          panel={taskPanel(view.id)}
          projectPath={folder}
          local={local}
        />
      </div>
    </div>
  )
}

function PinBody({ view, stepId }: { view: TaskView; stepId: string }) {
  const { t } = useTranslation(['tasks', 'session'])
  const step = view.workflow.steps.find((s) => s.id === stepId) ?? view.workflow.steps[0]
  if (!step) return null
  if (step.by === 'you') {
    return (
      <div className="rounded-xl bg-surface p-3.5 text-meta text-secondary shadow-(--thread-card-shadow)">
        {t('inspector.personStepNoPin')}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3 rounded-xl bg-surface p-3.5 shadow-(--thread-card-shadow)">
      <div className="flex flex-col gap-1">
        <h3 className="text-ui font-semibold text-primary">
          {t('inspector.pinTitle', { step: stepTitle(view.workflow, step.id) })}
        </h3>
        <p className="text-small leading-relaxed text-secondary">{t('inspector.pinHint')}</p>
      </div>
      <PinEditor key={`${view.id}:${step.id}`} view={view} stepId={step.id} onDone={() => {}} />
    </div>
  )
}
