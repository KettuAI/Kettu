import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  File01Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  PinIcon,
  RefreshIcon,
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
import {
  countCircuitBreakerRounds,
  stepModeOf,
  type AutoModelCandidate,
  type RoundView,
  type TaskView,
  type WorkflowStep,
} from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Markdown } from '@renderer/features/session/markdown'
import { useAutoPoolCatalog } from '@renderer/features/session/new-session/workflow-auto-pool'
import { namedModelLine } from '@renderer/features/agents/model-origins'
import { ModelWords } from '@renderer/features/agents/model-words'
import { useModelLine } from '@renderer/features/agents/model-line'
import { AutoModelPoolPicker } from '@renderer/features/session/new-session/workflow-auto-pool-picker'
import { SessionView } from '@renderer/features/session/session-view'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { runningFor } from '@renderer/lib/format'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import {
  clearHandoffNote,
  readHandoffNote,
  setHandoffNote,
  useHandoffNote,
} from '@renderer/stores/handoff-notes'
import { useLocalHostLabel } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { taskPanel } from '@renderer/stores/view'
import { updateTask } from './actions'
import { CardRoomContext, useZoneRoom } from './card-room'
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
import { NeedCards, StepNeedCards, StopWorkflowButton } from './needs'
import { PinEditor } from './pin-editor'
import { StepTitleDisplay } from './step-title'
import { useStepTitleParts } from './use-step-title'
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
  overlay,
  focusNeed = null,
  onRestartStep,
  restartStepDisabled = false,
}: {
  view: TaskView
  selectedStepId: string
  tab: TaskInspectorTab
  onTabChange: (tab: TaskInspectorTab) => void
  onClose: () => void
  /** Whether it lies over the task instead of beside it, and so takes the window's corner. */
  overlay: boolean
  /** Incremented by the pinned needs banner to scroll to and focus the active waiting card. */
  focusNeed?: { key: string; nonce: number } | null
  /** Explicit menu-only action to restart the selected step of a stopped workflow. */
  onRestartStep?: (stepId: string) => void
  restartStepDisabled?: boolean
}) {
  const { t } = useTranslation(['tasks', 'common'])
  const asideRef = useRef<HTMLElement>(null)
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

  const [stepPane, setStepPane] = useState<'conversation' | 'details'>('conversation')
  const selectedStep =
    view.workflow.steps.find((s) => s.id === selectedStepId) ?? view.workflow.steps[0]
  const selectedSummary = selectedStep
    ? view.steps.find((s) => s.id === selectedStep.id)
    : undefined
  const selectedRound = selectedStep ? latestRound(view, selectedStep.id) : undefined
  const selectedSession = useSessionsStore((s) =>
    selectedRound?.sessionId ? s.byId[selectedRound.sessionId] : undefined,
  )
  const hasEmbeddedSession = Boolean(selectedRound?.sessionId && selectedSession)
  const showEmbeddedConversation =
    tab === 'step' && hasEmbeddedSession && stepPane === 'conversation'

  useEffect(() => {
    if (!focusNeed) return
    const frame = requestAnimationFrame(() => {
      const root = asideRef.current
      if (!root) return
      const cards = root.querySelectorAll<HTMLElement>('[data-need-key]')
      let card: HTMLElement | null = null
      for (const candidate of cards) {
        if (candidate.dataset.needKey === focusNeed.key) {
          card = candidate
          break
        }
      }
      card ??= cards[0] ?? null
      if (!card) return
      card.scrollIntoView({ block: 'nearest' })
      const target =
        card.querySelector<HTMLElement>(
          'textarea:not([disabled]), input:not([type="hidden"]):not([disabled])',
        ) ?? card.querySelector<HTMLElement>('button:not([disabled])')
      target?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [focusNeed])

  return (
    <aside
      ref={asideRef}
      aria-label={t('inspector.label')}
      className="flex h-full min-h-0 flex-col"
    >
      {/* In the title row beside the left sheet's TopBar */}
      <TopBar cornered={overlay} className="gap-1 px-2.5">
        <BarGroup className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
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
                      'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[calc(10px*var(--ui-scale))] font-semibold tabular-nums',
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
        </BarGroup>
        <BarRoom fixed />
        <BarGroup className="shrink-0">
          <Button
            variant="quiet"
            size="icon-sm"
            aria-label={t('common:actions.close')}
            title={t('common:actions.close')}
            onClick={onClose}
          >
            <Glyph icon={Cancel01Icon} size={14} />
          </Button>
        </BarGroup>
      </TopBar>

      {tab === 'step' && selectedStep && selectedSummary && (
        <StepWorkbenchSubbar
          view={view}
          step={selectedStep}
          round={selectedRound}
          hasEmbeddedSession={hasEmbeddedSession}
          stepPane={stepPane}
          onStepPaneChange={setStepPane}
          onRestartStep={onRestartStep ? () => onRestartStep(selectedStep.id) : undefined}
          restartStepDisabled={restartStepDisabled}
        />
      )}

      {showEmbeddedConversation && selectedStep && selectedRound?.sessionId ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <StepActionZone view={view} step={selectedStep} round={selectedRound} />
          <div className="min-h-0 flex-1 overflow-hidden">
            <SessionView
              key={selectedRound.sessionId}
              sessionId={selectedRound.sessionId}
              embedded
            />
          </div>
        </div>
      ) : (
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
      )}
    </aside>
  )
}

function StepWorkbenchSubbar({
  view,
  step,
  round,
  hasEmbeddedSession,
  stepPane,
  onStepPaneChange,
  onRestartStep,
  restartStepDisabled = false,
}: {
  view: TaskView
  step: WorkflowStep
  round: RoundView | undefined
  hasEmbeddedSession: boolean
  stepPane: 'conversation' | 'details'
  onStepPaneChange: (pane: 'conversation' | 'details') => void
  onRestartStep?: () => void
  restartStepDisabled?: boolean
}) {
  const { t } = useTranslation('tasks')
  const session = useSessionsStore((s) => (round?.sessionId ? s.byId[round.sessionId] : undefined))
  const summaryStep = view.steps.find((s) => s.id === step.id)
  const parts = useStepTitleParts({
    density: 'tree',
    summary: session ?? null,
    step: summaryStep ?? null,
    round: round ?? null,
    view,
  })
  const canOpenFull = Boolean(round?.sessionId && (session || round.hostId))
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--border-subtle) bg-app px-3 py-2">
      <div className="min-w-0 flex-1">
        <StepTitleDisplay parts={parts} className="text-meta font-medium text-primary" />
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {hasEmbeddedSession && (
          <SegmentedControl<'conversation' | 'details'>
            aria-label={t('inspector.tabs.step')}
            variant="tray"
            size="sm"
            value={stepPane}
            onChange={onStepPaneChange}
            options={[
              { value: 'conversation', label: t('workbench.liveConversation') },
              { value: 'details', label: t('workbench.stepDetails') },
            ]}
          />
        )}
        {view.status === 'cancelled' && onRestartStep && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t('page.more')}
                  title={t('page.more')}
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={14} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={restartStepDisabled} onClick={onRestartStep}>
                <MenuGlyph icon={RefreshIcon} />
                {t('menu.restartStep')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {canOpenFull && round?.sessionId && (
          <Button
            size="icon-xs"
            variant="quiet"
            aria-label={
              round.hostId ? t('inspector.openRemoteSession') : t('workbench.openFullSession')
            }
            title={round.hostId ? t('inspector.openRemoteSession') : t('workbench.openFullSession')}
            onClick={() =>
              openStepSession(round.sessionId!, view.projectPath, round.hostId, round.projectPath)
            }
          >
            <Glyph icon={LinkSquare02Icon} size={13} />
          </Button>
        )}
      </div>
    </div>
  )
}

/** Pinned action bar above an embedded step conversation (needs cards + collab Complete & continue). */
function StepActionZone({
  view,
  step,
  round,
}: {
  view: TaskView
  step: WorkflowStep
  round: RoundView | undefined
}) {
  const hasStepNeed =
    view.status === 'running' &&
    view.needs.some((n) => n.kind === 'circuit_breaker' || n.stepId === step.id)
  const isLiveCollab =
    view.status === 'running' &&
    stepModeOf(step) === 'collab' &&
    round !== undefined &&
    (round.state === 'working' ||
      round.state === 'starting' ||
      round.state === 'picking' ||
      round.state === 'queued')
  if (!hasStepNeed && !isLiveCollab) return null
  return (
    <PinnedCards>
      {hasStepNeed && <StepNeedCards view={view} stepId={step.id} />}
      {isLiveCollab && <CollabCompleteBar view={view} step={step} round={round} />}
    </PinnedCards>
  )
}

/** The cards above the conversation, each fitted to the zone; several scroll past one another. */
function PinnedCards({ children }: { children: ReactNode }) {
  const { ref, max, room } = useZoneRoom()
  return (
    <div
      ref={ref}
      style={{ maxHeight: max }}
      className="flex shrink-0 flex-col gap-2.5 overflow-y-auto border-b border-(--border-subtle) bg-(--bg-app) px-3 py-2.5"
    >
      <CardRoomContext value={room}>{children}</CardRoomContext>
    </div>
  )
}

/** Deterministic "Complete & continue" action bar for `mode: 'collab'` steps. */
function CollabCompleteBar({
  view,
  step,
  round,
}: {
  view: TaskView
  step: WorkflowStep
  round: RoundView
}) {
  const { t } = useTranslation('tasks')
  const { note, busy, error } = useHandoffNote(view.id, round.id)
  const multiOutcome = step.outcomes.length > 1

  const complete = async (outcome?: string) => {
    if (readHandoffNote(view.id, round.id).busy) return
    setHandoffNote(view.id, round.id, { busy: true, error: null })
    try {
      await useTasksStore.getState().request(taskHost(view.id), () =>
        host('tasks.completeStep', {
          taskId: view.id,
          stepId: step.id,
          roundId: round.id,
          ...(outcome ? { outcome } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        }),
      )
      clearHandoffNote(view.id, round.id)
    } catch (reason) {
      setHandoffNote(view.id, round.id, { busy: false, error: errorMessage(reason) })
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-(--border-subtle) bg-surface p-3 shadow-(--thread-card-shadow)">
      <div className="flex items-center justify-between gap-2">
        <span className="text-small font-medium text-primary">
          {t('workbench.collabCompleteHint')}
        </span>
      </div>
      <input
        type="text"
        value={note}
        disabled={busy}
        placeholder={t('workbench.collabNotePlaceholder')}
        onChange={(e) => setHandoffNote(view.id, round.id, { note: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' && !multiOutcome) {
            e.preventDefault()
            void complete(step.outcomes[0]?.name)
          }
        }}
        className="h-8 rounded-lg bg-subtle px-2.5 text-small text-primary outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
      />
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <StopWorkflowButton view={view} disabled={busy} className="mr-auto" />
        {multiOutcome ? (
          step.outcomes.map((outcome, idx) => (
            <Button
              key={outcome.name}
              size="sm"
              variant={idx === 0 ? 'default' : 'outline'}
              disabled={busy}
              onClick={() => void complete(outcome.name)}
            >
              {outcomeTitle(view.workflow, step.id, outcome.name)}
            </Button>
          ))
        ) : (
          <Button size="sm" disabled={busy} onClick={() => void complete(step.outcomes[0]?.name)}>
            <Glyph icon={CheckmarkCircle02Icon} size={13} />
            <span>{t('workbench.collabComplete')}</span>
          </Button>
        )}
      </div>
    </div>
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
  const { t, i18n } = useTranslation(['tasks', 'session', 'common'])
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
  const line = useModelLine()
  const homeLabel = useLocalHostLabel(t('pin.thisComputer'))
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
  const breakerRoundCount =
    cb?.maxRounds !== null ? countCircuitBreakerRounds(view.rounds).counted : 0
  const breakerParts = cb
    ? [
        cb.maxRounds !== null
          ? `${breakerRoundCount}/${cb.maxRounds} ${t('circuitBreaker.roundsShort', { count: cb.maxRounds }).replace(String(cb.maxRounds), '').trim()}`.trim()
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
    : modeLook(view.permission?.mode, view.permission?.agentId)
  const effectivePermissionFull =
    effectivePermissionLevel === 'full-access' ||
    (effectivePermissionLevel === null &&
      isFullAccessMode(view.permission?.mode, view.permission?.agentId))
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
      {/* Actionable cards (input trigger, review, stuck, collab) always appear first with zero scrolling */}
      {stepNeeds.length > 0 && <StepNeedCards view={view} stepId={step.id} />}
      {view.status === 'running' &&
        stepModeOf(step) === 'collab' &&
        round !== undefined &&
        (round.state === 'working' ||
          round.state === 'starting' ||
          round.state === 'picking' ||
          round.state === 'queued') && <CollabCompleteBar view={view} step={step} round={round} />}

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
            <div className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
              {t('inspector.executor')}
            </div>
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
            <div className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
              {t('inspector.modelAndEffort')}
            </div>
            <div className="mt-0.5 truncate text-meta font-medium text-primary">
              {step.by === 'you'
                ? t('flow.yourCall')
                : pick
                  ? models.model
                    ? namedModelLine(
                        line,
                        { origin: models.origin, name: models.model },
                        models.effort,
                      )
                    : pickLine(line, pick, effectiveHostId, models)
                  : t('flow.picksAtStart')}
            </div>
          </div>

          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
              {t('inspector.host')}
            </div>
            <div className="mt-0.5 flex items-center gap-1 truncate text-meta font-medium text-primary">
              <Glyph
                icon={ComputerIcon}
                size={12}
                className={cn('shrink-0', remoteHost ? 'text-(--control-on)' : 'text-icon')}
              />
              <span className="truncate">{remoteHost ?? homeLabel}</span>
            </div>
          </div>

          <div className="rounded-lg bg-subtle px-2.5 py-1.5">
            <div className="text-[calc(10.5px*var(--ui-scale))] text-tertiary">
              {t('inspector.roundAndTime')}
            </div>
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
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--thread-line) bg-surface px-1.5 py-0.5 text-[calc(11px*var(--ui-scale))] font-medium text-secondary transition-colors hover:text-primary"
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
              <DropdownMenuContent side="bottom" align="end" sideOffset={6} className="min-w-52">
                <DropdownMenuGroup>
                  <DropdownMenuLabel className="flex flex-col gap-0.5">
                    <span>{t('inspector.permission')}</span>
                    <span className="text-[calc(11px*var(--ui-scale))] font-normal text-tertiary">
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
                        <Fragment key={level}>
                          {danger && <DropdownMenuSeparator />}
                          <DropdownMenuRadioItem value={level} closeOnClick>
                            <Glyph
                              icon={MODE_GLYPH[look]}
                              size={14}
                              className={cn('shrink-0', danger ? 'text-danger' : 'text-icon')}
                            />
                            <span className={cn('truncate font-medium', danger && 'text-danger')}>
                              {t(`session:workflow.permission.modes.${level}.name`)}
                            </span>
                          </DropdownMenuRadioItem>
                        </Fragment>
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
        {round?.missingTools && round.missingTools.length > 0 && (
          <div className="rounded-lg bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-2.5 py-2 text-small text-(--attention)">
            {t('inspector.toolsNotCarried', {
              host: round.hostName ?? remoteHost ?? round.hostId ?? '',
              names: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
                round.missingTools,
              ),
              count: round.missingTools.length,
            })}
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
                          void useTasksStore
                            .getState()
                            .request(taskHost(view.id), () =>
                              host('tasks.setAutoPool', { taskId: view.id, pool: draftPool }),
                            )
                            .then(() => setPoolOpen(false))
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
                    className="inline-flex max-w-full items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[calc(11px*var(--ui-scale))] text-primary shadow-[inset_0_0_0_0.5px_var(--border-subtle)]"
                  >
                    <AgentMark agent={candidate.agentId} size={10} hostId={taskHostId} />
                    <span className="truncate font-medium">
                      {agentName(candidate.agentId, taskHostId)}
                    </span>
                    <span className="text-tertiary">·</span>
                    <ModelWords
                      {...modelLabel(candidate.agentId, candidate.model)}
                      className="max-w-48 text-secondary"
                    />
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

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
