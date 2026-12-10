import { memo, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ArrowLeft01Icon, ArrowRight01Icon, BubbleChatIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { isBotWorkSession } from '@shared/bots'
import type { SessionView } from '@shared/thread'
import { backTo } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentDotWrap, AgentMark } from '@renderer/components/agents/agent-mark'
import { useAgentDot } from '@renderer/components/agents/use-agent-dot'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { usePane } from '@renderer/features/split/pane-context'
import { usePaneDragSource } from '@renderer/features/split/session-drag-model'
import { PrBarChip } from '@renderer/features/git/pr-bar-chip'
import { Glyph } from '@renderer/features/shell/glyph'
import { HeaderTools, SessionMoreMenu } from '@renderer/features/shell/header-tools'
import { SwarmHeaderChip } from '@renderer/features/swarm/swarm-header-chip'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { StepRoundBadge, TaskCrumb, TaskCrumbLink } from '@renderer/features/tasks/step-crumb'
import { useStepSessionTitle } from '@renderer/features/tasks/use-task'
import { BranchNavigator } from './branch-navigator'
import { PlanChip } from './plan-chip'
import { SessionFamilyMenu } from './session-family-menu'
import {
  buildSessionFamily,
  selectSessionFamilyMembers,
  summarizeFamilyTrigger,
} from './session-family-model'
import {
  useBranchNavigatorState,
  useSessionPlanState,
  useSessionWorkspaceModel,
} from './session-header-hooks'
import {
  HEADER_CHIP_PRIORITY,
  isCompactBarTier,
  useSessionHeaderLayout,
  type HeaderChipDescriptor,
} from './session-header-layout'
import { SessionHeaderOverflow } from './session-header-overflow'
import { SessionWorkspaceChip } from './session-workspace-chip'
import { SUBAGENT_ICON } from './subagent/icon'
import { TurnDots } from './turn-dots'
import { useSessionViewers } from './use-session-viewers'
import { ViewersChip } from './viewers-chip'
import { WorktreeBarChip } from './worktree/worktree-tag'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { SessionTitleField } from '@renderer/features/sidebar/session-menu'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { agentName } from '@renderer/stores/agents'
import { useGitStore } from '@renderer/stores/git'
import { isSessionInArchivedProject, useProjectsStore } from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import { taskFrom, useTasksStore } from '@renderer/stores/tasks'
import {
  hostOfSession,
  sessionArchived,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot, openRoutine, openSession } from '@renderer/stores/view'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { sessionFolder } from '@renderer/lib/session-folder'
import { workspaceChipMetrics } from '@renderer/lib/workspace-popover'
import { cn } from '@renderer/lib/utils'

/** A sub-session's parent at the start of the top bar, then a slash: back to the parent. */
export function ParentLink({ parent }: { parent: SessionSummary }) {
  const { t } = useTranslation('session')
  const parentHostId = hostOfSession(parent)
  const parentDot = useAgentDot(parent.origin === 'subagent' ? parent.agentId : null, parentHostId)
  const title = sessionTitle(parent)
  const label = t('subSession.back', { title })
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="quiet"
              size="compact"
              aria-label={label}
              className="ks-crumb h-6.5 min-w-16 shrink-1000 justify-start gap-1.5 pr-2 pl-1 font-normal"
              onClick={() =>
                backTo({ kind: 'session', sessionId: parent.id }, () =>
                  openSession(parent.id, parent.projectPath),
                )
              }
            />
          }
        >
          <Glyph icon={ArrowLeft01Icon} size={13} className="shrink-0" />
          {parent.origin === 'subagent' ? (
            <AgentDotWrap color={parentDot} size={14}>
              <Glyph icon={SUBAGENT_ICON} size={14} className="shrink-0" />
            </AgentDotWrap>
          ) : (
            <AgentMark
              agent={parent.agentId}
              size={14}
              hostId={parentHostId}
              className="shrink-0"
            />
          )}
          <span className="ks-crumb__label min-w-0 max-w-24 truncate">{title}</span>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <span aria-hidden className="mx-1.5 shrink-0 text-ui text-border-strong">
        /
      </span>
    </>
  )
}

/** A Bot's work session starts its top bar with the Bot, which goes back to the Bot's page. */
function BotCrumb({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('bots')
  const ref = summary.bot!
  const bot = useBotsStore((s) => s.byId[ref.botId])
  const name = bot?.name ?? ref.botName ?? ''
  return (
    <>
      <Button
        variant="quiet"
        size="compact"
        className="ks-crumb min-w-16 shrink-1000 justify-start gap-1.5 px-1.5"
        aria-label={t('page.back', { name })}
        title={t('page.back', { name })}
        onClick={() => openBot(ref.botId)}
      >
        {bot && (
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={14}
            className="shrink-0"
          />
        )}
        <span className="ks-crumb__label min-w-0 truncate">{name}</span>
      </Button>
      <span className="ks-crumb-sep">
        <Icon icon={ArrowRight01Icon} size={14} />
      </span>
    </>
  )
}

/**
 * The session's top bar, as App Shell's chat bar: the agent's mark and the title, which a click
 * renames and which drags its pane, then its More menu, the branch's pull request, the agent's plan
 * and who else has it in front; the pane buttons at the right.
 */
export const SessionHeader = memo(function SessionHeader({
  summary,
  session,
}: {
  summary: SessionSummary
  session: SessionView | undefined
}) {
  const { t: ts } = useTranslation('session')
  const { t: tt } = useTranslation('tasks')
  const sessionHostId = hostOfSession(summary)
  const subagentDot = useAgentDot(
    summary.origin === 'subagent' ? summary.agentId : null,
    sessionHostId,
  )
  const familyMembers = useSessionsStore(
    useShallow((s) => selectSessionFamilyMembers(s.byId, summary.id)),
  )
  const family = useMemo(
    () => buildSessionFamily(familyMembers, summary.id),
    [familyMembers, summary.id],
  )
  const routine = useRoutinesStore((s) =>
    summary.routine ? s.byId[summary.routine.routineId] : undefined,
  )
  const groupRef = useRef<HTMLDivElement>(null)
  const titleButtonRef = useRef<HTMLButtonElement>(null)
  const rename = useRenaming(() => titleButtonRef.current)
  // The field starts at the button's width, so a short title does not jump wider.
  const [titleWidth, setTitleWidth] = useState(0)
  const measureTitle = () => setTitleWidth(titleButtonRef.current?.offsetWidth ?? 0)
  const stepTitle = useStepSessionTitle(summary)
  // The conversation a task started from, which the task's row holds as Started here.
  const originTask = useTasksStore((s) =>
    summary.task ? undefined : taskFrom(s.summaries, summary.id),
  )
  const hasRoundBadge = useTasksStore((s) => {
    if (!summary.task) return false
    const round = s.views?.[summary.task.taskId]?.rounds.findLast(
      (item) => item.sessionId === summary.id,
    )
    return Boolean(round && round.n >= 2)
  })
  const title = originTask ? tt('row.startedHere') : (stepTitle ?? sessionTitle(summary))
  const pane = usePane()
  const regeneratingTitle = useSessionsStore((s) => Boolean(s.regeneratingTitles?.[summary.id]))
  const sessionIsArchived = useSessionsStore((s) => sessionArchived(s.byId, summary.id))
  const projectIsArchived = useProjectsStore((s) => isSessionInArchivedProject(summary, s.projects))
  const archived = sessionIsArchived || projectIsArchived
  const botWork = isBotWorkSession(summary)

  const folder = sessionFolder(summary)
  const branchState = useBranchNavigatorState(summary, session, archived, !botWork)
  const workspaceModel = useSessionWorkspaceModel(summary, session)
  const pr = useGitStore((s) => s.currentPr?.[folder] ?? null)
  const planEligible = Boolean(session && !archived && summary.origin !== 'subagent' && !botWork)
  const planState = useSessionPlanState(summary.id, session?.status, planEligible)
  const viewersState = useSessionViewers(summary.id, summary.projectPath)
  const swarm = useSwarmContext(summary.id)
  const { openSwarmPane } = swarm
  const swarmActiveCount = swarm.snapshot
    ? swarm.snapshot.members.filter((member) => member.state === 'working').length
    : (swarm.badge?.activeCount ?? 0)
  const swarmTotalCount = swarm.snapshot
    ? swarm.snapshot.members.filter((member) => member.state !== 'killed').length
    : (swarm.badge?.totalCount ?? 0)
  const swarmOverflowState = useMemo(
    () =>
      swarm.hasSwarm
        ? {
            title: swarm.snapshot?.title || swarm.badge?.title || ts('swarm.untitled'),
            activeCount: swarmActiveCount,
            totalCount: swarmTotalCount,
            onOpen: () => openSwarmPane('members'),
          }
        : null,
    [
      swarm.hasSwarm,
      swarm.snapshot?.title,
      swarm.badge?.title,
      swarmActiveCount,
      swarmTotalCount,
      openSwarmPane,
      ts,
    ],
  )

  const hasCrumb = Boolean(
    (routine && summary.routine) ||
    summary.bot?.role === 'work' ||
    family?.parent ||
    summary.task ||
    originTask,
  )

  const chipDescriptors = useMemo<HeaderChipDescriptor[]>(() => {
    const list: HeaderChipDescriptor[] = []
    if (swarm.hasSwarm) {
      list.push({
        id: 'swarm',
        priority:
          swarmActiveCount > 0 ? HEADER_CHIP_PRIORITY.swarmActive : HEADER_CHIP_PRIORITY.swarmQuiet,
        fullWidth: 112,
        compactWidth: 56,
      })
    }
    if (family && !family.parent) {
      const trig = summarizeFamilyTrigger(family)
      const priority =
        trig.tone === 'waiting' || trig.tone === 'error'
          ? HEADER_CHIP_PRIORITY.familyAlert
          : trig.tone === 'running' || trig.tone === 'background'
            ? HEADER_CHIP_PRIORITY.familyActive
            : HEADER_CHIP_PRIORITY.familyQuiet
      list.push({
        id: 'family',
        priority,
        fullWidth: trig.showSubduedTotal ? 132 : 112,
        compactWidth: 40,
      })
    }
    if (!botWork && branchState.supported) {
      list.push({
        id: 'branch',
        priority: HEADER_CHIP_PRIORITY.branch,
        fullWidth: branchState.hasBranches ? 96 : 44,
        compactWidth: branchState.hasBranches ? 38 : 26,
      })
    }
    if (workspaceModel) {
      const metrics = workspaceChipMetrics({
        isMultiFolder: workspaceModel.isMultiFolder,
        cwdName: workspaceModel.cwdName,
        otherCount: workspaceModel.otherCount,
        worktreeBranch: workspaceModel.worktreeBranch,
        limitedToCwd: workspaceModel.limitedToCwd,
      })
      list.push({
        id: 'workspace',
        priority: workspaceModel.limitedToCwd
          ? HEADER_CHIP_PRIORITY.workspaceWarn
          : HEADER_CHIP_PRIORITY.workspace,
        fullWidth: metrics.fullWidth,
        compactWidth: metrics.compactWidth,
        ...(metrics.iconWidth !== undefined ? { iconWidth: metrics.iconWidth } : {}),
      })
    }
    if (summary.worktree) {
      list.push({
        id: 'worktree',
        priority: HEADER_CHIP_PRIORITY.worktree,
        fullWidth: Math.min(176, 36 + summary.worktree.branch.length * 7),
        compactWidth: 96,
        iconWidth: 26,
        iconAtNarrow: true,
      })
    }
    if (pr) {
      list.push({
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 58,
      })
    }
    if (planState) {
      list.push({
        id: 'plan',
        priority:
          planState.tone === 'ended'
            ? HEADER_CHIP_PRIORITY.planEnded
            : HEADER_CHIP_PRIORITY.planActive,
        fullWidth: planState.stepText ? 196 : 56,
        compactWidth: 50,
        iconWidth: 26,
      })
    }
    if (viewersState) {
      list.push({
        id: 'viewers',
        priority: HEADER_CHIP_PRIORITY.viewers,
        fullWidth: 120,
        compactWidth: 38,
      })
    }
    return list
  }, [
    swarm.hasSwarm,
    swarmActiveCount,
    family,
    botWork,
    branchState,
    workspaceModel,
    summary.worktree,
    pr,
    planState,
    viewersState,
  ])

  const layout = useSessionHeaderLayout(groupRef, {
    hasCrumb,
    hasRoundBadge,
    chips: chipDescriptors,
  })
  const visibleChipSet = useMemo(() => new Set(layout.visibleIds), [layout.visibleIds])
  const compactBar = isCompactBarTier(layout.tier)

  return (
    <TopBar
      cornered={pane?.cornered}
      className={cn(compactBar && 'gap-1.5 pr-2.5', compactBar && !pane?.cornered && 'pl-3.5')}
    >
      {/* Context chips step down into compact icon + count pills before the title gives way;
          if stacked chips still exceed the narrow bar, lower-priority ones fold into `+N`. */}
      <NoDrag
        ref={groupRef}
        data-header-tier={layout.tier}
        className={cn('ks-header-group min-w-0 overflow-x-clip', compactBar ? 'gap-1.5' : 'gap-2')}
      >
        {routine && summary.routine && (
          <>
            <Button
              variant="quiet"
              size="compact"
              className="ks-crumb min-w-16 shrink-1000 justify-start px-1.5"
              aria-label={ts('routine.link', { name: routine.name })}
              onClick={() => openRoutine(summary.routine!.routineId)}
            >
              <span className="min-w-0 truncate">{routine.name}</span>
            </Button>
            <span className="ks-crumb-sep">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </>
        )}
        {summary.bot?.role === 'work' && <BotCrumb summary={summary} />}
        {family?.parent && <SessionFamilyMenu family={family} variant="crumb" />}
        {summary.task && <TaskCrumb summary={summary} />}
        {originTask && <TaskCrumbLink task={originTask} />}
        <span className="grid w-4 shrink-0 place-items-center">
          {originTask ? (
            <Icon icon={BubbleChatIcon} size={16} />
          ) : summary.origin === 'subagent' ? (
            <AgentDotWrap color={subagentDot} size={16}>
              <Icon icon={SUBAGENT_ICON} size={16} />
            </AgentDotWrap>
          ) : (
            <AgentMark agent={summary.agentId} size={16} hostId={sessionHostId} />
          )}
        </span>
        {rename.renaming && !botWork ? (
          <SessionTitleField
            summary={summary}
            onDone={rename.finish}
            // The ring's outer edge is the button's box (28 px tall, text 4 px in, 6 px radius), so
            // the hover fill and the ring match and the text does not move.
            style={{ minWidth: Math.max(titleWidth - 5, 0) }}
            className="ks-title mx-[2.5px] field-sizing-content h-[23px] rounded-sm bg-transparent px-[1.5px] py-0 font-sans text-label font-medium outline-[1.5px] outline-offset-1 outline-edit-ring outline-solid selection:bg-edit-selection aria-invalid:outline-danger"
          />
        ) : (
          <TitleButton
            buttonRef={titleButtonRef}
            paneId={pane?.paneId ?? null}
            sessionId={summary.id}
            title={title}
            regenerating={regeneratingTitle}
            description={agentName(summary.agentId, hostOfSession(summary))}
            focused={pane?.focused ?? true}
            onRename={
              botWork
                ? undefined
                : () => {
                    measureTitle()
                    rename.start()
                  }
            }
          />
        )}
        {summary.task && <StepRoundBadge summary={summary} />}
        <SessionMoreMenu
          summary={summary}
          session={session}
          onRename={() => {
            measureTitle()
            rename.menu.onRename()
          }}
          onNewSubSession={rename.menu.onLeave}
          menu={rename.menu}
        />
        <div className="ks-header-chips">
          {swarm.hasSwarm && visibleChipSet.has('swarm') && (
            <SwarmHeaderChip sessionId={summary.id} />
          )}
          {family && !family.parent && visibleChipSet.has('family') && (
            <SessionFamilyMenu family={family} variant="chip" />
          )}
          {!botWork && visibleChipSet.has('branch') && (
            <BranchNavigator
              summary={summary}
              session={session}
              archived={archived}
              state={branchState}
            />
          )}
          {visibleChipSet.has('workspace') && (
            <SessionWorkspaceChip summary={summary} session={session} model={workspaceModel} />
          )}
          {summary.worktree && visibleChipSet.has('worktree') && (
            <WorktreeBarChip worktree={summary.worktree} />
          )}
          {visibleChipSet.has('pr') && <PrBarChip projectPath={folder} sessionId={summary.id} />}
          {session && planEligible && visibleChipSet.has('plan') && (
            <PlanChip sessionId={summary.id} status={session.status} planState={planState} />
          )}
          {visibleChipSet.has('viewers') && (
            <ViewersChip
              sessionId={summary.id}
              projectPath={summary.projectPath}
              viewersState={viewersState}
            />
          )}
          {layout.hiddenIds.length > 0 && (
            <SessionHeaderOverflow
              hiddenIds={layout.hiddenIds}
              summary={summary}
              family={family}
              branchState={branchState}
              workspaceModel={workspaceModel}
              worktree={summary.worktree ?? null}
              pr={pr}
              planState={planState}
              viewersState={viewersState}
              swarmState={swarmOverflowState}
            />
          )}
        </div>
      </NoDrag>
      <span className="flex-1" />
      <HeaderTools
        projectPath={summary.projectPath}
        panel={summary.id}
        summary={summary}
        session={session}
      />
    </TopBar>
  )
})

/**
 * The title: a click renames it, and a press drags its pane to another place. Out of focus its text
 * is quieter, full ink under the pointer.
 */
function TitleButton({
  buttonRef,
  paneId,
  sessionId,
  title,
  regenerating = false,
  description,
  focused,
  onRename,
}: {
  buttonRef: React.RefObject<HTMLButtonElement | null>
  paneId: string | null
  sessionId: string
  title: string
  regenerating?: boolean
  description: string
  focused: boolean
  onRename?: () => void
}) {
  const { t } = useTranslation('sidebar')
  const drag = usePaneDragSource(paneId ?? '', sessionId, !paneId)
  const label = regenerating ? t('row.regeneratingTitle') : title
  if (!onRename) {
    return (
      <span
        ref={(element) => {
          drag.ref(element)
        }}
        title={`${label} · ${description}`}
        data-unfocused={focused ? undefined : ''}
        className="ks-title inline-flex h-7 min-w-16 shrink-10 items-center px-1 font-sans text-label font-medium text-foreground select-none"
      >
        <span className="truncate">{label}</span>
      </span>
    )
  }
  return (
    <Button
      ref={(element) => {
        buttonRef.current = element
        drag.ref(element)
      }}
      variant="ghost"
      title={`${label} · ${description}`}
      data-unfocused={focused ? undefined : ''}
      data-regenerating-title={regenerating ? '' : undefined}
      aria-busy={regenerating || undefined}
      className={cn(
        'ks-title -mx-1 h-7 min-w-16 shrink-10 rounded-md px-1 font-sans text-label font-medium focus-visible:outline-[1.5px] focus-visible:-outline-offset-[1.5px] focus-visible:outline-edit-ring focus-visible:outline-solid active:not-aria-[haspopup]:translate-y-0',
        regenerating && 'gap-1.5 text-tertiary',
      )}
      onClick={regenerating ? undefined : onRename}
    >
      {regenerating && <TurnDots phase="working" className="size-3 shrink-0" />}
      <span className="truncate">{label}</span>
    </Button>
  )
}
