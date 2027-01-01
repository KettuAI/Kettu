import { useState } from 'react'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { GlideList } from '@renderer/components/glide-list'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Folder01Icon,
  GitBranchIcon,
  Layers01Icon,
  RepeatIcon,
  StopCircleIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RoutineView } from '@shared/routines'
import type { SessionGoal } from '@shared/session-goal'
import { isMergeRequest, pullRequestNumberPrefix, type PullRequest } from '@shared/git'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PrIcon } from '@renderer/features/git/pr-icon'
import { prStateText } from '@renderer/features/git/pr-text'
import { Glyph } from '@renderer/features/shell/glyph'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { cn } from '@renderer/lib/utils'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import { openRoutine } from '@renderer/stores/view'
import { useHeaderChip } from './header-chip'
import { BranchNavigatorPopoverContent } from './branch-navigator'
import { sessionLinkProps, useLinkSessionId } from './open-link'
import { GoalChipPopoverContent, GoalStatusMark } from './goal-chip'
import { PlanChipPopoverContent, PlanRing } from './plan-chip'
import { parentChipText, summarizeFamilyTrigger, type SessionFamily } from './session-family-model'
import type {
  BranchNavigatorState,
  SessionPlanState,
  SessionWorkspaceModel,
} from './session-header-hooks'
import type { HeaderChipId } from './session-header-layout'
import { SessionWorkspacePopoverContent } from './session-workspace-chip'
import { SUBAGENTS_ICON } from './subagent/icon'
import { BackgroundDots, TurnDots } from './turn-dots'
import type { SessionViewersState } from './use-session-viewers'

type OverflowSubView = 'family' | 'branch' | 'workspace' | 'plan' | 'goal'

const SessionFamilyPopoverContent = lazySoon(() =>
  import('./session-family-popover').then((module) => ({
    default: module.SessionFamilyPopoverContent,
  })),
)

export interface HeaderOverflowSwarmState {
  title: string
  workingCount: number
  needsYouCount: number
  onOpen: () => void
}

export interface HeaderOverflowWorkflowStopState {
  label: string
  onStop: () => void
}

export interface SessionHeaderOverflowProps {
  hiddenIds: readonly HeaderChipId[]
  summary: SteadySummary
  family: SessionFamily | null
  branchState: BranchNavigatorState
  workspaceModel: SessionWorkspaceModel | null
  pr: PullRequest | null
  planState: SessionPlanState | null
  goal?: SessionGoal | null
  viewersState: SessionViewersState | null
  /** The Routines whose runs come into the session. */
  routines?: readonly RoutineView[]
  swarmState?: HeaderOverflowSwarmState | null
  workflowStop?: HeaderOverflowWorkflowStopState | null
}

/**
 * Trailing `+N` chip rendered when narrow panes or stacked header contexts exceed the top bar
 * budget. Clicking opens a compact summary list that drills directly into the native detail views.
 */
export function SessionHeaderOverflow({
  hiddenIds,
  summary,
  family,
  branchState,
  workspaceModel,
  pr,
  planState,
  goal,
  viewersState,
  routines = [],
  swarmState,
  workflowStop,
}: SessionHeaderOverflowProps) {
  const { t } = useTranslation('session')
  const { t: tg } = useTranslation('git')
  const chip = useHeaderChip()
  const [open, setOpen] = useState(false)
  const [subView, setSubView] = useState<OverflowSubView | null>(null)
  const resolvedSessionId = useLinkSessionId(summary.id)

  if (hiddenIds.length === 0) return null

  const triggerLabel = t('headerOverflow.trigger', { count: hiddenIds.length })
  const closeAll = () => {
    setOpen(false)
    setSubView(null)
  }

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) setSubView(null)
  }

  const familySummary = family && !family.parent ? summarizeFamilyTrigger(family) : null

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={chip(
                <button
                  type="button"
                  aria-label={triggerLabel}
                  data-testid="session-header-overflow"
                  className="ks-chip ks-chip--overflow app-region-no-drag"
                >
                  <span className="tabular">+{hiddenIds.length}</span>
                </button>,
                { id: 'more', label: triggerLabel, count: `+${hiddenIds.length}` },
              )}
            />
          }
        />
        <TooltipContent>{triggerLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={8}
        className={cn(
          'ks-overflow-pop app-region-no-drag gap-0 overflow-hidden p-0',
          subView === 'family'
            ? 'w-[calc(368px*var(--ui-scale))] max-w-[min(400px*var(--ui-scale),calc(100vw-24px))]'
            : subView === 'goal'
              ? 'w-[calc(356px*var(--ui-scale))] max-w-[calc(100vw-24px)]'
              : subView === 'plan'
                ? 'w-[calc(320px*var(--ui-scale))] max-w-[calc(100vw-24px)]'
                : subView === 'branch'
                  ? 'w-[calc(360px*var(--ui-scale))] max-w-[min(400px*var(--ui-scale),calc(100vw-24px))]'
                  : subView === 'workspace'
                    ? 'w-84 max-w-[min(360px*var(--ui-scale),calc(100vw-24px))]'
                    : 'w-[calc(296px*var(--ui-scale))] max-w-[min(340px*var(--ui-scale),calc(100vw-24px))]',
        )}
        data-testid="session-header-overflow-popover"
      >
        {open && subView !== null ? (
          <div className="ks-overflow-sub">
            <div className="ks-overflow-sub__bar">
              <button
                type="button"
                className="ks-overflow-sub__back"
                onClick={() => setSubView(null)}
              >
                <Icon icon={ArrowLeft01Icon} size={13} />
                <span>{t('headerOverflow.back')}</span>
              </button>
              {subView === 'workspace' && workspaceModel && workspaceModel.isMultiFolder && (
                <span
                  className={cn(
                    'ks-workspace-pop__mode',
                    workspaceModel.readOnly
                      ? 'ks-workspace-pop__mode--readonly'
                      : 'ks-workspace-pop__mode--writable',
                  )}
                >
                  {workspaceModel.readOnly ? t('workspace.readOnly') : t('workspace.writable')}
                </span>
              )}
            </div>
            {subView === 'workspace' && workspaceModel && (
              <SessionWorkspacePopoverContent
                model={workspaceModel}
                summary={summary}
                showHeader={false}
                onClose={closeAll}
              />
            )}
            {subView === 'family' && family && (
              <PartBoundary>
                <SessionFamilyPopoverContent family={family} onClose={closeAll} />
              </PartBoundary>
            )}
            {subView === 'branch' && branchState.supported && (
              <BranchNavigatorPopoverContent
                summary={summary}
                state={branchState}
                onClose={closeAll}
              />
            )}
            {subView === 'plan' && planState && (
              <PlanChipPopoverContent
                sessionId={summary.id}
                state={planState}
                open={open}
                flat
                onClose={closeAll}
              />
            )}
            {subView === 'goal' && goal && (
              <GoalChipPopoverContent
                sessionId={summary.id}
                goal={goal}
                open={open}
                onClose={closeAll}
              />
            )}
          </div>
        ) : open ? (
          <div className="ks-overflow-list">
            <div className="ks-overflow-list__head">
              <span className="ks-overflow-list__title">{t('headerOverflow.title')}</span>
              <span className="ks-overflow-list__count tabular">
                {t('headerOverflow.count', { count: hiddenIds.length })}
              </span>
            </div>
            <GlideList
              rows=".ks-overflow-row:not(.ks-overflow-row--static)"
              className="ks-overflow-list__rows"
            >
              {hiddenIds.map((id) => {
                if (id === 'workflowStop' && workflowStop) {
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-workflow-stop"
                      onClick={() => {
                        closeAll()
                        workflowStop.onStop()
                      }}
                    >
                      <span className="ks-overflow-row__icon">
                        <Glyph icon={StopCircleIcon} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{workflowStop.label}</span>
                      </span>
                    </button>
                  )
                }

                if (id === 'swarm' && swarmState) {
                  const subParts: string[] = []
                  if (swarmState.workingCount > 0) {
                    subParts.push(t('swarm.headerChip.working', { count: swarmState.workingCount }))
                  }
                  if (swarmState.needsYouCount > 0) {
                    subParts.push(
                      t('swarm.headerChip.needsYou', { count: swarmState.needsYouCount }),
                    )
                  }
                  const sub =
                    subParts.length > 0 ? subParts.join(' · ') : t('swarm.headerChip.done')
                  const badgeCount =
                    swarmState.needsYouCount > 0
                      ? swarmState.needsYouCount
                      : swarmState.workingCount
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-swarm"
                      onClick={() => {
                        closeAll()
                        swarmState.onOpen()
                      }}
                    >
                      <span className="ks-overflow-row__icon">
                        <Glyph icon={SWARM_ICON} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{swarmState.title}</span>
                        <span className="ks-overflow-row__sub">{sub}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        {badgeCount > 0 && <span>{badgeCount}</span>}
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'workspace' && workspaceModel) {
                  const sub = workspaceModel.isMultiFolder
                    ? t('workspace.chip', {
                        name: workspaceModel.cwdName,
                        count: workspaceModel.otherCount,
                      })
                    : workspaceModel.cwdName
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-workspace"
                      onClick={() => setSubView('workspace')}
                    >
                      <span
                        className={cn(
                          'ks-overflow-row__icon',
                          workspaceModel.limitedToCwd && 'text-warning',
                        )}
                      >
                        <Glyph
                          icon={
                            workspaceModel.limitedToCwd
                              ? Alert02Icon
                              : workspaceModel.isMultiFolder
                                ? Layers01Icon
                                : Folder01Icon
                          }
                          size={14}
                        />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('workspace.title')}</span>
                        <span className="ks-overflow-row__sub">{sub}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        {workspaceModel.isMultiFolder && <span>+{workspaceModel.otherCount}</span>}
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'family' && family && familySummary) {
                  const icon =
                    familySummary.tone === 'waiting' ? (
                      <span className="size-1.5 rounded-full bg-attention-dot shadow-[0_0_0_2px_var(--attention-halo)]" />
                    ) : familySummary.tone === 'error' ? (
                      <span className="size-1.5 rounded-full bg-danger" />
                    ) : familySummary.tone === 'running' ? (
                      <TurnDots phase="working" />
                    ) : familySummary.tone === 'background' ? (
                      <BackgroundDots />
                    ) : (
                      <Icon icon={SUBAGENTS_ICON} size={14} />
                    )
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-family"
                      onClick={() => setSubView('family')}
                    >
                      <span className="ks-overflow-row__icon">{icon}</span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('sessionFamily.title')}</span>
                        <span className="ks-overflow-row__sub">
                          {parentChipText(t, familySummary)}
                        </span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        {familySummary.running > 0 && <span>{familySummary.running}</span>}
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'branch' && branchState.supported) {
                  const sub = branchState.hasBranches
                    ? t('branches.triggerCount', { count: branchState.branchCount })
                    : t('branches.triggerLabel')
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-branch"
                      onClick={() => setSubView('branch')}
                    >
                      <span className="ks-overflow-row__icon">
                        <Icon icon={GitBranchIcon} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('branches.title')}</span>
                        <span className="ks-overflow-row__sub">{sub}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        {branchState.hasBranches && <span>{branchState.branchCount}</span>}
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'goal' && goal) {
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-goal"
                      onClick={() => setSubView('goal')}
                    >
                      <span className="ks-overflow-row__icon">
                        <GoalStatusMark status={goal.status} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('goalChip.title')}</span>
                        <span className="ks-overflow-row__sub">{goal.objective}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>{t(`goalChip.status.${goal.status}`)}</span>
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'plan' && planState) {
                  return (
                    <button
                      key={id}
                      type="button"
                      className="ks-overflow-row"
                      data-testid="header-overflow-plan"
                      onClick={() => setSubView('plan')}
                    >
                      <span className="ks-overflow-row__icon">
                        <PlanRing items={planState.items} tone={planState.tone} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('planChip.title')}</span>
                        {planState.stepText && (
                          <span className="ks-overflow-row__sub">{planState.stepText}</span>
                        )}
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>
                          {t('planChip.count', { step: planState.done, total: planState.total })}
                        </span>
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </span>
                    </button>
                  )
                }

                if (id === 'pr' && pr) {
                  const mr = isMergeRequest(pr)
                  const prefix = pullRequestNumberPrefix(pr)
                  const stateText = prStateText(pr.state)
                  return (
                    <a
                      key={id}
                      {...sessionLinkProps(pr.url, resolvedSessionId)}
                      className="ks-overflow-row"
                      data-testid="header-overflow-pr"
                      onClick={closeAll}
                    >
                      <span className="ks-overflow-row__icon">
                        <PrIcon state={pr.state} kind={mr ? 'mr' : 'pr'} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">
                          {tg(mr ? 'status.mergeRequestState' : 'status.pullRequestState', {
                            number: pr.number,
                            state: stateText,
                          })}
                        </span>
                        <span className="ks-overflow-row__sub">{pr.title}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>
                          {prefix}
                          {pr.number}
                        </span>
                        <Icon icon={ArrowUpRight01Icon} size={12} />
                      </span>
                    </a>
                  )
                }

                if (id === 'routines') {
                  return routines.map((routine) => (
                    <button
                      key={`${id}:${routine.id}`}
                      type="button"
                      className="ks-overflow-row"
                      onClick={() => {
                        closeAll()
                        openRoutine(routine.id)
                      }}
                    >
                      <span className="ks-overflow-row__icon">
                        <Icon icon={RepeatIcon} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('routineChip.title')}</span>
                        <span className="ks-overflow-row__sub">{routine.name}</span>
                      </span>
                      <span className="ks-overflow-row__end">
                        <Icon icon={ArrowUpRight01Icon} size={12} />
                      </span>
                    </button>
                  ))
                }

                if (id === 'viewers' && viewersState) {
                  return (
                    <div
                      key={id}
                      className="ks-overflow-row ks-overflow-row--static"
                      data-testid="header-overflow-viewers"
                    >
                      <span className="ks-overflow-row__icon">
                        <Icon icon={ViewIcon} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">
                          {t('headerOverflow.viewers')}
                        </span>
                        <span className="ks-overflow-row__sub">{viewersState.allLabel}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>{viewersState.names.length}</span>
                      </span>
                    </div>
                  )
                }

                return null
              })}
            </GlideList>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
