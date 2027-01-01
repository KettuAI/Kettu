import { memo, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { resolveBotSessionTargetId } from '@shared/bot-nav'
import { countSwarmActivity } from '@shared/swarm'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { useGlideRows } from '@renderer/components/glide-rows'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { usePane } from '@renderer/features/split/pane-context'
import { usePaneDragSource } from '@renderer/features/split/session-drag-model'
import { PrBarChip } from '@renderer/features/git/pr-bar-chip'
import { Glyph } from '@renderer/features/shell/glyph'
import { HeaderTools, SessionMoreMenu } from '@renderer/features/shell/header-tools'
import { SwarmHeaderChip } from '@renderer/features/swarm/swarm-header-chip'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { useSwarmApprovals } from '@renderer/features/swarm/use-swarm-approvals'
import { StepRoundBadge, TaskCrumb, TaskCrumbLink } from '@renderer/features/tasks/step-crumb'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { useStepTitleParts } from '@renderer/features/tasks/use-step-title'
import { showWorkflowStepHeaderStop, stepHeldState } from '@renderer/features/tasks/workflow-stop'
import { HeaderChips, useHeaderChip } from './header-chip'
import { BranchNavigator } from './branch-navigator'
import { GoalChip } from './goal-chip'
import { PlanChip } from './plan-chip'
import { SessionFamilyMenu } from './session-family-menu'
import { summarizeFamilyTrigger } from './session-family-model'
import type { SessionHead } from './session-head'
import {
  useBranchNavigatorState,
  useSessionFamily,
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
import { SessionWorkspaceChip, SessionWorkspacePopover } from './session-workspace-chip'
import { subagentRan, useSubagentNames } from './subagent/model'
import { useSubagentDigest } from './subagent/progress'
import { TurnDots } from './turn-dots'
import { useSessionViewers } from './use-session-viewers'
import { ViewersChip } from './viewers-chip'
import { useBoundRoutines } from './bound-routines'
import { BoundRoutinesChip } from './bound-routines-chip'
import { TITLE_FIELD, TITLE_NAME } from '@renderer/features/shell/title-name'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { RemoteHostPill } from '@renderer/features/sidebar/host-pill'
import type { RemoteHostPillData } from '@renderer/features/sidebar/host-pill-model'
import { SessionTitleField } from '@renderer/features/sidebar/session-title-field'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { agentName } from '@renderer/stores/agents'
import { useGitStore } from '@renderer/stores/git'
import {
  isAway,
  otherHosts,
  useHostsStore,
  useLocalHostLabel,
  useOtherHost,
} from '@renderer/stores/hosts'
import { isSessionInArchivedProject, useProjectsStore } from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import { taskFrom, useTasksStore } from '@renderer/stores/tasks'
import type { SteadySummary } from '@renderer/stores/session-nodes'
import {
  hostOfSession,
  sessionArchived,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot, openRoutine } from '@renderer/stores/view'
import { useActiveHostWorkspace, useWindowHosts } from '@renderer/stores/window-host'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { backToSession } from '@renderer/features/bots/open-bot-chat'
import { botRequestHost } from '@renderer/lib/host'
import { platform } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import { cn } from '@renderer/lib/utils'

/** What the bar's hover highlight glides between, in each of its groups. */
const BAR_ITEMS = '.ks-crumb, .ks-title, .ks-title-more, .ks-chip'
const BAR_GLIDE = 'rounded-[7px] bg-hover'

/** A sub-session's parent at the start of the top bar, then a slash: back to the parent. */
export function ParentLink({ parent }: { parent: SessionSummary }) {
  const { t } = useTranslation('session')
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
              onClick={() => backToSession(parent)}
            />
          }
        >
          <Glyph icon={ArrowLeft01Icon} size={13} className="shrink-0" />
          <AgentMark
            agent={parent.agentId}
            size={14}
            hostId={hostOfSession(parent)}
            className="shrink-0"
          />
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
function BotCrumb({ summary }: { summary: SteadySummary }) {
  const { t } = useTranslation('bots')
  const ref = summary.bot!
  const sessionHostId = hostOfSession(summary)
  const requestBotId = useBotsStore((s) =>
    ref.requestId ? s.requestsById[ref.requestId]?.botId : undefined,
  )
  const hosts = useHostsStore((s) => s.status?.hosts)
  const targetBotId = resolveBotSessionTargetId({
    bot: ref,
    sessionHostId,
    requestBotId,
    requestHostId: ref.requestId ? botRequestHost(ref.requestId) : null,
    isKnownRemoteHost: (id) =>
      hosts ? otherHosts(useHostsStore.getState()).some((h) => h.id === id) : false,
  })
  const bot = useBotsStore((s) => s.byId[targetBotId])
  const name = bot?.name ?? ref.botName ?? ''
  return (
    <>
      <Button
        variant="quiet"
        size="compact"
        className="ks-crumb min-w-16 shrink-1000 justify-start gap-1.5 px-1.5"
        aria-label={t('page.back', { name })}
        title={t('page.back', { name })}
        onClick={() => openBot(targetBotId)}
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
 * renames and which drags its pane, then the chevron of its More menu; at the right, what is
 * happening in it as quiet icons and counts (plan, sub-sessions, pull request, branches, viewers,
 * workspace), then the pane buttons.
 */
export const SessionHeader = memo(function SessionHeader({
  summary,
  session,
}: {
  summary: SteadySummary
  session: SessionHead | undefined
}) {
  const { t: ts } = useTranslation('session')
  const { t: tt } = useTranslation('tasks')
  const sessionHostId = hostOfSession(summary)
  const activeWorkspace = useActiveHostWorkspace()
  const windowHostList = useWindowHosts()
  const sessionRemoteHost = useOtherHost(sessionHostId)
  const localHostName = useLocalHostLabel(ts('newSession.thisComputer'))
  const outOfWorkspacePill = useMemo<RemoteHostPillData | null>(() => {
    if (!activeWorkspace || windowHostList.includes(sessionHostId)) return null
    if (sessionHostId === null) {
      return { name: localHostName, platform, away: false }
    }
    if (!sessionRemoteHost) return null
    return {
      name: sessionRemoteHost.name,
      platform: sessionRemoteHost.platform,
      away: isAway(sessionRemoteHost.connection),
    }
  }, [activeWorkspace, windowHostList, sessionHostId, localHostName, sessionRemoteHost])
  const isSubagent = summary.origin === 'subagent'
  const ownRan = isSubagent ? subagentRan(session?.subagent) : null
  const subagentDigest = useSubagentDigest(isSubagent && !ownRan?.model ? summary.id : undefined)
  const ranOn = useSubagentNames(
    isSubagent ? summary.parentId : null,
    ownRan?.model ? ownRan : subagentDigest?.ran,
  )
  const titleDescription = [agentName(summary.agentId, sessionHostId), ranOn.label]
    .filter(Boolean)
    .join(' · ')
  const family = useSessionFamily(summary.id)
  const routine = useRoutinesStore((s) =>
    summary.routine ? s.byId[summary.routine.routineId] : undefined,
  )
  const groupRef = useRef<HTMLDivElement>(null)
  const titleButtonRef = useRef<HTMLButtonElement>(null)
  const rename = useRenaming(() => titleButtonRef.current)
  // The field starts at the button's width, so a short title does not jump wider.
  const [titleWidth, setTitleWidth] = useState(0)
  const measureTitle = () =>
    setTitleWidth(titleButtonRef.current?.getBoundingClientRect().width ?? 0)
  const stepTitleParts = useStepTitleParts({
    density: 'tree',
    summary: summary.task ? summary : null,
  })
  // The conversation a task started from, which the task's row holds as Started here while not stopped.
  const originTask = useTasksStore((s) => {
    if (summary.task) return undefined
    const task = taskFrom(s.summaries, summary.id)
    return task && task.status !== 'cancelled' ? task : undefined
  })
  const stepTask = useTasksStore((s) =>
    summary.task ? s.summaries[summary.task.taskId] : undefined,
  )
  const stepView = useTasksStore((s) => (summary.task ? s.views[summary.task.taskId] : undefined))
  const stepHeld = summary.task
    ? stepHeldState(stepTask, stepView, summary.id, summary.task.stepId)
    : null
  const [stoppingWorkflow, setStoppingWorkflow] = useState(false)
  const hasRoundBadge = useTasksStore((s) => {
    if (!summary.task) return false
    const round = s.views?.[summary.task.taskId]?.rounds.findLast(
      (item) => item.sessionId === summary.id,
    )
    return Boolean(round && round.n >= 2)
  })
  const title = originTask
    ? tt('row.startedHere')
    : summary.task
      ? stepTitleParts.suffix || stepTitleParts.prefix
      : sessionTitle(summary)
  const pane = usePane()
  const regeneratingTitle = useSessionsStore((s) => Boolean(s.regeneratingTitles?.[summary.id]))
  const sessionIsArchived = useSessionsStore((s) => sessionArchived(s.byId, summary.id))
  const projectIsArchived = useProjectsStore((s) => isSessionInArchivedProject(summary, s.projects))
  const archived = sessionIsArchived || projectIsArchived
  const botWork = useBotWorkReadOnly(summary)
  const showWorkflowStop = Boolean(
    summary.task &&
    stepTask &&
    !archived &&
    !botWork &&
    showWorkflowStepHeaderStop({
      taskStatus: stepTask.status,
      held: stepHeld,
      sessionRun: session
        ? {
            status: session.status,
            waitingBackground: session.waitingBackground,
            heldOutside: session.heldOutside === true,
          }
        : {
            status: summary.status,
            waitingBackground: summary.phase === 'waiting_background',
            heldOutside: false,
          },
    }),
  )

  const folder = sessionFolder(summary)
  const branchState = useBranchNavigatorState(summary, session, archived, !botWork)
  const workspaceModel = useSessionWorkspaceModel(summary, session)
  const pr = useGitStore((s) => s.currentPr?.[folder] ?? null)
  const planEligible = Boolean(session && !archived && summary.origin !== 'subagent' && !botWork)
  const planState = useSessionPlanState(summary.id, session?.status, planEligible)
  const viewersState = useSessionViewers(summary.id, summary.projectPath)
  const boundRoutines = useBoundRoutines(summary.id)
  const swarm = useSwarmContext(summary.id)
  const { approvals: swarmApprovals } = useSwarmApprovals(
    swarm.coordinatorSessionId,
    swarm.snapshot,
  )
  const { openSwarmPane } = swarm
  const { workingCount: swarmWorkingCount, needsYouCount: swarmNeedsYouCount } = countSwarmActivity(
    swarm.snapshot,
    swarmApprovals,
    swarm.badge,
  )
  const swarmOverflowState = useMemo(
    () =>
      swarm.hasSwarm
        ? {
            title: swarm.snapshot?.title || swarm.badge?.title || ts('swarm.untitled'),
            workingCount: swarmWorkingCount,
            needsYouCount: swarmNeedsYouCount,
            onOpen: openSwarmPane,
          }
        : null,
    [
      swarm.hasSwarm,
      swarm.snapshot?.title,
      swarm.badge?.title,
      swarmWorkingCount,
      swarmNeedsYouCount,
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
    const goal = summary.goal ?? null
    if (swarm.hasSwarm) {
      const both = swarmWorkingCount > 0 && swarmNeedsYouCount > 0
      const active = swarmWorkingCount > 0 || swarmNeedsYouCount > 0
      list.push({
        id: 'swarm',
        priority:
          swarmNeedsYouCount > 0
            ? HEADER_CHIP_PRIORITY.swarmNeeds
            : swarmWorkingCount > 0
              ? HEADER_CHIP_PRIORITY.swarmActive
              : HEADER_CHIP_PRIORITY.swarmQuiet,
        fullWidth: both ? 176 : active ? 104 : 68,
        compactWidth: both ? 132 : 72,
      })
    }
    if (goal) {
      list.push({
        id: 'goal',
        priority:
          goal.status === 'active' || goal.status === 'blocked'
            ? HEADER_CHIP_PRIORITY.goalActive
            : goal.status === 'paused'
              ? HEADER_CHIP_PRIORITY.goalPaused
              : HEADER_CHIP_PRIORITY.goalComplete,
        fullWidth: 224,
        midWidth: 164,
        compactWidth: 88,
        iconWidth: 26,
      })
    }
    if (planState) {
      const waiting = planState.tone === 'waiting' && planState.done < planState.total
      list.push({
        id: 'plan',
        priority:
          planState.tone === 'ended'
            ? HEADER_CHIP_PRIORITY.planEnded
            : HEADER_CHIP_PRIORITY.planActive,
        fullWidth: planState.stepText ? (waiting ? 296 : 236) : 56,
        midWidth: planState.stepText ? (waiting ? 236 : 176) : 56,
        compactWidth: waiting ? 116 : 56,
        iconWidth: 26,
      })
    }
    if (family && !family.parent) {
      const trig = summarizeFamilyTrigger(family)
      const alert = trig.tone === 'waiting' || trig.tone === 'error'
      const priority = alert
        ? HEADER_CHIP_PRIORITY.familyAlert
        : trig.tone === 'running' || trig.tone === 'background'
          ? HEADER_CHIP_PRIORITY.familyActive
          : HEADER_CHIP_PRIORITY.familyQuiet
      list.push({
        id: 'family',
        priority,
        fullWidth: alert
          ? trig.running > trig.primaryCount
            ? 148
            : 96
          : trig.running > 0
            ? 44
            : 30,
        compactWidth: alert ? 96 : trig.running > 0 ? 44 : 30,
      })
    }
    if (pr) {
      list.push({
        id: 'pr',
        priority: HEADER_CHIP_PRIORITY.pr,
        fullWidth: 64,
        compactWidth: 64,
      })
    }
    // Branches show once there are two to move between.
    if (!botWork && branchState.supported && branchState.hasBranches) {
      list.push({
        id: 'branch',
        priority: HEADER_CHIP_PRIORITY.branch,
        fullWidth: 40,
        compactWidth: 40,
      })
    }
    if (boundRoutines.length > 0) {
      list.push({
        id: 'routines',
        priority: HEADER_CHIP_PRIORITY.routines,
        fullWidth: 150,
        compactWidth: 44,
      })
    }
    if (viewersState) {
      list.push({
        id: 'viewers',
        priority: HEADER_CHIP_PRIORITY.viewers,
        fullWidth: 40,
        compactWidth: 40,
      })
    }
    // The workspace shows only when it says something: a worktree, several folders, or folders
    // the agent cannot reach. The More menu and the Files pane cover a plain folder.
    if (
      workspaceModel &&
      (workspaceModel.isMultiFolder || workspaceModel.worktreeBranch || workspaceModel.limitedToCwd)
    ) {
      list.push({
        id: 'workspace',
        priority: workspaceModel.limitedToCwd
          ? HEADER_CHIP_PRIORITY.workspaceWarn
          : HEADER_CHIP_PRIORITY.workspace,
        fullWidth: 26,
        compactWidth: 26,
      })
    }
    if (showWorkflowStop) {
      list.push({
        id: 'workflowStop',
        priority: HEADER_CHIP_PRIORITY.workflowStop,
        fullWidth: 112,
        midWidth: 112,
        compactWidth: 112,
        iconWidth: 26,
        iconAtNarrow: true,
      })
    }
    return list
  }, [
    swarm.hasSwarm,
    swarmWorkingCount,
    swarmNeedsYouCount,
    family,
    botWork,
    branchState,
    workspaceModel,
    pr,
    planState,
    viewersState,
    boundRoutines.length,
    summary.goal,
    showWorkflowStop,
  ])

  const layout = useSessionHeaderLayout(groupRef, {
    hasCrumb,
    hasRoundBadge,
    chips: chipDescriptors,
  })
  const visibleChipSet = useMemo(() => new Set(layout.visibleIds), [layout.visibleIds])
  const compactBar = isCompactBarTier(layout.tier)
  const chipsRef = useRef<HTMLDivElement>(null)
  useGlideRows(groupRef, BAR_ITEMS)
  useGlideRows(chipsRef, BAR_ITEMS)
  const hasChips = chipDescriptors.length > 0
  // The workspace popover opens from its chip, or from the More menu's project scripts.
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const scripts =
    workspaceModel && (workspaceModel.canRunScripts || workspaceModel.canEditScripts)
      ? { model: workspaceModel, onManage: () => setWorkspaceOpen(true) }
      : undefined

  return (
    <TopBar
      cornered={pane?.cornered}
      className={cn(compactBar && 'gap-1.5 pr-2.5', compactBar && !pane?.cornered && 'pl-3.5')}
    >
      {/* The session first: its crumbs, mark, title and the chevron of its More menu. */}
      <BarGroup
        ref={groupRef}
        data-header-tier={layout.tier}
        className={cn(
          'ks-header-group ks-glide-zone overflow-x-clip',
          BAR_TITLE,
          layout.tier === 'xs' && 'min-w-0',
          compactBar ? 'gap-1' : 'gap-1.5',
        )}
      >
        <GlideHighlight className={BAR_GLIDE} />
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
          ) : (
            <AgentMark agent={summary.agentId} size={16} hostId={sessionHostId} />
          )}
        </span>
        {summary.task && stepTitleParts.prefix && (stepTitleParts.suffix || rename.renaming) && (
          <span
            data-step-prefix=""
            title={stepTitleParts.full}
            className="inline-flex h-5 shrink-0 items-center rounded bg-(--shell-chip) px-1.5 text-[calc(11px*var(--ui-scale))] font-medium text-(--shell-muted) tabular-nums"
          >
            {stepTitleParts.prefix}
          </span>
        )}
        {rename.renaming && !botWork ? (
          <SessionTitleField
            summary={summary}
            onDone={rename.finish}
            style={{ minWidth: titleWidth }}
            className={TITLE_FIELD}
          />
        ) : (
          <TitleButton
            buttonRef={titleButtonRef}
            paneId={pane?.paneId ?? null}
            sessionId={summary.id}
            title={title}
            regenerating={regeneratingTitle}
            description={titleDescription}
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
          trigger="title"
          scripts={scripts}
          onRename={() => {
            measureTitle()
            rename.menu.onRename()
          }}
          onNewSubSession={rename.menu.onLeave}
          menu={rename.menu}
        />
        {outOfWorkspacePill && activeWorkspace && (
          <RemoteHostPill
            host={outOfWorkspacePill}
            title={ts('workspace.outsideSessionHint', {
              host: outOfWorkspacePill.name,
              workspace: activeWorkspace.name,
            })}
            className="ml-0.5 max-w-36"
          />
        )}
      </BarGroup>
      <BarRoom />
      {/* What is happening in it, quiet icons and counts; what does not fit folds into +N. */}
      {hasChips && (
        <>
          <BarGroup
            ref={chipsRef}
            data-header-tier={layout.tier}
            className="ks-header-group ks-glide-zone ks-header-chips"
          >
            <GlideHighlight className={BAR_GLIDE} />
            <HeaderChips tier={layout.tier}>
              {swarm.hasSwarm && visibleChipSet.has('swarm') && (
                <SwarmHeaderChip sessionId={summary.id} />
              )}
              {summary.goal && visibleChipSet.has('goal') && (
                <GoalChip sessionId={summary.id} goal={summary.goal} />
              )}
              {session && planEligible && visibleChipSet.has('plan') && (
                <PlanChip sessionId={summary.id} status={session.status} planState={planState} />
              )}
              {family && !family.parent && visibleChipSet.has('family') && (
                <SessionFamilyMenu family={family} variant="chip" />
              )}
              {visibleChipSet.has('pr') && (
                <PrBarChip projectPath={folder} sessionId={summary.id} />
              )}
              {!botWork && visibleChipSet.has('branch') && (
                <BranchNavigator
                  summary={summary}
                  session={session}
                  archived={archived}
                  state={branchState}
                />
              )}
              {visibleChipSet.has('routines') && (
                <BoundRoutinesChip sessionId={summary.id} routines={boundRoutines} />
              )}
              {visibleChipSet.has('viewers') && (
                <ViewersChip
                  sessionId={summary.id}
                  projectPath={summary.projectPath}
                  viewersState={viewersState}
                />
              )}
              {visibleChipSet.has('workspace') && (
                <SessionWorkspaceChip
                  summary={summary}
                  session={session}
                  model={workspaceModel}
                  open={workspaceOpen}
                  onOpenChange={setWorkspaceOpen}
                />
              )}
              {showWorkflowStop && visibleChipSet.has('workflowStop') && (
                <WorkflowStopHeaderChip
                  label={tt('stepTray.stopWorkflow')}
                  onStop={() => setStoppingWorkflow(true)}
                />
              )}
              {layout.hiddenIds.length > 0 && (
                <SessionHeaderOverflow
                  hiddenIds={layout.hiddenIds}
                  summary={summary}
                  family={family}
                  branchState={branchState}
                  workspaceModel={workspaceModel}
                  pr={pr}
                  planState={planState}
                  goal={summary.goal ?? null}
                  viewersState={viewersState}
                  routines={boundRoutines}
                  swarmState={swarmOverflowState}
                  workflowStop={
                    showWorkflowStop
                      ? {
                          label: tt('stepTray.stopWorkflow'),
                          onStop: () => setStoppingWorkflow(true),
                        }
                      : null
                  }
                />
              )}
            </HeaderChips>
          </BarGroup>
          {layout.tier !== 'xs' && <span aria-hidden className="ks-header-sep" />}
        </>
      )}
      {workspaceModel && !visibleChipSet.has('workspace') && (
        <SessionWorkspacePopover
          summary={summary}
          model={workspaceModel}
          open={workspaceOpen}
          onOpenChange={setWorkspaceOpen}
          anchor={titleButtonRef}
        />
      )}
      <HeaderTools projectPath={summary.projectPath} panel={summary.id} summary={summary} />
      {stepTask && (
        <CancelTaskDialog
          task={stepTask}
          open={stoppingWorkflow}
          onOpenChange={setStoppingWorkflow}
          returnToOrigin
        />
      )}
    </TopBar>
  )
})

function WorkflowStopHeaderChip({ label, onStop }: { label: string; onStop: () => void }) {
  const chip = useHeaderChip()
  return (
    <Tooltip>
      <TooltipTrigger
        render={chip(
          <button
            type="button"
            aria-label={label}
            data-testid="step-header-stop-workflow"
            className="ks-chip ks-workflow-stop-chip app-region-no-drag"
            onClick={onStop}
          >
            <span className="ks-chip__icon">
              <Glyph icon={StopCircleIcon} size={15} />
            </span>
            <span className="ks-workflow-stop-chip__label">{label}</span>
          </button>,
          { id: 'workflowStop', label },
        )}
      />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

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
        className={cn(
          'ks-title inline-flex h-6.5 min-w-0 shrink-10 items-center px-1 font-sans text-label font-medium text-foreground select-none',
          // In a pane it drags the pane, not the window.
          paneId && 'app-region-no-drag',
        )}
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
      className={cn(TITLE_NAME, regenerating && 'gap-1.5 text-tertiary')}
      onClick={regenerating ? undefined : onRename}
    >
      {regenerating && <TurnDots phase="working" className="size-3 shrink-0" />}
      <span className="truncate">{label}</span>
    </Button>
  )
}
