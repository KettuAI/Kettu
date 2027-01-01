import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  Archive02Icon,
  ArrowTurnBackwardIcon,
  GitBranchIcon,
  GitCommitIcon,
  PlayIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { StarLine } from '@renderer/features/github-star/star-prompts'
import type { KettuRole, Project, SessionSummary, StartNotice } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import type { GitStatus, RepositorySummary } from '@shared/git'
import { harnessOf } from '@shared/agents'
import { resolveBotHomeHost } from '@shared/new-session-targets'
import {
  providerEffortOptionId,
  resolveAgentDefaultProviderView,
  resolveProviderEffortOption,
  supportsModelProviders,
} from '@shared/agent-providers'
import {
  captureTaskPermissionFromConfig,
  CODEX_COLLABORATION_OPTION_ID,
  explicitTaskPermission,
  isWorkflowPermissionMode,
  modeOptionIdFor,
  resolveInheritedParentMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { providerModelsCleared } from '@shared/providers'
import type { AgentId, SessionProviderView, SlashCommand } from '@shared/thread'
import {
  usableWorkflow,
  type StepPick,
  type TaskWorktreeChoice,
  type Workflow,
  type WireWorkflowEntry,
} from '@shared/workflow'
import { stepSpeedFromConfig } from '@shared/workflow-fast'
import {
  isUsableExistingWorktree,
  resolveWorktreeTrayState,
  runningSessionsInWorktree,
  sameWorktreeFolder,
  type ExistingWorktreeSelection,
} from '@shared/existing-worktree'
import {
  classifyEmptyMultiRepoWorktree,
  isWorktreeEligible,
  normalizeProjectNewSessionWorkspace,
  resolveDesiredNewSessionWorkspace,
  resolveNewSessionWorkspace,
  resolveNewSessionWorkspaceForSend,
  shouldRememberWorkspaceChoice,
  type WorktreeFallbackReason,
  type WorkspaceWhere,
} from '@shared/worktree-workspace'
import { limitsForModel } from '@shared/plan-limits'
import { startNewSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { MissingProjectNote } from '@renderer/features/session/new-session/missing-project-note'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { Button } from '@renderer/components/ui/button'
import { showToast, toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { FIX_URLS, reasonLabel } from '@renderer/features/agents/harness-problem'
import { FixButton } from '@renderer/features/agents/fix-button'
import { openInstall } from '@renderer/features/settings/harness-install'
import { FoldedOptions, OptionMenus } from '@renderer/features/session/composer/control-row'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import { useModeControl } from '@renderer/features/session/composer/mode-control'
import { pickScopeKey } from '@renderer/features/session/composer/use-pick'
import { nextChoice } from '@renderer/features/session/composer/modes'
import {
  composerExtraSelectOptions,
  isSelect,
  onCycleKeys,
} from '@renderer/features/session/composer/options'
import { Glyph } from '@renderer/features/shell/glyph'
import { NO_PROJECT_ICON } from '@renderer/features/shell/no-project-icon'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import {
  AgentModelPicker,
  ModelMenuLoading,
  type ProviderModelSelection,
  type UnifiedModelPick,
} from '@renderer/features/agents/agent-model-picker'
import { SendButton } from '@renderer/features/session/composer/send-button'
import { dialStops, type SelectOption } from '@renderer/features/session/composer/levels'
import { resolveAgentSourceStatus } from '@shared/agent-availability'
import { tightestLimit } from '@shared/session-groups'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { FloatingBoardStage } from '@renderer/features/board/floating-board-stage'
import { HeaderTools } from '@renderer/features/shell/header-tools'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { ComposerSlot } from '@renderer/features/slots/composer-slot'
import { chosenProjectOwner } from '@renderer/features/split/new-session-project'
import { usePane } from '@renderer/features/split/pane-context'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { useCloudOff } from '@renderer/lib/cloud'
import { basename, limitPhrase, longAgo, resetTime } from '@renderer/lib/format'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useLaunchContent } from '@renderer/lib/launch-content'
import { isMod } from '@renderer/lib/platform'
import { useClock, useNow } from '@renderer/lib/use-now'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'
import { cn } from '@renderer/lib/utils'
import { rowGlide } from '@renderer/lib/row-glide'
import { useAccountStore } from '@renderer/stores/account'
import { useBotsStore } from '@renderer/stores/bots'
import {
  agentKey,
  optionsLoaded,
  optionsOn,
  picksOf,
  preparedFor,
  useAgentOptionsStore,
} from '@renderer/stores/agent-options'
import { useAgentProviderConfig } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { loadProjectRepositories, receiveGitStatus, useGitStore } from '@renderer/stores/git'
import {
  isProjectRepository,
  needsRepositorySummaries,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useHostDefaultAgent, useHostNewSessionWorkspace } from '@renderer/stores/host-scope'
import {
  isAway,
  shownHosts,
  useActiveWorkspaceNewSessionScope,
  useHostSupportsExistingWorktree,
  useOtherHost,
  useOtherHosts,
} from '@renderer/stores/hosts'
import {
  activeProjects,
  findProjectForSession,
  isFolderMissing,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { loadKettuRoles, useKettuRoles } from '@renderer/stores/kettu-roles'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  branchHold,
  chooseExistingWhere,
  chooseWhere,
  clearExistingWorktree,
  keepDefaultRepositories,
  keepWorktreeSettings,
  selectExistingWorktree,
  useWorktreeChoice,
  worktreeRequest,
} from '@renderer/stores/worktree-choice'
import { readWorktreeSettings, worktreeSettingsSettled } from '@renderer/stores/worktree-settings'
import {
  applyDefaultPaneAgent,
  chooseNewSessionBot,
  chooseNewSessionHost,
  chooseNewSessionProject,
  choosePaneAgent,
  newSessionNoProjectPanel,
  newSessionPanel,
  openAgentSettings,
  openHarnessSettings,
  openSession,
  paneAgent,
  paneViewOf,
  reconcileNewSessionHostForWorkspace,
  useViewStore,
} from '@renderer/stores/view'
import { DropOverlay } from './attachments/drop-overlay'
import { useFileDrop } from './attachments/use-file-drop'
import { keepHostArtifactAttachments } from './composer/artifact-attachments'
import { attachmentsBlock } from './composer/attachments'
import { draftInlineRefs, expandComposerPrompt } from './composer/expand-prompt'
import { clearArrived } from './composer/draft-send'
import { draftMentions } from './composer/plugin-mentions'
import { mentionSurfacesOf } from './composer/mention-surfaces'
import { hasMessage, newSessionDraftId } from './composer/drafts'
import { useAddMenu } from './composer/add-menu'
import { StartStyles } from './composer/affect-styles'
import { measureLead } from './composer/measure-lead'
import { COMPOSER_EDITOR_SIZE } from './composer/box-height'
import { PromptBox, type SlashNote } from './composer/prompt-box'
import { toastRemovedMentions } from './composer/session-mentions'
import { Notice } from './composer/notice'
import { PromptStashControl } from './composer/prompt-stash-menu'
import { StartFoot } from './composer/start-foot'
import { ThemedTools } from './composer/themed-tools'
import { usePromptStash } from './composer/use-prompt-stash'
import { useAgentNewestLimits } from './composer/use-agent-plan-limits'
import { useBlockedEnter } from './composer/use-blocked-enter'
import { useSlashCommands } from './composer/use-slash-commands'
import { BoxReads, useBoxText, usePromptBox } from './composer/use-prompt-box'
import { useStableCallback } from './composer/use-stable-callback'
import { SharedAccountNotice } from './composer/cache-notice'
import { useSharedAccount } from './composer/use-shared-account'
import {
  buildBotTargetChange,
  buildHostTargetChange,
  buildProjectTargetChange,
  currentActiveNewSessionTarget,
  predictNextNewSessionTarget,
  transferNewSessionDraft,
  type DisplacedTargetDraft,
  type NewSessionTargetChange,
  type TransferNewSessionDraftResult,
} from './new-session/draft-transfer'
import { DraftTextBridge, useDraftHoldsMessage } from './new-session/draft-text-bridge'
import { StartGlow } from './new-session/start-glow'
import { buildNewSessionFirstPrompt } from './new-session/first-prompt'
import { HostMenu } from './new-session/host-menu'
import { ProjectMenu } from './new-session/project-menu'
import { startNewSessionBotChat } from './new-session/send-bot-chat'
import { SourceFolderMenu } from './new-session/source-folder-menu'
import {
  clearOptionRefused,
  dropEffortPicksForSelection,
  dropPick,
  enterNewSession,
  leaveNewSession,
  noteActivity,
  prepareNow,
  readFirstOptions,
  refreshOnMenu,
  setOption,
  settleOptions,
  touchedOptionsOf,
  usePrepareFor,
} from './new-session/prepared'
import { useArchivedStatsStore } from '@renderer/stores/archived-sessions'
import {
  greetingMoment,
  greetingPeriod,
  lastStartedAt,
  lineShown,
  pickLine,
  type GreetingMoment,
  type GreetingPeriod,
} from './new-session/greeting'
import { pickupSessions, pickupState } from './new-session/picker'
import { RecentArtifacts } from './new-session/recent-artifacts'
import { AgentGuide } from './new-session/agent-guide'
import { FailedAgentsLine } from './new-session/failed-agents-line'
import { useGuideStatuses } from './new-session/guide-statuses'
import { resolveHostDefaultAgent } from './new-session/default-agent'
import {
  agentNeed,
  canStart,
  menuAgents,
  noAgentCanStart,
  providerStartOptions,
  startValues,
  withPreparedWorkflowEffort,
  type NoAgentReason,
} from './new-session/start-options'
import {
  applyRole,
  roleStarted,
  suggestedAgent,
  toggleRole,
  useRoleChoice,
} from './new-session/role-choice'
import { useStartConfig } from './new-session/use-start-config'
import { openTask } from './new-session/open-task'
import {
  chooseWorkflowPermissionMode,
  clearWorkflowAiPlanError,
  filterStepPinsForWorkflow,
  getWorkflowDraftOverrides,
  resolveWorkflowSelection,
  runWorkflowAiPlan,
  setDraftStepModelMode,
  taskStarted,
  useWorkflowChoice,
  workflowDraftScopeKey,
} from './new-session/workflow-choice'
import { rolesReady } from './new-session/workflow-role-check'
import { WorkflowComposerCap } from './new-session/workflow-composer-cap'
import { ModeSwitch } from './new-session/mode-switch'
import { runsSteps, workflowName } from './new-session/workflow-picks'

const WorkflowLaunchCard = lazyPart(() =>
  import('./new-session/workflow-launch-card').then((m) => ({ default: m.WorkflowLaunchCard })),
)
const WorktreeMenu = lazyPart(() =>
  import('./new-session/worktree-menu').then((m) => ({ default: m.WorktreeMenu })),
)
const WorktreeNote = lazyPart(() =>
  import('./new-session/worktree-menu').then((m) => ({ default: m.WorktreeNote })),
)
import { WorktreeTrayTag } from './worktree/worktree-tag'
import {
  currentBase,
  useWorktreeRepoCandidates,
  useWorktreeStatus,
} from './new-session/worktree-base'
import {
  collectWorktreeRepoCandidates,
  defaultSelectedWorktreeRepos,
  findRawGitStatus,
  findWorktreeStatus,
  resolveSelectedWorktreeRepos,
  resolveWorktreeBaseInfo,
  resolveWorktreeBaseRepo,
  shouldUseMultiRepoWorktree,
} from './new-session/worktree-repos'
import { ParentLink } from './session-header'
import { ColumnScroller } from './session-states'
import { StatusGlint, TurnDots } from './turn-dots'
import { useSessionView } from './use-thread'
import { consumeSkipNewSessionAutoFocus } from './new-session-focus'
import { isPhoneWindow } from '@renderer/features/shell/narrow'

const glidePickup = rowGlide('.kettu-pickup__row')

const StartListSlot = memo(function StartListSlot({
  bridge,
  draftKey,
}: {
  bridge: DraftTextBridge
  draftKey: string
}) {
  const hidden = useDraftHoldsMessage(bridge, draftKey)
  return <StartList hidden={hidden} />
})

const StarLineSlot = memo(function StarLineSlot({
  bridge,
  draftKey,
}: {
  bridge: DraftTextBridge
  draftKey: string
}) {
  const hidden = useDraftHoldsMessage(bridge, draftKey)
  return <StarLine hidden={hidden} />
})

/**
 * The New session screen, on affectUI's start screen: a greeting, then the Chat Composer with the
 * permission mode, model and Send over the text and the project, the agent and the branch on its
 * tray, then the list the user chose: sessions to pick up, the latest artifacts or nothing. The
 * session is created on the first send, which also sends the message; opened for a sub-session,
 * under its parent, in the parent's project.
 */
export function NewSessionView({
  paneId,
  project,
  folder = null,
  noProject = false,
  scratchFolder = null,
  hostId: chosenHost = null,
  parentId = null,
  botId = null,
}: {
  /** The pane that shows it; New session's own controls change that pane's view. */
  paneId: string | null
  project: Project | null
  /** Chosen source folder within `project` when the project has multiple source folders. */
  folder?: string | null
  noProject?: boolean
  /** The existing scratch folder a No project session starts in, in place of a new one. */
  scratchFolder?: string | null
  /** The host chosen before a project, null for this computer; a project decides it once chosen. */
  hostId?: string | null
  /** A sub-session of that session, in its project. */
  parentId?: string | null
  /** Selected Bot ID when New session targets a Bot chat directly. */
  botId?: string | null
}) {
  const { t } = useTranslation('session')
  const chosenId = useViewStore((s) => (paneId ? paneAgent(s.layout, paneId) : null))
  const parent = useSessionsStore((s) => (parentId ? s.byId[parentId] : undefined))
  const effectiveBotId = parent ? null : botId
  const selectedBot = useBotsStore((s) =>
    effectiveBotId ? (s.byId[effectiveBotId] ?? null) : null,
  )
  const selectedBotHome = useBotsStore((s) =>
    effectiveBotId ? resolveBotHomeHost(effectiveBotId, s.homes) : null,
  )
  const inBotMode = selectedBot !== null
  // The agents listed are those of the host the session will be on.
  const startPath = parent?.projectPath ?? (noProject ? null : (folder ?? project?.path ?? null))
  const folderMissing =
    !parent &&
    !inBotMode &&
    !noProject &&
    !!project &&
    !!startPath &&
    isFolderMissing(project, startPath)
  // Side panel project tools require an existing project folder (or the parent session's folder).
  const toolsPath = !inBotMode && startPath && (parent || !folderMissing) ? startPath : null
  const hostId = inBotMode
    ? selectedBotHome
    : startPath === null
      ? chosenHost
      : hostOfPath(startPath)
  const workspaceScope = useActiveWorkspaceNewSessionScope()
  const allProjects = useProjectsStore((s) => s.projects)
  useEffect(() => {
    if (parent || inBotMode || !workspaceScope) return
    if (workspaceScope.memberHostIds.includes(hostId)) return
    const firstProject =
      activeProjects(allProjects).find(
        (p) => hostOfPath(p.path) === workspaceScope.defaultHostId && !p.missing,
      )?.path ?? null
    reconcileNewSessionHostForWorkspace(
      workspaceScope.memberHostIds,
      workspaceScope.defaultHostId,
      firstProject,
    )
  }, [parent, inBotMode, workspaceScope, hostId, allProjects])
  const panel = toolsPath ? newSessionPanel(toolsPath) : newSessionNoProjectPanel(hostId)
  const installed = useAgentsStore((s) => {
    // This computer's agents are read after launch; until then the chosen agent stands.
    if (hostId === null && !s.loaded) return !!chosenId
    const status = chosenId ? agentsOn(s, hostId).byId[chosenId] : undefined
    return !!status && canStart(status)
  })
  const agentId = installed ? chosenId : null
  const draftKey = newSessionDraftId({
    projectPath: startPath,
    noProject: noProject || !!parent?.scratch,
    scratchFolder,
    hostId,
    parentId,
    botId: selectedBot?.id ?? null,
  })
  const [draftBridge] = useState(() => new DraftTextBridge())

  const workflowEnabled = useSettingsStore((s) => s.settings.workflow.enabled !== false)
  const taskProject =
    !parent && !inBotMode && !noProject && project && !folderMissing ? project : null
  const taskPathForMode = taskProject ? (startPath ?? taskProject.path) : null
  const liveSessionMode = useWorkflowChoice((s) =>
    taskPathForMode ? (s.modes[taskPathForMode] ?? 'chat') : 'chat',
  )
  // Keep workflow mode stable during the deferred urgent frame after startTask opens TaskPage
  // and resets workflow mode back to chat, avoiding a one-frame flash of the chat start screen.
  const leavingForTask = useViewStore((s) => s.main.kind === 'task')
  const [heldWorkflowMode, setHeldWorkflowMode] = useState(
    () => workflowEnabled && !!taskPathForMode && liveSessionMode === 'workflow',
  )
  const liveWorkflowMode = workflowEnabled && !!taskPathForMode && liveSessionMode === 'workflow'
  if (liveWorkflowMode !== heldWorkflowMode && !leavingForTask) {
    setHeldWorkflowMode(liveWorkflowMode)
  }
  const inWorkflowMode = leavingForTask ? heldWorkflowMode : liveWorkflowMode

  const drop = useFileDrop(draftKey, false, {
    disabled: inWorkflowMode,
    onRejected: () =>
      toast(t('newSession.workflow.attachmentsDisabled'), undefined, { tone: 'warning' }),
  })
  const cornered = usePane()?.cornered
  const gutter = useScrollbarGutter()

  useEffect(() => {
    enterNewSession()
    return () => leaveNewSession()
  }, [])

  return (
    <div
      data-kettu-region="new"
      className="relative flex h-full min-h-0 flex-col"
      {...drop.handlers}
    >
      {/* The screen's own bar names nothing and draws no line: the heading below says where you
          are. A sub-session still leads with its parent. */}
      <TopBar className="shadow-none" cornered={cornered}>
        {parent && (
          <BarGroup className={cn('gap-0.5', BAR_TITLE)}>
            <ParentLink parent={parent} />
            <span className="shrink-0 truncate px-1.5 text-ui font-medium">
              {t('newSession.subSessionTitle')}
            </span>
          </BarGroup>
        )}
        <BarRoom />
        <HeaderTools projectPath={toolsPath} panel={panel} />
      </TopBar>
      <FloatingBoardStage
        panel={panel}
        projectPath={toolsPath}
        enabled={toolsPath !== null}
        gutter={gutter}
      >
        <div className="ks-session-stage__main flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="ks-session-stage__body relative isolate flex min-h-0 flex-1 flex-col">
            <ColumnScroller className="kettu-mid-page">
              <section className="ui-as-start kettu-start kettu-mid" data-phase="start">
                <StartStyles />
                <DraftComposer
                  key={parent?.id ?? 'root'}
                  draftKey={draftKey}
                  paneId={paneId}
                  sidePanel={panel}
                  agentId={agentId}
                  hostId={hostId}
                  project={project}
                  folder={folder}
                  noProject={noProject}
                  scratchFolder={scratchFolder}
                  parent={parent}
                  selectedBot={selectedBot}
                  workflowEnabled={workflowEnabled}
                  inWorkflowMode={inWorkflowMode}
                  draftBridge={draftBridge}
                  heading={<WelcomeHeading />}
                >
                  {!inWorkflowMode && <StartListSlot bridge={draftBridge} draftKey={draftKey} />}
                </DraftComposer>
              </section>
            </ColumnScroller>
            {!parent && !inWorkflowMode && (
              <StarLineSlot bridge={draftBridge} draftKey={draftKey} />
            )}
            {!inWorkflowMode && <StartGlow bridge={draftBridge} draftKey={draftKey} />}
            <DropOverlay shown={drop.over} starting={false} agentName="" />
          </div>
        </div>
      </FloatingBoardStage>
    </div>
  )
}

function WelcomeHeading() {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.empty')
  const cloudOff = useCloudOff()
  const account = useAccountStore((s) =>
    s.status?.state === 'signed-in' ? s.status.account.name?.trim() || null : null,
  )
  // Self-hosted, there is no account to name.
  const name = cloudOff ? null : account
  // Compute lastStartedAt once sessions load (including archived host stats) without scanning on every tick.
  const loaded = useSessionsStore((s) => s.loaded)
  const archivedStatsByHost = useArchivedStatsStore((s) => s.byHost)
  const lastStarted = useMemo(
    () =>
      loaded ? lastStartedAt(useSessionsStore.getState().byId, archivedStatsByHost) : undefined,
    [loaded, archivedStatsByHost],
  )
  // A primitive, so the heading re-renders only when the period or the moment changes.
  const key = useClock(
    (now) => `${greetingPeriod(new Date(now))}:${greetingMoment(now, lastStarted)}`,
  )
  const [period, moment] = key.split(':') as [GreetingPeriod, GreetingMoment]
  const hello = t(`newSession.greeting.hello.${moment === 'back' ? 'back' : period}`)
  const greeting = name ? t('newSession.greeting.named', { hello, name }) : hello
  const own = moment === 'first' || moment === 'back' ? null : moment
  const shortLines = own
    ? (t(`newSession.greeting.lines.${own}`, { returnObjects: true }) as readonly string[])
    : []
  // A period offers its greeting beside its own lines; the other moments replace both.
  const lines =
    moment === 'first'
      ? [t('newSession.greeting.first')]
      : moment === period || moment === 'back'
        ? [greeting, ...shortLines]
        : shortLines
  const index = useMemo(() => pickLine(key, lines.length), [key, lines.length])
  useEffect(() => lineShown(key, index), [key, index])
  const line = lines[index] ?? greeting
  const drawn = <h1 className="ui-as-start__title">{lines[index]}</h1>
  if (!themed) return drawn
  return (
    <Themed
      of={themed}
      data={{ line, period, moment, ...(name ? { name } : {}) }}
      root={{ render: <h1 /> }}
      fallback={drawn}
    />
  )
}

const NO_COMMANDS: SlashCommand[] = []

function DraftComposer({
  draftKey,
  paneId,
  sidePanel,
  agentId,
  hostId,
  project,
  folder,
  noProject,
  scratchFolder,
  parent,
  selectedBot,
  workflowEnabled,
  inWorkflowMode,
  draftBridge,
  heading,
  children,
}: {
  draftKey: string
  paneId: string | null
  sidePanel: string
  agentId: AgentId | null
  /** The other host the session will be on, null for this computer. */
  hostId: string | null
  project: Project | null
  folder: string | null
  noProject: boolean
  scratchFolder: string | null
  parent: SessionSummary | undefined
  selectedBot: BotView | null
  workflowEnabled: boolean
  inWorkflowMode: boolean
  /** Shared live text bridge so Pick up / StarLine hide in the same commit without re-rendering NewSessionView. */
  draftBridge: DraftTextBridge
  /** What stands over the composer, in the room above it. */
  heading: ReactNode
  /** What hangs under the composer, after its notes. */
  children?: ReactNode
}) {
  const { t, i18n } = useTranslation('session')
  const { t: tc } = useTranslation('composer')
  const { t: tb } = useTranslation('bots')
  const inBotMode = selectedBot !== null
  const botRemoteHost = useOtherHost(inBotMode ? hostId : null)
  const selectedBotAway =
    inBotMode && hostId !== null && (!botRemoteHost || isAway(botRemoteHost.connection))
  const botHostName = useHostLabel(inBotMode ? hostId : null)
  const [projectErrorState, setProjectErrorState] = useState<{
    key: string
    message: string | null
  } | null>(null)
  const projectError = projectErrorState?.key === draftKey ? projectErrorState.message : null
  const setProjectError = (message: string | null) =>
    setProjectErrorState(message ? { key: draftKey, message } : null)
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const status = useAgentsStore((s) => (agentId ? agentsOn(s, hostId).byId[agentId] : undefined))
  const agentFailed = status?.state === 'failed'
  const limits = useAgentNewestLimits(hostId, agentId)
  // Resolve the initial agent from the target host's own defaultAgent setting, safely falling back
  // to the host's first startable agent when its default is unavailable (or its sole agent when unset).
  const hostDefault = useHostDefaultAgent(hostId)
  const resolvedDefaultAgent = useAgentsStore((s) =>
    resolveHostDefaultAgent(hostId, s, hostDefault),
  )
  useEffect(() => {
    if (!paneId || parent || inBotMode || resolvedDefaultAgent === agentId) return
    // A default that failed to start leaves the picker; an agent the user picked stays.
    const view = agentFailed ? paneViewOf(paneId) : null
    const dropped = view?.kind === 'new' && !view.agentChosen
    if (agentId ? dropped : resolvedDefaultAgent) {
      applyDefaultPaneAgent(paneId, resolvedDefaultAgent)
    }
  }, [paneId, agentId, agentFailed, parent, inBotMode, resolvedDefaultAgent])
  // The agents listed in the unified picker rail (startable plus signed-out/needs-action).
  const railAgents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return menuAgents(usableAgents(order, byId), true)
    }),
  )
  // The agents that are on, once they are read.
  const onAgents = useAgentsStore(
    useShallow((s) => {
      if (hostId === null ? !s.loaded : !(hostId in s.hosts)) return null
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId).filter((a) => !a.disabled)
    }),
  )
  const stopped = onAgents && noAgentCanStart(onAgents)
  // This computer has no agent at all, not merely none that is on: the install guide shows.
  const noAgent = useAgentsStore(
    (s) => hostId === null && s.loaded && usableAgents(s.order, s.byId).length === 0,
  )
  const guide = useGuideStatuses()
  const name = agentId ? agentName(agentId, hostId) : null
  // A sub-session of a session started with No project shares its parent's scratch folder.
  const inScratch = noProject || !!parent?.scratch
  const projectPath = parent?.projectPath ?? (noProject ? null : (folder ?? project?.path ?? null))
  // Other projects may have the folder too, so the host is told which one it was chosen in.
  const projectOwner = parent || noProject ? null : chosenProjectOwner(project, projectPath)
  const folderMissing =
    !inBotMode && !inScratch && !!project && !!projectPath && isFolderMissing(project, projectPath)
  // A sub-session works in its parent's worktree, so only a top-level session in a repository
  // with a commit (or a multi-repo project with at least one valid repository) chooses one.
  const workingPath =
    !parent && !inBotMode && !inScratch && project ? (projectPath ?? project.path) : null
  // A task runs in a project of its own host, never as a sub-session, Bot chat, or with No project.
  const taskProject =
    !parent && !inBotMode && !inScratch && project && !folderMissing ? project : null
  const taskPath = taskProject ? (workingPath ?? taskProject.path) : null
  const workflowMode = workflowEnabled && !!taskPath && inWorkflowMode
  const sessionMode = workflowMode ? 'workflow' : 'chat'
  const sending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const box = usePromptBox({
    draft: draftKey,
    sessionId: null,
    sidePanel,
    projectPath: inBotMode ? null : projectPath,
    noProject: inBotMode ? true : inScratch,
    hostId,
    disabled: submitting,
    attachmentsDisabled: workflowMode,
    attachmentsDisabledReason: workflowMode
      ? t('newSession.workflow.attachmentsDisabled')
      : undefined,
    onActivity: noteActivity,
  })
  const { attachments, artifacts, browserAnnotations, editor } = box
  useEffect(() => {
    keepHostArtifactAttachments(draftKey, hostId)
  }, [draftKey, hostId])
  const ready = inScratch || (!!project && !folderMissing)
  // Read as values, so typing renders New session only when one of them changes.
  const heldBy = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const held = heldBy === null ? null : attachmentsBlock(attachments, box.source.text)
  const holdsMessage = (text: string) =>
    hasMessage(text, attachments, artifacts, browserAnnotations)
  const gitStatus = useWorktreeStatus(workingPath ?? '')
  const multiRepoWorktree = !parent && !inScratch && shouldUseMultiRepoWorktree(project)
  const repoCandidates = useWorktreeRepoCandidates(multiRepoWorktree ? project : null, workingPath)
  const ownerProjectPath = project?.path ?? workingPath ?? ''
  const userPickedRepos = useWorktreeChoice((s) =>
    ownerProjectPath ? s.repositories[ownerProjectPath] : undefined,
  )
  const defaultRepoSetting = useWorktreeChoice((s) =>
    ownerProjectPath ? s.defaultRepositories[ownerProjectPath] : undefined,
  )
  const defaultSelectedRepos = useMemo(
    () =>
      multiRepoWorktree ? defaultSelectedWorktreeRepos(repoCandidates, defaultRepoSetting) : [],
    [multiRepoWorktree, repoCandidates, defaultRepoSetting],
  )
  const selectedWorktreeRepos = useMemo(
    () =>
      multiRepoWorktree
        ? resolveSelectedWorktreeRepos(repoCandidates, userPickedRepos, defaultRepoSetting)
        : [],
    [multiRepoWorktree, repoCandidates, userPickedRepos, defaultRepoSetting],
  )
  const worktreeBaseRepo = useMemo(
    () =>
      resolveWorktreeBaseRepo({
        projectPath: workingPath,
        multiRepo: multiRepoWorktree,
        selectedRepos: selectedWorktreeRepos,
      }),
    [workingPath, multiRepoWorktree, selectedWorktreeRepos],
  )
  const worktreeBaseStatus = useWorktreeStatus(worktreeBaseRepo ?? '')
  const plainProjectRoot =
    multiRepoWorktree &&
    !!project?.repositories?.some((repo) => repo.source === 'root' && !repo.git)
  const shouldLoadProjectRepos =
    !parent && !inScratch && !!project && needsRepositorySummaries(project)
  useEffect(() => {
    if (shouldLoadProjectRepos && project) {
      void loadProjectRepositories(project.path).catch(() => {})
    }
  }, [shouldLoadProjectRepos, project])

  const workflows = useHostWorkflows(hostId)
  const storedSelection = useWorkflowChoice((s) => (taskPath ? s.selections[taskPath] : undefined))
  const selection = useMemo(
    () => (workflowMode ? resolveWorkflowSelection(storedSelection, workflows.entries) : null),
    [workflowMode, storedSelection, workflows.entries],
  )
  const draftScopeKey = useMemo(
    () => workflowDraftScopeKey(taskPath, selection, hostId),
    [taskPath, selection, hostId],
  )
  const draftOverrides = useWorkflowChoice((s) =>
    getWorkflowDraftOverrides(s.draftOverrides, draftScopeKey),
  )
  const aiPrefs = useWorkflowChoice((s) => s.aiPrefs)
  const aiPlan = useWorkflowChoice((s) => (taskPath ? s.aiPlans[taskPath] : undefined))
  const aiDraft = aiPlan?.draft ?? null
  const aiPlanning = aiPlan?.pending != null
  const aiPlanError = aiPlan?.error ?? null
  const draftStepModelMode = draftOverrides.stepModelMode
  const draftAutoPoolOverride = draftOverrides.autoPoolOverride
  const workflowPermissionMode = draftOverrides.permissionMode
  const defaultStepAgent = useSettingsStore((s) => s.settings.workflow.defaultStepAgent)
  const workflowUsesAutoMode =
    draftStepModelMode === 'auto' ||
    draftAutoPoolOverride !== undefined ||
    (draftStepModelMode === 'default' && defaultStepAgent?.mode === 'auto')

  const globalWorkspacePolicy = useHostNewSessionWorkspace(hostId)
  const projectWorkspaceOverride = normalizeProjectNewSessionWorkspace(project?.worktreeDefault)
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostId)
  const manualWhere = useWorktreeChoice((s) =>
    workingPath ? (s.manual[workingPath] ?? null) : null,
  )
  const storedExistingWorktree = useWorktreeChoice((s) =>
    workingPath ? (s.existing[workingPath] ?? null) : null,
  )
  const rememberedWhere = useWorktreeChoice((s) =>
    workingPath ? (s.remembered[workingPath] ?? null) : null,
  )
  const liveExisting = useSessionsStore(
    useShallow((s) => {
      if (
        !storedExistingWorktree ||
        !hostSupportsExistingWorktree ||
        parent ||
        inScratch ||
        workflowMode
      ) {
        return { path: null as string | null, branch: null as string | null, running: 0 }
      }
      const all = Object.values(s.byId)
      const matched = all.filter(
        (item) =>
          !item.prepared &&
          item.worktree?.path &&
          sameWorktreeFolder(item.worktree.path, storedExistingWorktree.path),
      )
      if (matched.length === 0) {
        return { path: null as string | null, branch: null as string | null, running: 0 }
      }
      const usable =
        matched.find(
          (item) => item.archivedAt === null && isUsableExistingWorktree(item.worktree),
        ) ?? matched.find((item) => isUsableExistingWorktree(item.worktree))
      if (!usable?.worktree) {
        return { path: null as string | null, branch: null as string | null, running: 0 }
      }
      return {
        path: usable.worktree.path,
        branch: usable.worktree.branch,
        running: runningSessionsInWorktree(all, usable.worktree.path),
      }
    }),
  )
  const liveExistingSelection = useMemo<ExistingWorktreeSelection | null>(
    () =>
      liveExisting.path !== null && liveExisting.branch !== null
        ? { path: liveExisting.path, branch: liveExisting.branch }
        : null,
    [liveExisting.path, liveExisting.branch],
  )
  const [taskManualWhere, setTaskManualWhere] = useState<{
    path: string
    where: WorkspaceWhere
  } | null>(null)
  const taskWorktreeEligible = isWorktreeEligible({
    noProject: inScratch,
    isSubSession: !!parent,
    workflowMode: false,
    workingPath,
    hasValidGitStatus: !!gitStatus,
    multiRepoWorktree,
    repoCandidateCount: repoCandidates.length,
  })
  const taskDefaultWhere: WorkspaceWhere =
    !taskWorktreeEligible || (multiRepoWorktree && defaultSelectedRepos.length === 0)
      ? 'local'
      : 'worktree'
  const taskWhere: WorkspaceWhere = !taskWorktreeEligible
    ? 'local'
    : taskManualWhere?.path === workingPath
      ? taskManualWhere.where
      : taskDefaultWhere
  const handleChangeTaskWhere = useCallback(
    (next: WorkspaceWhere) => {
      if (!workingPath) return
      setTaskManualWhere({ path: workingPath, where: next })
    },
    [workingPath],
  )
  const worktreeEligible = isWorktreeEligible({
    noProject: inScratch,
    isSubSession: !!parent,
    workflowMode,
    workingPath,
    hasValidGitStatus: !!gitStatus,
    multiRepoWorktree,
    repoCandidateCount: repoCandidates.length,
  })
  const standardManualWhere: WorkspaceWhere | null =
    manualWhere === 'local' || manualWhere === 'worktree' ? manualWhere : null
  const desiredWhere = resolveDesiredNewSessionWorkspace({
    manualSelection: standardManualWhere,
    projectOverride: projectWorkspaceOverride,
    globalPolicy: globalWorkspacePolicy,
    rememberedChoice: rememberedWhere,
  })
  const fallbackWhere = resolveNewSessionWorkspace({
    eligible: worktreeEligible,
    manualSelection: standardManualWhere,
    projectOverride: projectWorkspaceOverride,
    globalPolicy: globalWorkspacePolicy,
    rememberedChoice: rememberedWhere,
  })
  const worktreeTrayState = resolveWorktreeTrayState({
    existing: liveExistingSelection,
    manual: manualWhere,
    fallbackWhere,
    hostSupportsExistingWorktree,
  })
  const effectiveWhere = worktreeTrayState.effectiveWhere
  const activeExistingWorktree = worktreeTrayState.activeExisting
  const listedExistingWorktree = worktreeTrayState.listedExisting
  const whereWorktree = effectiveWhere === 'worktree'
  const whereExisting = effectiveWhere === 'existing' && activeExistingWorktree !== null
  const existingRunningCount = whereExisting ? liveExisting.running : 0
  const showWorktreeMenu =
    !parent &&
    !inScratch &&
    !workflowMode &&
    !!workingPath &&
    (worktreeEligible || listedExistingWorktree !== null)
  const handleChangeWhere = useCallback(
    (next: WorkspaceWhere) => {
      if (!workingPath) return
      chooseWhere(workingPath, next, {
        remember: shouldRememberWorkspaceChoice({
          projectOverride: projectWorkspaceOverride,
          globalPolicy: globalWorkspacePolicy,
        }),
      })
    },
    [workingPath, projectWorkspaceOverride, globalWorkspacePolicy],
  )
  const handleSelectExistingWorktree = useCallback(() => {
    if (!workingPath) return
    chooseExistingWhere(workingPath)
  }, [workingPath])
  const handlePickExistingWorktree = useCallback(
    (selection: ExistingWorktreeSelection) => {
      if (!workingPath) return
      selectExistingWorktree(workingPath, selection)
    },
    [workingPath],
  )
  const noWorktreeRepos =
    worktreeEligible && multiRepoWorktree && whereWorktree && selectedWorktreeRepos.length === 0
  const branchHeld = useWorktreeChoice((s) =>
    worktreeEligible && workingPath && whereWorktree ? branchHold(s, workingPath) : null,
  )
  const templateError = useWorktreeChoice((s) =>
    workingPath ? (s.templateError[workingPath] ?? null) : null,
  )
  const selectedLibraryEntry =
    selection?.kind === 'library'
      ? workflows.entries.find((entry) => entry.id === selection.workflowId)
      : undefined
  const workflow =
    selectedLibraryEntry && selectedLibraryEntry.workflow
      ? (selectedLibraryEntry as WireWorkflowEntry & { workflow: Workflow })
      : undefined
  const aiDraftReady = selection?.kind === 'ai' && aiDraft !== null
  const setBoxError = box.setError
  useEffect(() => {
    if (workflowMode && selection === null && aiPlanError && taskPath) {
      setBoxError(aiPlanError)
      clearWorkflowAiPlanError(taskPath)
    }
  }, [workflowMode, selection, aiPlanError, taskPath, setBoxError])
  // When no workflow is chosen or AI planning has no draft yet, submitting plans in-place in Stage 1.
  const aiGenerateMode =
    workflowMode && (selection === null || (selection.kind === 'ai' && !aiDraftReady))
  const startingTask = workflowMode && (Boolean(workflow) || aiDraftReady)
  const taskNoWorktreeRepos =
    startingTask &&
    taskWorktreeEligible &&
    multiRepoWorktree &&
    taskWhere === 'worktree' &&
    selectedWorktreeRepos.length === 0
  const taskBranchHeld = useWorktreeChoice((s) =>
    startingTask && taskWorktreeEligible && workingPath && taskWhere === 'worktree'
      ? branchHold(s, workingPath)
      : null,
  )
  useEffect(() => {
    if (
      !startingTask ||
      !multiRepoWorktree ||
      !ownerProjectPath ||
      defaultRepoSetting !== undefined
    ) {
      return
    }
    let live = true
    readWorktreeSettings(ownerProjectPath)
      .then((settings) => {
        if (!live) return
        keepWorktreeSettings(ownerProjectPath, settings)
        keepDefaultRepositories(ownerProjectPath, settings.repositories)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [startingTask, multiRepoWorktree, ownerProjectPath, defaultRepoSetting])
  // 首步若为智能体步骤，要求当前所选智能体支持工作流步骤执行。
  const activeStep0 = aiDraftReady ? aiDraft?.workflow.steps[0] : workflow?.workflow.steps[0]
  const firstOff =
    startingTask &&
    (!activeStep0 || activeStep0.by === 'agent') &&
    !workflowUsesAutoMode &&
    !!status &&
    !runsSteps(status)
  const workflowUnreadable =
    selection?.kind === 'library' &&
    selectedLibraryEntry !== undefined &&
    !selectedLibraryEntry.workflow
  // A new session never approves a workflow; one that is not approved is approved on its page.
  const workflowNeedsApproval =
    selection?.kind === 'library' &&
    selectedLibraryEntry?.workflow != null &&
    !usableWorkflow(selectedLibraryEntry)
  // Read by the Send button (BoxReads) and as a key comes, so the first character renders no more.
  const canSend = (text: string): boolean =>
    !submitting &&
    !(workflowMode && aiPlanning && (aiGenerateMode || selection?.kind === 'ai')) &&
    (inBotMode
      ? !selectedBotAway && !selectedBot.paused && holdsMessage(text) && !held
      : workflowMode
        ? aiGenerateMode
          ? !!agentId &&
            !!taskProject &&
            text.trim().length > 0 &&
            !held &&
            attachments.length === 0
          : !!agentId &&
            !!taskProject &&
            (!!workflow || aiDraftReady) &&
            !workflowUnreadable &&
            !workflowNeedsApproval &&
            holdsMessage(text) &&
            !held &&
            attachments.length === 0 &&
            !firstOff &&
            !taskBranchHeld &&
            !taskNoWorktreeRepos
        : !!agentId && ready && holdsMessage(text) && !held && !branchHeld && !noWorktreeRepos)
  const parentConfig = useSessionView(parent?.id ?? '')?.config
  const cachedEntry = useAgentOptionsStore((s) =>
    agentId ? optionsOn(s, hostId)[agentId] : undefined,
  )
  const inheritedMode = useMemo(
    () =>
      parent && agentId && parentConfig
        ? resolveInheritedParentMode({
            parentAgentId: parent.agentId,
            parentConfig,
            targetAgentId: agentId,
            targetConfig: cachedEntry?.config,
          })
        : null,
    [parent, agentId, parentConfig, cachedEntry?.config],
  )
  const config = useStartConfig(agentId, undefined, hostId, inheritedMode)
  const providerState = useAgentProviderConfig(hostId, agentId)
  const { providers: hostProviders, config: agentProviderConfig } = providerState
  // 记录用户在当前 (hostId, agentId) 下显式选中的服务商或官方登录；未选时为 undefined。
  const providerScopeKey = `${hostId ?? ''}:${agentId ?? ''}`
  const [draftProviderState, setDraftProviderState] = useState<{
    key: string
    value: SessionProviderView | null
  } | null>(null)
  const draftProvider =
    draftProviderState?.key === providerScopeKey ? draftProviderState.value : undefined
  const agentOfficialDisabled = Boolean(
    agentId &&
    supportsModelProviders(harnessOf(agentId)) &&
    agentProviderConfig.officialDisabled === true,
  )
  const agentMissingNativeSignIn = Boolean(
    status && (status.signIn === 'required' || status.account?.kind === 'none'),
  )
  const defaultProviderView = useMemo<SessionProviderView | null>(
    () =>
      resolveAgentDefaultProviderView({
        harnessId: agentId ? harnessOf(agentId) : null,
        providerConfig: agentProviderConfig,
        providers: hostProviders,
        missingNativeSignIn: agentMissingNativeSignIn,
      }),
    [agentId, agentProviderConfig, hostProviders, agentMissingNativeSignIn],
  )
  // Display the active source; pass undefined (not null) to backend unless user explicitly chose official.
  const draftCleared = hostProviders.some(
    (p) => p.id === draftProvider?.providerId && providerModelsCleared(p),
  )
  const effectiveDraftProvider =
    draftCleared || (agentOfficialDisabled && draftProvider === null) ? undefined : draftProvider
  const displayProvider =
    effectiveDraftProvider !== undefined ? effectiveDraftProvider : defaultProviderView
  const providerArg: SessionProviderView | null | undefined =
    effectiveDraftProvider !== undefined
      ? effectiveDraftProvider
      : (defaultProviderView ?? undefined)
  // The role chosen for the next session, which a workflow's steps replace with their own.
  const roles = useKettuRoles(hostId)
  useEffect(() => {
    void loadKettuRoles(hostId)
  }, [hostId])
  const roleRef = useRoleChoice((s) => s.ref)
  const role = workflowMode ? null : (roles.find((r) => r.ref === roleRef) ?? null)
  const roleAgents = useMemo(() => (onAgents ?? []).filter(canStart), [onAgents])
  useEffect(() => {
    if (role) applyRole(role, agentId, roleAgents, hostId, config)
  }, [role, agentId, roleAgents, hostId, config])
  const model = config?.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  const activePicks = useAgentOptionsStore((s) =>
    agentId ? picksOf(s, hostId, agentId) : undefined,
  )
  const rawEffort = agentId
    ? config?.find((o): o is SelectOption => o.category === 'thought_level' && isSelect(o))
    : undefined
  const effort = useMemo<SelectOption | undefined>(() => {
    if (!agentId) return undefined
    const harnessId = harnessOf(agentId)
    const providerRecord = displayProvider
      ? hostProviders.find((p) => p.id === displayProvider.providerId)
      : undefined
    const effortOptId = providerEffortOptionId(harnessId)
    const picked =
      effortOptId && typeof activePicks?.[effortOptId] === 'string'
        ? (activePicks[effortOptId] as string)
        : undefined
    return resolveProviderEffortOption({
      harnessId,
      providerView: displayProvider,
      providerRecord,
      knownLevels: cachedEntry?.levels,
      fallbackOption: rawEffort,
      pickedValue: picked,
      rememberedEfforts: cachedEntry?.rememberedEfforts,
    })
  }, [
    agentId,
    displayProvider,
    rawEffort,
    hostProviders,
    activePicks,
    cachedEntry?.levels,
    cachedEntry?.rememberedEfforts,
  ])
  // 供 Workflow 执行蓝图实时展示当前所选 Agent、Model 与思考力度（所见即所得）。
  const sessionPick = useMemo<StepPick | null>(() => {
    if (!agentId) return null
    const modelVal =
      model?.pending?.value ??
      (typeof model?.value === 'string' && model.value ? model.value : null)
    const effortVal =
      effort?.pending?.value ??
      (typeof effort?.value === 'string' && effort.value ? effort.value : null)
    return {
      agentId,
      model: modelVal ? String(modelVal) : null,
      effort: effortVal ? String(effortVal) : null,
      ...(!displayProvider && config ? stepSpeedFromConfig(config) : {}),
    }
  }, [agentId, model, effort, displayProvider, config])
  // A used-up window of another model does not hold the picked one back. Select only the reached
  // limit index and formatted reset time from the 30 s clock so idle DraftComposer never re-renders.
  const reachedLimitKey = useClock((now) => {
    if (displayProvider || agentOfficialDisabled || !limits || limits.length === 0) return ''
    const tightest = tightestLimit(limitsForModel(limits, model), now)
    if (tightest?.state !== 'reached' || (!tightest.resetsAt && !tightest.extraUsage)) return ''
    return `${limits.indexOf(tightest)}:${tightest.resetsAt ? resetTime(tightest.resetsAt, now) : ''}`
  })
  const reachedSep = reachedLimitKey.indexOf(':')
  const reached =
    reachedSep > 0 && limits ? (limits[Number(reachedLimitKey.slice(0, reachedSep))] ?? null) : null
  const reachedResetTime = reachedSep > 0 ? reachedLimitKey.slice(reachedSep + 1) : ''
  // An agent that must sign in first opens no session until it has, which is known once this
  // computer's agents are read after launch.
  const agentsRead = useAgentsStore((s) => hostId !== null || s.loaded)
  const sourceStatus = status ? resolveAgentSourceStatus(status, providerState) : 'ready'
  const signIn =
    !!status &&
    (sourceStatus === 'no_model_source' ||
      (agentNeed(status) === 'sign-in' && sourceStatus === 'needs_sign_in'))
  const parentId = parent?.id ?? null
  // The commands the session will list once it starts, as its agent reported them to the session
  // the first message will use.
  const reported = useAgentOptionsStore((s) =>
    agentId ? preparedFor(s, hostId, agentId)?.summary?.prepared?.commands : undefined,
  )
  const opening = useAgentOptionsStore((s) => {
    const prepared = agentId ? preparedFor(s, hostId, agentId) : null
    return !prepared || (!prepared.summary && !prepared.error)
  })
  // The agent's options are on their way: its prepared session or, without a folder, a first read.
  const readingOptions = useAgentOptionsStore((s) => {
    if (!agentId) return false
    const prepared = preparedFor(s, hostId, agentId)
    if (prepared) return prepared.opening && !prepared.summary && !prepared.error
    return s.firstReads[agentKey(hostId, agentId)]?.reading === true
  })
  const task = startingTask
  // Side-chat commands ask about a conversation, and there is none yet; a task's message is its
  // requirement, never a command.
  const agentCommands = task || !reported ? NO_COMMANDS : reported
  const slashCommands = useSlashCommands(hostId, NO_COMMANDS, agentCommands, {
    omitSideChat: true,
  })
  const commands = task ? NO_COMMANDS : slashCommands
  const commandsNote: SlashNote | null =
    !agentId || signIn || task ? null : !ready ? 'chooseProject' : opening ? 'loading' : null
  const stash = usePromptStash({ box, hostId, disabled: submitting })
  const displacedRef = useRef<DisplacedTargetDraft | null>(null)
  const restoreStashedRef = useRef(stash.restoreEntry)
  useEffect(() => {
    restoreStashedRef.current = stash.restoreEntry
  }, [stash.restoreEntry])
  useEffect(
    () => () => {
      displacedRef.current = null
    },
    [],
  )
  const toolsTheme = useThemeComponent('composer.tools')
  const add = useAddMenu({
    box,
    agentName: inBotMode ? selectedBot.name : (name ?? tc('attachments.theAgent')),
    commands: inBotMode ? NO_COMMANDS : commands,
  })

  // The session the first message will use opens while it is written, so the menu shows what the
  // agent reports for it and the send only adopts it.
  usePrepareFor(
    !inBotMode && agentId && ready && agentsRead && !signIn
      ? { hostId, agentId, projectPath: projectPath ?? scratchFolder, projectOwner, parentId }
      : null,
  )

  // Without a folder nothing is prepared, so an agent with no options cached reads them once, and
  // the menu lists its models before a project is chosen.
  const cacheLoaded = useAgentOptionsStore((s) => optionsLoaded(s, hostId))
  useEffect(() => {
    if (
      !inBotMode &&
      agentId &&
      hostId === null &&
      !ready &&
      agentsRead &&
      !signIn &&
      !agentOfficialDisabled &&
      cacheLoaded
    ) {
      void readFirstOptions(hostId, agentId)
    }
  }, [inBotMode, agentId, hostId, ready, agentsRead, signIn, agentOfficialDisabled, cacheLoaded])

  // A phone would raise its keyboard over half the screen before anything was asked of it.
  useEffect(() => {
    if (consumeSkipNewSessionAutoFocus()) return
    if (!isPhoneWindow()) editor.current?.focus()
  }, [editor])
  useLaunchContent('new')

  // Attach after `usePromptBox`'s draft-switch effect so `box.source` already holds `draftKey`'s text.
  useEffect(() => {
    draftBridge.attach(draftKey, box.source)
    return () => draftBridge.attach(null, null)
  }, [draftBridge, draftKey, box.source])

  useEffect(() => {
    draftBridge.setSubmitting(submitting)
    return () => draftBridge.setSubmitting(false)
  }, [draftBridge, submitting])

  // 选中工作流后，按用户当前所选模型（及单步 Pin 覆盖）直接启动任务，关闭前台自动选模型。
  const startTask = async (
    entry: WireWorkflowEntry,
    options: Record<string, string | boolean>,
    permissionMode?: WorkflowPermissionMode | 'inherit',
  ) => {
    if (!agentId || !taskPath) return
    displacedRef.current = null
    const taken = box.take()
    const resolvedBaseStatus =
      worktreeBaseRepo && sameRepoPath(worktreeBaseRepo, taskPath)
        ? (gitStatus ?? worktreeBaseStatus)
        : worktreeBaseStatus
    const defaultTaskBase = multiRepoWorktree
      ? resolveWorktreeBaseInfo({
          repoPath: worktreeBaseRepo,
          status: resolvedBaseStatus,
          candidates: repoCandidates,
        }).current
      : gitStatus
        ? currentBase(gitStatus)
        : null
    const worktree: TaskWorktreeChoice =
      taskWorktreeEligible && taskWhere === 'worktree'
        ? (worktreeRequest(
            taskPath,
            'worktree',
            defaultTaskBase,
            multiRepoWorktree ? selectedWorktreeRepos : undefined,
            worktreeBaseRepo,
          ) ?? { base: defaultTaskBase ?? 'HEAD' })
        : false
    const scopedOverrides = getWorkflowDraftOverrides(
      useWorkflowChoice.getState().draftOverrides,
      draftScopeKey,
    )
    const pins = filterStepPinsForWorkflow(scopedOverrides.stepPins, entry.workflow)
    const stepRoles = filterStepPinsForWorkflow(scopedOverrides.stepRoles, entry.workflow)
    const { maxRounds, maxDurationMinutes, stepModelMode, autoPoolOverride } = scopedOverrides
    const currentDefaultStepAgent = useSettingsStore.getState().settings.workflow.defaultStepAgent
    const usesAutoMode =
      stepModelMode === 'auto' ||
      autoPoolOverride !== undefined ||
      (stepModelMode === 'default' && currentDefaultStepAgent?.mode === 'auto')
    const stepModel = usesAutoMode
      ? ({
          mode: 'auto',
          ...(autoPoolOverride !== undefined ? { pool: autoPoolOverride } : {}),
        } as const)
      : ({ mode: 'follow' } as const)
    try {
      const view = await useTasksStore.getState().start(
        {
          projectPath: taskPath,
          workflowId: entry.id,
          text: expandComposerPrompt({ ...taken, text: taken.prompt }),
          agentId,
          autoAgent: usesAutoMode,
          options,
          ...(parent ? { from: { sessionId: parent.id } } : {}),
          ...(pins ? { stepOverrides: pins } : {}),
          ...(stepRoles ? { stepRoles } : {}),
          rolesChecked: true,
          stepModel,
          ...(permissionMode ? { permissionMode } : {}),
          ...(maxRounds !== undefined ? { maxRounds } : {}),
          ...(maxDurationMinutes !== undefined ? { maxDurationMinutes } : {}),
          worktree,
          language: i18n.language || undefined,
        },
        hostId,
        () => clearArrived(draftKey, taken),
      )
      taskStarted(taskPath)
      openTask(view.id)
    } catch (error) {
      box.restore(taken)(error)
    }
  }

  // The message leaves the draft with the request and comes back to it if the start fails.
  const inheritedWorkflowLevel: WorkflowPermissionMode | null = (() => {
    if (parent && parentConfig) {
      const fromParent = captureTaskPermissionFromConfig(parent.agentId, parentConfig)?.level
      if (fromParent) return fromParent
    }
    if (!agentId) return null
    if (config) {
      const fromConfig = captureTaskPermissionFromConfig(agentId, config)?.level
      if (fromConfig) return fromConfig
    }
    if (cachedEntry?.startMode) {
      const fromStart = explicitTaskPermission({ agentId, mode: cachedEntry.startMode })?.level
      if (fromStart) return fromStart
    }
    const modeId = modeOptionIdFor(agentId) ?? 'mode'
    const remembered = cachedEntry?.remembered[modeId]
    if (typeof remembered === 'string' && remembered !== 'plan') {
      return explicitTaskPermission({ agentId, mode: remembered })?.level ?? null
    }
    return null
  })()
  const rawMode = config?.find((o): o is SelectOption => o.category === 'mode' && isSelect(o))

  const send = async ({ accountChecked = false } = {}) => {
    if (inBotMode && selectedBot) {
      if (!canSend(box.source.text) || sending.current) return
      sending.current = true
      setSubmitting(true)
      box.setError(null)
      try {
        const liveText = editor.current?.text() ?? box.source.text
        const displaced = displacedRef.current
        await startNewSessionBotChat({
          botId: selectedBot.id,
          draftKey,
          paneId,
          liveText,
          attachments,
          artifacts,
          displaced,
          onMentionsRemoved: (text) => box.update(text),
          onDraftMoved: () => {
            displacedRef.current = null
            editor.current?.setText('')
            box.source.set('', null)
          },
        })
      } catch (error) {
        box.setError(errorMessage(error))
      } finally {
        sending.current = false
        setSubmitting(false)
      }
      return
    }
    const activeAgentId = agentId
    if (!canSend(box.source.text) || !activeAgentId || sending.current) return
    prepareNow()
    sending.current = true
    setSubmitting(true)
    box.setError(null)
    try {
      if (!accountChecked && !(await sharedAccount.ready())) return
      // A branch prefix still being saved names the branch only once the host has confirmed it.
      if (workingPath) await worktreeSettingsSettled(ownerProjectPath)
      const providerEffortId = providerArg ? providerEffortOptionId(harnessOf(activeAgentId)) : null
      try {
        await settleOptions(
          hostId,
          activeAgentId,
          providerEffortId ? { ignoreOptionIds: [providerEffortId] } : undefined,
        )
      } catch (error) {
        box.setError(errorMessage(error))
        return
      }
      const optionsState = useAgentOptionsStore.getState()
      const entry = optionsOn(optionsState, hostId)[activeAgentId]
      const prepared = preparedFor(optionsState, hostId, activeAgentId)
      const preparedList = prepared?.summary?.prepared?.config
      const picks = picksOf(optionsState, hostId, activeAgentId)
      // Include the prepared session's effective values under any unsettled picks so sessions that
      // cannot adopt it (such as new worktrees or roles) keep one-off choices like permission mode.
      const baseOptions =
        entry || preparedList
          ? startValues(entry, picks, {
              startMode: true,
              inheritedMode,
              prepared: preparedList,
              touched: touchedOptionsOf(hostId, activeAgentId),
            })
          : null
      const options = providerArg
        ? providerStartOptions({
            agentId: activeAgentId,
            baseOptions,
            picks,
            entry,
            preparedConfig: preparedList,
          })
        : baseOptions
      // In-place Stage 1 AI planning: generate a format: 2 workflow right inside the planning canvas
      // instead of kicking the user out to a plain chat session.
      if (aiGenerateMode && taskPath) {
        const rawText = editor.current?.text() ?? box.source.text
        const planPrompt = expandComposerPrompt({
          text: rawText,
          ...draftInlineRefs(draftKey),
          browserAnnotations,
          artifacts,
        }).trim()
        if (!planPrompt) return
        await runWorkflowAiPlan({
          hostId,
          projectPath: taskPath,
          prompt: planPrompt,
          refine: false,
          source: 'composer',
          agentId: activeAgentId,
          language: i18n.language || undefined,
          fallbackUnreadableError: t('newSession.workflow.unreadableHint'),
        })
        return
      }
      if (startingTask && (workflow || aiDraftReady)) {
        const sourceConfig = preparedList ?? entry?.config ?? config ?? undefined
        const settledConfig = sourceConfig
          ? sourceConfig.map((opt) =>
              options && opt.id in options ? { ...opt, value: options[opt.id]! } : opt,
            )
          : undefined
        const explicitPermission = getWorkflowDraftOverrides(
          useWorkflowChoice.getState().draftOverrides,
          draftScopeKey,
        ).permissionMode
        const derivedLevel = settledConfig
          ? (captureTaskPermissionFromConfig(activeAgentId, settledConfig)?.level ?? undefined)
          : (inheritedWorkflowLevel ?? undefined)
        const resolvedPermission: WorkflowPermissionMode | 'inherit' | undefined =
          explicitPermission ?? (parent ? 'inherit' : derivedLevel)
        let kept = Object.fromEntries(
          Object.entries(options ?? {}).filter(([id]) => {
            if (id === CODEX_COLLABORATION_OPTION_ID) return false
            if (resolvedPermission === undefined) return true
            return sourceConfig?.find((o) => o.id === id)?.category !== 'mode'
          }),
        )
        if (resolvedPermission === undefined && rawMode && !(rawMode.id in kept)) {
          kept[rawMode.id] = rawMode.value
        }
        if (!providerArg && !prepared?.summary?.provider) {
          kept = withPreparedWorkflowEffort(kept, preparedList, picks)
        }
        const planned = aiDraftReady ? aiDraft : null
        const steps = planned?.workflow ?? workflow?.workflow
        if (steps && draftScopeKey) {
          const ready = await rolesReady({
            hostId,
            scopeKey: draftScopeKey,
            workflow: steps,
            source: planned ? { text: planned.yaml } : { workflowId: workflow!.id },
          })
          if (!ready) return
        }
        let targetEntry: WireWorkflowEntry | undefined = workflow
        if (aiDraftReady && aiDraft) {
          try {
            const { prepareWorkflowForHostSave } = await import('@renderer/lib/workflow-host-save')
            const prepared = prepareWorkflowForHostSave(aiDraft.yaml, hostId)
            const saved = await hostAt(hostId, 'workflows.save', {
              text: prepared.text,
              approve: true,
            })
            prepared.notifyIfStripped()
            targetEntry = saved.entry
            await useWorkflowsStore.getState().load(hostId)
          } catch (error) {
            box.setError(errorMessage(error))
            return
          }
        }
        if (targetEntry) {
          await startTask(targetEntry, kept, resolvedPermission)
        }
        return
      }
      const preparedId = prepared?.summary?.id ?? null
      const rawText = editor.current?.text() ?? box.source.text
      const aiGenerateHeaderLines = aiGenerateMode
        ? [
            t('newSession.workflow.aiGeneratePromptHeader'),
            aiPrefs.preferMarket ? `- ${t('newSession.workflow.aiPrefMarket')}` : null,
            aiPrefs.addReview ? `- ${t('newSession.workflow.aiPrefReview')}` : null,
            aiPrefs.allowParallel ? `- ${t('newSession.workflow.aiPrefParallel')}` : null,
          ].filter((line): line is string => line !== null)
        : null
      const { baseText, content } = buildNewSessionFirstPrompt({
        rawText,
        ...draftInlineRefs(draftKey),
        browserAnnotations,
        artifacts,
        attachments,
        surfaces: mentionSurfacesOf(sidePanel),
        pluginMentions: draftMentions(draftKey),
        aiGenerateHeaderLines,
      })
      const submitted = { draft: draftKey, text: baseText, ...(projectOwner && { projectOwner }) }
      const structurallyIneligible = !workingPath || inScratch || !!parent || workflowMode
      const knownNonGit =
        project?.repositories !== undefined &&
        !project.repositories.some((repo) => repo.git && !repo.missing)
      let resolvedGitStatus = gitStatus
      let resolvedCandidates = repoCandidates
      let resolvedSelectedRepos = selectedWorktreeRepos
      let resolvedBaseRepo = worktreeBaseRepo
      let sendWhere: WorkspaceWhere = fallbackWhere
      let fallbackReason: WorktreeFallbackReason | null = null

      if (!structurallyIneligible && whereExisting && activeExistingWorktree) {
        displacedRef.current = null
        void startNewSession(
          activeAgentId,
          projectPath,
          content,
          options,
          preparedId,
          { path: activeExistingWorktree.path },
          role?.ref ?? null,
          hostId,
          paneId,
          submitted,
          providerArg,
        )
        return
      }

      if (!structurallyIneligible && desiredWhere === 'worktree') {
        if (multiRepoWorktree) {
          if (worktreeEligible) {
            sendWhere = 'worktree'
          } else {
            const gitRepos = (project?.repositories ?? []).filter(
              (repo) => repo.git && !repo.missing,
            )
            const readMultiRepoKind = (
              summaries: readonly RepositorySummary[] | undefined,
              statusMap: Readonly<Record<string, GitStatus>>,
            ) =>
              classifyEmptyMultiRepoWorktree(
                gitRepos.map((repo) => ({
                  live: findRawGitStatus(statusMap, repo.path),
                  summary: summaries?.find((item) => sameRepoPath(item.root, repo.path)) ?? null,
                })),
              )
            const applyMultiRepoCandidates = (candidates: typeof repoCandidates): boolean => {
              const selected = resolveSelectedWorktreeRepos(
                candidates,
                userPickedRepos,
                defaultRepoSetting,
              )
              if (selected.length === 0) {
                box.setError(t('worktree.selectAtLeastOneRepo'))
                return false
              }
              resolvedCandidates = candidates
              resolvedSelectedRepos = selected
              resolvedBaseRepo = resolveWorktreeBaseRepo({
                projectPath: workingPath,
                multiRepo: true,
                selectedRepos: selected,
              })
              sendWhere = 'worktree'
              return true
            }
            const gitState = useGitStore.getState()
            const cachedSummaries = project ? gitState.repositories[project.path] : undefined
            const latestCandidates = collectWorktreeRepoCandidates({
              project,
              workingPath,
              summaries: cachedSummaries,
              statusMap: gitState.status,
            })
            if (latestCandidates.length > 0) {
              if (!applyMultiRepoCandidates(latestCandidates)) return
            } else {
              const initialKind = readMultiRepoKind(cachedSummaries, gitState.status)
              if (initialKind === 'probe-failed') {
                if (!project) {
                  box.setError(t('worktree.probeFailed'))
                  return
                }
                let freshSummaries: RepositorySummary[]
                try {
                  freshSummaries = await loadProjectRepositories(project.path, { force: true })
                } catch (error) {
                  box.setError(
                    t('worktree.probeFailedWithReason', { message: errorMessage(error) }),
                  )
                  return
                }
                const latestGit = useGitStore.getState()
                const loadError = latestGit.repositoriesError[project.path]
                if (loadError) {
                  box.setError(t('worktree.probeFailedWithReason', { message: loadError }))
                  return
                }
                const freshCandidates = collectWorktreeRepoCandidates({
                  project,
                  workingPath,
                  summaries: freshSummaries,
                  statusMap: latestGit.status,
                })
                if (freshCandidates.length > 0) {
                  if (!applyMultiRepoCandidates(freshCandidates)) return
                } else {
                  const afterKind = readMultiRepoKind(freshSummaries, latestGit.status)
                  if (afterKind === 'probe-failed') {
                    box.setError(t('worktree.probeFailed'))
                    return
                  }
                  sendWhere = 'local'
                  fallbackReason = afterKind
                }
              } else {
                sendWhere = 'local'
                fallbackReason = initialKind
              }
            }
          }
        } else {
          // Probe live git.status when unread or previously failed; never convert a failed probe
          // into a silent local fallback.
          const outcome = await resolveNewSessionWorkspaceForSend<GitStatus>({
            structurallyIneligible: false,
            desiredWhere,
            alreadyEligible: worktreeEligible,
            knownNonGit,
            cachedStatus: findRawGitStatus(useGitStore.getState().status, workingPath),
            probeStatus: () => host('git.status', { projectPath: workingPath }),
            onLiveStatus: receiveGitStatus,
            formatError: errorMessage,
          })
          if (outcome.kind === 'probe-failed') {
            box.setError(
              outcome.error
                ? t('worktree.probeFailedWithReason', { message: outcome.error })
                : t('worktree.probeFailed'),
            )
            return
          }
          sendWhere = outcome.where
          fallbackReason = outcome.fallbackReason
          if (outcome.status) {
            resolvedGitStatus = outcome.status
          }
        }
      } else {
        sendWhere = 'local'
      }

      if (fallbackReason !== null) {
        toast(
          t(fallbackReason === 'unborn' ? 'worktree.fallbackUnborn' : 'worktree.fallbackNotRepo'),
          undefined,
          { tone: 'info' },
        )
      }

      const latestStatuses = useGitStore.getState().status
      const resolvedBaseStatus =
        resolvedBaseRepo && sameRepoPath(resolvedBaseRepo, workingPath)
          ? (resolvedGitStatus ??
            worktreeBaseStatus ??
            findWorktreeStatus(latestStatuses, resolvedBaseRepo))
          : (worktreeBaseStatus ?? findWorktreeStatus(latestStatuses, resolvedBaseRepo))
      const defaultWorktreeBase = multiRepoWorktree
        ? resolveWorktreeBaseInfo({
            repoPath: resolvedBaseRepo,
            status: resolvedBaseStatus,
            candidates: resolvedCandidates,
          }).current
        : resolvedGitStatus
          ? currentBase(resolvedGitStatus)
          : null
      const worktree =
        workingPath && !inScratch && sendWhere === 'worktree'
          ? worktreeRequest(
              workingPath,
              sendWhere,
              defaultWorktreeBase,
              multiRepoWorktree ? resolvedSelectedRepos : undefined,
              resolvedBaseRepo,
            )
          : null
      displacedRef.current = null
      void startNewSession(
        activeAgentId,
        projectPath,
        content,
        options,
        preparedId,
        worktree,
        role?.ref ?? null,
        hostId,
        paneId,
        { ...submitted, ...(scratchFolder ? { scratchFolder } : {}) },
        providerArg,
      )
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  const sharedAccount = useSharedAccount({
    hostId,
    scope: draftKey,
    agentId: inBotMode || providerArg ? null : agentId,
    onContinue: () => void send({ accountChecked: true }),
  })

  const blocked = inBotMode
    ? selectedBotAway
      ? tb('state.offlineComposer', { host: botHostName })
      : selectedBot.paused
        ? tb('state.pausedComposer', { name: selectedBot.name })
        : (held?.message ?? null)
    : !agentId
      ? t('newSession.chooseAgentFirst')
      : !inScratch && !project
        ? t('newSession.chooseProjectFirst')
        : folderMissing
          ? t('newSession.missingLine')
          : workflowUnreadable
            ? (selectedLibraryEntry?.problems[0]?.message ??
              t('newSession.workflow.unreadableHint'))
            : firstOff
              ? t('newSession.workflow.stepAgents')
              : workflowMode && attachments.length > 0
                ? t('newSession.workflow.textOnly')
                : (!workflowMode && noWorktreeRepos) || taskNoWorktreeRepos
                  ? t('worktree.selectAtLeastOneRepo')
                  : (!workflowMode && branchHeld === 'invalid') || taskBranchHeld === 'invalid'
                    ? t('worktree.branchInvalid')
                    : (!workflowMode && branchHeld === 'failed') || taskBranchHeld === 'failed'
                      ? t('worktree.templateFailed', { message: templateError })
                      : (!workflowMode && branchHeld === 'reading') || taskBranchHeld === 'reading'
                        ? t('worktree.templateReading')
                        : (held?.message ?? null)
  const blockedEnter = useBlockedEnter({
    // A missing folder is said under the box already.
    reason: folderMissing ? null : blocked,
    waiting: blocked !== null && blocked === held?.message && held.adding,
    source: box.source,
    attachments,
    send: () => void send(),
  })
  const shownError =
    box.error ??
    (workflowMode && attachments.length > 0 ? t('newSession.workflow.textOnly') : null) ??
    (held && !held.adding ? held.message : null) ??
    blockedEnter.refused

  const choose = (id: AgentId) => {
    if (paneId) choosePaneAgent(paneId, id)
    requestAnimationFrame(() => editor.current?.focus())
  }

  // The role's suggested agent, when this computer has it, is the tray's agent; the user may change it.
  const chooseRole = (picked: KettuRole, suggested: AgentId | null) => {
    toggleRole(picked.ref)
    if (useRoleChoice.getState().ref !== null && suggested && paneId) {
      choosePaneAgent(paneId, suggested)
    }
    requestAnimationFrame(() => editor.current?.focus())
  }

  // The host's most recent project comes with it, as the first project does when none is chosen.
  const projects = useProjectsStore((s) => s.projects)
  const switchTarget = (change: NewSessionTargetChange, applyTarget: () => void) => {
    const nextTarget = predictNextNewSessionTarget(change)
    // The menu may have opened a project since this was drawn, and the box then shows its draft.
    const shown = currentActiveNewSessionTarget()?.draftKey === draftKey
    let result: TransferNewSessionDraftResult | null = null
    if (nextTarget && nextTarget.draftKey !== draftKey) {
      result = transferNewSessionDraft({
        fromDraftKey: draftKey,
        fromHostId: hostId,
        toDraftKey: nextTarget.draftKey,
        toHostId: nextTarget.hostId,
        toBotId: change.botId ?? null,
        liveText: shown ? (editor.current?.text() ?? box.source.text) : undefined,
        displaced: displacedRef.current,
      })
      displacedRef.current = result.displaced
      if (!shown && result.transferred)
        emitAppEvent({ kind: 'draft-written', draft: nextTarget.draftKey })
    }
    applyTarget()
    if (result) {
      const {
        stashedTargetEntryId,
        stashedTargetPersisted,
        skippedOtherHostCount,
        keptInOriginForOtherHost,
      } = result
      const skippedLine =
        skippedOtherHostCount > 0
          ? tc(
              keptInOriginForOtherHost ? 'stash.crossHostKeptInOrigin' : 'stash.crossHostSkipped',
              { count: skippedOtherHostCount },
            )
          : undefined
      if (stashedTargetEntryId) {
        const entryId = stashedTargetEntryId
        const toastId = showToast(
          tc(
            stashedTargetPersisted
              ? 'stash.targetDraftStashed'
              : 'stash.targetDraftStashedMemoryOnly',
          ),
          {
            label: tc('stash.switchToTargetDraft'),
            icon: ArrowTurnBackwardIcon,
            onClick: () => {
              if (displacedRef.current?.stashEntryId === entryId) {
                displacedRef.current = null
              }
              restoreStashedRef.current(entryId)
            },
          },
          skippedLine ? { description: skippedLine, tone: 'warning' } : { icon: Archive02Icon },
        )
        if (displacedRef.current?.stashEntryId === entryId) {
          displacedRef.current = { ...displacedRef.current, toastId }
        }
      } else if (skippedLine) {
        toast(skippedLine, undefined, { tone: 'warning' })
      }
      if (result.withheldMentions && change.botId) {
        toastRemovedMentions(result.withheldMentions, change.botId)
      }
    }
    requestAnimationFrame(() => editor.current?.focus())
  }

  const chooseHost = (next: string | null) => {
    if (sending.current) return
    if (workingPath) clearExistingWorktree(workingPath)
    const first = activeProjects(projects).find((p) => hostOfPath(p.path) === next && !p.missing)
    const nextPath = first?.path ?? null
    switchTarget(buildHostTargetChange(next, nextPath), () => chooseNewSessionHost(next, nextPath))
  }

  const chooseProject = (nextPath: string | null, nextHost?: string | null, chosenIn?: string) => {
    if (sending.current) return
    if (workingPath && nextPath !== workingPath) clearExistingWorktree(workingPath)
    switchTarget(buildProjectTargetChange(nextPath, nextHost), () =>
      chooseNewSessionProject(nextPath, nextHost, chosenIn),
    )
  }

  const chooseBot = (nextBotId: string) => {
    if (sending.current) return
    if (workingPath) clearExistingWorktree(workingPath)
    switchTarget(buildBotTargetChange(nextBotId), () => chooseNewSessionBot(nextBotId))
  }

  const isProviderEffortOption = (targetAgentId: AgentId, optionId: string): boolean => {
    const effortId = providerEffortOptionId(harnessOf(targetAgentId))
    if (effortId !== null && optionId === effortId) return true
    const targetConfig =
      targetAgentId === agentId
        ? config
        : optionsOn(useAgentOptionsStore.getState(), hostId)[targetAgentId]?.config
    return targetConfig?.some((o) => o.id === optionId && o.category === 'thought_level') ?? false
  }

  // New session's picks only change what the session starts with, which the send reads.
  const pick = (optionId: string, value: string | boolean) => {
    if (agentId) {
      const sendToPrepared = !(
        displayProvider !== null && isProviderEffortOption(agentId, optionId)
      )
      setOption(hostId, agentId, optionId, value, { sendToPrepared })
    }
    return Promise.resolve(true)
  }
  const mode: SelectOption | undefined = useMemo(() => {
    if (!agentId || inBotMode) return undefined
    if (!startingTask) return rawMode
    return {
      id: 'workflow_permission',
      name: t('workflow.permission.label'),
      category: 'mode',
      type: 'select',
      value: workflowPermissionMode ?? inheritedWorkflowLevel ?? 'ask',
      choices: WORKFLOW_PERMISSION_MODES.map((level) => ({
        value: level,
        name: t(`workflow.permission.modes.${level}.name`),
        description: t(`workflow.permission.modes.${level}.description`),
      })),
    }
  }, [agentId, inBotMode, startingTask, rawMode, workflowPermissionMode, inheritedWorkflowLevel, t])
  const pickMode = (optionId: string, value: string | boolean) => {
    if (startingTask && agentId && typeof value === 'string' && isWorkflowPermissionMode(value)) {
      chooseWorkflowPermissionMode(draftScopeKey, value)
      return Promise.resolve(true)
    }
    return pick(optionId, value)
  }
  const modeScopeKey = pickScopeKey([
    hostId,
    agentId,
    startingTask ? `workflow:${draftScopeKey ?? ''}` : 'session',
  ])
  const optionScopeKey = pickScopeKey([
    hostId,
    agentId,
    parentId ?? 'root',
    startingTask ? `workflow:${draftScopeKey ?? ''}` : 'session',
  ])
  const {
    left: leftOthers,
    right: rightOthers,
    all: others,
  } = useMemo(
    () =>
      !agentId || inBotMode || (workflowMode && (aiGenerateMode || workflowUsesAutoMode))
        ? { left: [], right: [], all: [] }
        : composerExtraSelectOptions(
            config,
            { modeId: rawMode?.id, modelId: model?.id, effortId: rawEffort?.id },
            { workflowMode },
          ),
    [
      agentId,
      inBotMode,
      workflowMode,
      aiGenerateMode,
      workflowUsesAutoMode,
      config,
      rawMode?.id,
      model?.id,
      rawEffort?.id,
    ],
  )
  const modeControl = useModeControl(mode, pickMode, {
    scopeKey: modeScopeKey,
    agentId: agentId ?? undefined,
  })
  // Tracks rapid Alt+E presses before React commits the updated effort option.
  const steppedEffort = useRef<{
    optionId: string
    from: string | undefined
    to: string
  } | null>(null)
  const effortReported =
    effort?.pending?.value ?? (effort?.value === undefined ? undefined : String(effort.value))
  useEffect(() => {
    if (
      steppedEffort.current &&
      (steppedEffort.current.optionId !== effort?.id ||
        steppedEffort.current.from !== effortReported)
    ) {
      steppedEffort.current = null
    }
  }, [effort?.id, effortReported])
  // Shift+Tab steps through permission modes and Alt+E steps through effort levels.
  const cycle = (category: 'mode' | 'thought_level') => {
    if (inBotMode) return false
    if (category === 'mode') {
      if (!mode) return false
      return modeControl.onApprovalCycle ? modeControl.onApprovalCycle() : true
    }
    if (!effort) return false
    const asked = steppedEffort.current
    const current =
      asked && asked.optionId === effort.id && asked.from === effortReported
        ? asked.to
        : effortReported
    const levels = dialStops(effort, current)
    const next = nextChoice(levels.stops, levels.shown)
    if (next === undefined || next === current) return true
    steppedEffort.current = { optionId: effort.id, from: effortReported, to: next }
    void pick(effort.id, next)
    return true
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (onCycleKeys(event, cycle)) {
      event.preventDefault()
      return
    }
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    const sends = sendKey === 'enter' ? !event.shiftKey : isMod(event)
    if (!sends) return
    event.preventDefault()
    if (canSend(box.source.text)) void send()
    else if (holdsMessage(box.source.text)) blockedEnter.enter()
  }

  const handlePickModel = ({
    agentId: nextAgentId,
    modelValue,
    modelOptionId,
    pendingOptions,
  }: UnifiedModelPick): void => {
    if (modelOptionId && modelValue !== null) {
      setOption(hostId, nextAgentId, modelOptionId, modelValue)
    }
    for (const [optId, optVal] of Object.entries(pendingOptions)) {
      setOption(hostId, nextAgentId, optId, optVal)
    }
    if (nextAgentId !== agentId) {
      choose(nextAgentId)
    }
  }

  const handleSelectProvider = (
    targetAgentId: AgentId,
    selection: ProviderModelSelection,
    pendingOptions: Record<string, string | boolean>,
  ): void => {
    const selectingProvider = Boolean(selection.provider && selection.protocol)
    const targetKey = `${hostId ?? ''}:${targetAgentId}`
    const currentProvider =
      targetAgentId === agentId
        ? displayProvider
        : draftProviderState?.key === targetKey
          ? draftProviderState.value
          : undefined
    const sameProviderModel =
      selectingProvider &&
      currentProvider !== undefined &&
      currentProvider !== null &&
      currentProvider.providerId === selection.provider!.id &&
      currentProvider.model === selection.modelId
    dropEffortPicksForSelection({
      hostId,
      agentId: targetAgentId,
      selectingProvider,
      sameProviderModel,
      modelId: currentProvider === null ? selection.modelId : undefined,
      keepIds: new Set(Object.keys(pendingOptions)),
    })
    if (selectingProvider) {
      const effortId = providerEffortOptionId(harnessOf(targetAgentId))
      if (effortId) clearOptionRefused(hostId, targetAgentId, effortId)
    }
    for (const [optId, optVal] of Object.entries(pendingOptions)) {
      const sendToPrepared = !(selectingProvider && isProviderEffortOption(targetAgentId, optId))
      setOption(hostId, targetAgentId, optId, optVal, { sendToPrepared })
    }
    const targetModelOptId =
      targetAgentId === agentId
        ? model?.id
        : optionsOn(useAgentOptionsStore.getState(), hostId)[targetAgentId]?.config.find(
            (o) => o.category === 'model',
          )?.id
    if (selection.provider && selection.protocol) {
      if (targetModelOptId) dropPick(hostId, targetAgentId, targetModelOptId)
      setDraftProviderState({
        key: targetKey,
        value: {
          providerId: selection.provider.id,
          protocol: selection.protocol,
          model: selection.modelId,
        },
      })
      if (targetAgentId !== agentId) choose(targetAgentId)
      return
    }
    setDraftProviderState({ key: targetKey, value: null })
    if (targetModelOptId) setOption(hostId, targetAgentId, targetModelOptId, selection.modelId)
    if (targetAgentId !== agentId) choose(targetAgentId)
  }

  const stableKeyDown = useStableCallback(onKeyDown)
  const stableChooseRole = useStableCallback(chooseRole)
  const stableClearRole = useCallback(() => {
    roleStarted()
    requestAnimationFrame(() => editor.current?.focus())
  }, [editor])
  const stablePick = useStableCallback(pick)
  const stablePickModel = useStableCallback(handlePickModel)
  const stableSelectProvider = useStableCallback(handleSelectProvider)
  const stableModelMenuOpenChange = useStableCallback((open: boolean) => {
    if (!open) return
    void loadKettuRoles(hostId)
    refreshOnMenu(
      hostId,
      railAgents
        .filter((s) => s.state === 'ready' || (s.harnessId === 'codex' && s.state === 'available'))
        .map((s) => s.id),
    )
  })

  return (
    <>
      <div className="kettu-mid__lead">
        <div ref={measureLead} className="kettu-mid__heading">
          {heading}
        </div>
        {!inBotMode && noAgent && guide && <AgentGuide statuses={guide} />}
      </div>
      <div
        className="ui-as-start__composer kettu-composer"
        data-kettu-region="composer"
        data-composer=""
        data-composer-session={draftKey}
        data-attachments-disabled={workflowMode ? '' : undefined}
        data-variant="new"
      >
        <ThemeRegionBackground region="composer" />
        <AnimatePresence initial={false}>
          {sharedAccount.notice && (
            <SharedAccountNotice key="shared-account" {...sharedAccount.notice} />
          )}
        </AnimatePresence>
        <ChatComposer
          top={
            <>
              {existingRunningCount > 0 && (
                <Notice
                  kind="folder-in-use"
                  place="tray"
                  tone="warning"
                  icon={Alert02Icon}
                  title={t('worktree.folderRunningWarning', { count: existingRunningCount })}
                >
                  <div
                    role="status"
                    data-slot="worktree-running-warning"
                    className="flex items-start gap-1.75 px-3 py-2 text-meta text-warning"
                  >
                    <Glyph icon={Alert02Icon} size={13} className="mt-0.5 shrink-0" />
                    <span className="min-w-0">
                      {t('worktree.folderRunningWarning', { count: existingRunningCount })}
                    </span>
                  </div>
                </Notice>
              )}
              {workflowMode && taskPath && selection && (
                <WorkflowComposerCap
                  hostId={hostId}
                  projectPath={taskPath}
                  selection={selection}
                  onSelectChange={() => requestAnimationFrame(() => editor.current?.focus())}
                />
              )}
            </>
          }
          field={
            <PromptBox
              box={box}
              agentId={inBotMode ? selectedBot.agentId : agentId}
              botId={selectedBot?.id ?? null}
              hostId={hostId}
              agentName={inBotMode ? selectedBot.name : (name ?? tc('attachments.theAgent'))}
              commands={inBotMode ? NO_COMMANDS : commands}
              commandsNote={inBotMode ? null : commandsNote}
              placeholder={
                inBotMode
                  ? selectedBotAway
                    ? tb('state.offlineComposer', { host: botHostName })
                    : selectedBot.paused
                      ? tb('state.pausedComposer', { name: selectedBot.name })
                      : tb('chats.placeholderNew')
                  : reached && (reached.resetsAt || reached.extraUsage)
                    ? tc(
                        reached.extraUsage
                          ? 'prompt.placeholder.limitExtraUsage'
                          : 'prompt.placeholder.limitReached',
                        { limit: limitPhrase(reached), time: reachedResetTime },
                      )
                    : workflowMode
                      ? selection === null
                        ? t('newSession.workflow.galleryPromptPlaceholder')
                        : aiGenerateMode
                          ? t('newSession.workflow.aiPromptPlaceholder')
                          : t('newSession.workflow.promptPlaceholder', {
                              name:
                                aiDraft?.workflow.name ?? (workflow ? workflowName(workflow) : ''),
                            })
                      : t('newSession.describeTask')
              }
              label={
                inBotMode
                  ? tb('chats.placeholderNew')
                  : name
                    ? t('newSession.messageAgent', { agent: name })
                    : t('newSession.message')
              }
              size={COMPOSER_EDITOR_SIZE}
              canAssignModel={!parent && !workflowMode}
              onKeyDown={stableKeyDown}
            />
          }
          onFieldFocus={box.focus}
          addSections={add.sections}
          onAttach={add.onAttach}
          addDisabled={add.disabled}
          addRequest={box.addRequest}
          {...modeControl}
          start={
            others.length > 0 ? (
              <>
                <OptionMenus options={leftOthers} onSelect={stablePick} scopeKey={optionScopeKey} />
                <FoldedOptions options={others} onSelect={stablePick} scopeKey={optionScopeKey} />
              </>
            ) : undefined
          }
          models={[]}
          extra={
            <>
              <ComposerSlot box={box} />
              <PromptStashControl
                scopeKey={stash.scopeKey}
                items={stash.items}
                draft={stash.draft}
                disabled={stash.disabled}
                onStash={stash.stashCurrent}
                onRestore={stash.restoreEntry}
                onRemove={stash.removeEntry}
                onClearAll={stash.clearAll}
              />
              <OptionMenus
                options={rightOthers}
                onSelect={stablePick}
                scopeKey={optionScopeKey}
                align="end"
              />
            </>
          }
          modelSlot={
            inBotMode ? undefined : workflowMode && workflowUsesAutoMode ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => setDraftStepModelMode(draftScopeKey, 'follow')}
                      className="inline-flex h-7 items-center gap-1.5 rounded-full bg-(--control-on-tint) px-2.5 text-small font-medium text-(--control-on) transition-colors hover:opacity-90"
                    />
                  }
                >
                  <Glyph icon={SparklesIcon} size={12} />
                  <span>{t('newSession.workflow.autoTrayLabel')}</span>
                </TooltipTrigger>
                <TooltipContent>{t('newSession.workflow.autoTrayHint')}</TooltipContent>
              </Tooltip>
            ) : railAgents.length === 0 ? (
              (!agentsRead || (config === null && readingOptions)) && <ModelMenuLoading />
            ) : (
              <AgentModelPicker
                surface="newSession"
                hostId={hostId}
                agentId={agentId}
                agents={railAgents}
                config={config}
                readingCurrent={config === null && readingOptions}
                roles={workflowMode ? undefined : roles}
                activeRoleRef={role?.ref ?? null}
                onChooseRole={workflowMode ? undefined : stableChooseRole}
                onClearRole={workflowMode ? undefined : stableClearRole}
                activeProvider={displayProvider}
                hasTurns={false}
                onChangeOption={stablePick}
                onPickModel={stablePickModel}
                onPickProvider={stableSelectProvider}
                onOpenChange={stableModelMenuOpenChange}
              />
            )
          }
          voice={false}
          tools={toolsTheme && ((controls) => <ThemedTools of={toolsTheme} controls={controls} />)}
          send={
            workflowMode ? (
              <div className="inline-flex items-center gap-2">
                <Tooltip>
                  <TooltipTrigger render={<span className="kettu-send-wrap" />}>
                    <BoxReads box={box} read={canSend}>
                      {(sends) => (
                        <button
                          type="button"
                          disabled={!sends}
                          aria-busy={submitting || (aiGenerateMode && aiPlanning) || undefined}
                          onClick={() => void send()}
                          className="kettu-workflow-send inline-flex h-7 items-center gap-1.5 rounded-full"
                        >
                          {submitting || (aiGenerateMode && aiPlanning) ? (
                            <TurnDots phase="working" />
                          ) : (
                            <Glyph icon={aiGenerateMode ? SparklesIcon : PlayIcon} size={12} />
                          )}
                          <span>
                            {submitting || (aiGenerateMode && aiPlanning)
                              ? aiGenerateMode
                                ? t('newSession.workflow.aiPlanning')
                                : t('agentStart.sending')
                              : aiGenerateMode
                                ? t('newSession.workflow.aiPlanButton')
                                : t('newSession.workflow.startRun')}
                          </span>
                        </button>
                      )}
                    </BoxReads>
                  </TooltipTrigger>
                  <TooltipContent>{blocked ?? t('newSession.send')}</TooltipContent>
                </Tooltip>
              </div>
            ) : (
              <Tooltip>
                <TooltipTrigger render={<span className="kettu-send-wrap" />}>
                  <BoxReads box={box} read={canSend}>
                    {(sends) => (
                      <SendButton
                        disabled={!sends}
                        busy={submitting}
                        label={t('newSession.send')}
                        onClick={() => void send()}
                      />
                    )}
                  </BoxReads>
                </TooltipTrigger>
                <TooltipContent>{blocked ?? t('newSession.send')}</TooltipContent>
              </Tooltip>
            )
          }
          labels={{
            composer: inBotMode
              ? tb('chats.placeholderNew')
              : name
                ? t('newSession.messageAgent', { agent: name })
                : t('newSession.message'),
            add: workflowMode ? tc('attachments.addTextOnly') : tc('attachments.add'),
            addMenu: workflowMode ? tc('attachments.addTextOnly') : tc('attachments.add'),
            approvalMenu: tc('controls.permissionMode'),
            selected: (label) => tc('controls.selected', { label }),
            voiceInput: tc('controls.voiceInput'),
            discardRecording: tc('controls.discardRecording'),
            useRecording: tc('controls.useRecording'),
          }}
          foot={
            <StartFoot
              hostId={hostId}
              agentId={agentId}
              project={inBotMode ? undefined : project?.name}
              git={inBotMode || inScratch ? undefined : gitStatus}
              place={
                parent ? (
                  <>
                    <HostChip hostId={hostId} />
                    <ParentProject
                      project={project ?? findProjectForSession(projects, parent) ?? null}
                      scratch={parent.scratch}
                    />
                  </>
                ) : (
                  <>
                    <HostMenu hostId={hostId} onChoose={chooseHost} disabled={submitting} />
                    <ProjectMenu
                      project={project}
                      noProject={noProject}
                      botId={selectedBot?.id ?? null}
                      onError={setProjectError}
                      onChoose={chooseProject}
                      onChooseBot={chooseBot}
                      chip
                      host={hostId}
                      disabled={submitting}
                    />
                    {!noProject && !inBotMode && (
                      <SourceFolderMenu
                        project={project}
                        folder={projectPath}
                        onChoose={(nextFolder) =>
                          chooseProject(nextFolder, undefined, project?.path)
                        }
                        disabled={submitting}
                      />
                    )}
                  </>
                )
              }
              branch={
                !inBotMode &&
                (startingTask && taskWorktreeEligible && workingPath ? (
                  <PartBoundary>
                    <WorktreeMenu
                      projectPath={workingPath}
                      status={gitStatus}
                      where={taskWhere}
                      onChangeWhere={handleChangeTaskWhere}
                      ownerProjectPath={project?.path}
                      multiRepo={multiRepoWorktree}
                      plainRoot={plainProjectRoot}
                      repoCandidates={repoCandidates}
                    />
                  </PartBoundary>
                ) : showWorktreeMenu && workingPath ? (
                  <PartBoundary>
                    <WorktreeMenu
                      projectPath={workingPath}
                      status={gitStatus}
                      where={effectiveWhere}
                      onChangeWhere={handleChangeWhere}
                      existingWorktree={listedExistingWorktree}
                      onSelectExistingWorktree={handleSelectExistingWorktree}
                      onPickExistingWorktree={handlePickExistingWorktree}
                      ownerProjectPath={project?.path}
                      multiRepo={multiRepoWorktree}
                      plainRoot={plainProjectRoot}
                      repoCandidates={repoCandidates}
                    />
                  </PartBoundary>
                ) : parent?.worktree ? (
                  <WorktreeTrayTag worktree={parent.worktree} />
                ) : (
                  !inScratch && workingPath && <BranchLabel projectPath={workingPath} />
                ))
              }
              mode={
                !parent &&
                !inBotMode &&
                workflowEnabled && (
                  <ModeSwitch
                    taskPath={taskPath}
                    mode={sessionMode}
                    blocked={
                      folderMissing
                        ? t('newSession.missingLine')
                        : t('newSession.workflow.needsProject')
                    }
                  />
                )
              }
            />
          }
        />
      </div>
      <div className="kettu-mid__below">
        {workflowMode && taskPath && (
          <div className="relative z-0 isolate w-full">
            <PartBoundary>
              <WorkflowLaunchCard
                hostId={hostId}
                projectPath={taskPath}
                agentId={agentId}
                sessionPick={sessionPick}
                onSelectChange={() => requestAnimationFrame(() => editor.current?.focus())}
              />
            </PartBoundary>
          </div>
        )}
        <div className="kettu-start__notes">
          {submitting && (
            <div role="status" className="ks-status mt-0 px-[11px]">
              <TurnDots phase="working" />
              <span className="ks-status__label ks-status__label--shimmer min-w-0 truncate">
                {t('agentStart.sending')}
                <StatusGlint text={t('agentStart.sending')} />
              </span>
            </div>
          )}
          {(projectError || folderMissing) && (
            <MissingProjectNote projectError={projectError} projectPath={project?.path ?? null} />
          )}
          {shownError && (
            <p className="kettu-start__error" role="alert">
              {shownError}
            </p>
          )}
          {!inBotMode &&
            (startingTask && taskWorktreeEligible && workingPath ? (
              <PartBoundary>
                <WorktreeNote
                  projectPath={workingPath}
                  status={gitStatus}
                  where={taskWhere}
                  multiRepo={multiRepoWorktree}
                  selectedRepoCount={selectedWorktreeRepos.length}
                />
              </PartBoundary>
            ) : (
              showWorktreeMenu &&
              workingPath && (
                <PartBoundary>
                  <WorktreeNote
                    projectPath={workingPath}
                    status={gitStatus}
                    where={effectiveWhere}
                    existingWorktree={activeExistingWorktree}
                    multiRepo={multiRepoWorktree}
                    selectedRepoCount={selectedWorktreeRepos.length}
                  />
                </PartBoundary>
              )
            ))}
          {!inBotMode && agentId && role && (
            <RoleNotices role={role} agentId={agentId} agents={roleAgents} hostId={hostId} />
          )}
          {!inBotMode && agentId && <StartNotices agentId={agentId} hostId={hostId} />}
          {!inBotMode && stopped && !(noAgent && guide) && (
            <NoAgentLine stopped={stopped} hostId={hostId} />
          )}
          {!inBotMode && onAgents && (
            <FailedAgentsLine picked={status} agents={onAgents} hostId={hostId} />
          )}
        </div>
        {children}
      </div>
    </>
  )
}

const NO_NOTICES: StartNotice[] = []

/** What the chosen role suggests that the tray could not take, and what the session starts with. */
function RoleNotices({
  role,
  agentId,
  agents,
  hostId,
}: {
  role: KettuRole
  agentId: AgentId
  agents: readonly { id: AgentId }[]
  hostId: string | null
}) {
  const { t } = useTranslation('session')
  const notices = useRoleChoice((s) => s.notices)
  const { agent } = role.suggests
  const lines = [
    ...(agent && !suggestedAgent(agents, agent)
      ? [
          t('newSession.role.notice.agent', {
            role: role.title,
            wanted: agent,
            actual: agentName(agentId, hostId),
          }),
        ]
      : []),
    ...notices.map((notice) =>
      t(`newSession.role.notice.${notice.kind}`, {
        role: role.title,
        wanted: notice.wanted,
        actual: notice.actual,
        agent: agentName(agentId, hostId),
      }),
    ),
  ]
  if (lines.length === 0) return null
  return (
    <ul className="flex flex-col gap-0.5 px-2.75">
      {lines.map((line) => (
        <li key={line} className="flex min-w-0 items-start gap-1.5 text-xs text-secondary">
          <Glyph icon={Alert02Icon} size={12} className="mt-0.5 shrink-0 text-warning" />
          <span className="min-w-0">{line}</span>
        </li>
      ))}
    </ul>
  )
}

/** Each value the session will not start with as chosen, and why, before the first message. */
function StartNotices({ agentId, hostId }: { agentId: AgentId; hostId: string | null }) {
  const { t } = useTranslation('session')
  const all = useAgentOptionsStore(
    (s) => preparedFor(s, hostId, agentId)?.summary?.prepared?.notices ?? NO_NOTICES,
  )
  // A switch meant to be off that the session lacks loses nothing.
  const notices = all.filter((n) => !(n.type === 'boolean' && n.actual === null && !n.wanted))
  if (notices.length === 0) return null
  const agent = agentName(agentId, hostId)
  return (
    <ul className="flex flex-col gap-0.5 px-2.75">
      {notices.map((notice) => {
        const text = noticeText(t, agent, notice)
        return (
          <li
            key={notice.optionId}
            className="flex min-w-0 items-start gap-1.5 text-xs text-secondary"
          >
            <Glyph icon={Alert02Icon} size={12} className="mt-0.5 shrink-0 text-warning" />
            <span className="min-w-0">{text}</span>
          </li>
        )
      })}
    </ul>
  )
}

function noticeText(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  agent: string,
  notice: StartNotice,
): string {
  const { option, wanted, actual, reason } = notice
  if (notice.type === 'boolean') {
    if (actual === null) return t('newSession.startNotice.noSwitch', { agent, option })
    return t(wanted ? 'newSession.startNotice.switchOff' : 'newSession.startNotice.switchOn', {
      agent,
      option,
    })
  }
  if (actual === null) {
    return t('newSession.startNotice.noOption', { agent, option, wanted: String(wanted) })
  }
  const values = { agent, option, wanted: String(wanted), actual: String(actual) }
  return notice.category === 'model'
    ? t(`newSession.startNotice.model.${reason}`, values)
    : t(`newSession.startNotice.option.${reason}`, values)
}

/**
 * While no agent can start: why, in one line, as its harness's state says it, and the button for
 * the cause: a tool's guide, the install window for one harness to install, Settings › Harnesses
 * for a harness to update or fix, or Settings › Agents when none is on. Another host only says why,
 * since this computer's Settings do not set up its agents.
 */
function NoAgentLine({ stopped, hostId }: { stopped: NoAgentReason; hostId: string | null }) {
  const { t } = useTranslation(['session', 'agents'])
  const hostLabel = useHostLabel(hostId)
  const { reason, agents, harnesses } = stopped
  const text =
    hostId !== null
      ? t('newSession.noAgentOnHost', { host: hostLabel })
      : reason
        ? t('newSession.noAgentBecause', { agents, reason: reasonLabel(reason) })
        : t('newSession.noAgent')
  const kind = reason?.kind
  const tool =
    kind === 'needs-node'
      ? 'node'
      : kind === 'needs-npm'
        ? 'npm'
        : kind === 'needs-uv'
          ? 'uv'
          : null
  // One harness opens its own page; several, the list.
  const harness = harnesses.length === 1 ? harnesses[0]! : null
  return (
    <div className="flex min-w-0 items-center gap-2 px-2.75">
      <p
        className={cn(
          'truncate text-xs',
          !reason ? 'text-secondary' : kind === 'too-old' ? 'text-warning' : 'text-destructive',
        )}
        title={text}
      >
        {text}
      </p>
      {hostId === null &&
        (tool ? (
          <FixButton
            action={{ label: t(`agents:problem.fix.${tool}`), href: FIX_URLS[tool], run: null }}
          />
        ) : (
          <Button
            variant="outline"
            size="xs"
            className="shrink-0"
            onClick={() =>
              !reason
                ? openAgentSettings(null)
                : kind === 'not-installed' && harness
                  ? void openInstall(harness)
                  : openHarnessSettings(harness)
            }
          >
            {t(
              !reason
                ? 'newSession.addAgent'
                : kind === 'too-old'
                  ? 'newSession.updateHarness'
                  : kind === 'cannot-run'
                    ? 'newSession.openHarness'
                    : 'newSession.installHarness',
            )}
          </Button>
        ))}
    </div>
  )
}

/** A sub-session's project, shown and not chosen: it works in its parent's. */
function ParentProject({ project, scratch }: { project: Project | null; scratch: boolean }) {
  const { t } = useTranslation('session')
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="ui-as-tray-link" data-static="" />}>
        {scratch ? (
          <Glyph icon={NO_PROJECT_ICON} size={14} />
        ) : (
          <ProjectMark
            icon={project?.icon}
            open
            repo={isProjectRepository(project)}
            folderSize={17}
          />
        )}
        <span className="kettu-tray-link__text">
          {scratch ? t('newSession.noProject') : project?.name}
        </span>
        {project?.missing && !scratch && (
          <span className="kettu-tray-link__danger">{t('newSession.missing')}</span>
        )}
      </TooltipTrigger>
      <TooltipContent>{t('newSession.subSessionProject')}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The branch the session starts on, shown and not chosen: the session's tray owns it once the
 * session runs. It gives way first when the tray runs short.
 */
function BranchLabel({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation('session')
  const head = useGitStore((s) => {
    const status = s.status[projectPath]
    return status?.repo ? status.head : null
  })
  if (!head) return null
  const name = head.branch ?? head.oid?.slice(0, 7)
  if (!name) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="ui-as-tray-link kettu-tray-link--branch" data-static="" />}
      >
        <Glyph icon={head.branch ? GitBranchIcon : GitCommitIcon} size={13} />
        <span className={cn('kettu-tray-link__text', !head.branch && 'font-mono')}>{name}</span>
      </TooltipTrigger>
      <TooltipContent>
        {name} · {head.branch ? t('newSession.branchHint') : t('newSession.commitHint')}
      </TooltipContent>
    </Tooltip>
  )
}

/** What the user chose to list under the input, or nothing. */
function StartList({ hidden }: { hidden: boolean }) {
  const list = useSettingsStore((s) => s.settings.general.newSessionList)
  if (list === 'sessions') return <PickUp hidden={hidden} />
  if (list === 'artifacts') return <RecentArtifacts hidden={hidden} />
  return null
}

/**
 * The sessions changed last on the hosts the sidebar lists, each with what it is doing and its
 * project, to open again; with none, nothing shows. Hidden while a message is written, as the draft is the work at hand.
 */
function PickUp({ hidden }: { hidden: boolean }) {
  const { t } = useTranslation('session')
  // 用户开始输入隐藏该区块后停止订阅 s.byId，避免后台并发心跳反复触发 O(N) 过滤排序，同时保留旧节点完成淡出动画。
  const byId = useSessionsStore((s) => (hidden ? null : s.byId))
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const projects = useProjectsStore((s) => s.projects)
  const liveSessions = useMemo(
    () =>
      byId === null
        ? null
        : pickupSessions(
            byId,
            others.length > 0 ? shownHosts(others, hostFilter, undefined, hostWorkspaces) : null,
            undefined,
            projects,
          ),
    [byId, others, hostFilter, hostWorkspaces, projects],
  )
  const [cachedSessions, setCachedSessions] = useState<SessionSummary[]>([])
  if (liveSessions !== null && liveSessions !== cachedSessions) {
    setCachedSessions(liveSessions)
  }
  const sessions = liveSessions ?? cachedSessions
  const now = useNow()
  if (sessions.length === 0) return null
  return (
    <section
      aria-labelledby="new-session-pickup"
      inert={hidden}
      className="kettu-pickup"
      data-hidden={hidden || undefined}
    >
      <div ref={glidePickup} className="kettu-pickup__body">
        <h2 id="new-session-pickup" className="kettu-pickup__label">
          {t('newSession.pickup.title')}
        </h2>
        {sessions.map((session) => (
          <button
            key={session.id}
            type="button"
            onClick={() => openSession(session.id, session.projectPath)}
            className="kettu-pickup__row"
          >
            <AgentMark
              agent={session.agentId}
              size={16}
              className="shrink-0"
              hostId={hostOfSession(session)}
            />
            <span className="kettu-pickup__title">{sessionTitle(session)}</span>
            <PickupStatus session={session} now={now} />
            <span className="kettu-pickup__project">
              {session.scratch
                ? t('newSession.noProject')
                : (findProjectForSession(projects, session)?.name ?? basename(session.projectPath))}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}

function PickupStatus({ session, now }: { session: SessionSummary; now: number }) {
  const { t } = useTranslation('session')
  const state = pickupState(session)
  switch (state) {
    case 'waiting':
      return (
        <span className="kettu-pickup__status" data-status="waiting">
          <span aria-hidden className="kettu-pickup__dot" />
          {t('newSession.pickup.waiting')}
        </span>
      )
    case 'working':
      return (
        <span className="kettu-pickup__status">
          <TurnDots phase="working" className="size-2.75" />
          {t('newSession.pickup.working')}
        </span>
      )
    case 'failed':
      return (
        <span className="kettu-pickup__status" data-status="failed">
          {t('newSession.pickup.failed')}
        </span>
      )
    case 'signIn':
      return (
        <span className="kettu-pickup__status" data-status="waiting">
          {t('newSession.pickup.signIn')}
        </span>
      )
    case 'finished':
      return (
        <span className="kettu-pickup__status">
          {t('newSession.pickup.finished', { ago: longAgo(session.updatedAt, now) })}
        </span>
      )
  }
}
