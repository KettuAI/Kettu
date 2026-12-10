import { useState } from 'react'
import {
  AiChat02Icon,
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Folder01Icon,
  GitBranchIcon,
  Layers01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import {
  isMergeRequest,
  pullRequestNumberPrefix,
  type PullRequest,
  type SessionWorktree,
} from '@shared/git'
import { Icon } from '@renderer/components/affect/app-shell'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PrIcon } from '@renderer/features/git/pr-icon'
import { prStateText } from '@renderer/features/git/pr-text'
import { Glyph } from '@renderer/features/shell/glyph'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { BranchNavigatorPopoverContent } from './branch-navigator'
import { sessionLinkProps, useLinkSessionId } from './open-link'
import { PlanChipPopoverContent, PlanRing } from './plan-chip'
import { SessionFamilyPopoverContent } from './session-family-menu'
import { summarizeFamilyTrigger, type SessionFamily } from './session-family-model'
import type {
  BranchNavigatorState,
  SessionPlanState,
  SessionWorkspaceModel,
} from './session-header-hooks'
import type { HeaderChipId } from './session-header-layout'
import { SessionWorkspacePopoverContent } from './session-workspace-chip'
import { BackgroundDots, TurnDots } from './turn-dots'
import type { SessionViewersState } from './use-session-viewers'
import { WORKTREE_ICON } from './worktree/worktree-icon'

type OverflowSubView = 'family' | 'branch' | 'workspace' | 'plan'

export interface HeaderOverflowSwarmState {
  title: string
  activeCount: number
  totalCount: number
  onOpen: () => void
}

export interface SessionHeaderOverflowProps {
  hiddenIds: readonly HeaderChipId[]
  summary: SessionSummary
  family: SessionFamily | null
  branchState: BranchNavigatorState
  workspaceModel: SessionWorkspaceModel | null
  worktree: SessionWorktree | null
  pr: PullRequest | null
  planState: SessionPlanState | null
  viewersState: SessionViewersState | null
  swarmState?: HeaderOverflowSwarmState | null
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
  worktree,
  pr,
  planState,
  viewersState,
  swarmState,
}: SessionHeaderOverflowProps) {
  const { t } = useTranslation('session')
  const { t: tg } = useTranslation('git')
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
              render={
                <button
                  type="button"
                  aria-label={triggerLabel}
                  data-testid="session-header-overflow"
                  className="ks-chip ks-chip--overflow app-region-no-drag"
                >
                  <span className="tabular">+{hiddenIds.length}</span>
                </button>
              }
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
          subView === 'family' || subView === 'plan'
            ? 'w-[368px] max-w-[min(400px,calc(100vw-24px))]'
            : subView === 'branch'
              ? 'w-[360px] max-w-[min(400px,calc(100vw-24px))]'
              : subView === 'workspace'
                ? 'w-84 max-w-[min(360px,calc(100vw-24px))]'
                : 'w-[296px] max-w-[min(340px,calc(100vw-24px))]',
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
              <SessionFamilyPopoverContent family={family} onClose={closeAll} />
            )}
            {subView === 'branch' && branchState.supported && (
              <BranchNavigatorPopoverContent
                summary={summary}
                initialData={branchState.data}
                blocked={branchState.blocked}
                onUpdated={branchState.setData}
                onClose={closeAll}
              />
            )}
            {subView === 'plan' && planState && (
              <PlanChipPopoverContent
                sessionId={summary.id}
                state={planState}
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
            <div className="ks-overflow-list__rows">
              {hiddenIds.map((id) => {
                if (id === 'swarm' && swarmState) {
                  const sub =
                    swarmState.activeCount > 0
                      ? t('swarm.dock.active', {
                          active: swarmState.activeCount,
                          total: swarmState.totalCount,
                        })
                      : t('swarm.dock.idle', { total: swarmState.totalCount })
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
                        <span>{swarmState.totalCount}</span>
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
                      <Icon icon={AiChat02Icon} size={14} />
                    )
                  const sub =
                    familySummary.tone === 'waiting'
                      ? t('sessionFamily.activity.waiting', { count: familySummary.primaryCount })
                      : familySummary.tone === 'running'
                        ? t('sessionFamily.activity.running', { count: familySummary.primaryCount })
                        : familySummary.tone === 'background'
                          ? t('sessionFamily.activity.active', {
                              count: familySummary.primaryCount,
                            })
                          : familySummary.tone === 'error'
                            ? t('sessionFamily.activity.error', {
                                count: familySummary.primaryCount,
                              })
                            : familySummary.tone === 'subagents'
                              ? t('sessionFamily.subagentCount', {
                                  count: familySummary.primaryCount,
                                })
                              : t('sessionFamily.subSessionCount', {
                                  count: familySummary.primaryCount,
                                })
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
                        <span className="ks-overflow-row__sub">{sub}</span>
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>{familySummary.primaryCount}</span>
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
                        <PlanRing items={planState.items} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label">{t('planChip.title')}</span>
                        {planState.stepText && (
                          <span className="ks-overflow-row__sub">{planState.stepText}</span>
                        )}
                      </span>
                      <span className="ks-overflow-row__end tabular">
                        <span>
                          {t('planChip.count', { step: planState.step, total: planState.total })}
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

                if (id === 'worktree' && worktree) {
                  return (
                    <div
                      key={id}
                      className="ks-overflow-row ks-overflow-row--static"
                      data-testid="header-overflow-worktree"
                    >
                      <span className="ks-overflow-row__icon">
                        <Glyph icon={WORKTREE_ICON} size={14} />
                      </span>
                      <span className="ks-overflow-row__main">
                        <span className="ks-overflow-row__label font-mono text-xs">
                          {worktree.branch}
                        </span>
                        <span className="ks-overflow-row__sub font-mono">
                          {hostPath(worktree.path)}
                        </span>
                      </span>
                    </div>
                  )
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
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
