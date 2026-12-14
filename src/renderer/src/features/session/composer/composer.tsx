import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { harnessOf, isFullAccessMode } from '@shared/agents'
import {
  isProviderUnreachable,
  providerEffortOptionId,
  resolveProviderEffortOption,
  resolveProviderRoute,
  routeUpstreamProtocol,
  type PendingProviderSwitch,
  type ProviderDownNoticeState,
} from '@shared/agent-providers'
import { serializeSessionMentionsPrompt } from '@shared/bot-session-mentions'
import {
  botChatCeiling,
  botChatOfSession,
  isBotDefaultChat,
  isBotOutsideChat,
  parseLeadingBotMention,
} from '@shared/bots'
import { formatBotHandoffResources, stripLeadingBotMention } from '@shared/mention-menu'
import { botModeAllowedByCeiling } from '@shared/permission-modes'
import { isGeminiUntrustedFolderError } from '@shared/project-config-consent'
import { cacheExpiry, knownExpiry, shouldShowCacheDropNotice } from '@shared/prompt-cache'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { SwarmMemberInfo } from '@shared/swarm'
import {
  QUEUED_COMMENTS_TEXT,
  type AgentId,
  type QueuedPrompt,
  type SessionProviderView,
  type SessionView,
  type UserContent,
} from '@shared/thread'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { BranchTrayLink } from '@renderer/features/git/git-status'
import { fileUrlPath, limitPhrase, relativePath, resetTime } from '@renderer/lib/format'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { newestLimits } from '@renderer/lib/plan-readings'
import { hostPlatform, isMac, isMod, isWeb } from '@renderer/lib/platform'
import { selectionPrompt } from '@renderer/features/artifacts/anchors'
import { SelectionChip } from '@renderer/features/artifacts/selection-chip'
import { usePane } from '@renderer/features/split/pane-context'
import { useAccountStore } from '@renderer/stores/account'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { reloadHostProvidersList, useAgentProviderConfig } from '@renderer/stores/agent-providers'
import {
  setPendingSwitch,
  updatePendingSwitch,
  useAgentSwitchStore,
} from '@renderer/stores/agent-switch'
import { agentsOn, usableAgents, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { taskFrom, useTasksStore } from '@renderer/stores/tasks'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import {
  AgentModelPicker,
  type ProviderModelSelection,
  type UnifiedModelPick,
} from '@renderer/features/agents/agent-model-picker'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import { menuAgents, startConfig } from '@renderer/features/session/new-session/start-options'
import { runningWorkOf, workItems, type WorkItem } from '@renderer/features/sidebar/running-work'
import { setPaneSelection, useArtifactsStore } from '@renderer/stores/artifacts'
import { useSettingsStore } from '@renderer/stores/settings'
import { showSending, suppressSuggestion, useThreadsStore } from '@renderer/stores/threads'
import { artifactShown, isBotBoardPanel, openBotManage, useViewStore } from '@renderer/stores/view'
import { isSwarmBoardCommand, resolveSwarmModelLabel } from '@renderer/features/swarm/swarm-model'
import { SwarmWorkerModelControl } from '@renderer/features/swarm/swarm-worker-bar'
import { useSwarmContext } from '@renderer/features/swarm/use-swarm'
import { Glyph } from '@renderer/features/shell/glyph'
import { useSessionView } from '../use-thread'
import { WORKTREE_ICON } from '../worktree/worktree-icon'
import { WorktreeTrayTag } from '../worktree/worktree-tag'
import { askSide, openSideChat, sideOverride, sideQuestionOf } from '@renderer/stores/side-chat'
import {
  commentsOf,
  keepComments,
  removeComments,
  useReplyComments,
} from '@renderer/stores/reply-comments'
import { commentsMessage } from '../entries/reply-quote'
import { CommentList } from './comment-list'
import { awaitsAnswer, endedOnRejection } from '../turn-phase'
import { TrayStyles } from './affect-styles'
import { formatAttachedArtifactsPrompt } from './artifact-attachments'
import { attachmentContent, attachmentsBlock, type AttachmentsBlock } from './attachments'
import { formatBrowserAnnotationsPrompt } from './browser-annotations'
import {
  cancelTurnWithRestore,
  markComposerSendQueued,
  trackComposerSend,
  untrackComposerSend,
} from './cancel-restore'
import { mentionResolver, NO_SURFACES, pluginRefs, surfaceRefs } from './chips'
import { composerRunState } from './composer-state'
import { CrossHostDelegateDialog } from './cross-host-delegate-dialog'
import {
  buildOriginContextPreview,
  crossHostMenuState,
  pairedHostTargets,
} from './cross-host-delegation'
import { canOfferDelegation, isDelegatableAgentStatus, setDraftDelegateTarget } from './delegation'
import { draftQuotes, serializeComposerQuotes } from './draft-quotes'
import { mentionSurfacesOf } from './mention-surfaces'
import { OptionMenu } from './control-row'
import { useModeControl } from './mode-control'
import { ModeSwitchStrip } from './mode-switch-strip'
import { isSelect, onCycleKeys } from './options'
import { hasMessage } from './drafts'
import { HistoryHeader } from './history-header'
import { RewoundHeader } from './rewound-header'
import { dialStops, type SelectOption } from './levels'
import { shownChoice } from './model-list'
import {
  buildRunningPendingProviderNotice,
  decideProviderSelection,
  resolveEffectiveProvider,
  runningHandoffToastKeys,
  type ProviderHandoffReason,
} from '@shared/provider-switch-policy'
import { nextChoice } from './modes'
import { HeldStrip } from './held-strip'
import { OutOfCreditStrip } from './out-of-credit-strip'
import { useAddMenu } from './add-menu'
import { COMPOSER_EDITOR_SIZE } from './box-height'
import { builtinCommands } from './builtin-commands'
import { PromptBox } from './prompt-box'
import { usePromptStash } from './use-prompt-stash'
import {
  CACHE_NOTICE_MIN_TOKENS,
  CacheDropNotice,
  CacheNotice,
  GeminiFolderTrustNotice,
  ProviderDownNotice,
  ProviderSwitchNotice,
} from './cache-notice'
import { QueueButton, SendButton, StopButton } from './send-button'
import { SessionPlace } from './session-place'
import { useTrayFold } from './tray-fold'
import { SwitchConfirm } from './switch-confirm'
import { SwitchStrip } from './switch-strip'
import { WorkflowEditStrip } from './workflow-edit-strip'
import { SpeedButton } from './speed'
import { CacheButton, ContextButton } from './usage'
import { useOutOfCredit } from './use-out-of-credit'
import type { Select } from './use-pick'
import { useBlockedEnter } from './use-blocked-enter'
import { useSlashCommands } from './use-slash-commands'
import { useBoxText, usePromptBox } from './use-prompt-box'
import { useSessionFolder } from '@renderer/lib/session-folder'
import { firstWaiting, pressWaitingCard } from '../waiting-card'
import { inFlightQueuedSend, resolveEmptyComposerQueueSend, runQueuedSendNow } from '../queue-send'
import { holdingLimit, limitsForModel, modelOptionForValue } from '@shared/plan-limits'
import { useNow } from '@renderer/lib/use-now'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { botByHandle, useBotsStore } from '@renderer/stores/bots'

const ATTACH_AGAIN_MS = 60_000
const attachAsked = new Map<string, number>()

/**
 * Asks the host to attach a session whose agent was let go, as the user starts writing to it, so
 * the message need not wait for the agent to start. The host does it only for an agent that gains
 * from it, and lets the agent go again when no message follows.
 */
function attachWhileTyping(sessionId: string): void {
  const now = Date.now()
  if (now - (attachAsked.get(sessionId) ?? -Infinity) < ATTACH_AGAIN_MS) return
  attachAsked.set(sessionId, now)
  // The send attaches it all the same, and says what failed.
  host('sessions.attachEarly', { sessionId }).catch(() => {})
}

/**
 * The session's composer on affectUI's Chat Composer: the white card with **+**, the permission
 * mode, the model menu and Send over the text, and the gray tray under it: the host, the project
 * and the branch, then the prompt cache and the context. With `mustSwitch`, its agent can no
 * longer go on, so a message goes only once another agent is picked.
 */
export function Composer({
  session,
  agentName: ownName,
  mustSwitch = false,
  swarmWorker,
  top,
}: {
  session: SessionView
  agentName: string
  mustSwitch?: boolean
  /** Active Swarm worker metadata when composing direct messages to a Swarm sub-session. */
  swarmWorker?: SwarmMemberInfo
  /** Rows in the tray above the input: the queue and who is operating. */
  top?: ReactNode
}) {
  const { t, i18n } = useTranslation('composer')
  const { t: tSession } = useTranslation('session')
  const { t: tBots } = useTranslation('bots')
  const trayRef = useTrayFold()
  const sessionId = session.id
  const isBotMain = session.origin === 'bot_main'
  const isSwarmWorker = Boolean(swarmWorker)
  const coordinatorConfig = useSessionView(swarmWorker?.coordinatorSessionId ?? '')?.config
  const workerModel = useMemo(
    () =>
      swarmWorker
        ? resolveSwarmModelLabel(coordinatorConfig, swarmWorker.model ?? session.subagent?.model)
        : null,
    [swarmWorker, coordinatorConfig, session.subagent?.model],
  )
  const workerModelLabel = workerModel
    ? workerModel.detail
      ? `${workerModel.name} · ${workerModel.detail}`
      : workerModel.name
    : null
  const agentWorktree = useSessionsStore((s) =>
    isSwarmWorker ? (s.byId[sessionId]?.agentWorktree ?? null) : null,
  )
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  // A task this conversation started still runs; what is said here goes to this agent alone.
  const taskRunning = useTasksStore((s) => taskFrom(s.summaries, sessionId)?.status === 'running')
  // Workflow suggestion card the user clicked Edit on, while it is still waiting for an answer.
  const editingEntry = useSuggestionsStore((s) => s.editing[sessionId] ?? null)
  const editingCard = useSuggestionsStore((s) =>
    editingEntry ? (s.byId[editingEntry.cardId] ?? null) : null,
  )
  const editingSuggestion =
    editingEntry && editingCard && editingCard.answer.kind === 'waiting'
      ? { card: editingCard, nonce: editingEntry.nonce }
      : null
  // Another agent picked to take the session over with the next message, shown as its own.
  const pending = useAgentSwitchStore((s) => s.pending[sessionId] ?? null)
  // Every agent here is one of the host the session is on.
  const hostId = hostOfSession(session)
  const pendingEntry = useAgentOptionsStore((s) =>
    pending ? optionsOn(s, hostId)[pending.agentId] : undefined,
  )
  const pendingName = useAgentsStore((s) =>
    pending ? agentsOn(s, hostId).byId[pending.agentId]?.name : undefined,
  )
  const pendingConfig = useMemo(
    () =>
      pending
        ? pendingEntry
          ? startConfig(pendingEntry, pending.values, { startMode: true })
          : []
        : null,
    [pending, pendingEntry],
  )
  const root = useRef<HTMLDivElement>(null)
  const railAgents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      const listed = menuAgents(usableAgents(order, byId), true)
      const extra: typeof listed = []
      if (!mustSwitch) {
        const own = byId[session.agentId]
        if (own && !listed.some((a) => a.id === own.id)) extra.push(own)
      }
      if (pending) {
        const target = byId[pending.agentId]
        if (
          target &&
          !listed.some((a) => a.id === target.id) &&
          !extra.some((a) => a.id === target.id)
        ) {
          extra.push(target)
        }
      }
      return extra.length > 0 ? [...extra, ...listed] : listed
    }),
  )
  const pendingAgent = pending?.agentId ?? null
  const pendingKnown = !!pendingEntry && !pendingEntry.provisional
  useEffect(() => {
    // Its modes come with its own defaults, which a session it only resumed did not report.
    if (pendingAgent && !pendingKnown) void readFirstOptions(hostId, pendingAgent)
  }, [hostId, pendingAgent, pendingKnown])
  const agentName = pendingName ?? ownName
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const runningSend = useSettingsStore((s) => s.settings.general.runningSend)
  const agent = useAgentsStore((s) => agentsOn(s, hostId).byId[session.agentId])
  // 待切换智能体（或原智能体已移除）时，套餐限额与账号信息跟随即将接手的目标智能体，避免与新模型错配。
  const limitAgentId = pending?.agentId ?? (mustSwitch ? null : session.agentId)
  const limitAgent = useAgentsStore((s) =>
    limitAgentId ? agentsOn(s, hostId).byId[limitAgentId] : undefined,
  )
  const readings = usePlanReadings()
  const limits = limitAgent ? newestLimits(readings, limitAgent) : undefined
  const steering = isSwarmWorker
    ? !!agent?.capabilities.steering && session.turnStartedAt !== null
    : !!agent?.capabilities.steering
  const steerDefault = steering && runningSend === 'steer'
  // A phone has no keys to name.
  const phone = usePhoneWindow()
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  // The models the agent offers may have changed since the session started.
  useEffect(() => {
    if (!modelMenuOpen || isSwarmWorker) return
    host('sessions.refreshModels', { sessionId }).catch((error: unknown) =>
      console.warn(`Could not read the agent's models again: ${errorMessage(error)}`),
    )
  }, [modelMenuOpen, isSwarmWorker, sessionId])
  const [configError, setConfigError] = useState<string | null>(null)
  const [geminiTrustPrompt, setGeminiTrustPrompt] = useState<{
    optionId: string
    value: string | boolean
  } | null>(null)
  const [trustingGeminiFolder, setTrustingGeminiFolder] = useState(false)
  const { providers: hostProviders } = useAgentProviderConfig(hostId, session.agentId)
  const hasTurns = useThreadsStore((s) => (s.replicas[sessionId]?.state?.order.length ?? 0) > 0)
  const [providerSessionKey, setProviderSessionKey] = useState(sessionId)
  const [providerSwitch, setProviderSwitch] = useState<PendingProviderSwitch | null>(null)
  const [optimisticProvider, setOptimisticProvider] = useState<
    SessionProviderView | null | undefined
  >(undefined)
  const [dismissedPendingNoticeKey, setDismissedPendingNoticeKey] = useState<string | null>(null)
  const [providerDown, setProviderDown] = useState<ProviderDownNoticeState | null>(null)
  const [downDismissedKey, setDownDismissedKey] = useState<string | null>(null)
  const [retryingDown, setRetryingDown] = useState(false)
  const providerReqSeq = useRef(0)
  useEffect(() => {
    // 切换会话时递增请求序号，使旧会话在途的服务商切换回包自然失效。
    providerReqSeq.current += 1
  }, [sessionId])
  if (providerSessionKey !== sessionId) {
    setProviderSessionKey(sessionId)
    setProviderSwitch(null)
    setOptimisticProvider(undefined)
    setDismissedPendingNoticeKey(null)
    setProviderDown(null)
    setDownDismissedKey(null)
    setConfigError(null)
    setGeminiTrustPrompt(null)
    setTrustingGeminiFolder(false)
  }
  const providerNameOf = (providerId: string): string =>
    hostProviders.find((p) => p.id === providerId)?.name ?? providerId
  const providerModelNameOf = (providerId: string, modelId: string): string =>
    hostProviders.find((p) => p.id === providerId)?.models.find((m) => m.id === modelId)?.name ??
    modelId
  const effectiveProvider: SessionProviderView | null = resolveEffectiveProvider({
    optimistic: optimisticProvider,
    pendingProvider: session.pendingProvider,
    localSwitch: providerSwitch,
    sessionProvider: session.provider,
  })
  const outOfCredit = useOutOfCredit(sessionId)
  const rejected = useThreadsStore((s) => endedOnRejection(s.replicas[sessionId]?.state))
  const asked = useThreadsStore((s) => awaitsAnswer(s.replicas[sessionId]?.state))
  // An element picked in the artifact beside this thread goes with the next message.
  const picked = useArtifactsStore((s) =>
    s.paneSelection?.projectPath === session.projectPath ? s.paneSelection : null,
  )
  const beside = useViewStore(
    (s) => picked !== null && artifactShown(s, sessionId, picked.artifactId),
  )
  const selection = beside ? picked : null

  const status = session.status
  // A terminal that has the session open writes to it, so nothing is sent until it lets go.
  const heldOutside = session.heldOutside === true
  const {
    starting,
    waitingBackground,
    activeRunning,
    awaiting,
    idle,
    canSwitchAgent,
    escapeCancels,
    showStopWhenEmpty,
  } = composerRunState({
    status,
    waitingBackground: session.waitingBackground,
    heldOutside,
  })
  const workerCanCancel =
    !isSwarmWorker || Boolean(session.subagent?.canCancel || session.turnStartedAt !== null)
  const effectiveEscapeCancels = escapeCancels && workerCanCancel
  const effectiveShowStopWhenEmpty = showStopWhenEmpty && workerCanCancel
  const folder = useSessionFolder(sessionId) ?? session.projectPath
  const isScratch = useSessionsStore((s) => !!s.byId[sessionId]?.scratch)
  const box = usePromptBox({
    draft: sessionId,
    sessionId,
    projectPath: folder,
    artifactProjectPath: session.projectPath,
    noProject: isScratch,
    hostId,
    disabled: starting,
  })
  const { attachments, artifacts, browserAnnotations, delegateTarget, error, setError } = box
  const canDelegate = canOfferDelegation({
    sessionId,
    parentId: session.parentId,
    origin: session.origin,
    mustSwitch,
    heldOutside,
  })
  const activeDelegate = canDelegate ? delegateTarget : null
  const delegateLiveName = useAgentsStore((s) =>
    activeDelegate ? agentsOn(s, hostId).byId[activeDelegate.agentId]?.name : undefined,
  )
  const delegateName = activeDelegate ? (delegateLiveName ?? activeDelegate.name) : null
  const delegatableCount = useAgentsStore((s) => {
    const hostAgents = agentsOn(s, hostId)
    let count = 0
    for (const id of hostAgents.order) {
      const candidate = hostAgents.byId[id]
      if (candidate && isDelegatableAgentStatus(candidate)) count++
    }
    return count
  })
  const agentsLoaded = useAgentsStore((s) => hostId !== null || s.loaded)
  const delegateDisabled =
    agentsLoaded && delegatableCount === 0 ? t('delegation.noAgents') : undefined
  const [delegating, setDelegating] = useState(false)
  const accountStatus = useAccountStore((s) => s.status)
  const hostsStatus = useHostsStore((s) => s.status)
  const selfName = t('place.thisComputer', isMac ? { context: 'mac' } : {})
  const crossHostTargets = useMemo(
    () =>
      pairedHostTargets({
        accountStatus,
        hostsStatus,
        originHostId: hostId,
        isWebClient: isWeb,
        selfName,
        selfPlatform: isMac ? 'darwin' : 'linux',
      }),
    [accountStatus, hostsStatus, hostId, selfName],
  )
  const crossHostMenu = useMemo(
    () => crossHostMenuState({ canDelegate, targets: crossHostTargets }),
    [canDelegate, crossHostTargets],
  )
  const [crossHostOpen, setCrossHostOpen] = useState(false)
  const [crossHostInitialTask, setCrossHostInitialTask] = useState('')
  const originThread = useThreadsStore((s) =>
    crossHostOpen ? (s.replicas[sessionId]?.state ?? null) : null,
  )
  const originProjectName = useProjectsStore((s) =>
    crossHostOpen && !isScratch
      ? (s.projects.find((project) => project.path === session.projectPath)?.name ?? null)
      : null,
  )
  const originHostName = useMemo(() => {
    if (hostId === null) return hostsStatus?.self.name?.trim() || selfName
    return hostsStatus?.hosts?.find((item) => item.id === hostId)?.name ?? t('place.unknownHost')
  }, [hostId, hostsStatus, selfName, t])
  const originSessionTitle = session.title?.trim() || tSession('sessionReport.agent')
  const originContextPreview = useMemo(
    () =>
      crossHostOpen
        ? buildOriginContextPreview(originThread, {
            sessionTitle: originSessionTitle,
            projectName: originProjectName,
          })
        : '',
    [crossHostOpen, originThread, originSessionTitle, originProjectName],
  )
  const openCrossHostDialog = () => {
    if (starting) return
    const raw = box.editor.current?.text() ?? box.source.text
    setCrossHostInitialTask(serializeComposerQuotes(raw, draftQuotes(sessionId)))
    setCrossHostOpen(true)
  }
  /** Whether a message can go now, as it is or into the queue. */
  const can = (holds: boolean, blocked: AttachmentsBlock | null) => ({
    canDelegateSend:
      activeDelegate !== null && !starting && !heldOutside && !delegating && holds && !blocked,
    // 在 auth_required / failed 停滞态下仍禁止直接向失效智能体发送消息，但已暂存换智能体或跨服务商交接时放行发送。
    canSend:
      (idle
        ? !mustSwitch || pending !== null
        : canSwitchAgent &&
          (pending !== null || (!mustSwitch && providerSwitch?.mode === 'handoff'))) &&
      holds &&
      !blocked,
    // During an active turn the primary shortcut queues or steers by setting; while idle-waiting
    // on background work, follow-ups go straight into the session via `sessions.queue`.
    canQueue:
      (activeRunning || (waitingBackground && !heldOutside)) &&
      holds &&
      !blocked &&
      pending === null &&
      !mustSwitch,
  })
  // Comments on passages go with the message, so with one, Send works on an empty box.
  const commented = useReplyComments(sessionId).length > 0
  // Read as values, so typing renders the composer only when one of them changes.
  const holdsMessage =
    useBoxText(box, (text) => hasMessage(text, attachments, artifacts, browserAnnotations)) ||
    commented
  const blockedBy = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const blocked = blockedBy === null ? null : attachmentsBlock(attachments, box.source.text)
  const leadingBotHandle = useBoxText(box, (text) =>
    isBotMain || isSwarmWorker ? null : (parseLeadingBotMention(text)?.handle ?? null),
  )
  const mentionedBot = useMemo(
    () =>
      !activeDelegate && leadingBotHandle
        ? botByHandle(botsById, leadingBotHandle, { homes: botHomes, preferredHostId: hostId })
        : null,
    [activeDelegate, leadingBotHandle, botsById, botHomes, hostId],
  )
  const { canDelegateSend, canSend, canQueue } = can(holdsMessage, blocked)
  // Starting a message, not opening the session with a draft in it, attaches a closed session.
  const held = useRef(holdsMessage)
  useEffect(() => {
    const began = holdsMessage && !held.current
    held.current = holdsMessage
    if (
      began &&
      status === 'closed' &&
      !isSwarmWorker &&
      !heldOutside &&
      !pending &&
      !mustSwitch &&
      !activeDelegate
    ) {
      attachWhileTyping(sessionId)
    }
  }, [
    holdsMessage,
    status,
    isSwarmWorker,
    heldOutside,
    pending,
    mustSwitch,
    activeDelegate,
    sessionId,
  ])
  // The message as a key comes, from the editor itself, which a render may not have caught up with.
  const live = () => {
    const text = box.editor.current?.text() ?? box.source.text
    const holds =
      hasMessage(text, attachments, artifacts, browserAnnotations) ||
      commentsOf(sessionId).length > 0
    return { holds, ...can(holds, attachmentsBlock(attachments, text)) }
  }
  // Why the send key does nothing now, for the line under the box.
  const unsendable =
    mustSwitch && !pending
      ? tSession('newSession.chooseAgentFirst')
      : starting
        ? t('prompt.waitForStart', { agent: agentName })
        : (blocked?.message ?? null)
  const primaryKey = sendKey === 'enter' ? 'Enter' : 'Mod+Enter'
  const secondaryKey = sendKey === 'enter' ? 'Mod+Enter' : 'Mod+Shift+Enter'
  const queueKey = steerDefault ? secondaryKey : primaryKey
  const steerKey = steerDefault ? primaryKey : secondaryKey
  // `/btw` side chat only exists where SidePanelArea is mounted (not Bot chats), while Swarm
  // mounts in both SidePanelArea and BotWorkbench's Swarm drawer.
  const sidePanelAvailable = useViewStore(
    (s) => !isBotMain && s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  const swarmPaneAvailable = sidePanelAvailable || isBotMain
  const sideOn = sidePanelAvailable && session.sideChat !== undefined
  const swarm = useSwarmContext(sessionId)
  const isSwarmBoardDraft = useBoxText(box, isSwarmBoardCommand)
  const builtin = useMemo(
    () => builtinCommands(sideOn, t, { hasSwarm: swarmPaneAvailable && swarm.hasSwarm }),
    [sideOn, t, swarmPaneAvailable, swarm.hasSwarm],
  )
  const commands = useSlashCommands(hostId, builtin, session.commands)
  // Intercept `/swarm board` locally to open the Swarm pane without sending it to the model.
  const openSwarmBoardLocally = (): boolean => {
    if (!swarmPaneAvailable) return false
    const raw = box.editor.current?.text() ?? box.source.text
    if (!isSwarmBoardCommand(raw)) return false
    if (!swarm.hasSwarm) {
      toast(t('slash.swarmBoardEmpty'), undefined, { tone: 'info' })
      return true
    }
    box.take()
    swarm.openSwarmPane()
    toast(t('slash.swarmBoardOpened'), undefined, { tone: 'info' })
    return true
  }
  const askBeside = (): boolean => {
    if (!sideOn) return false
    const raw = box.editor.current?.text() ?? box.source.text
    const question = sideQuestionOf(serializeComposerQuotes(raw, draftQuotes(sessionId)))
    if (question === null) return false
    if (attachments.length > 0 || artifacts.length > 0 || browserAnnotations.length > 0) {
      setError(t('attachments.sideNoAttachments'))
      return true
    }
    const taken = box.take()
    openSideChat(sessionId)
    if (question !== '') {
      const override = sideOverride(sessionId)
      const askOverrides = {
        ...(override.model ? { model: override.model } : {}),
        ...(override.effort ? { effort: override.effort } : {}),
        ...(override.fast !== null ? { fast: override.fast } : {}),
      }
      askSide(
        sessionId,
        question,
        null,
        override.agentId ?? undefined,
        undefined,
        undefined,
        Object.keys(askOverrides).length > 0 ? askOverrides : undefined,
      ).catch((reason: unknown) => box.restore(taken)(reason))
    }
    return true
  }
  const stash = usePromptStash({ box, hostId, disabled: starting })
  const add = useAddMenu({
    box,
    agentName,
    commands,
    onStash: stash.stashCurrent,
    canStash: stash.canStash,
    ...(canDelegate ? { onDelegate: box.openDelegatePicker, delegateDisabled } : {}),
    ...(crossHostMenu.visible
      ? {
          onCrossHostDelegate: openCrossHostDialog,
          crossHostDelegateDisabled: crossHostMenu.disabled
            ? t('crossHostDelegation.allOffline')
            : undefined,
        }
      : {}),
    ...(sideOn ? { onSideChat: () => openSideChat(sessionId) } : {}),
  })

  // An agent that is gone takes no settings; the one picked to carry on shows its own.
  const config = pendingConfig ?? (mustSwitch ? [] : session.config)
  const mode = config.find((o): o is SelectOption => o.category === 'mode' && isSelect(o))
  const model = config.find((o): o is SelectOption => o.category === 'model' && isSelect(o))
  const rawEffort = config.find(
    (o): o is SelectOption => o.category === 'thought_level' && isSelect(o),
  )
  const activeEffortAgentId = pending?.agentId ?? (mustSwitch ? null : session.agentId)
  const activeEffortProvider = pending ? (pending.provider ?? null) : effectiveProvider
  const activeEffortOptions = useAgentOptionsStore((s) =>
    activeEffortAgentId ? optionsOn(s, hostId)[activeEffortAgentId] : undefined,
  )
  const effort = useMemo<SelectOption | undefined>(() => {
    if (!activeEffortAgentId) return rawEffort
    const harnessId = harnessOf(activeEffortAgentId)
    const providerRecord = activeEffortProvider
      ? hostProviders.find((p) => p.id === activeEffortProvider.providerId)
      : undefined
    const effortOptId = providerEffortOptionId(harnessId)
    const pendingPicked =
      pending && effortOptId && typeof pending.values[effortOptId] === 'string'
        ? (pending.values[effortOptId] as string)
        : undefined
    return resolveProviderEffortOption({
      harnessId,
      providerView: activeEffortProvider,
      providerRecord,
      knownLevels: activeEffortOptions?.levels,
      fallbackOption: rawEffort,
      pickedValue: pendingPicked,
    })
  }, [
    activeEffortAgentId,
    activeEffortProvider,
    hostProviders,
    activeEffortOptions?.levels,
    rawEffort,
    pending,
  ])
  const summaryModel = useSessionsStore((s) => s.byId[sessionId]?.model ?? null)
  const limitModel =
    model ?? (pending || mustSwitch ? undefined : modelOptionForValue(undefined, summaryModel))
  const now = useNow()
  // A used-up window of another model does not hold this session back.
  const modelLimits = limitsForModel(limits ?? [], limitModel)
  const heldLimit = holdingLimit(limits ?? [], limitModel, now)
  const reached = heldLimit?.reached ? heldLimit.limit : undefined
  // 待切换智能体或必须切换时，不沿用旧智能体上次回合留下的限额自动续跑倒计时。
  const continuesAt = useSessionsStore((s) => {
    if (pending || mustSwitch) return undefined
    const turn = s.byId[sessionId]?.lastTurn
    return turn?.reason === 'limit' ? turn.continuesAt : undefined
  })
  const others = config.filter(
    (o): o is SelectOption =>
      isSelect(o) && o !== mode && o !== model && o !== rawEffort && o.category !== 'model_config',
  )
  const leftOthers = others.filter((o) => o.category === 'other')
  const rightOthers = others.filter((o) => o.category !== 'other')

  const setLiveOption: Select = (optionId, value) => {
    setConfigError(null)
    setGeminiTrustPrompt(null)
    return host('sessions.setConfigOption', { sessionId, optionId, value }).then(
      () => true,
      (e: unknown) => {
        const message = errorMessage(e)
        if (harnessOf(session.agentId) === 'gemini' && isGeminiUntrustedFolderError(message)) {
          setGeminiTrustPrompt({ optionId, value })
          return false
        }
        setConfigError(message)
        return false
      },
    )
  }

  const handleTrustGeminiFolder = async (): Promise<void> => {
    const prompt = geminiTrustPrompt
    if (!prompt || trustingGeminiFolder) return
    setTrustingGeminiFolder(true)
    setConfigError(null)
    const targetModeName =
      mode?.choices.find((choice) => choice.value === String(prompt.value))?.name ??
      String(prompt.value)
    try {
      const result = await host('sessions.trustGeminiFolder', {
        sessionId,
        optionId: prompt.optionId,
        value: prompt.value,
      })
      setGeminiTrustPrompt(null)
      if (result.pending) {
        toast(t('geminiTrust.trustedPending'))
      } else if (result.modeApplied) {
        toast(t('geminiTrust.trustedSwitched', { mode: targetModeName }))
      } else {
        toast(t('geminiTrust.trusted'))
      }
    } catch (e: unknown) {
      setGeminiTrustPrompt(null)
      setConfigError(errorMessage(e))
    } finally {
      setTrustingGeminiFolder(false)
    }
  }

  const set: Select = (optionId, value) => {
    setConfigError(null)
    if (pending) {
      updatePendingSwitch(sessionId, { values: { ...pending.values, [optionId]: value } })
      return Promise.resolve(true)
    }
    return setLiveOption(optionId, value)
  }
  const ownBot = isBotMain && session.bot ? botsById[session.bot.botId] : undefined
  const botName = isBotMain ? (ownBot?.name ?? session.bot?.botName ?? '') : ''
  const botChat = ownBot ? botChatOfSession(ownBot, sessionId) : null
  // Bot 对话复用原生权限模式选择器；外部群聊按入口上限置灰，并在菜单底部提示资源/入口护栏。
  const botCeiling = ownBot ? botChatCeiling(ownBot, botChat) : 'full'
  const botOutside = isBotOutsideChat(botChat)
  const modeAgentId = pending?.agentId ?? session.agentId
  const botModeOptions =
    isBotMain && ownBot
      ? {
          ...(botCeiling !== 'full'
            ? {
                isDisabled: (choice: string) =>
                  !botModeAllowedByCeiling(modeAgentId, choice, botCeiling),
              }
            : {}),
          foot:
            botOutside && botCeiling !== 'full' ? (
              <span className="mt-1 block border-t border-(--border-subtle) pt-1.5">
                {tBots('chats.modeNoteGroup', { level: tBots(`grants.levels.${botCeiling}`) })}{' '}
                <button
                  type="button"
                  className="ui-ccc__menu-link underline decoration-(--border-strong) underline-offset-2"
                  onClick={() => openBotManage(ownBot.id, 'triggers')}
                >
                  {tBots('chats.modeNoteGroupLink')}
                </button>
                {tBots('chats.modeNoteEnd')}
              </span>
            ) : (
              <span className="mt-1 block border-t border-(--border-subtle) pt-1.5">
                {tBots('chats.modeNote')}{' '}
                <button
                  type="button"
                  className="ui-ccc__menu-link underline decoration-(--border-strong) underline-offset-2"
                  onClick={() => openBotManage(ownBot.id, 'access')}
                >
                  {tBots('chats.modeNoteLink')}
                </button>
                {tBots('chats.modeNoteEnd')}
              </span>
            ),
        }
      : undefined
  const modeControl = useModeControl(mode, set, botModeOptions)

  // A session shown, started or done with its turn focuses its composer, in the pane in focus
  // only, when the focus is nowhere else, as after New session's composer gave way to it.
  const focused = usePane()?.focused ?? true
  const ready = status === 'ready'
  useEffect(() => {
    // A phone raises its keyboard only when the box is tapped.
    if (!focused || starting || phone) return
    if (document.activeElement === document.body) box.editor.current?.focus()
  }, [starting, ready, focused, box.editor, phone])

  // Clicking Edit on a workflow card brings the composer into view, focuses it and pulses its ring.
  const editingNonce = editingSuggestion?.nonce ?? 0
  useEffect(() => {
    if (editingNonce === 0) return
    const el = root.current
    if (!el) return
    delete el.dataset.attention
    let timer = 0
    const frame = requestAnimationFrame(() => {
      el.dataset.attention = ''
      el.scrollIntoView({ block: 'nearest' })
      box.editor.current?.focus()
      timer = window.setTimeout(() => {
        delete el.dataset.attention
      }, 680)
    })
    return () => {
      cancelAnimationFrame(frame)
      if (timer) window.clearTimeout(timer)
      delete el.dataset.attention
    }
  }, [editingNonce, box.editor])

  // Hand off messages starting with @handle in a normal session directly to the matching Bot,
  // carrying any workspace file/folder references, browser annotations, and artifacts attached to
  // the same message.
  const handoffToBot = (): boolean => {
    if (isBotMain || isSwarmWorker) return false
    const raw = box.editor.current?.text() ?? box.source.text
    const parsed = parseLeadingBotMention(serializeComposerQuotes(raw, draftQuotes(sessionId)))
    if (!parsed) return false
    const botsState = useBotsStore.getState()
    const target = botByHandle(botsState.byId, parsed.handle, {
      homes: botsState.homes,
      preferredHostId: hostId,
    })
    if (!target) return false
    const hasResources =
      attachments.length > 0 || artifacts.length > 0 || browserAnnotations.length > 0
    if (!parsed.body && !hasResources) return false
    const taken = box.take()
    const resources = taken.held.flatMap((item) => {
      const att = item.attachment
      if (!att || (att.type !== 'file' && att.type !== 'folder')) return []
      const rawFilePath = att.uri ? fileUrlPath(att.uri, hostPlatform()) : null
      const displayPath =
        rawFilePath && folder
          ? relativePath(rawFilePath, hostPath(folder)).replace(/\\/g, '/')
          : rawFilePath || item.name
      return [{ path: displayPath, folder: att.type === 'folder' }]
    })
    const withResources = formatBotHandoffResources(parsed.body, resources)
    const withBrowser = formatBrowserAnnotationsPrompt(withResources, taken.browserAnnotations)
    const handoffText = formatAttachedArtifactsPrompt(withBrowser, taken.artifacts)
    useBotsStore
      .getState()
      .handoff({
        botId: target.id,
        sessionId,
        text: handoffText,
        ...(session.title ? { contextSummary: session.title } : {}),
      })
      .then(() => {
        toast(tBots('handoff.sent', { name: target.name, handle: target.handle }), undefined, {
          tone: 'success',
        })
      })
      .catch((reason: unknown) => {
        box.restore(taken)(reason)
      })
    return true
  }

  const turnBusy = activeRunning || waitingBackground
  const hasPendingModelSwitch = Boolean(
    model?.pending || session.pendingProvider || optimisticProvider !== undefined,
  )
  const effectiveSteerDefault = steerDefault && !hasPendingModelSwitch

  const showBlockedHandoffToast = (reason: ProviderHandoffReason, targetLabel: string): void => {
    const keys = runningHandoffToastKeys(reason)
    toast(t(keys.titleKey), undefined, {
      tone: 'warning',
      description: t(keys.bodyKey, { target: targetLabel }),
      duration: 6000,
    })
  }

  // Both go through the host's queue, which sends at once when the session is free; a message
  // with a selected delegation recipient spawns a child session directly; a message that hands the
  // session to another agent goes as that agent's first turn.
  const send = (now = { canDelegateSend, canSend, canQueue }) => {
    if (openSwarmBoardLocally()) return
    if (activeDelegate) {
      if (now.canDelegateSend) delegateNow()
      return
    }
    if (askBeside()) return
    if (handoffToBot()) return
    if (pending && now.canSend) handOver()
    else if (providerSwitch?.mode === 'handoff') {
      if (now.canSend) {
        providerHandoffNow()
      } else {
        // 空闲态暂存的交接若在发送瞬间遇到会话进入运行中，明确提示拦截而非静默排进旧会话。
        const targetLabel = providerSwitch.targetModel
          ? `${providerSwitch.targetProviderName} · ${providerSwitch.targetModel}`
          : providerSwitch.targetProviderName
        showBlockedHandoffToast(providerSwitch.reason ?? 'official-boundary', targetLabel)
      }
    } else if (now.canSend || now.canQueue) {
      queue(
        now.canQueue && !waitingBackground && effectiveSteerDefault,
        now.canSend || waitingBackground,
      )
    }
  }
  const blockedEnter = useBlockedEnter({
    reason: unsendable,
    waiting: unsendable !== null && unsendable === blocked?.message && blocked.adding,
    source: box.source,
    attachments,
    send: () => send(live()),
  })

  // The comments stay in the composer until the message is sent, and with it when it fails.
  const takeContent = () => {
    const taken = box.take()
    const expandedPrompt = serializeComposerQuotes(taken.prompt, taken.quotes)
    const withSessions = serializeSessionMentionsPrompt(expandedPrompt, taken.sessionMentions)
    const comments = commentsOf(sessionId)
    keepComments(sessionId)
    const withBrowser = formatBrowserAnnotationsPrompt(withSessions, taken.browserAnnotations)
    const withArtifacts = formatAttachedArtifactsPrompt(withBrowser, taken.artifacts)
    const sent = selection && expandedPrompt.trim() ? selection : null
    const prompt = sent ? selectionPrompt(withArtifacts, sent) : withArtifacts
    if (sent) setPaneSelection(null)
    const text = commentsMessage(comments, prompt)
    // How the message reads in the queue: the count, then the text or else the first comment.
    const summary =
      comments.length > 0
        ? {
            count: comments.length,
            text: (expandedPrompt.trim() || comments[0]!.comment).slice(0, QUEUED_COMMENTS_TEXT),
          }
        : null
    const content: UserContent[] = [
      ...(text.trim() ? [{ type: 'text' as const, text }] : []),
      ...attachmentContent(taken.held),
      // A terminal, tab or device the text mentions goes with it, which lets the agent use it.
      ...surfaceRefs(taken.prompt, mentionResolver([], null, mentionSurfacesOf(sessionId))).map(
        (ref) => ({
          type: 'ref' as const,
          ref,
        }),
      ),
      // An item of a plugin the text mentions goes with it, and its content is read as it is sent.
      ...pluginRefs(taken.prompt, mentionResolver([], null, NO_SURFACES, taken.mentions)).map(
        (ref) => ({
          type: 'ref' as const,
          ref: { kind: 'plugin' as const, ...ref },
        }),
      ),
    ]
    const commentIds = comments.map((c) => c.id)
    return { taken, sent, content, commentIds, summary }
  }

  // The background work the session's agent would stop by switching, while the user is asked.
  const [switchWork, setSwitchWork] = useState<WorkItem[] | null>(null)
  const checkingSwitch = useRef(false)
  const handOver = () => {
    if (!pending || checkingSwitch.current) return
    checkingSwitch.current = true
    void runningWorkOf([sessionId]).then((work) => {
      checkingSwitch.current = false
      // A turn or a request in wait already keeps the message from going; sub-sessions go on.
      const items = work
        .filter((item) => item.sessionId === sessionId)
        .flatMap((item) => workItems(item, true))
      if (items.length > 0) setSwitchWork(items)
      else switchNow()
    })
  }

  // Reads the pending switch again: the user may have changed it while the work was read.
  const switchNow = () => {
    const now = useAgentSwitchStore.getState().pending[sessionId]
    if (!now) return
    const { taken, sent, content, commentIds } = takeContent()
    const trackedId = trackComposerSend(sessionId, { taken, content, hostId })
    useSuggestionsStore.getState().stopEditing(sessionId)
    const releaseSuggestion = suppressSuggestion(sessionId)
    const options = Object.keys(now.values).length > 0 ? { options: now.values } : {}
    const language = i18n.language || undefined
    host('sessions.switchAgent', {
      sessionId,
      agentId: now.agentId,
      content,
      ...options,
      ...(now.provider !== undefined ? { provider: now.provider } : {}),
      ...(now.summarize ? { summarize: true } : {}),
      ...(language ? { language } : {}),
    })
      .then(() => {
        releaseSuggestion(false)
        setPendingSwitch(sessionId, null)
        setProviderSwitch(null)
        removeComments(sessionId, commentIds)
      })
      .catch((reason: unknown) => {
        untrackComposerSend(sessionId, trackedId)
        releaseSuggestion(true)
        if (sent) setPaneSelection(sent)
        captureProviderDownError(reason)
        box.restore(taken)(reason)
      })
  }

  const captureProviderDownError = (reason: unknown): void => {
    const message = errorMessage(reason)
    const active = effectiveProvider ?? session.provider ?? null
    if (!active) return
    const record = hostProviders.find((p) => p.id === active.providerId)
    if (
      record?.isLocal &&
      (isProviderUnreachable(record) || /ECONNREFUSED|connect\s+failed|unreachable/i.test(message))
    ) {
      setProviderDown({
        kind: 'local-proxy',
        providerId: record.id,
        providerName: record.name,
        message,
      })
    }
  }

  const providerHandoffNow = () => {
    if (!providerSwitch || providerSwitch.mode !== 'handoff') return
    const { taken, sent, content, commentIds } = takeContent()
    const trackedId = trackComposerSend(sessionId, { taken, content, hostId })
    useSuggestionsStore.getState().stopEditing(sessionId)
    const releaseSuggestion = suppressSuggestion(sessionId)
    const language = i18n.language || undefined
    const targetProvider: SessionProviderView | null =
      providerSwitch.target.kind === 'provider'
        ? {
            providerId: providerSwitch.target.providerId,
            protocol: providerSwitch.target.protocol,
            model: providerSwitch.targetModel,
          }
        : null
    const options =
      targetProvider === null && model && providerSwitch.targetModel
        ? { options: { [model.id]: providerSwitch.targetModel } }
        : {}
    host('sessions.switchAgent', {
      sessionId,
      agentId: session.agentId,
      content,
      provider: targetProvider,
      ...options,
      ...(language ? { language } : {}),
    })
      .then(() => {
        releaseSuggestion(false)
        setProviderSwitch(null)
        setProviderDown(null)
        removeComments(sessionId, commentIds)
      })
      .catch((reason: unknown) => {
        untrackComposerSend(sessionId, trackedId)
        releaseSuggestion(true)
        if (sent) setPaneSelection(sent)
        captureProviderDownError(reason)
        box.restore(taken)(reason)
      })
  }

  const handleSelectProvider = (selection: ProviderModelSelection): void => {
    setConfigError(null)
    setProviderDown(null)
    const currentView = session.provider ?? null
    const currentProtocol =
      currentView?.protocol ??
      (() => {
        if (!currentView) return 'anthropic' as const
        const rec = hostProviders.find((p) => p.id === currentView.providerId)
        const protocol = rec
          ? routeUpstreamProtocol(resolveProviderRoute(harnessOf(session.agentId), rec))
          : null
        return protocol ?? ('anthropic' as const)
      })()
    const previousTarget = currentView
      ? ({
          kind: 'provider',
          providerId: currentView.providerId,
          protocol: currentProtocol,
          model: currentView.model,
        } as const)
      : ({ kind: 'official' } as const)
    const previousModelValue = currentView ? currentView.model : model ? String(model.value) : ''
    const nextView: SessionProviderView | null =
      selection.provider && selection.protocol
        ? {
            providerId: selection.provider.id,
            protocol: selection.protocol,
            model: selection.modelId,
          }
        : null
    const target = nextView
      ? ({
          kind: 'provider',
          providerId: nextView.providerId,
          protocol: selection.protocol!,
          model: nextView.model,
        } as const)
      : ({ kind: 'official' } as const)
    const officialLabel =
      agent?.account && agent.account.kind !== 'none' && agent.account.label
        ? agent.account.label
        : t('providers.officialGroup')
    const targetProviderName = selection.provider ? selection.provider.name : officialLabel
    const targetLabel = selection.modelName
      ? `${targetProviderName} · ${selection.modelName}`
      : targetProviderName

    const decision = decideProviderSelection({
      turnBusy,
      sessionProvider: currentView,
      nextProvider: nextView,
      mode: selection.mode,
    })

    if (decision.action === 'block-handoff') {
      showBlockedHandoffToast(decision.reason, targetLabel)
      return
    }

    if (decision.action === 'cancel-pending' || decision.action === 'queue-provider') {
      const reqSeq = ++providerReqSeq.current
      const sameProtocol = decision.action === 'queue-provider' ? decision.sameProtocol : false
      setProviderSwitch(null)
      setDismissedPendingNoticeKey(null)
      setOptimisticProvider(nextView)
      void host('sessions.setProvider', {
        sessionId,
        provider: nextView,
        sameProtocol,
      })
        .then(() => {
          if (nextView === null && model && selection.modelId) {
            return set(model.id, selection.modelId)
          }
          return true
        })
        .catch((e: unknown) => {
          const msg = errorMessage(e)
          setConfigError(msg)
          toast(msg, undefined, { tone: 'warning', duration: 6000 })
        })
        .finally(() => {
          if (providerReqSeq.current === reqSeq) setOptimisticProvider(undefined)
        })
      return
    }

    if (decision.action === 'apply-in-place') {
      const reqSeq = ++providerReqSeq.current
      setProviderSwitch(null)
      setOptimisticProvider(nextView)
      void host('sessions.setProvider', {
        sessionId,
        provider: nextView,
        sameProtocol: false,
      })
        .then(() => {
          if (nextView === null && model && selection.modelId) {
            return set(model.id, selection.modelId)
          }
          return true
        })
        .catch((e: unknown) => setConfigError(errorMessage(e)))
        .finally(() => {
          if (providerReqSeq.current === reqSeq) setOptimisticProvider(undefined)
        })
      return
    }

    if (decision.action === 'apply-same-protocol') {
      const reqSeq = ++providerReqSeq.current
      const nextNotice: PendingProviderSwitch = {
        target,
        targetProviderName,
        targetModel: nextView ? nextView.model : selection.modelName,
        mode: 'same-protocol',
        previousTarget,
        previousModelValue,
      }
      setProviderSwitch(nextNotice)
      setOptimisticProvider(nextView)
      void host('sessions.setProvider', {
        sessionId,
        provider: nextView,
        sameProtocol: true,
      })
        .then(() => {
          if (nextView === null && model && selection.modelId) {
            return set(model.id, selection.modelId)
          }
          return true
        })
        .catch((e: unknown) => {
          if (providerReqSeq.current === reqSeq) setProviderSwitch(null)
          setConfigError(errorMessage(e))
        })
        .finally(() => {
          if (providerReqSeq.current === reqSeq) setOptimisticProvider(undefined)
        })
      return
    }

    setProviderSwitch({
      target,
      targetProviderName,
      targetModel: nextView ? nextView.model : selection.modelName,
      mode: 'handoff',
      reason: decision.reason,
      previousTarget,
      previousModelValue,
    })
  }

  const handleUndoProviderSwitch = (): void => {
    if (session.pendingProvider) {
      const reqSeq = ++providerReqSeq.current
      const prevView = session.provider ?? null
      setProviderSwitch(null)
      setDismissedPendingNoticeKey(null)
      setOptimisticProvider(prevView)
      void host('sessions.setProvider', {
        sessionId,
        provider: prevView,
        sameProtocol: false,
      })
        .then(() => {
          if (prevView === null && model?.pending) {
            return set(model.id, String(model.value))
          }
          return true
        })
        .catch((e: unknown) => setConfigError(errorMessage(e)))
        .finally(() => {
          if (providerReqSeq.current === reqSeq) setOptimisticProvider(undefined)
        })
      return
    }
    const current = providerSwitch
    if (!current) return
    setProviderSwitch(null)
    if (current.mode === 'same-protocol') {
      const prevView: SessionProviderView | null =
        current.previousTarget.kind === 'provider'
          ? {
              providerId: current.previousTarget.providerId,
              protocol: current.previousTarget.protocol,
              model: current.previousTarget.model,
            }
          : null
      void host('sessions.setProvider', {
        sessionId,
        provider: prevView,
        sameProtocol: true,
      }).catch((e: unknown) => setConfigError(errorMessage(e)))
    }
  }

  // Spawns a delegated child session directly on the host, bypassing the current session's agent.
  const delegateNow = () => {
    if (!activeDelegate || delegating) return
    const { taken, sent, content, commentIds } = takeContent()
    const target = taken.delegateTarget
    if (!target) return
    setDelegating(true)
    useSuggestionsStore.getState().stopEditing(sessionId)
    const releaseSuggestion = suppressSuggestion(sessionId)
    const language = i18n.language || undefined
    host('sessions.delegate', {
      sessionId,
      agentId: target.agentId,
      content,
      ...(language ? { language } : {}),
    })
      .then((child) => {
        releaseSuggestion(false)
        removeComments(sessionId, commentIds)
        useSessionsStore.getState().upsert(child)
      })
      .catch((reason: unknown) => {
        releaseSuggestion(true)
        if (sent) setPaneSelection(sent)
        box.restore(taken)(reason)
      })
      .finally(() => {
        setDelegating(false)
      })
  }

  // Picking a model of another agent queues a pending agent switch; picking the session's own agent undoes it.
  const handlePickModel = ({
    agentId: targetAgentId,
    modelValue,
    modelOptionId,
    pendingOptions,
  }: UnifiedModelPick) => {
    setDraftDelegateTarget(sessionId, null)
    if (targetAgentId === session.agentId && !mustSwitch) {
      setPendingSwitch(sessionId, null)
      for (const [optId, optVal] of Object.entries(pendingOptions)) {
        const cur = session.config.find((o) => o.id === optId)
        if (!cur || cur.value !== optVal) void setLiveOption(optId, optVal)
      }
      const own = session.config.find((o) => o.category === 'model')
      if (own && modelValue !== null && modelValue !== own.value) {
        void setLiveOption(own.id, modelValue)
      }
      return
    }
    setProviderSwitch(null)
    const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[targetAgentId]
    const modelId = modelOptionId ?? entry?.config.find((o) => o.category === 'model')?.id
    const values: Record<string, string | boolean> = {
      ...pendingOptions,
      ...(modelId && modelValue !== null ? { [modelId]: modelValue } : {}),
    }
    setPendingSwitch(sessionId, {
      agentId: targetAgentId,
      values,
      summarize: pending?.summarize ?? false,
    })
  }

  const handleUnifiedProvider = (
    targetAgentId: AgentId,
    selection: ProviderModelSelection,
    pendingOptions: Record<string, string | boolean>,
  ): void => {
    setDraftDelegateTarget(sessionId, null)
    if (targetAgentId === session.agentId && !mustSwitch) {
      if (pending) {
        setPendingSwitch(sessionId, null)
        for (const [optId, optVal] of Object.entries(pendingOptions)) {
          const cur = session.config.find((o) => o.id === optId)
          if (!cur || cur.value !== optVal) void setLiveOption(optId, optVal)
        }
      }
      handleSelectProvider(selection)
      return
    }
    setProviderSwitch(null)
    const nextView: SessionProviderView | null =
      selection.provider && selection.protocol
        ? {
            providerId: selection.provider.id,
            protocol: selection.protocol,
            model: selection.modelId,
          }
        : null
    const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[targetAgentId]
    const modelId = entry?.config.find((o) => o.category === 'model')?.id
    if (pending && pending.agentId === targetAgentId) {
      updatePendingSwitch(sessionId, {
        provider: nextView,
        ...(nextView === null && modelId
          ? { values: { ...pending.values, [modelId]: selection.modelId } }
          : {}),
      })
      return
    }
    setPendingSwitch(sessionId, {
      agentId: targetAgentId,
      values: {
        ...pendingOptions,
        ...(nextView === null && modelId ? { [modelId]: selection.modelId } : {}),
      },
      provider: nextView,
      summarize: pending?.summarize ?? false,
    })
  }

  /** With `shown`, the session is free, so the message shows in the thread as it goes. */
  const queue = (steer: boolean, shown = false) => {
    const { taken, sent, content, commentIds, summary } = takeContent()
    const trackedId = trackComposerSend(sessionId, {
      taken,
      content,
      hostId,
      queuedItemId: shown ? null : 'pending',
    })
    useSuggestionsStore.getState().stopEditing(sessionId)
    const unshow = shown ? showSending(sessionId, content) : null
    const releaseSuggestion = shown ? null : suppressSuggestion(sessionId)
    const language = i18n.language || undefined
    host('sessions.queue', {
      sessionId,
      content,
      ...(summary ? { comments: summary } : {}),
      ...(language ? { language } : {}),
    })
      .then(({ itemId }) => {
        markComposerSendQueued(sessionId, trackedId, itemId ?? null)
        removeComments(sessionId, commentIds)
        releaseSuggestion?.(false)
        // 仅在消息立即发送而非排队等待时清掉空闲同协议提示，避免运行中排队发送冲掉预约展示。
        if (!itemId && providerSwitch?.mode === 'same-protocol') setProviderSwitch(null)
        setProviderDown(null)
        // It waits in the queue after all, which shows it there.
        if (itemId) unshow?.()
        // Once queued, a failed steer leaves the message in the queue, not lost.
        if (steer && itemId) {
          host('sessions.steer', { sessionId, itemId })
            .then(() => markComposerSendQueued(sessionId, trackedId, null))
            .catch((e: unknown) => setError(errorMessage(e)))
        }
      })
      .catch((reason: unknown) => {
        untrackComposerSend(sessionId, trackedId)
        unshow?.({ restoreSuggestion: true })
        releaseSuggestion?.(true)
        if (sent) setPaneSelection(sent)
        captureProviderDownError(reason)
        box.restore(taken)(reason)
      })
  }

  const cancel = () => {
    cancelTurnWithRestore({
      sessionId,
      hostId,
      projectPath: folder,
      sessionActive: activeRunning,
      liveText: box.editor.current?.text() ?? box.source.text,
      onError: (e) => setError(errorMessage(e)),
    })
  }

  const sendQueuedNow = (item: QueuedPrompt) => {
    const request = runQueuedSendNow(sessionId, item.id, () =>
      host('sessions.sendNow', { sessionId, itemId: item.id }),
    )
    if (!request) return
    setError(null)
    request.catch((e: unknown) => setError(errorMessage(e)))
  }

  // Add and send in the selection box sends what this composer holds, the new comment included.
  const paneId = usePane()?.paneId ?? null
  const sendFromReply = useEffectEvent(() => {
    const now = live()
    if (now.canDelegateSend || now.canSend || now.canQueue) send(now)
  })
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'send-composer' || event.sessionId !== sessionId) return
        if (event.paneId === null || event.paneId === paneId) sendFromReply()
      }),
    [sessionId, paneId],
  )

  // A step asked for and not yet reported, so quick presses keep stepping from it.
  const stepped = useRef<Record<string, { from: string | undefined; to: string }>>({})
  const effortReported =
    effort?.pending?.value ?? (effort?.value === undefined ? undefined : String(effort.value))
  useEffect(() => {
    if (!effort) return
    const asked = stepped.current[effort.id]
    if (asked && asked.from !== effortReported) delete stepped.current[effort.id]
  }, [effort, effortReported])
  // Shift+Tab steps through the permission modes and Alt+E through the effort levels.
  const cycle = (category: 'mode' | 'thought_level') => {
    if (category === 'mode') {
      if (!mode) return false
      return modeControl.onApprovalCycle ? modeControl.onApprovalCycle() : true
    }
    const option = effort
    if (!option?.choices?.length) return false
    const reported =
      option.pending?.value ?? (option.value === undefined ? undefined : String(option.value))
    const asked = stepped.current[option.id]
    const current = asked && asked.from === reported ? asked.to : reported
    const levels = dialStops(option, current)
    const next = nextChoice(levels.stops, levels.shown)
    if (next === undefined || next === current) return true
    stepped.current[option.id] = { from: reported, to: next }
    if (pending) {
      void set(option.id, next)
      return true
    }
    host('sessions.setConfigOption', { sessionId, optionId: option.id, value: next }).catch(
      (e: unknown) => setError(errorMessage(e)),
    )
    return true
  }

  const onKeyDown = (event: KeyboardEvent, state?: { popoverOpen: boolean }) => {
    if (onCycleKeys(event, cycle)) {
      event.preventDefault()
      return
    }
    if (event.key === 'Escape' && editingSuggestion) {
      event.preventDefault()
      useSuggestionsStore.getState().stopEditing(sessionId, editingSuggestion.card.id)
      return
    }
    if (event.key === 'Escape' && effectiveEscapeCancels) {
      event.preventDefault()
      // A card waiting for the user takes Esc as its Deny, as its button shows, and the turn goes on;
      // with a message being written, Esc answers nothing, as Enter and the number keys do.
      if (firstWaiting(sessionId)) {
        if (!live().holds) pressWaitingCard(sessionId, 'escape')
      } else cancel()
      return
    }
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    const now = live()
    // With nothing written, Enter and Mod+Enter answer the waiting card, as its buttons show.
    const waitingCard = firstWaiting(sessionId)
    const cardKey = isMod(event) ? 'confirm' : event.metaKey || event.ctrlKey ? null : 'enter'
    if (
      !editingSuggestion &&
      !now.holds &&
      !event.shiftKey &&
      !event.altKey &&
      cardKey &&
      waitingCard &&
      pressWaitingCard(sessionId, cardKey)
    ) {
      event.preventDefault()
      return
    }
    const canSendQueuedWithKey = !isSwarmWorker || session.turnStartedAt !== null
    const queuedTarget = canSendQueuedWithKey
      ? resolveEmptyComposerQueueSend({
          event,
          sendKey,
          runningSend,
          mac: isMac,
          status,
          waitingBackground: session.waitingBackground,
          queue: session.queue,
          holdsMessage: now.holds || selection !== null,
          disabled: box.disabled,
          heldOutside,
          mustSwitch,
          pendingSwitch: pending !== null,
          activeDelegate: activeDelegate !== null,
          editingSuggestion: editingSuggestion !== null,
          hasWaitingCard: waitingCard !== null,
          popoverOpen:
            state?.popoverOpen ||
            box.artifactPickerOpen ||
            box.delegatePickerOpen ||
            box.remoteFolderPickerOpen ||
            box.remoteFilePickerOpen ||
            modelMenuOpen ||
            crossHostOpen,
          inFlightItemId: inFlightQueuedSend(sessionId),
        })
      : null
    if (queuedTarget) {
      event.preventDefault()
      sendQueuedNow(queuedTarget)
      return
    }
    const primary =
      sendKey === 'enter' ? !event.shiftKey && !isMod(event) : isMod(event) && !event.shiftKey
    const secondary =
      sendKey === 'enter' ? isMod(event) && !event.shiftKey : isMod(event) && event.shiftKey
    if ((primary || secondary) && openSwarmBoardLocally()) {
      event.preventDefault()
      return
    }
    if (activeDelegate) {
      if (!primary && !secondary) return
      event.preventDefault()
      if (now.canDelegateSend) delegateNow()
      else if (now.holds) blockedEnter.enter()
      return
    }
    if ((primary || secondary) && askBeside()) {
      event.preventDefault()
      return
    }
    if (activeRunning && steering && secondary) {
      event.preventDefault()
      if (providerSwitch?.mode === 'handoff') {
        const targetLabel = providerSwitch.targetModel
          ? `${providerSwitch.targetProviderName} · ${providerSwitch.targetModel}`
          : providerSwitch.targetProviderName
        showBlockedHandoffToast(providerSwitch.reason ?? 'official-boundary', targetLabel)
        return
      }
      if (now.canQueue) queue(!effectiveSteerDefault && !hasPendingModelSwitch)
      return
    }
    if (!primary && !secondary) return
    event.preventDefault()
    if (now.canSend || now.canQueue) send(now)
    else if (now.holds) blockedEnter.enter()
  }

  // The idle line, which the agent's guess at the next message takes the place of.
  const idleLine = swarmWorker
    ? tSession('swarm.workerBar.placeholder', { name: swarmWorker.name })
    : !isBotMain
      ? t('prompt.placeholder.ask')
      : ownBot && botChat && !isBotDefaultChat(ownBot, botChat)
        ? tBots(botChat.kind === 'channel' ? 'chats.placeholderChannel' : 'chats.placeholderIn', {
            title: botChat.title || sessionTitle(session),
          })
        : tBots('page.placeholder', { name: botName })
  const placeholder = starting
    ? t('prompt.placeholder.starting', { agent: agentName })
    : activeDelegate && delegateName
      ? t('delegation.placeholder', { agent: delegateName })
      : mustSwitch && !pending
        ? t('prompt.placeholder.pickAgent')
        : awaiting
          ? t(asked ? 'prompt.placeholder.awaitingAnswer' : 'prompt.placeholder.awaiting')
          : !activeRunning && reached?.resetsAt
            ? t(
                reached.extraUsage
                  ? 'prompt.placeholder.limitExtraUsage'
                  : typeof continuesAt === 'number'
                    ? 'prompt.placeholder.limitReachedContinue'
                    : 'prompt.placeholder.limitReached',
                {
                  limit: limitPhrase(reached),
                  time: resetTime(typeof continuesAt === 'number' ? continuesAt : reached.resetsAt),
                },
              )
            : !activeRunning && editingSuggestion
              ? t('prompt.placeholder.editWorkflow', { agent: agentName })
              : !activeRunning && rejected
                ? t('prompt.placeholder.denied')
                : activeRunning
                  ? t(
                      steerDefault
                        ? phone || !effectiveEscapeCancels
                          ? 'prompt.placeholder.runningSteerTouch'
                          : 'prompt.placeholder.runningSteer'
                        : phone || !effectiveEscapeCancels
                          ? 'prompt.placeholder.runningTouch'
                          : 'prompt.placeholder.runningQueue',
                    )
                  : taskRunning
                    ? t('prompt.placeholder.taskRunning')
                    : idleLine
  // A phone has no Tab to take it with.
  const suggestion =
    !isSwarmWorker && placeholder === idleLine && idle && !phone
      ? (session.suggestion ?? null)
      : null

  const cache = cacheExpiry(session, agent?.account ?? null)
  const timed = cache?.expiresAt != null ? cache : null
  const cachePhase = useCachePhase(knownExpiry(cache))
  // The cache write the notice was closed for, so it stays closed until the next one expires.
  const [noticeClosedFor, setNoticeClosedFor] = useState<number | null>(null)
  const [dropClosedFor, setDropClosedFor] = useState<string | null>(null)
  const cacheExpiryNoticeEnabled = useSettingsStore(
    (s) =>
      s.settings.thread.promptCacheExpiryNotice ?? DEFAULT_SETTINGS.thread.promptCacheExpiryNotice,
  )
  const cacheDropNoticeEnabled = useSettingsStore(
    (s) => s.settings.thread.promptCacheDropNotice ?? DEFAULT_SETTINGS.thread.promptCacheDropNotice,
  )
  const reread = session.usage?.used ?? 0
  const cacheNoticeShown =
    !isSwarmWorker &&
    cacheExpiryNoticeEnabled &&
    timed !== null &&
    cachePhase === 'expired' &&
    holdsMessage &&
    !activeRunning &&
    !starting &&
    !activeDelegate &&
    pending === null &&
    !mustSwitch &&
    reread >= CACHE_NOTICE_MIN_TOKENS &&
    noticeClosedFor !== timed.lastRequestAt
  const cacheDrop = session.cacheDrop ?? null
  const cacheDropKey = cacheDrop ? `${sessionId}:${cacheDrop.at}` : null
  const cacheDropNoticeShown =
    !isSwarmWorker &&
    !activeDelegate &&
    shouldShowCacheDropNotice({
      enabled: cacheDropNoticeEnabled,
      drop: cacheDrop,
      cacheNoticeShown,
      activeRunning,
      starting,
      pendingSwitch: pending !== null,
      mustSwitch,
      dismissedKey: dropClosedFor,
      noticeKey: cacheDropKey,
    })
  const modelName = model
    ? (shownChoice(model.choices, String(model.value))?.name ?? String(model.value))
    : null
  // While a delegation recipient is selected, Send always spawns the delegated child session.
  // Otherwise, while a turn actively runs, Stop shows with nothing written and Queue/Steer once a
  // message is; while idle-waiting on background work, the composer matches the idle Send button.
  const sendControl = activeDelegate ? (
    blocked && holdsMessage ? (
      <Tooltip>
        <TooltipTrigger render={<span key="send" className="kettu-send-wrap" />}>
          <SendButton
            disabled
            label={t('delegation.sendLabel', { agent: delegateName ?? activeDelegate.name })}
          />
        </TooltipTrigger>
        <TooltipContent>{blocked.message}</TooltipContent>
      </Tooltip>
    ) : (
      <SendButton
        key="send"
        disabled={!canDelegateSend}
        label={t('delegation.sendLabel', { agent: delegateName ?? activeDelegate.name })}
        onClick={() => delegateNow()}
      />
    )
  ) : effectiveShowStopWhenEmpty && !holdsMessage ? (
    <StopButton onStop={cancel} />
  ) : activeRunning && canQueue ? (
    <QueueButton
      steering={steering && !hasPendingModelSwitch}
      steerDefault={effectiveSteerDefault}
      queueKey={queueKey}
      steerKey={steerKey}
      onQueue={() => {
        if (providerSwitch?.mode === 'handoff') {
          const targetLabel = providerSwitch.targetModel
            ? `${providerSwitch.targetProviderName} · ${providerSwitch.targetModel}`
            : providerSwitch.targetProviderName
          showBlockedHandoffToast(providerSwitch.reason ?? 'official-boundary', targetLabel)
          return
        }
        if (!openSwarmBoardLocally()) queue(false)
      }}
      onSteer={() => {
        if (providerSwitch?.mode === 'handoff') {
          const targetLabel = providerSwitch.targetModel
            ? `${providerSwitch.targetProviderName} · ${providerSwitch.targetModel}`
            : providerSwitch.targetProviderName
          showBlockedHandoffToast(providerSwitch.reason ?? 'official-boundary', targetLabel)
          return
        }
        if (!openSwarmBoardLocally()) queue(!hasPendingModelSwitch)
      }}
    />
  ) : blocked && holdsMessage ? (
    // A disabled button takes no pointer, so the tooltip says why from around it.
    <Tooltip>
      <TooltipTrigger render={<span key="send" className="kettu-send-wrap" />}>
        <SendButton disabled label={t('prompt.send')} />
      </TooltipTrigger>
      <TooltipContent>{blocked.message}</TooltipContent>
    </Tooltip>
  ) : (
    <SendButton
      key="send"
      disabled={!(canSend || (waitingBackground && canQueue) || isSwarmBoardDraft)}
      label={t('prompt.send')}
      onClick={() => send()}
    />
  )
  const shownError =
    error ??
    (blocked && !blocked.adding ? blocked.message : null) ??
    blockedEnter.refused ??
    configError

  const observedProviderDown: ProviderDownNoticeState | null = (() => {
    if (!effectiveProvider || starting || mustSwitch || pending) return null
    const record = hostProviders.find((p) => p.id === effectiveProvider.providerId)
    if (record?.isLocal && isProviderUnreachable(record)) {
      return {
        kind: 'local-proxy',
        providerId: record.id,
        providerName: record.name,
      }
    }
    return null
  })()
  const activeProviderDown =
    providerDown ??
    (observedProviderDown &&
    downDismissedKey !== `${observedProviderDown.kind}:${observedProviderDown.providerId}`
      ? observedProviderDown
      : null)
  const handleRetryProviderDown = async (): Promise<void> => {
    if (!activeProviderDown || retryingDown) return
    setRetryingDown(true)
    try {
      await hostAt(hostId, 'providers.test', { providerId: activeProviderDown.providerId })
      await reloadHostProvidersList(hostId)
      setProviderDown(null)
    } catch (e: unknown) {
      setConfigError(errorMessage(e))
    } finally {
      setRetryingDown(false)
    }
  }
  const officialAccountLabel =
    agent?.account && agent.account.kind !== 'none' && agent.account.label
      ? agent.account.label
      : t('providers.officialGroup')
  const currentProviderLabel = session.provider
    ? providerNameOf(session.provider.providerId)
    : officialAccountLabel
  const pendingNoticeKey = session.pendingProvider
    ? session.pendingProvider.provider
      ? `provider:${session.pendingProvider.provider.providerId}:${session.pendingProvider.provider.model}`
      : `official:${model?.pending?.value ?? ''}`
    : null
  const officialModelLabel = model
    ? (shownChoice(model.choices, model.pending?.value ?? String(model.value))?.name ??
      model.pending?.value ??
      String(model.value))
    : ''
  const runningPendingProviderNotice =
    pendingNoticeKey && dismissedPendingNoticeKey !== pendingNoticeKey
      ? buildRunningPendingProviderNotice({
          pendingProvider: session.pendingProvider,
          sessionProvider: session.provider,
          officialLabel: officialAccountLabel,
          providerNameOf,
          modelNameOf: providerModelNameOf,
          officialModelLabel,
          previousModelValue: session.provider
            ? session.provider.model
            : model
              ? String(model.value)
              : '',
        })
      : null
  const shownProviderSwitch = runningPendingProviderNotice ?? providerSwitch

  return (
    <div
      ref={root}
      data-kettu-region="composer"
      data-composer=""
      data-composer-session={sessionId}
      className="kettu-composer"
      data-starting={starting || undefined}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('application/x-kettu-board-ref')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        const ref = event.dataTransfer.getData('application/x-kettu-board-ref')
        if (!ref) return
        event.preventDefault()
        event.stopPropagation()
        emitAppEvent({ kind: 'insert-at-caret', sessionId, text: ref })
      }}
      data-editing-workflow={editingSuggestion ? '' : undefined}
    >
      <ThemeRegionBackground region="composer" />
      <AnimatePresence initial={false}>
        {geminiTrustPrompt && harnessOf(session.agentId) === 'gemini' ? (
          <GeminiFolderTrustNotice
            key={`gemini-trust:${sessionId}:${folder}`}
            folderName={folder.split(/[\\/]/).filter(Boolean).pop() ?? folder}
            modeName={
              mode?.choices.find((choice) => choice.value === String(geminiTrustPrompt.value))
                ?.name ?? String(geminiTrustPrompt.value)
            }
            busy={trustingGeminiFolder}
            onTrust={() => void handleTrustGeminiFolder()}
            onDismiss={() => setGeminiTrustPrompt(null)}
          />
        ) : activeProviderDown ? (
          <ProviderDownNotice
            key={`provider-down:${activeProviderDown.kind}:${activeProviderDown.providerId}`}
            down={activeProviderDown}
            modelName={effectiveProvider?.model ?? null}
            retrying={retryingDown}
            onRetry={() => void handleRetryProviderDown()}
            onSwitchModel={() => {
              setProviderDown(null)
              setDownDismissedKey(`${activeProviderDown.kind}:${activeProviderDown.providerId}`)
              setModelMenuOpen(true)
            }}
            onDismiss={() => {
              setProviderDown(null)
              setDownDismissedKey(`${activeProviderDown.kind}:${activeProviderDown.providerId}`)
            }}
          />
        ) : shownProviderSwitch ? (
          <ProviderSwitchNotice
            key="provider-switch-notice"
            pending={shownProviderSwitch}
            currentProviderName={currentProviderLabel}
            onUndo={handleUndoProviderSwitch}
            onDismiss={() => {
              if (runningPendingProviderNotice && pendingNoticeKey) {
                setDismissedPendingNoticeKey(pendingNoticeKey)
              } else {
                setProviderSwitch(null)
              }
            }}
          />
        ) : cacheNoticeShown ? (
          <CacheNotice
            key="cache-notice"
            estimate={timed.estimate}
            used={reread}
            onDismiss={() => setNoticeClosedFor(timed.lastRequestAt)}
            onDisable={() => {
              setNoticeClosedFor(timed.lastRequestAt)
              void useSettingsStore
                .getState()
                .update({ thread: { promptCacheExpiryNotice: false } })
                .catch(() => {})
            }}
          />
        ) : cacheDropNoticeShown && cacheDrop && cacheDropKey ? (
          <CacheDropNotice
            key={cacheDropKey}
            drop={cacheDrop}
            onDismiss={() => setDropClosedFor(cacheDropKey)}
          />
        ) : null}
      </AnimatePresence>
      <ChatComposer
        field={
          <PromptBox
            box={box}
            agentId={session.agentId}
            hostId={hostId}
            agentName={agentName}
            commands={commands}
            placeholder={placeholder}
            suggestion={suggestion}
            label={
              swarmWorker
                ? tSession('swarm.workerBar.inputLabel', { name: swarmWorker.name })
                : t('prompt.label', { agent: agentName })
            }
            size={COMPOSER_EDITOR_SIZE}
            botId={ownBot?.id ?? null}
            canDelegate={canDelegate}
            showBotDirectHint={!isBotMain && !isSwarmWorker}
            onDelegateSelect={() => setPendingSwitch(sessionId, null)}
            onKeyDown={onKeyDown}
            top={
              <>
                {box.historyPosition ? (
                  <HistoryHeader position={box.historyPosition} />
                ) : (
                  session.rewound && (
                    <RewoundHeader sessionId={sessionId} turns={session.rewound.turns} />
                  )
                )}
                <CommentList sessionId={sessionId} />
                <AnimatePresence initial={false}>
                  {editingSuggestion && (
                    <WorkflowEditStrip
                      key={editingSuggestion.card.id}
                      workflowName={
                        editingSuggestion.card.workflow.locales[i18n.language]?.name ??
                        editingSuggestion.card.workflow.name
                      }
                      agentName={agentName}
                      save={editingSuggestion.card.purpose === 'save'}
                      onCancel={() => {
                        useSuggestionsStore
                          .getState()
                          .stopEditing(sessionId, editingSuggestion.card.id)
                        box.focus()
                      }}
                    />
                  )}
                </AnimatePresence>
                <AnimatePresence initial={false}>
                  {outOfCredit && !starting && (
                    <OutOfCreditStrip
                      key={outOfCredit.id}
                      sessionId={sessionId}
                      notice={outOfCredit}
                      config={config}
                      onSwitchModel={() => {
                        if (swarmWorker) {
                          swarm.prefillCoordinatorAction('switch-model', {
                            name: swarmWorker.name,
                            model: swarmWorker.model,
                          })
                          return
                        }
                        setModelMenuOpen(true)
                      }}
                    />
                  )}
                </AnimatePresence>
                <AnimatePresence initial={false}>
                  {heldOutside && <HeldStrip key="held" />}
                </AnimatePresence>
                <AnimatePresence initial={false}>
                  {pending && (
                    <SwitchStrip
                      key="switch"
                      agentName={agentName}
                      config={config}
                      summarize={pending.summarize}
                      onSummarize={(on) => updatePendingSwitch(sessionId, { summarize: on })}
                      {...(mustSwitch ? {} : { onUndo: () => setPendingSwitch(sessionId, null) })}
                    />
                  )}
                </AnimatePresence>
                <AnimatePresence initial={false}>
                  {!pending && mode?.pending && (
                    <ModeSwitchStrip
                      key="mode-switch"
                      pending={mode.pending}
                      modeName={
                        mode.choices.find((choice) => choice.value === mode.pending?.value)?.name ??
                        mode.pending.value
                      }
                      onCancel={() => void set(mode.id, String(mode.value))}
                    />
                  )}
                </AnimatePresence>
                {selection && (
                  <SelectionChip selection={selection} onRemove={() => setPaneSelection(null)} />
                )}
                {mentionedBot && (
                  <div className="mb-1.5 flex items-center gap-2 rounded-md border border-border bg-muted/60 py-1 pr-1.5 pl-2.5 text-xs text-foreground">
                    <BotAvatar
                      botId={mentionedBot.id}
                      avatar={mentionedBot.avatar}
                      name={mentionedBot.name}
                      size={20}
                      status={mentionedBot.status}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {tBots('handoff.banner', {
                        name: mentionedBot.name,
                        handle: mentionedBot.handle,
                      })}
                    </span>
                    <button
                      type="button"
                      aria-label={t('mentions.removeBotHandoff', { name: mentionedBot.name })}
                      onClick={() => {
                        const current = box.editor.current?.text() ?? box.source.text
                        box.update(stripLeadingBotMention(current, mentionedBot.handle), 0)
                        box.focus()
                      }}
                      className="flex size-5 shrink-0 items-center justify-center rounded-md text-tertiary outline-none transition-colors duration-(--duration-fast) hover:bg-hover hover:text-secondary focus-ring"
                    >
                      <HugeiconsIcon
                        aria-hidden
                        icon={Cancel01Icon}
                        strokeWidth={1.9}
                        className="size-3.5"
                      />
                    </button>
                  </div>
                )}
              </>
            }
          />
        }
        onFieldFocus={box.focus}
        addSections={add.sections}
        onAttach={add.onAttach}
        addDisabled={add.disabled}
        addRequest={box.addRequest}
        {...modeControl}
        start={
          !starting && (
            <>
              {leftOthers.map((o) => (
                <OptionMenu key={o.id} option={o} onSelect={set} />
              ))}
            </>
          )
        }
        extra={
          !starting && rightOthers.length > 0 ? (
            <>
              {rightOthers.map((o) => (
                <OptionMenu key={o.id} option={o} onSelect={set} align="end" />
              ))}
            </>
          ) : undefined
        }
        modelSlot={
          !starting &&
          (swarmWorker ? (
            <SwarmWorkerModelControl
              session={session}
              swarmMember={swarmWorker}
              hostId={hostId}
              model={workerModel}
            />
          ) : (
            <AgentModelPicker
              surface="session"
              hostId={hostId}
              agentId={pending?.agentId ?? (mustSwitch ? null : session.agentId)}
              agents={railAgents}
              config={config}
              originalAgentId={pending && !mustSwitch ? session.agentId : null}
              originalConfig={pending && !mustSwitch ? session.config : null}
              running={activeRunning}
              switchLocked={!canSwitchAgent && !mustSwitch}
              lockedAgentId={pending?.agentId ?? session.agentId}
              pendingSwitch={pending !== null}
              open={modelMenuOpen}
              onOpenChange={setModelMenuOpen}
              outOfCredit={!!outOfCredit}
              activeProvider={pending ? (pending.provider ?? null) : effectiveProvider}
              sessionProvider={pending ? (pending.provider ?? null) : (session.provider ?? null)}
              hasTurns={hasTurns}
              onPickModel={handlePickModel}
              onChangeOption={set}
              onPickProvider={handleUnifiedProvider}
            />
          ))
        }
        models={[]}
        voice={false}
        send={sendControl}
        labels={{
          composer: swarmWorker
            ? tSession('swarm.workerBar.inputLabel', { name: swarmWorker.name })
            : t('prompt.label', { agent: agentName }),
          add: t('attachments.add'),
          addMenu: t('attachments.add'),
          approvalMenu: t('controls.permissionMode'),
          selected: (label) => t('controls.selected', { label }),
          voiceInput: t('controls.voiceInput'),
          discardRecording: t('controls.discardRecording'),
          useRecording: t('controls.useRecording'),
        }}
        top={top}
        foot={
          <div ref={trayRef} className="ui-as-composer__tray kettu-tray kettu-tray--fold">
            <TrayStyles />
            <span className="kettu-tray__group">
              <SessionPlace sessionId={sessionId} projectPath={session.projectPath} />
              {swarmWorker ? (
                agentWorktree?.branch ? (
                  <WorktreeTrayTag
                    worktree={{ path: agentWorktree.path, branch: agentWorktree.branch }}
                  />
                ) : swarmWorker.workspaceMode !== 'inherit' ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span className="ui-as-tray-link kettu-tray-link--branch" data-static="" />
                      }
                    >
                      <Glyph icon={WORKTREE_ICON} size={13} />
                      <span className="kettu-tray-link__text">
                        {tSession(`swarm.workspace.${swarmWorker.workspaceMode}`)}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      {agentWorktree ? (
                        <span className="font-mono break-all">{hostPath(agentWorktree.path)}</span>
                      ) : (
                        tSession(`swarm.workspace.${swarmWorker.workspaceMode}`)
                      )}
                    </TooltipContent>
                  </Tooltip>
                ) : (
                  <BranchTrayLink projectPath={folder} sessionId={sessionId} />
                )
              ) : (
                !isBotMain && <BranchTrayLink projectPath={folder} sessionId={sessionId} />
              )}
            </span>
            {shownError && (
              <p className="kettu-tray__error" role="alert" title={shownError}>
                {shownError}
              </p>
            )}
            <span className="kettu-tray__group kettu-tray__group--end">
              <SpeedButton speed={session.speed} />
              <CacheButton
                cache={timed}
                lastRequest={session.lastRequest}
                turnCache={session.turnCache}
                running={activeRunning}
                used={session.usage?.used ?? 0}
              />
              <AgentMarkHost.Provider value={hostId}>
                <ContextButton
                  sessionId={sessionId}
                  agentId={session.agentId}
                  limitAgentId={limitAgentId}
                  agentName={ownName}
                  idle={!activeRunning && !starting}
                  closed={status === 'closed'}
                  reports={isSwarmWorker ? false : (agent?.capabilities.context ?? false)}
                  direct={isSwarmWorker ? false : (agent?.capabilities.liveContext ?? false)}
                  live={
                    isSwarmWorker
                      ? false
                      : activeRunning && (agent?.capabilities.liveContext ?? false)
                  }
                  estimates={agent?.capabilities.contextEstimates}
                  usage={session.usage}
                  context={session.context}
                  limits={limits ?? []}
                  holding={modelLimits}
                  account={limitAgent?.account ?? null}
                  model={isSwarmWorker ? workerModelLabel : modelName}
                  subagent={isSwarmWorker}
                />
              </AgentMarkHost.Provider>
            </span>
          </div>
        }
      />
      <SwitchConfirm
        items={switchWork}
        agentName={agentName}
        currentName={ownName}
        onAnswer={(go) => {
          setSwitchWork(null)
          if (go) switchNow()
        }}
      />
      {crossHostOpen && (
        <CrossHostDelegateDialog
          open={crossHostOpen}
          onOpenChange={setCrossHostOpen}
          originSessionId={sessionId}
          originHostId={hostId}
          originHostName={originHostName}
          originSessionTitle={originSessionTitle}
          originAgentId={session.agentId}
          originFullAccess={typeof mode?.value === 'string' && isFullAccessMode(mode.value)}
          initialTask={crossHostInitialTask}
          originContextPreview={originContextPreview}
          targets={crossHostTargets}
          onDelegated={() => {
            // Clear the origin draft only if it was prefilled and has not been modified since.
            const currentDraft = box.editor.current?.text() ?? box.source.text
            if (crossHostInitialTask.trim() !== '' && currentDraft === crossHostInitialTask) {
              box.update('', 0)
            }
          }}
        />
      )}
    </div>
  )
}
