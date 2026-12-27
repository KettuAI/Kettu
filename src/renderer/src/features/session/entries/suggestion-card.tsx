import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  File01Icon,
  Folder01Icon,
  PinIcon,
  PlugSocketIcon,
  Shield01Icon,
  SlidersHorizontalIcon,
  SparklesIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { AgentOptions } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  encodeProviderModelChoice,
  providerEffortOptionId,
} from '@shared/agent-providers'
import { harnessOf, isFullAccessMode } from '@shared/agents'
import { modelHasNoLevels } from '@shared/effort'
import { isSpeedOption } from '@shared/speed-option'
import {
  fallbackFastOptionId,
  stepSpeedFromConfig,
  stepSpeedFromValues,
} from '@shared/workflow-fast'
import {
  CODEX_COLLABORATION_OPTION_ID,
  effectiveModeOf,
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import {
  canRunWorkflowSteps,
  DEFAULT_WORKFLOW_STEP_AGENT,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  keptTool,
  type AutoModelCandidate,
  type StartItem,
  type StartProgress,
  type StepPick,
  type SuggestedTool,
  type TaskStepModelPolicy,
  type TaskWorktreeChoice,
  type Workflow,
  type WorkflowDefaultStepAgent,
  type WorkflowStep,
  type WorkflowSuggestion,
} from '@shared/workflow'
import type { WorkspaceWhere } from '@shared/worktree-workspace'
import type { AgentId, ConfigOption, ToolEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { namedModelLine } from '@renderer/features/agents/model-origins'
import { useModelLine } from '@renderer/features/agents/model-line'
import { Icon } from '@renderer/components/affect/app-shell'
import { ApprovalCard } from '@renderer/components/affect/approval-card'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { ConnectButton } from '@renderer/features/marketplace/connect'
import { useConnection } from '@renderer/features/marketplace/hooks'
import { InstallButton } from '@renderer/features/marketplace/install'
import { pinOf, pinValues } from '@renderer/features/marketplace/workflow-model'
import { Glyph } from '@renderer/features/shell/glyph'
import { TurnDots } from '../turn-dots'
import { usePane } from '@renderer/features/split/pane-context'
import { chartShown, chartToTask, holdChart } from '@renderer/features/tasks/chart-morph'
import { WorkflowChart } from '@renderer/features/tasks/workflow-chart'
import { count, runningFor } from '@renderer/lib/format'
import { errorMessage, hostAt, sessionHost } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { loadProjectRepositories } from '@renderer/stores/git'
import { HostScopeContext, hostScope, LOCAL_SCOPE, useHostScope } from '@renderer/stores/host-scope'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { needsRepositorySummaries, sameRepoPath } from '@renderer/stores/project-repos'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useSuggestion, useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { useHostWorkflows } from '@renderer/stores/workflows'
import {
  keepDefaultRepositories,
  keepWorktreeSettings,
  useWorktreeChoice,
} from '@renderer/stores/worktree-choice'
import { readWorktreeSettings } from '@renderer/stores/worktree-settings'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { MODE_GLYPH, modeLook } from '../composer/modes'
import { AgentMenu } from '../new-session/agent-menu'
import { StepSpeedNote } from '@renderer/features/session/new-session/step-speed-note'
import { openWorkflowMarketplace } from '../new-session/open-task'
import { readFirstOptions } from '../new-session/prepared'
import {
  applyMenuModelChoice,
  menuAgents,
  startConfig,
  startValues,
} from '../new-session/start-options'
import { AutoModelPoolPicker } from '../new-session/workflow-auto-pool-picker'
import {
  listOf,
  localStepName,
  pickNames,
  runsSteps,
  WORKFLOW_ICON,
} from '../new-session/workflow-picks'
import {
  currentBase,
  useWorktreeRepoCandidates,
  useWorktreeStatus,
} from '../new-session/worktree-base'
import { WorktreeRepoChecklist } from '../new-session/worktree-menu'
import {
  defaultSelectedWorktreeRepos,
  resolveSelectedWorktreeRepos,
  shouldUseMultiRepoWorktree,
  type WorktreeRepoCandidate,
} from '../new-session/worktree-repos'
import { WORKTREE_ICON } from '../worktree/worktree-icon'
import { useSessionView } from '../use-thread'
import { revealWaiting } from './helpers'
import { canEditSuggestion, cardIdOf, suggestionFallbackName } from './workflow-tools'

/**
 * The host's card for a suggestion or a workflow to keep, in the session's host's scope, so the
 * tools it names connect and install on that host.
 */
export function SuggestionCard({
  sessionId,
  entry,
  agent,
}: {
  sessionId: string
  entry: ToolEntry
  agent: string
}) {
  const { t } = useTranslation(['session', 'common'])
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath)
  const hostId = projectPath ? hostOfSession({ projectPath }) : sessionHost(sessionId)
  const cardId = cardIdOf(entry)
  const { card, status, error, retry } = useSuggestion(cardId, sessionId, hostId)
  if (!card) {
    const fallbackName = suggestionFallbackName(entry)
    return (
      <div
        role={status === 'error' ? 'alert' : 'status'}
        className={cn(
          'flex min-w-0 flex-col gap-1.5 rounded-card bg-card px-3.5 py-2.5 text-ui',
          status === 'error'
            ? 'shadow-[0_0_0_1px_var(--workflow-bad-edge),var(--card-ring)]'
            : 'shadow-card',
        )}
      >
        <div className="flex min-w-0 items-center gap-1.75">
          <span
            className={cn(
              'grid size-5 shrink-0 place-items-center rounded-md',
              status === 'error' ? 'bg-danger-tint text-danger' : 'text-icon',
            )}
          >
            <Glyph icon={WORKFLOW_ICON} size={13} />
          </span>
          <span className="min-w-0 truncate font-medium text-primary">
            {status === 'loading'
              ? t('workflow.card.reading')
              : status === 'error'
                ? t('workflow.card.loadFailed')
                : fallbackName
                  ? t('workflow.card.unavailableNamed', { name: fallbackName })
                  : t('workflow.card.unavailable')}
          </span>
          <span className="ml-auto flex shrink-0 items-center">
            {status === 'loading' ? (
              <TurnDots phase="working" />
            ) : (
              cardId && (
                <Button size="xs" variant="outline" onClick={retry}>
                  {t('common:actions.retry')}
                </Button>
              )
            )}
          </span>
        </div>
        {status === 'error' && error && <p className="text-meta text-secondary">{error}</p>}
      </div>
    )
  }
  return (
    <HostScopeContext.Provider value={hostId === null ? LOCAL_SCOPE : hostScope(hostId)}>
      <Card card={card} agent={agent} />
    </HostScopeContext.Provider>
  )
}

/** Renders a live WorkflowSuggestion card directly (e.g. inside the Overview Inbox). */
export function WorkflowSuggestionCard({
  card,
  hostId,
  agent,
}: {
  card: WorkflowSuggestion
  hostId: string | null
  agent: string
}) {
  return (
    <HostScopeContext.Provider value={hostId === null ? LOCAL_SCOPE : hostScope(hostId)}>
      <Card card={card} agent={agent} />
    </HostScopeContext.Provider>
  )
}

function Card({ card, agent }: { card: WorkflowSuggestion; agent: string }) {
  const answer = card.answer
  const pressed = useSuggestionsStore((s) => s.pressed[card.id] === true)
  const taskId = answer.kind === 'started' ? answer.taskId : null
  const { hostId } = useHostScope()
  // The window that pressed Start opens the task once it started.
  useEffect(() => {
    if (!taskId || !pressed) return
    useSuggestionsStore.setState((s) => {
      const rest = { ...s.pressed }
      delete rest[card.id]
      return { pressed: rest }
    })
    chartToTask(card.id, taskId)
    openTaskOn(taskId, hostId)
  }, [taskId, pressed, card.id, hostId])

  switch (answer.kind) {
    case 'started':
      return <StartedLine card={card} taskId={answer.taskId} agent={agent} />
    case 'declined':
      return <DeclinedLine card={card} />
    case 'superseded':
      return <InvalidatedCard card={card} agent={agent} kind="superseded" />
    case 'revoked':
      return (
        <InvalidatedCard
          card={card}
          agent={agent}
          kind="revoked"
          by={answer.by}
          reason={answer.reason ?? null}
        />
      )
    case 'saved':
      return <SavedLine card={card} workflowId={answer.workflowId} />
    case 'not_saved':
      return <NotSavedLine card={card} />
    default:
      return <Pending card={card} agent={agent} />
  }
}

function nameOf(workflow: Workflow, language: string): string {
  return workflow.locales[language]?.name ?? workflow.name
}

/** The ways a tool stands on this host: kept and on, connected when it signs in. */
function useToolState(tool: SuggestedTool) {
  const { useSettingsStore } = useHostScope()
  const kept = useSettingsStore((s) =>
    tool.kind === 'mcp'
      ? (keptTool(s.settings.marketplace.mcp, tool.ref) ?? null)
      : (keptTool(s.settings.marketplace.skills, tool.ref) ?? null),
  )
  const server = tool.kind === 'mcp' && kept && 'spec' in kept ? kept : null
  const connection = useConnection(server?.id ?? '')
  const on = kept?.on === true
  const ready =
    tool.setup === 'none' ||
    (tool.setup === 'keys' && on) ||
    (tool.setup === 'sign-in' && on && connection?.state === 'connected')
  return { kept, server, on, ready }
}

function modelOption(entry: AgentOptions | undefined): ConfigOption | undefined {
  return entry?.config.find((o) => o.category === 'model' && o.type === 'select')
}

function levelOption(
  entry: AgentOptions | undefined,
  model: string | null,
): ConfigOption | undefined {
  if (modelHasNoLevels(entry?.noLevels, model)) return undefined
  return (
    (model === null ? undefined : entry?.levels[model]) ??
    entry?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  )
}

/** 从静态 AgentOptions 或发起会话实时配置还原出 AgentMenu 使用的 OptionValues。 */
function valuesFromPick(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  return pinValues(entry, pick)
}

/** 从发起会话的实时 ConfigOption 提取模型、思考层级与速度选项值。 */
function valuesFromConfig(config: readonly ConfigOption[] | undefined): OptionValues {
  const values: OptionValues = {}
  if (!config) return values
  for (const opt of config) {
    if (
      (opt.category === 'model' || opt.category === 'thought_level') &&
      typeof opt.value === 'string' &&
      opt.value.trim() !== ''
    ) {
      values[opt.id] = opt.value
    } else if (
      isSpeedOption(opt) &&
      (typeof opt.value === 'boolean' || (typeof opt.value === 'string' && opt.value.trim() !== ''))
    ) {
      values[opt.id] = opt.value
    }
  }
  return values
}

function optionChoiceName(
  config: readonly ConfigOption[] | undefined,
  category: 'model' | 'thought_level',
  value: string | null,
): string | null {
  if (!config || value === null) return null
  const opt = config.find((o) => o.category === category && o.type === 'select')
  return opt?.choices?.find((c) => c.value === value)?.name ?? null
}
function resolveLockedPick(params: {
  agentId: AgentId | null
  values: OptionValues
  customModel: string
  entry: AgentOptions | undefined
  liveConfig?: readonly ConfigOption[]
}): StepPick | null {
  const { agentId, values, customModel, entry, liveConfig } = params
  if (!agentId) return null
  const modelOpt =
    modelOption(entry) ?? liveConfig?.find((o) => o.category === 'model' && o.type === 'select')
  const modelId = modelOpt?.id ?? 'model'
  const trimmedCustom = customModel.trim()
  const chosenModel = values[modelId] ?? (modelId !== 'model' ? values.model : undefined)
  const modelValue =
    trimmedCustom !== ''
      ? trimmedCustom
      : typeof chosenModel === 'string'
        ? chosenModel
        : typeof modelOpt?.value === 'string'
          ? modelOpt.value
          : null
  const isProviderModel = Boolean(modelValue && decodeProviderModelChoice(modelValue))
  const levelOpt = isProviderModel
    ? undefined
    : (levelOption(entry, modelValue) ??
      liveConfig?.find((o) => o.category === 'thought_level' && o.type === 'select') ??
      entry?.config.find((o) => o.category === 'thought_level' && o.type === 'select'))
  const effortId =
    (isProviderModel ? providerEffortOptionId(harnessOf(agentId)) : null) ??
    levelOpt?.id ??
    providerEffortOptionId(harnessOf(agentId))
  const chosenEffort = effortId ? values[effortId] : undefined
  const effortValue =
    typeof chosenEffort === 'string'
      ? chosenEffort
      : typeof levelOpt?.value === 'string'
        ? levelOpt.value
        : null
  const speed = isProviderModel
    ? {}
    : entry
      ? stepSpeedFromConfig(
          startConfig(
            entry,
            modelValue !== null && values[modelId] !== modelValue
              ? { ...values, [modelId]: modelValue }
              : values,
          ),
        )
      : {
          ...(liveConfig ? stepSpeedFromConfig(liveConfig) : {}),
          ...stepSpeedFromValues(values, liveConfig, fallbackFastOptionId(harnessOf(agentId))),
        }
  return {
    agentId,
    model: modelValue,
    effort: effortValue,
    ...speed,
  }
}

interface StepModelSelection {
  mode: 'auto' | 'locked'
  touched: boolean
  /** `undefined` inherits host default Auto pool; `null` lifts restriction; array overrides for this task. */
  poolOverride: AutoModelCandidate[] | null | undefined
  agentId: AgentId | null
  values: OptionValues
  customModel: string
}

function initialStepModelSelection(
  defaultStepAgent: WorkflowDefaultStepAgent,
  hostId: string | null,
): StepModelSelection {
  if (defaultStepAgent.mode !== 'pinned') {
    return {
      mode: 'auto',
      touched: false,
      poolOverride: undefined,
      agentId: null,
      values: {},
      customModel: '',
    }
  }
  const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[defaultStepAgent.agentId]
  const pick: StepPick = {
    agentId: defaultStepAgent.agentId,
    model: defaultStepAgent.model,
    effort: defaultStepAgent.effort ?? null,
  }
  const listed =
    decodeProviderModelChoice(defaultStepAgent.model) !== null ||
    modelOption(entry)?.choices?.some((c) => c.value === defaultStepAgent.model)
  return {
    mode: 'locked',
    touched: false,
    poolOverride: undefined,
    agentId: defaultStepAgent.agentId,
    values: valuesFromPick(entry, pick),
    customModel: listed ? '' : defaultStepAgent.model,
  }
}

// The card while it waits, starts or stopped on a failure.

function Pending({ card, agent }: { card: WorkflowSuggestion; agent: string }) {
  const { t, i18n } = useTranslation('session')
  const root = useRef<HTMLDivElement>(null)
  const scope = useHostScope()
  const paneId = usePane()?.paneId ?? null
  const summary = useSessionsStore((s) => s.byId[card.sessionId])
  const archived = useSessionsStore((s) => sessionArchived(s.byId, card.sessionId))
  const otherHost = useOtherHost(scope.hostId)
  const away = !!(otherHost && isAway(otherHost.connection))
  const config = useSessionView(card.sessionId)?.config
  const defaultStepAgent = scope.useSettingsStore(
    (s) => s.settings.workflow.defaultStepAgent ?? DEFAULT_WORKFLOW_STEP_AGENT,
  )
  const agentOptions = useAgentOptionsStore((s) => optionsOn(s, scope.hostId))
  const editing = useSuggestionsStore((s) => s.editing[card.sessionId]?.cardId === card.id)
  const [error, setError] = useState<string | null>(null)
  const [file, setFile] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [blocked, setBlocked] = useState<string[]>([])
  const [permissionMode, setPermissionMode] = useState<WorkflowPermissionMode | 'inherit'>(
    'inherit',
  )
  const [breakerState, setBreakerState] = useState<{
    maxRounds: number | null
    maxDurationMinutes: number | null
    touched: boolean
  }>(() => ({
    maxRounds: card.workflow.maxRounds ?? null,
    maxDurationMinutes: card.workflow.maxDurationMinutes ?? null,
    touched: false,
  }))
  const [stepModelState, setStepModelState] = useState<StepModelSelection>(() =>
    initialStepModelSelection(defaultStepAgent, scope.hostId),
  )
  const [manualWorkspace, setManualWorkspace] = useState<WorkspaceWhere | null>(null)
  const [pickedRepos, setPickedRepos] = useState<string[] | undefined>(undefined)
  const save = card.purpose === 'save'
  const project = useProjectsStore((s) =>
    summary && !summary.scratch ? findProjectForSession(s.projects, summary) : undefined,
  )
  const workingPath =
    summary && !summary.scratch ? (summary.projectPath ?? project?.path ?? null) : null
  const ownerProjectPath = project?.path ?? workingPath ?? ''
  const gitStatus = useWorktreeStatus(workingPath ?? '')
  const multiRepo = !save && shouldUseMultiRepoWorktree(project)
  const plainRoot =
    multiRepo && !!project?.repositories?.some((repo) => repo.source === 'root' && !repo.git)
  const repoCandidates = useWorktreeRepoCandidates(multiRepo ? project : null, workingPath)
  const defaultRepoSetting = useWorktreeChoice((s) =>
    ownerProjectPath ? s.defaultRepositories[ownerProjectPath] : undefined,
  )
  const shouldLoadProjectRepos = !save && !!project && needsRepositorySummaries(project)
  useEffect(() => {
    if (shouldLoadProjectRepos && project) {
      void loadProjectRepositories(project.path).catch(() => {})
    }
  }, [shouldLoadProjectRepos, project])
  useEffect(() => {
    if (save || !multiRepo || !ownerProjectPath || away) return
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
  }, [save, multiRepo, ownerProjectPath, away])
  const defaultSelectedRepos = useMemo(
    () => (multiRepo ? defaultSelectedWorktreeRepos(repoCandidates, defaultRepoSetting) : []),
    [multiRepo, repoCandidates, defaultRepoSetting],
  )
  const selectedRepos = useMemo(
    () =>
      multiRepo
        ? resolveSelectedWorktreeRepos(repoCandidates, pickedRepos, defaultRepoSetting)
        : [],
    [multiRepo, repoCandidates, pickedRepos, defaultRepoSetting],
  )
  const canUseWorktree =
    !save &&
    (multiRepo ? repoCandidates.length > 0 : Boolean(gitStatus) || card.facts.worktree === true)
  const defaultWorkspace: WorkspaceWhere =
    !canUseWorktree || (multiRepo && defaultSelectedRepos.length === 0) ? 'local' : 'worktree'
  const workspaceWhere: WorkspaceWhere = canUseWorktree
    ? (manualWorkspace ?? defaultWorkspace)
    : 'local'
  const noWorktreeRepos =
    !save &&
    canUseWorktree &&
    multiRepo &&
    workspaceWhere === 'worktree' &&
    selectedRepos.length === 0
  const toggleRepo = (repoPath: string, checked: boolean) => {
    const next = checked
      ? [...selectedRepos.filter((p) => !sameRepoPath(p, repoPath)), repoPath]
      : selectedRepos.filter((p) => !sameRepoPath(p, repoPath))
    setPickedRepos(next)
  }
  const sourceAgentId = summary?.agentId ?? card.agentId
  const lockedPick = useMemo(
    () =>
      stepModelState.mode === 'locked'
        ? resolveLockedPick({
            agentId: stepModelState.agentId,
            values: stepModelState.values,
            customModel: stepModelState.customModel,
            entry: stepModelState.agentId ? agentOptions[stepModelState.agentId] : undefined,
            liveConfig: stepModelState.agentId === sourceAgentId ? config : undefined,
          })
        : null,
    [stepModelState, agentOptions, sourceAgentId, config],
  )
  const answer = card.answer
  const starting = answer.kind === 'starting'
  const failed = answer.kind === 'failed'
  const waiting = answer.kind === 'waiting'
  const editable = canEditSuggestion({
    waiting,
    away,
    archived,
    origin: summary?.origin,
    worktree: summary?.worktree,
  })
  const name = nameOf(card.workflow, i18n.language)

  const edit = () => {
    useSuggestionsStore.getState().startEditing(card.sessionId, card.id)
    emitAppEvent({ kind: 'focus-composer', sessionId: card.sessionId, paneId })
  }

  useEffect(() => revealWaiting(root.current), [])
  // Sign-in states are read once a tool needs one.
  const signs = card.tools.some((tool) => tool.setup === 'sign-in')
  useEffect(() => {
    if (!signs) return
    const store = scope.useMarketplaceStore.getState()
    if (!store.connectionsLoaded) void store.loadConnections()
  }, [signs, scope])

  const answerWith = async (
    kind: 'start' | 'decline' | 'another' | 'save' | 'not_save' | 'revoke',
  ) => {
    setError(null)
    const stepModel: TaskStepModelPolicy | undefined =
      kind !== 'start'
        ? undefined
        : stepModelState.mode === 'locked' && lockedPick
          ? { mode: 'locked', pick: lockedPick }
          : stepModelState.mode === 'auto' && stepModelState.poolOverride !== undefined
            ? { mode: 'auto', pool: stepModelState.poolOverride }
            : stepModelState.mode === 'auto' && stepModelState.touched
              ? { mode: 'auto' }
              : undefined
    // Pass non-mode session options along with the chosen task-level permission policy (inheriting
    // the originating session's effective mode by default, or applying an explicit override).
    const lockedToOtherAgent =
      stepModel?.mode === 'locked' && stepModel.pick.agentId !== sourceAgentId
    const options =
      kind === 'start' && !lockedToOtherAgent
        ? Object.fromEntries(
            (config ?? [])
              .filter(
                (o) =>
                  o.category !== 'mode' &&
                  o.id !== CODEX_COLLABORATION_OPTION_ID &&
                  (stepModel?.mode !== 'locked' ||
                    (o.category !== 'model' && o.category !== 'thought_level')),
              )
              .map((o) => [o.id, o.value]),
          )
        : undefined
    if (kind === 'start') {
      holdChart(card.id)
      useSuggestionsStore.setState((s) => ({ pressed: { ...s.pressed, [card.id]: true } }))
    }
    if (kind === 'revoke') setRevoking(true)
    try {
      const language = kind === 'start' ? i18n.language || undefined : undefined
      const sendBreaker = kind === 'start' && breakerState.touched
      const worktree: TaskWorktreeChoice | undefined =
        kind !== 'start'
          ? undefined
          : !canUseWorktree || workspaceWhere === 'local'
            ? false
            : multiRepo
              ? { repositories: selectedRepos }
              : gitStatus
                ? { base: currentBase(gitStatus) ?? 'HEAD' }
                : {}
      const view = await hostAt(scope.hostId, 'workflows.answerSuggestion', {
        id: card.id,
        answer: kind,
        ...(stepModel?.mode === 'locked' ? { agentId: stepModel.pick.agentId } : {}),
        ...(options ? { options } : {}),
        ...(kind === 'start' ? { permissionMode } : {}),
        ...(stepModel ? { stepModel } : {}),
        ...(sendBreaker ? { maxRounds: breakerState.maxRounds } : {}),
        ...(sendBreaker ? { maxDurationMinutes: breakerState.maxDurationMinutes } : {}),
        ...(worktree !== undefined ? { worktree } : {}),
        ...(language ? { language } : {}),
      })
      useSuggestionsStore.getState().receive(view)
    } catch (caught) {
      setError(errorMessage(caught))
      throw caught
    } finally {
      if (kind === 'revoke') setRevoking(false)
    }
  }

  const label = save
    ? t('workflow.card.labelSave', { agent })
    : starting
      ? t('workflow.card.label', { agent })
      : t('workflow.card.labelWaiting', { agent })
  const addsIt = card.source.kind === 'marketplace' && card.approves
  const note = starting
    ? t('workflow.card.starting')
    : noWorktreeRepos
      ? t('worktree.selectAtLeastOneRepo')
      : failed
        ? t('workflow.card.retryNote')
        : blocked.length > 0
          ? t('workflow.card.connectFirst', { names: listOf(blocked) })
          : save
            ? t('workflow.card.saveNote')
            : card.approves
              ? card.source.kind === 'draft'
                ? t('workflow.card.approvesWritten')
                : t('workflow.card.approvesVersion')
              : null
  const warningNote = !starting && (noWorktreeRepos || (!failed && blocked.length > 0))

  return (
    <div ref={root} className="min-w-0">
      <ApprovalCard
        className={cn('ks-suggest', editing && waiting && 'ks-suggest--editing')}
        title={save ? t('workflow.card.saveTitle', { name }) : t('workflow.card.title')}
        description={<Summary card={card} />}
        icon={<Icon icon={WORKFLOW_ICON} size={15} />}
        badge={
          !save && (waiting || failed) && !away ? (
            <button
              type="button"
              disabled={revoking}
              title={t('workflow.card.revokeHint')}
              onClick={() => void answerWith('revoke').catch(() => undefined)}
              className="ks-suggest__revoke"
            >
              <Glyph icon={CancelCircleIcon} size={12} />
              <span>{t('workflow.card.revoke')}</span>
            </button>
          ) : undefined
        }
        label={label}
        approveLabel={
          save
            ? t('workflow.card.save')
            : failed
              ? t('workflow.card.retry')
              : addsIt
                ? t('workflow.card.addAndStart')
                : t('workflow.card.start')
        }
        denyLabel={save ? t('workflow.card.notNow') : t('workflow.card.doItHere')}
        editLabel={t('workflow.card.edit')}
        onEdit={editable ? edit : undefined}
        allowAlways={false}
        shortcuts
        status="pending"
        note={note && <span className={cn(warningNote && 'text-warning')}>{note}</span>}
        approveDisabled={
          !save &&
          ((waiting && blocked.length > 0) ||
            noWorktreeRepos ||
            (stepModelState.mode === 'locked' && !lockedPick))
        }
        hideActions={starting}
        onApprove={() => answerWith(save ? 'save' : 'start')}
        onDeny={() => void answerWith(save ? 'not_save' : 'decline').catch(() => undefined)}
        preview={
          <div className="flex min-w-0 flex-col gap-3">
            <Chart card={card} agent={agent} />
            {save ? (
              <SaveFacts card={card} />
            ) : (
              !failed &&
              !starting && (
                <Facts
                  card={card}
                  sourceAgentId={sourceAgentId}
                  sourceConfig={config}
                  sourceProvider={summary?.provider ?? null}
                  stepModel={stepModelState}
                  lockedPick={lockedPick}
                  onStepModelChange={setStepModelState}
                  canUseWorktree={canUseWorktree}
                  workspaceWhere={workspaceWhere}
                  onWorkspaceWhereChange={setManualWorkspace}
                  multiRepo={multiRepo}
                  plainRoot={plainRoot}
                  repoCandidates={repoCandidates}
                  selectedRepos={selectedRepos}
                  onToggleRepo={toggleRepo}
                  onSelectAllRepos={() => setPickedRepos(repoCandidates.map((item) => item.path))}
                  onClearRepos={() => setPickedRepos([])}
                  permissionMode={permissionMode}
                  onPermissionModeChange={setPermissionMode}
                  breaker={breakerState}
                  onBreakerChange={setBreakerState}
                  disabled={away}
                />
              )
            )}
            {failed && !save && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-meta text-secondary">
                <StepModelPicker
                  workflow={card.workflow}
                  sourceAgentId={sourceAgentId}
                  sourceConfig={config}
                  sourceProvider={summary?.provider ?? null}
                  value={stepModelState}
                  lockedPick={lockedPick}
                  onChange={setStepModelState}
                  disabled={away}
                />
                {canUseWorktree ? (
                  <WorkspacePicker
                    where={workspaceWhere}
                    onChangeWhere={setManualWorkspace}
                    multiRepo={multiRepo}
                    plainRoot={plainRoot}
                    candidates={repoCandidates}
                    selectedRepos={selectedRepos}
                    onToggleRepo={toggleRepo}
                    onSelectAllRepos={() => setPickedRepos(repoCandidates.map((item) => item.path))}
                    onClearRepos={() => setPickedRepos([])}
                    disabled={away}
                  />
                ) : (
                  <Fact icon={Folder01Icon}>{t('workflow.card.projectFolder')}</Fact>
                )}
                <PermissionPicker
                  sourceAgentId={sourceAgentId}
                  sourceConfig={config}
                  value={permissionMode}
                  onChange={setPermissionMode}
                  disabled={away}
                />
                <CircuitBreakerPicker
                  value={breakerState}
                  onChange={setBreakerState}
                  disabled={away}
                />
              </div>
            )}
            {waiting && card.tools.length > 0 && !save && (
              <Tools tools={card.tools} onBlocked={setBlocked} />
            )}
            {(starting || failed) && <Progress items={answer.items} />}
            {waiting && (
              <Details
                card={card}
                agent={agent}
                usesWorktree={canUseWorktree && workspaceWhere === 'worktree'}
                onFile={() => setFile(true)}
                onAnother={
                  save ? undefined : () => void answerWith('another').catch(() => undefined)
                }
              />
            )}
            {waiting && editing && (
              <div role="status" aria-live="polite" className="ks-suggest__editing">
                <Glyph icon={WORKFLOW_ICON} size={13} className="shrink-0 text-link" />
                <span className="min-w-0 flex-1">{t('workflow.card.editingHint', { agent })}</span>
                <button
                  type="button"
                  onClick={() =>
                    useSuggestionsStore.getState().stopEditing(card.sessionId, card.id)
                  }
                  className="shrink-0 text-link hover:underline"
                >
                  {t('workflow.card.cancelEdit')}
                </button>
              </div>
            )}
          </div>
        }
      />
      {error && (
        <p role="alert" className="ks-card-error">
          {error}
        </p>
      )}
      <FileDialog card={card} open={file} onClose={() => setFile(false)} />
    </div>
  )
}

/** The line under the title: how many steps, what the user sees and what another agent does. */
function Summary({ card }: { card: WorkflowSuggestion }) {
  const { t } = useTranslation('session')
  const steps = card.workflow.steps
  const named = (list: WorkflowStep[]) =>
    listOf(list.map((s) => localStepName(card.workflow, s.id)))
  if (card.purpose === 'save') {
    return <>{t('workflow.card.saveSummary', { count: steps.length })}</>
  }
  const seen = steps.filter((s) => s.by === 'agent' && s.youReview)
  const yours = steps.filter((s) => s.by === 'you')
  const reviews = steps.filter((s) => s.reviewOf.length > 0)
  const parts = [
    t('workflow.card.steps', { count: steps.length }),
    seen.length > 0 ? t('workflow.card.youSee', { steps: named(seen) }) : null,
    yours.length > 0 ? t('workflow.card.youDo', { steps: named(yours) }) : null,
    reviews.length > 0 ? t('workflow.card.otherAgent', { steps: named(reviews) }) : null,
  ]
  return <>{parts.filter(Boolean).join(t('workflow.card.comma'))}</>
}

// The flowchart.

function Chart({ card, agent }: { card: WorkflowSuggestion; agent: string }) {
  const scope = useHostScope()
  return (
    <WorkflowChart
      workflow={card.workflow}
      agentId={card.agentId}
      agentName={agent}
      hostId={scope.hostId}
      tools={card.tools}
      chartRef={(el) => chartShown(card.id, el)}
    />
  )
}

// What it costs and where it works.

function Fact({ icon, children }: { icon: typeof Clock01Icon; children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
      <Glyph icon={icon} size={13} className="shrink-0 text-tertiary" />
      <span className="min-w-0 truncate">{children}</span>
    </span>
  )
}

/** "About 40 m": five minutes under an hour, a quarter of one above. */
function rough(ms: number): string {
  const minutes = ms / 60_000
  const step = minutes < 60 ? 5 : 15
  return runningFor(Math.max(step, Math.round(minutes / step) * step) * 60_000)
}

function Facts({
  card,
  sourceAgentId,
  sourceConfig,
  sourceProvider,
  stepModel,
  lockedPick,
  onStepModelChange,
  canUseWorktree,
  workspaceWhere,
  onWorkspaceWhereChange,
  multiRepo,
  plainRoot,
  repoCandidates,
  selectedRepos,
  onToggleRepo,
  onSelectAllRepos,
  onClearRepos,
  permissionMode,
  onPermissionModeChange,
  breaker,
  onBreakerChange,
  disabled,
}: {
  card: WorkflowSuggestion
  sourceAgentId: AgentId
  sourceConfig: readonly ConfigOption[] | undefined
  sourceProvider: { providerId: string; model: string } | null
  stepModel: StepModelSelection
  lockedPick: StepPick | null
  onStepModelChange: (next: StepModelSelection) => void
  canUseWorktree: boolean
  workspaceWhere: WorkspaceWhere
  onWorkspaceWhereChange: (next: WorkspaceWhere) => void
  multiRepo: boolean
  plainRoot: boolean
  repoCandidates: readonly WorktreeRepoCandidate[]
  selectedRepos: readonly string[]
  onToggleRepo: (repoPath: string, checked: boolean) => void
  onSelectAllRepos: () => void
  onClearRepos: () => void
  permissionMode: WorkflowPermissionMode | 'inherit'
  onPermissionModeChange: (next: WorkflowPermissionMode | 'inherit') => void
  breaker: { maxRounds: number | null; maxDurationMinutes: number | null; touched: boolean }
  onBreakerChange: (next: {
    maxRounds: number | null
    maxDurationMinutes: number | null
    touched: boolean
  }) => void
  disabled: boolean
}) {
  const { t } = useTranslation('session')
  const { pastMs } = card.facts
  const customCount =
    (stepModel.touched || stepModel.poolOverride !== undefined ? 1 : 0) +
    (permissionMode !== 'inherit' ? 1 : 0) +
    (breaker.touched ? 1 : 0)
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-meta text-secondary">
      {pastMs !== null && (
        <Fact icon={Clock01Icon}>{t('workflow.card.about', { time: rough(pastMs) })}</Fact>
      )}
      {canUseWorktree ? (
        <WorkspacePicker
          where={workspaceWhere}
          onChangeWhere={onWorkspaceWhereChange}
          multiRepo={multiRepo}
          plainRoot={plainRoot}
          candidates={repoCandidates}
          selectedRepos={selectedRepos}
          onToggleRepo={onToggleRepo}
          onSelectAllRepos={onSelectAllRepos}
          onClearRepos={onClearRepos}
          disabled={disabled}
        />
      ) : (
        card.facts.worktree !== null && (
          <Fact icon={Folder01Icon}>{t('workflow.card.projectFolder')}</Fact>
        )
      )}
      <Popover>
        <PopoverTrigger
          render={
            <button
              type="button"
              disabled={disabled}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-[7px] px-2 text-small font-medium transition-colors disabled:opacity-50',
                customCount > 0
                  ? 'bg-(--control-on-tint) text-(--control-on) hover:opacity-90'
                  : 'bg-subtle text-tertiary hover:bg-hover hover:text-primary',
              )}
            />
          }
        >
          <Glyph icon={SlidersHorizontalIcon} size={11} className="shrink-0" />
          <span>{t('newSession.workflow.executionSettings')}</span>
          {customCount > 0 && (
            <span className="inline-flex size-3.75 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--control-on)_18%,transparent)] text-[calc(10px*var(--ui-scale))] tabular-nums">
              {customCount}
            </span>
          )}
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          className="flex w-80 max-w-[92vw] flex-col gap-2.5 p-3"
        >
          <div className="text-meta font-semibold text-primary">
            {t('newSession.workflow.executionSettingsTitle')}
          </div>
          <div className="flex flex-col gap-2 text-meta text-secondary">
            <StepModelPicker
              workflow={card.workflow}
              sourceAgentId={sourceAgentId}
              sourceConfig={sourceConfig}
              sourceProvider={sourceProvider}
              value={stepModel}
              lockedPick={lockedPick}
              onChange={onStepModelChange}
              disabled={disabled}
            />
            <PermissionPicker
              sourceAgentId={sourceAgentId}
              sourceConfig={sourceConfig}
              value={permissionMode}
              onChange={onPermissionModeChange}
              disabled={disabled}
            />
            <CircuitBreakerPicker value={breaker} onChange={onBreakerChange} disabled={disabled} />
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** Workspace selector on workflow suggestion cards: switch between project folder and a new worktree (with multi-repo selection). */
function WorkspacePicker({
  where,
  onChangeWhere,
  multiRepo,
  plainRoot,
  candidates,
  selectedRepos,
  onToggleRepo,
  onSelectAllRepos,
  onClearRepos,
  disabled,
}: {
  where: WorkspaceWhere
  onChangeWhere: (next: WorkspaceWhere) => void
  multiRepo: boolean
  plainRoot: boolean
  candidates: readonly WorktreeRepoCandidate[]
  selectedRepos: readonly string[]
  onToggleRepo: (repoPath: string, checked: boolean) => void
  onSelectAllRepos: () => void
  onClearRepos: () => void
  disabled: boolean
}) {
  const { t } = useTranslation('session')
  const isWorktree = where === 'worktree'
  const needsRepos = isWorktree && multiRepo && selectedRepos.length === 0
  const triggerLabel = !isWorktree
    ? t('workflow.card.projectFolder')
    : multiRepo
      ? selectedRepos.length > 0
        ? t('worktree.newMultiTrigger', { count: selectedRepos.length })
        : t('workflow.card.worktreeChooseRepos')
      : t('workflow.card.worktree')

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t('workflow.card.workspacePicker.label')}
            className={cn(
              'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border bg-card px-2 py-0.5 text-meta transition-colors hover:text-primary disabled:opacity-50',
              needsRepos
                ? 'border-(--workflow-bad-edge) text-warning hover:text-warning'
                : 'border-(--thread-line) text-secondary',
            )}
          />
        }
      >
        <Glyph
          icon={isWorktree ? WORKTREE_ICON : Folder01Icon}
          size={13}
          className={cn('shrink-0', needsRepos ? 'text-warning' : 'text-tertiary')}
        />
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 text-tertiary" />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        className="w-80 max-w-[calc(100vw-2rem)] gap-2 p-2.5"
      >
        <SegmentedControl<WorkspaceWhere>
          aria-label={t('workflow.card.workspacePicker.label')}
          variant="tray"
          fullWidth
          value={where}
          onChange={onChangeWhere}
          options={[
            {
              value: 'local',
              label: t('workflow.card.workspacePicker.local'),
              icon: <Glyph icon={Folder01Icon} size={14} />,
            },
            {
              value: 'worktree',
              label: t('workflow.card.worktree'),
              icon: <Glyph icon={WORKTREE_ICON} size={14} />,
            },
          ]}
        />
        {where === 'local' ? (
          <p className="px-1 text-small leading-relaxed text-tertiary">
            {multiRepo
              ? t('workflow.card.workspacePicker.localMultiHint')
              : t('workflow.card.workspacePicker.localHint')}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {multiRepo && candidates.length > 0 ? (
              <>
                <WorktreeRepoChecklist
                  candidates={candidates}
                  selectedRepos={selectedRepos}
                  onToggleRepo={onToggleRepo}
                  onSelectAllRepos={onSelectAllRepos}
                  onClearRepos={onClearRepos}
                />
                {selectedRepos.length === 0 && (
                  <p className="flex items-start gap-1.5 px-1 text-meta text-warning">
                    <Glyph icon={Alert02Icon} size={13} className="mt-px shrink-0" />
                    <span className="min-w-0">{t('worktree.selectAtLeastOneRepo')}</span>
                  </p>
                )}
                {plainRoot && (
                  <p className="px-1 text-small text-tertiary">
                    {t('worktree.plainFolderShareHint')}
                  </p>
                )}
              </>
            ) : (
              <p className="px-1 text-small leading-relaxed text-tertiary">
                {t('workflow.card.workspacePicker.worktreeHint')}
              </p>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** Optional global circuit breaker start-option control on the workflow suggestion card. */
function CircuitBreakerPicker({
  value,
  onChange,
  disabled,
}: {
  value: { maxRounds: number | null; maxDurationMinutes: number | null; touched: boolean }
  onChange: (next: {
    maxRounds: number | null
    maxDurationMinutes: number | null
    touched: boolean
  }) => void
  disabled: boolean
}) {
  const { t } = useTranslation('session')
  const active = value.maxRounds !== null || value.maxDurationMinutes !== null
  const label = active
    ? [
        value.maxRounds !== null
          ? t('workflow.card.breaker.rounds', { count: value.maxRounds })
          : null,
        value.maxDurationMinutes !== null
          ? t('workflow.card.breaker.duration', { count: value.maxDurationMinutes })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : t('workflow.card.breaker.unlimited')

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t('workflow.card.breaker.label')}
            title={t('workflow.card.breaker.title')}
            className={cn(
              'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-(--thread-line) bg-card px-2 py-0.5 text-meta transition-colors hover:text-primary disabled:opacity-50',
              active ? 'text-primary' : 'text-secondary',
            )}
          />
        }
      >
        <Glyph
          icon={Shield01Icon}
          size={13}
          className={cn('shrink-0', active ? 'text-(--control-on)' : 'text-tertiary')}
        />
        <span className="min-w-0 truncate tabular-nums">{label}</span>
        <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 text-tertiary" />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        className="w-72 max-w-[calc(100vw-2rem)] gap-2.5 p-3"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-meta font-semibold text-primary">
            {t('workflow.card.breaker.title')}
          </span>
          {active && (
            <button
              type="button"
              onClick={() => onChange({ maxRounds: null, maxDurationMinutes: null, touched: true })}
              className="text-small text-link hover:underline"
            >
              {t('workflow.card.breaker.reset')}
            </button>
          )}
        </div>
        <p className="text-small leading-relaxed text-tertiary">
          {t('workflow.card.breaker.hint')}
        </p>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-small text-tertiary">{t('workflow.card.breaker.maxRounds')}</span>
            <input
              type="number"
              min={1}
              max={MAX_WORKFLOW_ROUNDS}
              value={value.maxRounds ?? ''}
              placeholder={t('workflow.card.breaker.placeholder')}
              onChange={(event) => {
                const raw = event.target.value.trim()
                if (!raw) {
                  onChange({ ...value, maxRounds: null, touched: true })
                  return
                }
                const parsed = Number.parseInt(raw, 10)
                if (Number.isInteger(parsed) && parsed >= 1) {
                  onChange({
                    ...value,
                    maxRounds: Math.min(MAX_WORKFLOW_ROUNDS, parsed),
                    touched: true,
                  })
                }
              }}
              className="h-7.5 rounded-lg bg-subtle px-2 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-small text-tertiary">
              {t('workflow.card.breaker.maxDuration')}
            </span>
            <input
              type="number"
              min={1}
              max={MAX_WORKFLOW_DURATION_MINUTES}
              value={value.maxDurationMinutes ?? ''}
              placeholder={t('workflow.card.breaker.placeholder')}
              onChange={(event) => {
                const raw = event.target.value.trim()
                if (!raw) {
                  onChange({ ...value, maxDurationMinutes: null, touched: true })
                  return
                }
                const parsed = Number.parseInt(raw, 10)
                if (Number.isInteger(parsed) && parsed >= 1) {
                  onChange({
                    ...value,
                    maxDurationMinutes: Math.min(MAX_WORKFLOW_DURATION_MINUTES, parsed),
                    touched: true,
                  })
                }
              }}
              className="h-7.5 rounded-lg bg-subtle px-2 text-small text-primary tabular-nums outline-none placeholder:text-tertiary focus:ring-[1.5px] focus:ring-(--focus)"
            />
          </label>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Auto / Fixed model selector on the workflow suggestion card (shared by desktop and web), supporting per-task Auto candidate pool overrides and fixed Agent/model/effort pins. */
function StepModelPicker({
  workflow,
  sourceAgentId,
  sourceConfig,
  sourceProvider,
  value,
  lockedPick,
  onChange,
  disabled,
}: {
  workflow: Workflow
  sourceAgentId: AgentId
  sourceConfig: readonly ConfigOption[] | undefined
  sourceProvider: { providerId: string; model: string } | null
  value: StepModelSelection
  lockedPick: StepPick | null
  onChange: (next: StepModelSelection) => void
  disabled: boolean
}) {
  const levelName = useLevelName()
  const line = useModelLine()
  const { t } = useTranslation('session')
  const { hostId } = useHostScope()
  const entries = useAgentOptionsStore((s) => optionsOn(s, hostId))
  const { providers: hostProviders } = useHostModelProviders(hostId)
  const hostWorkflows = useHostWorkflows(hostId)
  const settingsPool = hostWorkflows.settings?.autoModelPool ?? null
  const effectivePool = value.poolOverride !== undefined ? value.poolOverride : settingsPool

  const lockedTarget = (() => {
    if (!lockedPick) return null
    const entry = entries[lockedPick.agentId]
    const names = pickNames(entry, lockedPick, hostProviders)
    const live = lockedPick.agentId === sourceAgentId ? sourceConfig : undefined
    const modelLabel =
      names.model ?? optionChoiceName(live, 'model', lockedPick.model) ?? lockedPick.model
    const effortLabel =
      names.effort ??
      optionChoiceName(live, 'thought_level', lockedPick.effort) ??
      lockedPick.effort
    const effort = lockedPick.effort && levelName(lockedPick.effort, effortLabel)
    return [
      agentName(lockedPick.agentId, hostId),
      modelLabel
        ? namedModelLine(line, { origin: names.origin, name: modelLabel }, effort)
        : effort,
    ]
      .filter(Boolean)
      .join(' · ')
  })()

  const switchToAuto = () => {
    onChange({ ...value, mode: 'auto', touched: true })
  }

  const switchToLocked = () => {
    if (value.agentId !== null) {
      onChange({ ...value, mode: 'locked', touched: true })
      void readFirstOptions(hostId, value.agentId)
      return
    }
    const { order, byId } = agentsOn(useAgentsStore.getState(), hostId)
    const available = menuAgents(usableAgents(order, byId), true).filter((s) => runsSteps(s))
    const seedAgentId: AgentId | null = canRunWorkflowSteps(sourceAgentId)
      ? sourceAgentId
      : (available[0]?.id ?? null)
    if (!seedAgentId) {
      onChange({ ...value, mode: 'locked', touched: true })
      return
    }
    const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[seedAgentId]
    const baseValues =
      seedAgentId === sourceAgentId && sourceConfig && sourceConfig.length > 0
        ? valuesFromConfig(sourceConfig)
        : (picksOf(useAgentOptionsStore.getState(), hostId, seedAgentId) ?? {})
    const settled =
      seedAgentId === sourceAgentId && sourceProvider
        ? applyMenuModelChoice(
            entry,
            seedAgentId,
            baseValues,
            encodeProviderModelChoice(sourceProvider.providerId, sourceProvider.model),
          )
        : entry
          ? startValues(entry, baseValues)
          : baseValues
    const nextValues = entry ? valuesFromPick(entry, pinOf(entry, seedAgentId, settled)) : settled
    void readFirstOptions(hostId, seedAgentId)
    onChange({
      mode: 'locked',
      touched: true,
      poolOverride: value.poolOverride,
      agentId: seedAgentId,
      values: nextValues,
      customModel: '',
    })
  }

  const triggerText =
    value.mode === 'auto'
      ? value.poolOverride !== undefined
        ? effectivePool === null
          ? t('workflow.autoPool.triggerOverrideAll')
          : t('workflow.autoPool.triggerOverrideCount', { count: effectivePool.length })
        : effectivePool !== null
          ? t('workflow.autoPool.triggerSettingsCount', { count: effectivePool.length })
          : t('workflow.card.autoModel')
      : lockedTarget
        ? t('workflow.card.lockedModelBadge', { target: lockedTarget })
        : t('workflow.card.lockedModelEmpty')

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            title={triggerText}
            aria-label={t('workflow.card.modelPicker.label')}
            className={cn(
              'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-(--thread-line) bg-card px-2 py-0.5 text-meta transition-colors hover:text-primary disabled:opacity-50',
              value.mode === 'locked' || effectivePool !== null ? 'text-primary' : 'text-secondary',
            )}
          />
        }
      >
        {value.mode === 'locked' && lockedPick ? (
          <AgentMark agent={lockedPick.agentId} size={13} hostId={hostId} />
        ) : (
          <Glyph icon={SparklesIcon} size={13} className="shrink-0 text-tertiary" />
        )}
        <span className="min-w-0 truncate">{triggerText}</span>
        <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 text-tertiary" />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        className="w-80 max-w-[calc(100vw-2rem)] gap-2.5 p-3"
      >
        <div
          role="radiogroup"
          aria-label={t('workflow.card.modelPicker.label')}
          className="grid grid-cols-2 gap-1 rounded-[9px] bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]"
        >
          <button
            type="button"
            role="radio"
            aria-checked={value.mode === 'auto'}
            onClick={switchToAuto}
            className={cn(
              'inline-flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-2 text-small font-medium transition-colors',
              value.mode === 'auto'
                ? 'bg-surface text-primary shadow-xs'
                : 'text-tertiary hover:text-primary',
            )}
          >
            <Glyph icon={SparklesIcon} size={11} />
            <span className="truncate">{t('workflow.card.modelPicker.auto')}</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={value.mode === 'locked'}
            onClick={switchToLocked}
            className={cn(
              'inline-flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-2 text-small font-medium transition-colors',
              value.mode === 'locked'
                ? 'bg-surface text-primary shadow-xs'
                : 'text-tertiary hover:text-primary',
            )}
          >
            <Glyph icon={PinIcon} size={11} />
            <span className="truncate">{t('workflow.card.modelPicker.locked')}</span>
          </button>
        </div>

        {value.mode === 'auto' ? (
          <AutoModelPoolPicker
            hostId={hostId}
            value={effectivePool}
            onChange={(next) =>
              onChange({ ...value, mode: 'auto', touched: true, poolOverride: next })
            }
            inherited={{
              pool: settingsPool,
              isOverridden: value.poolOverride !== undefined,
              onReset: () => onChange({ ...value, poolOverride: undefined }),
            }}
            workflow={workflow}
            disabled={disabled}
            compact
          />
        ) : (
          <div className="flex flex-col gap-2">
            <span className="text-small font-medium text-tertiary">
              {t('workflow.card.modelPicker.agentLabel')}
            </span>
            <div className="rounded-xl bg-subtle/70 p-1 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
              <AgentMenu
                only={runsSteps}
                agentId={value.agentId}
                values={value.values}
                hostId={hostId}
                triggerClassName="w-full justify-between px-2"
                onChoose={(id, model) => {
                  const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[id]
                  const seed =
                    id === value.agentId
                      ? { ...value.values }
                      : { ...(picksOf(useAgentOptionsStore.getState(), hostId, id) ?? {}) }
                  const settled = applyMenuModelChoice(entry, id, seed, model)
                  onChange({
                    mode: 'locked',
                    touched: true,
                    poolOverride: value.poolOverride,
                    agentId: id,
                    values: valuesFromPick(entry, pinOf(entry, id, settled, model)),
                    customModel: '',
                  })
                }}
                onValues={(optionId, optionValue) =>
                  onChange({
                    ...value,
                    mode: 'locked',
                    touched: true,
                    values: { ...value.values, [optionId]: optionValue },
                  })
                }
              />
            </div>
            <StepSpeedNote
              pick={resolveLockedPick({
                ...value,
                entry: value.agentId
                  ? optionsOn(useAgentOptionsStore.getState(), hostId)[value.agentId]
                  : undefined,
              })}
              taskHostId={hostId}
            />
            {value.agentId !== null && (
              <input
                type="text"
                value={value.customModel}
                onChange={(event) =>
                  onChange({
                    ...value,
                    mode: 'locked',
                    touched: true,
                    customModel: event.target.value,
                  })
                }
                placeholder={t('workflow.card.modelPicker.customModelPlaceholder')}
                spellCheck={false}
                className="h-7 w-full rounded-lg bg-(--bg-surface) px-2.5 font-mono text-code text-primary shadow-[inset_0_0_0_0.5px_var(--border-strong)] outline-none placeholder:font-sans placeholder:text-tertiary focus-visible:shadow-[inset_0_0_0_1px_var(--focus)]"
              />
            )}
            <p className="text-small text-tertiary">{t('workflow.card.modelPicker.lockedHint')}</p>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function PermissionPicker({
  sourceAgentId,
  sourceConfig,
  value,
  onChange,
  disabled,
}: {
  sourceAgentId: AgentId
  sourceConfig: readonly ConfigOption[] | undefined
  value: WorkflowPermissionMode | 'inherit'
  onChange: (next: WorkflowPermissionMode | 'inherit') => void
  disabled: boolean
}) {
  const { t } = useTranslation('session')
  const effective = sourceConfig ? effectiveModeOf(sourceAgentId, sourceConfig) : null
  const inheritedName = effective
    ? effective.planning
      ? t('workflow.permission.modes.ask.name')
      : (sourceConfig
          ?.find((o) => o.id === effective.optionId)
          ?.choices?.find((c) => c.value === effective.value)?.name ?? effective.value)
    : null
  const inheritedLook = effective
    ? modeLook(effective.planning ? 'default' : effective.value)
    : 'asks'
  const activeLook = value === 'inherit' ? inheritedLook : modeLook(value)
  const isFull =
    value === 'full-access' ||
    (value === 'inherit' &&
      effective !== null &&
      !effective.planning &&
      isFullAccessMode(effective.value))
  const triggerLabel =
    value === 'inherit'
      ? inheritedName
        ? t('workflow.permission.inheritBadge', { mode: inheritedName })
        : t('workflow.permission.inherit')
      : t(`workflow.permission.modes.${value}.name`)
  const inheritHint = inheritedName
    ? t('workflow.permission.inheritHintNamed', { mode: inheritedName })
    : t('workflow.permission.inheritHintDefault')

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t('workflow.permission.label')}
            className={cn(
              'inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-(--thread-line) bg-card px-2 py-0.5 text-meta transition-colors hover:text-primary disabled:opacity-50',
              isFull ? 'text-danger hover:text-danger' : 'text-secondary',
            )}
          />
        }
      >
        <Glyph
          icon={MODE_GLYPH[activeLook]}
          size={13}
          className={cn('shrink-0', isFull ? 'text-danger' : 'text-tertiary')}
        />
        <span className="min-w-0 truncate">{triggerLabel}</span>
        <Glyph icon={ArrowDown01Icon} size={11} className="shrink-0 text-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-76">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('workflow.permission.label')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={value}
            onValueChange={(next) => {
              const str = String(next)
              if (str === 'inherit' || isWorkflowPermissionMode(str)) onChange(str)
            }}
          >
            <DropdownMenuRadioItem value="inherit" closeOnClick className="py-1.5">
              <Glyph
                icon={MODE_GLYPH[inheritedLook]}
                size={14}
                className="mt-0.5 shrink-0 self-start text-icon"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{t('workflow.permission.inherit')}</span>
                <span className="truncate text-meta text-tertiary">{inheritHint}</span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            {WORKFLOW_PERMISSION_MODES.map((level) => {
              const look = modeLook(level)
              const danger = look === 'full'
              return (
                <DropdownMenuRadioItem key={level} value={level} closeOnClick className="py-1.5">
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
                      {t(`workflow.permission.modes.${level}.name`)}
                    </span>
                    <span className="truncate text-meta text-tertiary">
                      {t(`workflow.permission.modes.${level}.description`)}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function SaveFacts({ card }: { card: WorkflowSuggestion }) {
  const { t } = useTranslation('session')
  const steps = card.workflow.steps
  const waits = steps.filter((s) => s.by === 'you' || s.youReview).length
  const agents = steps.filter((s) => s.by === 'agent').length
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-meta text-secondary">
      <Fact icon={SparklesIcon}>{t('workflow.card.agentSteps', { count: agents })}</Fact>
      {waits > 0 && <Fact icon={UserIcon}>{t('workflow.card.waits', { count: waits })}</Fact>}
      {card.tools.length > 0 && (
        <Fact icon={PlugSocketIcon}>
          {t('workflow.card.node.uses', { tools: listOf(card.tools.map((tool) => tool.title)) })}
        </Fact>
      )}
    </div>
  )
}

// The tools it needs.

function Tools({
  tools,
  onBlocked,
}: {
  tools: SuggestedTool[]
  onBlocked: (names: string[]) => void
}) {
  const [blocked, setBlocked] = useState<Record<string, boolean>>({})
  const names = tools.filter((tool) => blocked[tool.ref]).map((tool) => tool.title)
  const key = names.join('\n')
  useEffect(() => onBlocked(key ? key.split('\n') : []), [key, onBlocked])
  return (
    <div className="flex flex-col gap-1.5 border-t border-(--thread-line) pt-3 empty:hidden">
      {tools.map((tool) => (
        <ToolRow
          key={`${tool.kind}:${tool.ref}`}
          tool={tool}
          onReady={(ready) =>
            setBlocked((current) =>
              current[tool.ref] === !ready ? current : { ...current, [tool.ref]: !ready },
            )
          }
        />
      ))}
    </div>
  )
}

function ToolRow({ tool, onReady }: { tool: SuggestedTool; onReady: (ready: boolean) => void }) {
  const { t } = useTranslation('session')
  const { kept, server, on, ready } = useToolState(tool)
  useEffect(() => onReady(ready), [ready, onReady])
  let end: ReactNode
  if (tool.setup === 'sign-in' && !ready) {
    const target = server ?? tool.server
    end = (
      <>
        <span className="text-warning">{t('workflow.card.tool.signIn')}</span>
        {target && <ConnectButton server={target} kept={server} />}
      </>
    )
  } else if (tool.setup === 'keys' && !ready) {
    end = (
      <>
        <span className="text-warning">{t('workflow.card.tool.keys')}</span>
        {tool.server && <InstallButton server={tool.server} />}
      </>
    )
  } else if (tool.setup === 'sign-in') {
    end = <span className="text-success">{t('workflow.card.tool.connected')}</span>
  } else if (kept && on) {
    // Installed and on: nothing to do about it.
    return null
  } else {
    end = <span className="text-tertiary">{t('workflow.card.tool.atStart')}</span>
  }
  return (
    <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-ui">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-card text-secondary shadow-outline">
        <Glyph icon={tool.kind === 'mcp' ? PlugSocketIcon : BookOpen01Icon} size={14} />
      </span>
      <span className="shrink-0 font-medium text-primary">{tool.title}</span>
      <span className="min-w-0 truncate text-meta text-tertiary">
        {[t(`workflow.card.tool.${tool.kind}`), tool.description].filter(Boolean).join(' · ')}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-2 text-meta">{end}</span>
    </div>
  )
}

// Start's progress.

function itemText(item: StartItem, t: TFunction<'session'>): string {
  switch (item.kind) {
    case 'connected':
      return t('workflow.card.item.connected', { name: item.title })
    case 'add':
      return t('workflow.card.item.add', { name: item.name })
    case 'install':
      return t(`workflow.card.item.install.${item.tool}`, { name: item.title })
    case 'start':
      return t('workflow.card.item.start', { step: item.step })
  }
}

function Progress({ items }: { items: StartProgress[] }) {
  const { t } = useTranslation('session')
  const stopped = items.findIndex((p) => p.state === 'failed')
  return (
    <ul className="flex flex-col gap-2.5 rounded-xl bg-(--bg-code-block) px-3.5 py-3 text-ui">
      {items.map((progress, i) => (
        <li
          key={i}
          className={cn(
            'flex min-w-0 flex-col gap-1',
            stopped >= 0 && i > stopped ? 'text-tertiary' : 'text-primary',
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-4 shrink-0 place-items-center">
              {progress.state === 'done' ? (
                <Glyph icon={CheckmarkCircle02Icon} size={15} className="text-success" />
              ) : progress.state === 'failed' ? (
                <Glyph icon={CancelCircleIcon} size={15} className="text-danger" />
              ) : progress.state === 'running' ? (
                <TurnDots phase="working" />
              ) : (
                <span className="size-3 rounded-full border border-(--thread-line-strong)" />
              )}
            </span>
            <span className="min-w-0 truncate">{itemText(progress.item, t)}</span>
            {progress.item.kind === 'add' && (
              <span className="shrink-0 text-meta text-tertiary">
                {t('workflow.card.version', { version: progress.item.version })}
              </span>
            )}
          </div>
          {progress.state === 'failed' && progress.error && (
            <p className="pl-6.5 text-meta leading-relaxed break-words text-danger">
              {progress.error}
            </p>
          )}
        </li>
      ))}
    </ul>
  )
}

// The folded details.

function Details({
  card,
  agent,
  usesWorktree,
  onFile,
  onAnother,
}: {
  card: WorkflowSuggestion
  agent: string
  usesWorktree: boolean
  onFile: () => void
  onAnother: (() => void) | undefined
}) {
  const { t, i18n } = useTranslation('session')
  const [open, setOpen] = useState(false)
  const name = nameOf(card.workflow, i18n.language)
  const source = card.source
  const summary =
    card.purpose === 'save'
      ? t('workflow.card.source.save', { name })
      : source.kind === 'library'
        ? t('workflow.card.source.library', { name })
        : source.kind === 'marketplace'
          ? card.approves
            ? t('workflow.card.source.marketplaceAdd', { name, handle: source.handle })
            : t('workflow.card.source.marketplace', { name, handle: source.handle })
          : t('workflow.card.source.draft', { agent })
  const tools = card.tools.map((tool) => tool.title)
  const where = usesWorktree ? t('workflow.card.may.worktree') : t('workflow.card.may.folder')
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-(--thread-line) pt-3 text-meta">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-fit max-w-full min-w-0 items-center gap-1.5 text-tertiary hover:text-secondary"
      >
        <Glyph
          icon={ArrowRight01Icon}
          size={12}
          className={cn(
            'shrink-0 transition-transform duration-(--duration-fast)',
            open && 'rotate-90',
          )}
        />
        <span className="shrink-0">{t('workflow.card.details')}</span>
        <span aria-hidden className="shrink-0">
          ·
        </span>
        <span className="min-w-0 truncate font-medium text-primary">{summary}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 pl-4.5">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            {source.kind === 'marketplace' && (
              <>
                <dt className="text-tertiary">{t('workflow.card.publisher')}</dt>
                <dd className="min-w-0 text-primary">
                  @{source.handle}
                  <span className="text-tertiary">
                    {[
                      source.official ? t('workflow.card.official') : null,
                      source.installs !== null
                        ? t('workflow.card.installs', {
                            count: source.installs,
                            value: count(source.installs),
                          })
                        : null,
                      t('workflow.card.version', { version: source.version }),
                    ]
                      .filter(Boolean)
                      .map((part) => ` · ${part}`)
                      .join('')}
                  </span>
                </dd>
              </>
            )}
            <dt className="text-tertiary">{t('workflow.card.mayLabel')}</dt>
            <dd className="min-w-0 text-primary">
              {tools.length > 0
                ? t('workflow.card.may.withTools', { where, tools: listOf(tools) })
                : where}
            </dd>
          </dl>
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={onFile}
              className="inline-flex items-center gap-1 text-link hover:underline"
            >
              <Glyph icon={File01Icon} size={12} />
              {t('workflow.card.viewFile')}
            </button>
            {onAnother && (
              <button
                type="button"
                onClick={onAnother}
                className="inline-flex items-center gap-1 text-link hover:underline"
              >
                <Glyph icon={WORKFLOW_ICON} size={12} />
                {t('workflow.card.another')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** The workflow's file as the card drew it, read from the host when opened. */
function FileDialog({
  card,
  open,
  onClose,
}: {
  card: WorkflowSuggestion
  open: boolean
  onClose: () => void
}) {
  const { t, i18n } = useTranslation('session')
  const { hostId } = useHostScope()
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open || text !== null) return
    let live = true
    hostAt(hostId, 'workflows.suggestionFile', { id: card.id }).then(
      (file) => live && setText(file.text),
      (caught: unknown) => live && setError(errorMessage(caught)),
    )
    return () => {
      live = false
    }
  }, [open, text, hostId, card.id])
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent size="wide" showCloseButton>
        <DialogHeader>
          <DialogTitle>{nameOf(card.workflow, i18n.language)}</DialogTitle>
        </DialogHeader>
        {error ? (
          <p className="text-meta text-danger">{error}</p>
        ) : (
          <pre
            data-selectable=""
            aria-busy={text === null}
            className="max-h-[60vh] min-h-24 overflow-auto rounded-lg bg-raised p-3 font-mono text-code whitespace-pre-wrap text-secondary"
          >
            {text ?? t('workflow.card.reading')}
          </pre>
        )}
      </DialogContent>
    </Dialog>
  )
}

// The card once answered: one line.

function AnsweredLine({
  icon,
  tone,
  children,
  action,
}: {
  icon: typeof Clock01Icon
  tone: 'done' | 'quiet'
  children: ReactNode
  action?: { label: string; run: () => void }
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 py-0.5 text-meta text-tertiary">
      <Glyph
        icon={icon}
        size={14}
        className={cn('shrink-0', tone === 'done' ? 'text-success' : 'text-tertiary')}
      />
      <span className="min-w-0 truncate">{children}</span>
      {action && (
        <button type="button" onClick={action.run} className="shrink-0 text-link hover:underline">
          {action.label}
        </button>
      )}
    </div>
  )
}

/** The card once its task started: folded into one row that opens the task. */
function StartedLine({
  card,
  taskId,
  agent,
}: {
  card: WorkflowSuggestion
  taskId: string
  agent: string
}) {
  const { hostId } = useHostScope()
  const { t, i18n } = useTranslation('session')
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="px-0.5 text-hint text-(--thread-faint)">
        {t('workflow.card.label', { agent })}
      </span>
      <div className="flex min-w-0 items-center gap-2 rounded-xl border border-(--thread-line) px-3 py-2 text-small">
        <Glyph icon={CheckmarkCircle02Icon} size={15} className="shrink-0 text-success" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium text-(--thread-ink)">{t('workflow.card.title')}</span>
          <span className="text-(--thread-muted)">
            {' · '}
            {card.source.kind === 'draft'
              ? t('workflow.card.startedWritten', { agent })
              : t('workflow.card.startedAs', { workflow: nameOf(card.workflow, i18n.language) })}
          </span>
        </span>
        <button
          type="button"
          onClick={() => openTaskOn(taskId, hostId)}
          className="inline-flex shrink-0 items-center gap-0.5 text-link hover:underline"
        >
          {t('workflow.delivery.openTask')}
          <Glyph icon={ArrowRight01Icon} size={13} />
        </button>
      </div>
    </div>
  )
}

function DeclinedLine({ card }: { card: WorkflowSuggestion }) {
  const { t } = useTranslation('session')
  const scope = useHostScope()
  const [error, setError] = useState<string | null>(null)
  const reconsider = () => {
    setError(null)
    hostAt(scope.hostId, 'workflows.answerSuggestion', { id: card.id, answer: 'reconsider' }).then(
      (view) => useSuggestionsStore.getState().receive(view),
      (caught: unknown) => setError(errorMessage(caught)),
    )
  }
  return (
    <>
      <AnsweredLine
        icon={WORKFLOW_ICON}
        tone="quiet"
        action={{ label: t('workflow.card.useInstead'), run: reconsider }}
      >
        {t('workflow.card.declined')}
      </AnsweredLine>
      {error && (
        <p role="alert" className="ks-card-error">
          {error}
        </p>
      )}
    </>
  )
}

function SavedLine({ card, workflowId }: { card: WorkflowSuggestion; workflowId: string }) {
  const { t, i18n } = useTranslation('session')
  return (
    <AnsweredLine
      icon={CheckmarkCircle02Icon}
      tone="done"
      action={{ label: t('workflow.card.open'), run: () => openWorkflowMarketplace(workflowId) }}
    >
      {t('workflow.card.saved', { name: nameOf(card.workflow, i18n.language) })}
    </AnsweredLine>
  )
}

function NotSavedLine({ card }: { card: WorkflowSuggestion }) {
  const { t, i18n } = useTranslation('session')
  return (
    <AnsweredLine icon={WORKFLOW_ICON} tone="quiet">
      {t('workflow.card.notSaved', { name: nameOf(card.workflow, i18n.language) })}
    </AnsweredLine>
  )
}

/**
 * Greyed-out read-only card rendered when a workflow suggestion is automatically superseded by a
 * newer suggestion in the same session or manually/programmatically revoked: locks its Start action
 * while keeping its workflow summary and file inspectable for history.
 */
function InvalidatedCard({
  card,
  agent,
  kind,
  by,
  reason,
}: {
  card: WorkflowSuggestion
  agent: string
  kind: 'superseded' | 'revoked'
  by?: 'user' | 'agent'
  reason?: string | null
}) {
  const { t, i18n } = useTranslation('session')
  const [file, setFile] = useState(false)
  const name = nameOf(card.workflow, i18n.language)
  const badgeText =
    kind === 'superseded'
      ? t('workflow.card.supersededBadge')
      : by === 'agent'
        ? t('workflow.card.revokedByAgentBadge')
        : t('workflow.card.revokedBadge')

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="px-0.5 text-hint text-(--thread-faint)">
        {t('workflow.card.label', { agent })}
      </span>
      <div className="ks-suggest-invalid" aria-disabled="true">
        <div className="flex min-w-0 items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-5 shrink-0 place-items-center rounded-md bg-subtle text-tertiary">
              <Glyph icon={WORKFLOW_ICON} size={13} />
            </span>
            <span
              title={name}
              className="min-w-0 truncate text-label font-medium text-tertiary line-through"
            >
              {name}
            </span>
          </div>
          <span className="ks-suggest-invalid__badge">{badgeText}</span>
        </div>
        <p className="text-meta text-tertiary">
          <Summary card={card} />
        </p>
        {reason && <p className="text-small text-tertiary">{reason}</p>}
        <div className="ks-suggest-invalid__foot">
          <span className="min-w-0 flex-1 text-small text-tertiary">
            {t('workflow.card.invalidatedHint')}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setFile(true)}
              className="inline-flex items-center gap-1 text-small text-tertiary transition-colors hover:text-primary hover:underline"
            >
              <Glyph icon={File01Icon} size={12} />
              <span>{t('workflow.card.viewFile')}</span>
            </button>
            <Button size="xs" variant="outline" disabled className="cursor-not-allowed">
              <Glyph icon={CancelCircleIcon} size={12} />
              <span>{t('workflow.card.lockedStart')}</span>
            </Button>
          </div>
        </div>
      </div>
      <FileDialog card={card} open={file} onClose={() => setFile(false)} />
    </div>
  )
}
