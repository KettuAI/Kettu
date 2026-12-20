import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import { isWorktreeUnreadable } from '@shared/git'
import type { AgentId } from '@shared/thread'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { retrySession } from '@renderer/app/actions'
import { onAppEvent } from '@renderer/app/events'
import { SurfaceLight } from '@renderer/components/control/surface-light'
import { useToastFloor } from '@renderer/components/ui/toast'
import {
  BotGrantedFoldersContext,
  ProjectPathContext,
  WorkspaceFoldersContext,
  useBotGrantedFileRoots,
} from '@renderer/features/files/file-refs'
import { sessionWorkspaceRoots } from '@renderer/features/files/multi-root'
import { harnessAtFault } from '@renderer/features/agents/problem-fix'
import { openHostSettings } from '@renderer/features/settings/host-sections'
import {
  clearFloatingBoardGlideDom,
  finishFloatingBoardGlideState,
  FLOATING_BOARD_CLOSE_EASING,
  FLOATING_BOARD_EASING,
  FLOATING_BOARD_GLIDE_MS,
  initialFloatingBoardGlideState,
  nextFloatingBoardGlideState,
  prepareFloatingBoardGlideDom,
  readCssClipInsetRight,
  readCssOpacity,
  readCssPx,
  readCssTranslateX,
  type FloatingBoardInterruptedValues,
} from '@renderer/features/board/floating-board-glide'
import { ClosePaneButton } from '@renderer/features/shell/header-tools'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { SHEET_INSIDE_RADIUS } from '@renderer/features/shell/sheet'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { usePane } from '@renderer/features/split/pane-context'
import { StepSentBack } from '@renderer/features/tasks/step-crumb'
import { ProjectConfigSkippedBanner } from './project-config-banner'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { errorMessage, sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac, isWeb } from '@renderer/lib/platform'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { useMissingCopy } from '@renderer/features/settings/harness-install'
import { agentName, agentsOn, isAgentRemoved, useAgentsStore } from '@renderer/stores/agents'
import { openBotSwarm } from '@renderer/stores/bot-panel'
import { ensureFiles, ensureFreshFiles, keepFilesFresh, refreshFiles } from '@renderer/stores/files'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import {
  findProjectForSession,
  isProjectArchived,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hydrateSessionSummaryResult } from '@renderer/stores/archived-sessions'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { useHostSshState } from '@renderer/stores/ssh-vault'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { focusSession, reloadSession, useThreadsStore } from '@renderer/stores/threads'
import {
  isBoardFloatingNow,
  isBoardOverlayNow,
  isFloatingBoardOpen,
  MIN_FLOATING_BOARD_STAGE_PX,
  openAgentSettings,
  openHarnessSettings,
  addSideTab,
  setPanelBoardNarrow,
  shownPanel,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { resolveSwarmWorkerBarMode } from '@renderer/features/swarm/swarm-model'
import { markSwarmAutoRevealed, useSwarmUiStore } from '@renderer/features/swarm/swarm-store'
import { SwarmWorkerKilledBar } from '@renderer/features/swarm/swarm-worker-bar'
import { DropOverlay } from './attachments/drop-overlay'
import { useFileDrop } from './attachments/use-file-drop'
import { cancelTurnWithRestore, syncSessionStopping } from './composer/cancel-restore'
import { Composer } from './composer/composer'
import { readDraft } from './composer/drafts'
import { ExtensionStatusBar, ExtensionWidgets } from './extension-ui'
import { InterruptedRow } from './interrupted-row'
import { preloadRenderers, useRenderersReady } from './markdown/preload'
import { LinkSessionContext } from './open-link'
import { SessionHeader } from './session-header'
import {
  AccountMovedRow,
  ActionErrorRow,
  AgentGoneRow,
  FailedRow,
  SignInRow,
} from './session-state-row'
import { ComposerTray } from './composer-tray'
import { isSessionOverlayOpen } from './session-overlay'
import {
  ArchivedComposer,
  ArchivedProjectComposer,
  ColumnScroller,
  ComposerPlaceholder,
  FailedState,
  HostAway,
  StartingAgent,
  ThreadSkeleton,
} from './session-states'
import { SignIn } from './sign-in'
import { BotWorkBar } from './bot-work-bar'
import { SubagentBar } from './subagent-bar'
import { Thread } from './thread'
import { ThreadWidthGrips } from './thread-width-grips'
import { awaitsAnswer } from './turn-phase'
import { useSessionView } from './use-thread'
import { firstWaiting, pressWaitingCard } from './waiting-card'
import { sessionFolder } from '@renderer/lib/session-folder'
import { WorktreeGoneComposer, WorktreeState } from './worktree/worktree-state'

const FloatingBoardRail = lazy(() =>
  import('@renderer/features/board/board-pane').then((m) => ({ default: m.FloatingBoardRail })),
)

/** A session: its thread, and the composer or the subagent bar under it. */
export function SessionView({
  sessionId,
  header,
  archivedBar,
  awayBar,
  lockedBar,
  embedded = false,
}: {
  sessionId: string
  /** A top bar of the page that holds the session, such as a Bot's, in place of its own. */
  header?: ReactNode
  /** Optional custom footer replacing the default ArchivedComposer when viewing archived sessions. */
  archivedBar?: ReactNode
  /** What the composer's place says while the session's host is offline, in place of the default. */
  awayBar?: ReactNode
  /** The composer's place while the page holding the session takes no messages, such as a paused Bot's. */
  lockedBar?: ReactNode
  /** Compact mode when embedded inside a secondary workbench pane (e.g. TaskInspector). */
  embedded?: boolean
}) {
  const { t } = useTranslation('session')
  const pane = usePane()
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const paneHostId =
    pane?.view.kind === 'session' && pane.view.sessionId === sessionId
      ? hostOfPath(pane.view.projectPath)
      : undefined
  const targetHostId = paneHostId !== undefined ? paneHostId : sessionHost(sessionId)
  const baseHydrationKey = `${paneHostId ?? ''}\0${sessionId}`
  const [retry, setRetry] = useState<{ key: string; count: number }>({
    key: baseHydrationKey,
    count: 0,
  })
  const retryCount = retry.key === baseHydrationKey ? retry.count : 0
  const hydrationKey = `${baseHydrationKey}\0${retryCount}`
  const [hydration, setHydration] = useState<
    { key: string; status: 'not_found' } | { key: string; status: 'error'; error: string } | null
  >(null)
  useEffect(() => {
    if (summary) return
    let active = true
    void hydrateSessionSummaryResult(sessionId, paneHostId, {
      includeFamily: true,
      force: retryCount > 0,
    }).then((result) => {
      if (!active) return
      if (result.status === 'error') {
        setHydration({ key: hydrationKey, status: 'error', error: result.error })
      } else if (result.status === 'not_found' || !useSessionsStore.getState().byId[sessionId]) {
        setHydration({ key: hydrationKey, status: 'not_found' })
      } else {
        setHydration(null)
      }
    })
    return () => {
      active = false
    }
  }, [summary, sessionId, paneHostId, retryCount, hydrationKey])
  if (!summary) {
    const settled = hydration?.key === hydrationKey ? hydration : null
    if (settled?.status === 'not_found') return null
    return (
      <div className="ks-session flex h-full min-h-0 flex-col">
        {header !== undefined ? (
          header
        ) : embedded ? null : (
          <TopBar cornered={pane?.cornered}>
            <span className="flex-1" />
            <NoDrag className="kp-bar-tools">
              <ClosePaneButton />
            </NoDrag>
          </TopBar>
        )}
        <ColumnScroller>
          {settled?.status === 'error' ? (
            <div
              className={
                embedded ? 'mx-auto w-full px-3 pt-4' : 'ks-thread__column mx-auto w-full px-8 pt-8'
              }
            >
              <FailedState
                title={t('view.couldntOpen')}
                message={settled.error.trim() || t('view.hostSilent')}
                onRetry={() =>
                  setRetry((prev) => ({
                    key: baseHydrationKey,
                    count: prev.key === baseHydrationKey ? prev.count + 1 : 1,
                  }))
                }
                report={{ hostId: targetHostId, sessionId }}
              />
            </div>
          ) : (
            <ThreadSkeleton />
          )}
        </ColumnScroller>
      </div>
    )
  }
  return (
    <SessionBody
      summary={summary}
      header={header}
      archivedBar={archivedBar}
      awayBar={awayBar}
      lockedBar={lockedBar}
      embedded={embedded}
    />
  )
}

function SessionBody({
  summary,
  header,
  archivedBar,
  awayBar,
  lockedBar,
  embedded,
}: {
  summary: SessionSummary
  header?: ReactNode
  archivedBar?: ReactNode
  awayBar?: ReactNode
  lockedBar?: ReactNode
  embedded: boolean
}) {
  const { t } = useTranslation(['session', 'common', 'control'])
  const sessionId = summary.id
  const replicaStatus = useThreadsStore((s) => s.replicas[sessionId]?.status ?? 'loading')
  const replicaError = useThreadsStore((s) => s.replicas[sessionId]?.error ?? null)
  const empty = useThreadsStore((s) => (s.replicas[sessionId]?.state?.order.length ?? 0) === 0)
  const session = useSessionView(sessionId)
  const renderersReady = useRenderersReady()
  const hostId = hostOfSession(summary)
  const name = agentName(summary.agentId, hostId)
  const agentRemoved = useAgentsStore((s) => isAgentRemoved(s, summary.agentId, hostId))
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const missingCopy = useMissingCopy(summary.agentId, hostId)
  const movedTo = agentStatus?.movedAccounts?.to
  const movedToName = useAgentsStore(
    (s) => (movedTo && agentsOn(s, hostId).byId[movedTo]?.harnessName) || movedTo,
  )
  const agentOff = useAgentsStore(
    (s) => agentsOn(s, hostId).byId[summary.agentId]?.disabled === true,
  )
  const sessionIsArchived = useSessionsStore((s) => sessionArchived(s.byId, sessionId))
  const archivedProject = useProjectsStore((s) => {
    if (summary.scratch) return null
    const owner = findProjectForSession(s.projects, summary)
    return owner && isProjectArchived(owner) ? owner : null
  })
  const archived = sessionIsArchived || archivedProject !== null
  const otherHost = useOtherHost(hostId)
  // Its host is offline: what the thread showed stays, and nothing goes to it.
  const away = otherHost && isAway(otherHost.connection) ? otherHost : null
  // It holds the computer: the composer carries the label, and while the agent has the app and
  // the Computer pane is closed, the light runs along the column's edges.
  const computer = !!session?.computer && !archived && !away
  const paneShown = useViewStore(
    (s) => shownPanel(s) === sessionId && s.sidePane[sessionId] === 'computer',
  )
  const lit =
    computer && session?.computer?.control !== 'you' && !session?.computer?.ask && !paneShown
  // The Computer tab joins the side panel's row by itself once the session uses this computer.
  const isBotMain = summary.origin === 'bot_main'
  const computerTab = computer && !isWeb && hostId === null && !isBotMain
  useEffect(() => {
    if (computerTab) addSideTab(sessionId, 'computer')
  }, [computerTab, sessionId])

  useEffect(() => {
    preloadRenderers()
    void focusSession(sessionId)
  }, [sessionId])

  const folder = sessionFolder(summary)
  const workspaceFolders = useProjectsStore(
    useShallow((s) => sessionWorkspaceRoots(folder, summary, s.projects)),
  )
  const botGrantedFolders = useBotGrantedFileRoots(summary, hostId)
  const workspaceRootsKey = workspaceFolders.join('\0')

  const [actionError, setActionError] = useState<string | null>(null)
  const gutter = useScrollbarGutter()
  const status = session?.status ?? summary.status
  // Idle-waiting on background tasks keeps the underlying prompt open, but the thread and
  // composer present as stopped (matching Claude Code between turns with background work).
  const waitingBackground =
    status === 'running' &&
    (session ? session.waitingBackground === true : summary.phase === 'waiting_background')
  const running = (status === 'running' && !waitingBackground) || status === 'awaiting_permission'
  // Keep every active workspace root's file index fresh while this session is shown, even when
  // the Files pane is closed, so newly generated reply file links resolve and expose context menus.
  useEffect(() => {
    const roots = workspaceRootsKey.split('\0').filter(Boolean)
    const stops = roots.map((root) => keepFilesFresh(root))
    return () => {
      for (const stop of stops) stop()
    }
  }, [workspaceRootsKey])

  const wasRunningRef = useRef(false)
  useEffect(() => {
    const roots = workspaceRootsKey.split('\0').filter(Boolean)
    const turnEnded = wasRunningRef.current && !running
    wasRunningRef.current = running
    for (const root of roots) {
      if (running) ensureFiles(root)
      else if (turnEnded) refreshFiles(root)
      else ensureFreshFiles(root)
    }
  }, [workspaceRootsKey, running])
  const fail = useCallback((e: unknown) => setActionError(errorMessage(e)), [])
  // Settings › Agents of the host the agent is on.
  const openAgents = (agentId: AgentId | null) => {
    openHostSettings(hostId)
    openAgentSettings(agentId)
  }
  const isSubagent = summary.origin === 'subagent'
  const isBotWork = useBotWorkReadOnly(summary)
  const swarmMember = session?.subagent?.swarmMember ?? null
  const swarmWorkerMode =
    isSubagent && swarmMember
      ? resolveSwarmWorkerBarMode({ swarmMember, archived, away: Boolean(away) })
      : null
  const swarmDirect = swarmWorkerMode === 'direct'
  const hasOwnSwarm = !isSubagent && Boolean(session?.swarm || summary.swarm)
  const swarmActive = session?.swarm
    ? session.swarm.status === 'active'
    : (summary.swarm?.activeCount ?? 0) > 0
  const botId = summary.bot?.botId ?? null
  const phone = usePhoneWindow()
  // Reveal Swarm on first activation. For Bot chats, only auto-open while Swarm is active so
  // historical completed Swarms do not cover the Bot profile column on visit.
  useEffect(() => {
    if (!hasOwnSwarm) return
    if (isBotMain && !swarmActive) return
    const ui = useSwarmUiStore.getState()
    if (ui.autoRevealed[sessionId] || ui.dismissedAutoOpen[sessionId]) return
    markSwarmAutoRevealed(sessionId)
    addSideTab(sessionId, 'swarm')
    if (!phone && !useViewStore.getState().sidePane[sessionId]) {
      if (isBotMain) openBotSwarm(sessionId, botId)
      else toggleSidePane(sessionId, 'swarm', true)
    }
  }, [hasOwnSwarm, isBotMain, swarmActive, botId, sessionId, phone])
  const interrupted = summary.interrupted ?? null
  const retry = () => {
    setActionError(null)
    retrySession(sessionId).catch(fail)
  }

  const pane = usePane()
  const focused = embedded ? false : (pane?.focused ?? true)
  const sessionRootRef = useRef<HTMLDivElement>(null)
  const composerGutterRef = useRef<HTMLDivElement>(null)
  useToastFloor('composer', composerGutterRef, focused)
  usePermissionKeys(sessionId, focused, sessionRootRef)
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'reveal-entry' || event.sessionId !== sessionId) return
        const root = sessionRootRef.current
        if (!root) return
        const selector = `[data-entry-id="${CSS.escape(event.entryId)}"]`
        const scroll = () => {
          const el = root.querySelector<HTMLElement>(selector)
          if (!el) return false
          el.scrollIntoView({
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
            block: 'center',
          })
          return true
        }
        if (!scroll()) requestAnimationFrame(() => void scroll())
      }),
    [sessionId],
  )
  const drop = useFileDrop(
    session && !archived && (!isSubagent || swarmDirect) && !isBotWork ? sessionId : null,
    status === 'starting',
  )

  // 仅当工作树元数据本身损坏不可读时保持只读；正常已删工作树与分支允许用户发下一条消息自动新建续聊。
  const unreadableWorktree =
    summary.worktree?.state === 'gone' && isWorktreeUnreadable(summary.worktree)

  const { forwards: hostSshForwards } = useHostSshState(hostId)
  const hasSessionSshForwards = hostSshForwards.some((item) => item.sessionId === sessionId)
  const hasPendingInterSession =
    !archived && !away && (session?.pendingInterSession?.length ?? 0) > 0

  // Where the session takes a message, its state is the composer tray's top row.
  const takesMessages =
    !away &&
    (!isSubagent || swarmDirect) &&
    !isBotWork &&
    !sessionIsArchived &&
    !archivedProject &&
    !unreadableWorktree &&
    !!session

  const canCancelTurn =
    !isSubagent || Boolean(session?.subagent?.canCancel || session?.turnStartedAt !== null)
  const turnStartedAt = session?.turnStartedAt ?? null

  useEffect(() => {
    syncSessionStopping(sessionId, running, turnStartedAt)
  }, [sessionId, running, turnStartedAt])

  useEscapeToCancel({
    sessionId,
    running: !!session && running && canCancelTurn,
    focused,
    hostId,
    projectPath: folder,
    allowRestore: takesMessages && !lockedBar,
    onError: fail,
    containerRef: sessionRootRef,
  })
  // One state at a time, the one that most stands in the way first.
  const stateRow =
    session && status === 'failed' && movedTo && agentStatus?.movedAccounts?.refused ? (
      <AccountMovedRow
        agent={name}
        to={movedToName ?? movedTo}
        message={session.error?.message ?? t('view.couldNotContinue', { agent: name })}
        error={actionError}
        onRetry={isSubagent || isBotWork || agentRemoved ? undefined : retry}
        onOpen={() => {
          openHostSettings(hostId)
          openHarnessSettings(movedTo)
        }}
      />
    ) : session && status === 'failed' ? (
      <FailedRow
        title={t('view.stopped', { agent: name })}
        message={session.error?.message ?? t('view.couldNotContinue', { agent: name })}
        detail={session.error?.detail}
        error={actionError}
        onRetry={isSubagent || isBotWork || agentRemoved ? undefined : retry}
        missingCopy={missingCopy}
        harness={harnessAtFault(agentStatus) ? { status: agentStatus, hostId } : null}
        report={{ hostId: otherHost?.id ?? null, sessionId, agentId: summary.agentId }}
      />
    ) : session && status === 'auth_required' && !empty && !agentRemoved ? (
      <SignInRow
        agent={name}
        providerManaged={usesModelProviders(agentStatus)}
        credentialExpired={agentStatus?.credentialExpired === true}
        error={actionError}
        onRetry={isSubagent || isBotWork ? undefined : retry}
        onSignIn={() => openAgents(summary.agentId)}
      />
    ) : agentRemoved || agentOff ? (
      <AgentGoneRow
        agent={name}
        removed={agentRemoved}
        onOpen={() => openAgents(agentRemoved ? null : summary.agentId)}
      />
    ) : interrupted &&
      !archived &&
      !away &&
      !isSubagent &&
      !isBotWork &&
      !running &&
      status !== 'starting' ? (
      // The rows above win over this one, so only a gone worktree keeps it from continuing.
      <InterruptedRow
        sessionId={sessionId}
        interrupted={interrupted}
        canResume={summary.worktree?.state !== 'gone'}
      />
    ) : summary.worktree &&
      !archived &&
      !isSubagent &&
      !isBotWork &&
      !unreadableWorktree &&
      summary.worktree.state !== 'ready' ? (
      <WorktreeState sessionId={sessionId} worktree={summary.worktree} />
    ) : actionError ? (
      <ActionErrorRow error={actionError} onDismiss={() => setActionError(null)} />
    ) : null

  let body
  if (!session && away) {
    body = (
      <ColumnScroller className="flex items-center justify-center px-6 pb-16">
        <HostAway host={away} />
      </ColumnScroller>
    )
  } else if (!session) {
    body =
      replicaStatus === 'error' ? (
        <ColumnScroller>
          <div className="ks-thread__column mx-auto w-full px-8 pt-8">
            <FailedState
              title={t('view.couldntOpen')}
              message={replicaError ?? t('view.hostSilent')}
              onRetry={() => void reloadSession(sessionId)}
              report={{ hostId: otherHost?.id ?? null, sessionId, agentId: summary.agentId }}
            />
          </div>
        </ColumnScroller>
      ) : (
        // A session that is not live waits for its agent and the whole `session/load` replay; the
        // composer's placeholder says which.
        <ColumnScroller>
          <ThreadSkeleton />
        </ColumnScroller>
      )
  } else if (status === 'auth_required' && empty && !isSubagent && !agentRemoved) {
    body = (
      <ColumnScroller className="flex items-center justify-center">
        <SignIn agentId={summary.agentId} hostId={hostId} panel={summary.id} onRetry={retry} />
      </ColumnScroller>
    )
  } else if (status === 'starting' && empty) {
    body = (
      <ColumnScroller className="flex flex-col">
        <StartingAgent agentId={summary.agentId} hostId={hostId} />
        <ThreadSkeleton className="opacity-70" />
      </ColumnScroller>
    )
  } else if (empty && (status === 'ready' || status === 'closed')) {
    body = (
      <ColumnScroller className="flex items-center justify-center px-6 pb-16">
        {!agentRemoved && (
          <p className="animate-in text-ui text-muted-foreground fade-in animation-duration-(--duration-slow)">
            {t('newSession.whatToWorkOn', { agent: name })}
          </p>
        )}
      </ColumnScroller>
    )
  } else if (!renderersReady) {
    body = (
      <ColumnScroller>
        <ThreadSkeleton />
      </ColumnScroller>
    )
  } else {
    body = (
      <>
        <Thread
          sessionId={sessionId}
          projectPath={folder}
          agentName={name}
          working={running}
          commenting={
            !!session && !away && !archived && (!isSubagent || swarmDirect) && !unreadableWorktree
          }
          locked={Boolean(lockedBar)}
        />
        {!embedded && <ThreadWidthGrips gutter={gutter} />}
      </>
    )
  }

  const stageRef = useRef<HTMLDivElement>(null)
  // 子智能体没有独立看板；Bot 主对话禁用悬浮看板，偶发看板内容改为停靠到右侧边面板标签。
  const boardHost = !embedded && summary.origin !== 'subagent' && summary.origin !== 'bot_main'

  const boardAvailable = useViewStore((s) => boardHost && isBoardFloatingNow(s, sessionId, phone))
  const floatingBoardOpen = useViewStore((s) => isFloatingBoardOpen(s, sessionId, phone))
  const overlayFloatingBoard = useViewStore(
    (s) => boardHost && isBoardOverlayNow(s, sessionId, phone),
  )
  const showFloatingBoard = boardHost && floatingBoardOpen
  const glideNaturalEndRef = useRef(false)
  const {
    held: mountFloatingBoard,
    open: layoutFloatingBoard,
    glide: boardGlide,
  } = useFloatingBoardGlide(
    sessionId,
    showFloatingBoard,
    boardAvailable,
    overlayFloatingBoard,
    glideNaturalEndRef,
  )

  interface OverlayMetricsSnapshot {
    sessionId: string
    open: boolean
    overlay: boolean
    height: number
    contentRelLeft: number | null
    scrollerRelLeft: number | null
    findRelLeft: number | null
  }

  interface OverlayStateSnapshot {
    sessionId: string
    open: boolean
    overlay: boolean
  }

  const measureOverlayMetrics = (
    stage: HTMLElement,
    open: boolean,
    overlay: boolean,
  ): OverlayMetricsSnapshot => {
    const nodes = queryStageGlideNodes(stage, composerGutterRef.current)
    const stageLeft = stage.getBoundingClientRect().left
    const content = nodes.composerColEl ?? nodes.threadColEl
    return {
      sessionId,
      open,
      overlay,
      height: nodes.railEl?.getBoundingClientRect().height ?? 0,
      contentRelLeft: content ? content.getBoundingClientRect().left - stageLeft : null,
      scrollerRelLeft: nodes.scrollerBtnEl
        ? nodes.scrollerBtnEl.getBoundingClientRect().left - stageLeft
        : null,
      findRelLeft: nodes.findEl ? nodes.findEl.getBoundingClientRect().left - stageLeft : null,
    }
  }

  const preOverlaySnapshotRef = useRef<OverlayMetricsSnapshot | null>(null)
  const overlayAnimsRef = useRef<Animation[]>([])
  const overlayStateRef = useRef<OverlayStateSnapshot | null>(null)
  const composerHeightAppliedRef = useRef(false)
  const glideDomActiveRef = useRef(false)

  useLayoutEffect(() => {
    const stage = stageRef.current
    const composer = composerGutterRef.current
    // --kb-composer-h 仅用于窄窗叠层看板贴齐输入框上方；宽屏并排模式不触碰该变量，避免开关看板时产生额外读写。
    if (!stage || !composer || !mountFloatingBoard || !overlayFloatingBoard) {
      if (composerHeightAppliedRef.current) {
        stage?.style.removeProperty('--kb-composer-h')
        composerHeightAppliedRef.current = false
      }
      return
    }
    let lastHeight = -1
    const syncComposerHeight = (): void => {
      const next = Math.max(0, Math.round(composer.offsetHeight))
      if (next === lastHeight) return
      lastHeight = next
      stage.style.setProperty('--kb-composer-h', `${next}px`)
      composerHeightAppliedRef.current = true
    }
    syncComposerHeight()
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(composer, syncComposerHeight)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      syncComposerHeight()
    })
    observer.observe(composer)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [mountFloatingBoard, overlayFloatingBoard, sessionId])

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !boardHost) return
    const check = (): void => {
      const width = stage.clientWidth
      if (width <= 0) return
      const nextNarrow = width < MIN_FLOATING_BOARD_STAGE_PX
      const domOverlay = stage.dataset.boardOverlay === 'true'
      const domFloating = stage.dataset.floatingBoard === 'true'
      if (domFloating && nextNarrow !== domOverlay && overlayAnimsRef.current.length === 0) {
        preOverlaySnapshotRef.current = measureOverlayMetrics(stage, domFloating, domOverlay)
      }
      setPanelBoardNarrow(sessionId, nextNarrow)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const resizeDefer = createShellResizeDeferrer(stage, check)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      check()
    })
    observer.observe(stage)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measureOverlayMetrics reads the pre-resize DOM snapshot before setPanelBoardNarrow commits
  }, [boardHost, sessionId])

  const gutterRef = useRef(gutter)
  useLayoutEffect(() => {
    gutterRef.current = gutter
  }, [gutter])
  const interruptedBoardGlide = useRef<FloatingBoardInterruptedValues | null>(null)
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !boardGlide) {
      interruptedBoardGlide.current = null
      glideNaturalEndRef.current = false
      if (glideDomActiveRef.current) {
        clearFloatingBoardGlideDom(stage)
        glideDomActiveRef.current = false
      }
      return
    }
    glideNaturalEndRef.current = false

    // 读批次：一次性采集几何尺寸与列宽上限，期间零 DOM 写入，避免触发二次强制同步样式重算与重排。
    const {
      railEl,
      cardEls,
      composerColEl,
      slotEl,
      threadColEl,
      columnScrollerEl,
      scrollerBtnEl,
      findEl,
    } = queryStageGlideNodes(stage, composerGutterRef.current)
    const contentEl = composerColEl ?? threadColEl
    const composerGutterEl = composerGutterRef.current

    // 优先读取输入框列宽（即 --thread-column）；回退到 .ks-thread__column 时需扣除左右 px-8 内边距。
    let maxColumnWidth: number | null = null
    if (contentEl) {
      const contentStyle = getComputedStyle(contentEl)
      const maxColRaw = Number.parseFloat(contentStyle.maxWidth)
      if (Number.isFinite(maxColRaw) && maxColRaw > 0) {
        const horizontalPadding =
          contentEl === threadColEl
            ? readCssPx(contentStyle.paddingLeft) + readCssPx(contentStyle.paddingRight)
            : 0
        const resolved = maxColRaw - horizontalPadding
        if (resolved > 0) maxColumnWidth = resolved
      }
    }

    const previous = interruptedBoardGlide.current
    interruptedBoardGlide.current = null
    const stageWidth = stage.clientWidth
    const railWidth = railEl?.offsetWidth ?? 0

    // 写批次：一次性写入纯合成层过渡变量与属性，后续不再触发同步布局读取。
    const prepared = prepareFloatingBoardGlideDom({
      stage,
      cards: cardEls,
      glide: boardGlide,
      stageWidth,
      gutterPx: gutterRef.current,
      railWidth,
      maxColumnWidth,
      overlay: overlayFloatingBoard,
      interrupted: previous,
    })
    glideDomActiveRef.current = prepared.ready

    // 空态/骨架态 .ks-column-scroller 子元素统一通过 WAAPI 合成层 translate 平移，
    // 兼顾带 animate-in 入场动效的子节点，且无需在 CSS 中使用 :not(.animate-in) 宽选择器。
    const scrollerAnimations: Animation[] = []
    if (prepared.ready && Math.abs(prepared.contentFromX) > 0.5 && columnScrollerEl) {
      const easing = boardGlide === 'close' ? FLOATING_BOARD_CLOSE_EASING : FLOATING_BOARD_EASING
      for (const child of columnScrollerEl.children) {
        if (child instanceof HTMLElement && typeof child.animate === 'function') {
          scrollerAnimations.push(
            child.animate([{ translate: `${prepared.contentFromX}px 0` }, { translate: '0px 0' }], {
              duration: FLOATING_BOARD_GLIDE_MS,
              easing,
            }),
          )
        }
      }
    }

    return () => {
      // 仅在过渡被中途打断时采集实时合成层状态用于反向衔接；自然结束时跳过多余的 getComputedStyle 读取。
      if (!glideNaturalEndRef.current && stage.dataset.boardGlideReady === 'true' && railEl) {
        const cardSnapshots = cardEls.map((card) => {
          const style = getComputedStyle(card)
          return {
            tx: readCssTranslateX(style.transform),
            opacity: readCssOpacity(style.opacity, boardGlide === 'open' ? 1 : 0),
          }
        })
        let leadingRailTx: number
        let leadingRailOpacity: number
        if (cardSnapshots.length > 0) {
          leadingRailTx = Math.min(...cardSnapshots.map((c) => c.tx))
          leadingRailOpacity = Math.max(...cardSnapshots.map((c) => c.opacity))
        } else {
          const railStyle = getComputedStyle(railEl)
          leadingRailTx = readCssTranslateX(railStyle.transform)
          leadingRailOpacity = readCssOpacity(railStyle.opacity, boardGlide === 'open' ? 1 : 0)
        }
        const activeMode = stage.dataset.boardGlideMode === 'clip' ? 'clip' : 'shift'
        let currentClipRight: number | null = null
        if (activeMode === 'clip') {
          const slotClip = slotEl ? readCssClipInsetRight(getComputedStyle(slotEl).clipPath) : null
          if (slotClip !== null) {
            currentClipRight = slotClip
          } else if (composerGutterEl) {
            const composerClip = readCssClipInsetRight(getComputedStyle(composerGutterEl).clipPath)
            if (composerClip !== null) {
              currentClipRight = Math.max(0, composerClip - gutterRef.current)
            }
          }
        }
        let contentTx = 0
        if (contentEl) {
          contentTx = readCssTranslateX(getComputedStyle(contentEl).transform)
        } else if (columnScrollerEl?.firstElementChild instanceof HTMLElement) {
          contentTx = readCssTranslateX(
            getComputedStyle(columnScrollerEl.firstElementChild).translate,
          )
        }
        interruptedBoardGlide.current = {
          direction: boardGlide,
          mode: activeMode,
          clipRight: currentClipRight,
          railTx: leadingRailTx,
          railOpacity: leadingRailOpacity,
          cards: cardSnapshots,
          contentTx,
          scrollerTx: scrollerBtnEl
            ? readCssTranslateX(getComputedStyle(scrollerBtnEl).transform)
            : null,
          findTx: findEl ? readCssTranslateX(getComputedStyle(findEl).translate) : null,
        }
      } else {
        glideNaturalEndRef.current = false
        interruptedBoardGlide.current = null
      }
      for (const anim of scrollerAnimations) anim.cancel()
      clearFloatingBoardGlideDom(stage, cardEls)
      glideDomActiveRef.current = false
    }
  }, [boardGlide, overlayFloatingBoard])

  useEffect(
    () => () => {
      for (const anim of overlayAnimsRef.current) anim.cancel()
      overlayAnimsRef.current = []
    },
    [],
  )

  useLayoutEffect(() => {
    const stage = stageRef.current
    const overlayActive = overlayFloatingBoard && layoutFloatingBoard
    const prev = overlayStateRef.current

    const cancelOverlayAnims = () => {
      for (const anim of overlayAnimsRef.current) anim.cancel()
      overlayAnimsRef.current = []
      if (stage) delete stage.dataset.boardOverlayTransition
    }

    // 看板关闭、开合滑移中或降动效态下绝不调用 getBoundingClientRect，避免紧跟 glide 写入触发第二次强制重排。
    if (
      !stage ||
      !boardHost ||
      !layoutFloatingBoard ||
      boardGlide !== null ||
      prefersReducedMotion() ||
      !prev ||
      prev.sessionId !== sessionId ||
      !prev.open
    ) {
      cancelOverlayAnims()
      overlayStateRef.current = { sessionId, open: layoutFloatingBoard, overlay: overlayActive }
      preOverlaySnapshotRef.current = null
      return
    }

    if (prev.overlay === overlayActive) {
      overlayStateRef.current = { sessionId, open: layoutFloatingBoard, overlay: overlayActive }
      return
    }

    const wasAnimating = overlayAnimsRef.current.length > 0
    const first = wasAnimating
      ? measureOverlayMetrics(stage, layoutFloatingBoard, prev.overlay)
      : preOverlaySnapshotRef.current

    cancelOverlayAnims()
    overlayStateRef.current = { sessionId, open: layoutFloatingBoard, overlay: overlayActive }
    preOverlaySnapshotRef.current = null
    if (!first) return

    const nodes = queryStageGlideNodes(stage, composerGutterRef.current)
    const railEl = nodes.railEl
    const last = measureOverlayMetrics(stage, layoutFloatingBoard, overlayActive)
    const anims: Animation[] = []
    const duration = FLOATING_BOARD_GLIDE_MS
    const timing: KeyframeAnimationOptions = { duration, easing: FLOATING_BOARD_EASING }

    if (
      railEl &&
      typeof railEl.animate === 'function' &&
      first.height > 0 &&
      last.height > 0 &&
      Math.abs(first.height - last.height) > 1
    ) {
      anims.push(
        railEl.animate(
          [{ maxHeight: `${first.height}px` }, { maxHeight: `${last.height}px` }],
          timing,
        ),
      )
    }

    const pushShift = (els: Iterable<HTMLElement>, deltaX: number) => {
      if (Math.abs(deltaX) <= 0.5) return
      for (const el of els) {
        if (typeof el.animate === 'function') {
          anims.push(
            el.animate(
              [
                { transform: `translate3d(${deltaX}px, 0, 0)` },
                { transform: 'translate3d(0, 0, 0)' },
              ],
              timing,
            ),
          )
        }
      }
    }

    if (first.contentRelLeft !== null && last.contentRelLeft !== null) {
      const contentTargets: HTMLElement[] = []
      if (nodes.threadColEl) contentTargets.push(nodes.threadColEl)
      const gripColEl = nodes.bodyEl?.querySelector<HTMLElement>(
        ':scope > .ks-width-grips > .ks-thread__column',
      )
      if (gripColEl) contentTargets.push(gripColEl)
      const sentBackCardEl = nodes.bodyEl?.querySelector<HTMLElement>(
        ':scope > .ks-sent-back > .ks-sent-back__card',
      )
      if (sentBackCardEl) contentTargets.push(sentBackCardEl)
      const projectConfigBannerCardEl = nodes.bodyEl?.querySelector<HTMLElement>(
        ':scope > .ks-project-config-banner > .ks-project-config-banner__card',
      )
      if (projectConfigBannerCardEl) contentTargets.push(projectConfigBannerCardEl)
      if (nodes.composerColEl) contentTargets.push(nodes.composerColEl)
      if (nodes.columnScrollerEl) {
        for (const child of nodes.columnScrollerEl.children) {
          if (child instanceof HTMLElement) contentTargets.push(child)
        }
      }
      pushShift(contentTargets, first.contentRelLeft - last.contentRelLeft)
    }

    if (first.scrollerRelLeft !== null && last.scrollerRelLeft !== null) {
      const scrollerTargets: HTMLElement[] = []
      if (nodes.scrollerBtnEl) scrollerTargets.push(nodes.scrollerBtnEl)
      const olderSpinnerEl = nodes.threadEl?.querySelector<HTMLElement>(
        ':scope > .ks-older-loading > .ks-older-loading__spinner',
      )
      if (olderSpinnerEl) scrollerTargets.push(olderSpinnerEl)
      pushShift(scrollerTargets, first.scrollerRelLeft - last.scrollerRelLeft)
    }

    const findEl = nodes.findEl
    if (
      findEl &&
      typeof findEl.animate === 'function' &&
      first.findRelLeft !== null &&
      last.findRelLeft !== null
    ) {
      const findDeltaX = first.findRelLeft - last.findRelLeft
      if (Math.abs(findDeltaX) > 0.5) {
        anims.push(
          findEl.animate([{ translate: `${findDeltaX}px 0` }, { translate: '0 0' }], timing),
        )
      }
    }

    if (anims.length > 0) {
      stage.dataset.boardOverlayTransition = overlayActive ? 'enter' : 'leave'
      overlayAnimsRef.current = anims
      anims[0]!.onfinish = () => {
        if (overlayAnimsRef.current === anims) {
          overlayAnimsRef.current = []
          delete stage.dataset.boardOverlayTransition
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measureOverlayMetrics reads live DOM for the current stage state
  }, [boardHost, sessionId, layoutFloatingBoard, overlayFloatingBoard, boardGlide])

  return (
    <LinkSessionContext value={sessionId}>
      <div
        ref={sessionRootRef}
        className="ks-session relative flex h-full min-h-0 flex-col"
        {...drop.handlers}
      >
        {header !== undefined ? (
          header
        ) : embedded ? null : (
          <SessionHeader summary={summary} session={session} />
        )}
        <div
          ref={stageRef}
          className="ks-session-stage relative flex min-h-0 flex-1"
          data-floating-board={layoutFloatingBoard ? 'true' : undefined}
          data-board-overlay={overlayFloatingBoard && mountFloatingBoard ? 'true' : undefined}
          data-board-glide={boardGlide ? 'true' : undefined}
          style={{ '--kb-scrollbar-gutter': `${gutter}px` } as CSSProperties}
        >
          <div className="ks-session-stage__main flex min-h-0 min-w-0 flex-1 flex-col">
            <ProjectPathContext value={folder}>
              <WorkspaceFoldersContext value={workspaceFolders}>
                <BotGrantedFoldersContext
                  value={botGrantedFolders.length > 0 ? botGrantedFolders : null}
                >
                  {/* The drop zone covers the thread and leaves the composer in view. */}
                  <div
                    className="ks-session-stage__body relative flex min-h-0 flex-1 flex-col"
                    data-thread-body={sessionId}
                  >
                    {summary.task && <StepSentBack summary={summary} />}
                    {!archived && !away && !sessionIsArchived && !archivedProject && (
                      <ProjectConfigSkippedBanner
                        sessionId={sessionId}
                        skipped={session?.projectConfigSkipped}
                      />
                    )}
                    {body}
                    <DropOverlay
                      shown={drop.over}
                      starting={status === 'starting'}
                      agentName={name}
                    />
                  </div>
                </BotGrantedFoldersContext>
              </WorkspaceFoldersContext>
            </ProjectPathContext>
            {/* Leaves the width the column's scrollbar and floating rail take, so the composer centres on the thread. */}
            <div
              ref={composerGutterRef}
              className="ks-composer-gutter flex max-h-full min-h-0 shrink flex-col"
              style={{ '--kb-gutter': `${gutter}px` } as CSSProperties}
            >
              <div
                className={
                  embedded
                    ? 'ks-composer-gutter__inner flex min-h-0 flex-col px-3 pb-3'
                    : 'ks-composer-gutter__inner flex min-h-0 flex-col px-8 pb-6'
                }
              >
                <div
                  data-thread-column=""
                  className="ks-composer-column mx-auto flex min-h-0 w-full max-w-(--thread-column) flex-col gap-2"
                >
                  {!takesMessages &&
                    (stateRow || hasSessionSshForwards || hasPendingInterSession) && (
                      <ComposerTray
                        key={sessionId}
                        alone
                        state={stateRow}
                        session={hasPendingInterSession ? session : undefined}
                        sessionId={sessionId}
                        hostId={hostId}
                      />
                    )}
                  <ExtensionWidgets
                    sessionId={sessionId}
                    placement="aboveEditor"
                    enabled={!!session && !archived && !away}
                  />
                  <div className="flex min-h-0 flex-col">
                    {away ? (
                      (awayBar ?? (session && <HostAway host={away} inline />))
                    ) : lockedBar ? (
                      lockedBar
                    ) : isSubagent && !swarmDirect ? (
                      swarmWorkerMode === 'killed' && swarmMember ? (
                        <SwarmWorkerKilledBar
                          summary={summary}
                          session={session}
                          swarmMember={swarmMember}
                        />
                      ) : (
                        <SubagentBar summary={summary} session={session} />
                      )
                    ) : isBotWork ? (
                      <BotWorkBar summary={summary} />
                    ) : sessionIsArchived ? (
                      archivedBar !== undefined ? (
                        archivedBar
                      ) : (
                        <ArchivedComposer sessionId={sessionId} />
                      )
                    ) : archivedProject ? (
                      <ArchivedProjectComposer project={archivedProject} />
                    ) : unreadableWorktree ? (
                      // 工作树元数据损坏不可读时保持只读，避免误落回项目主目录。
                      <WorktreeGoneComposer />
                    ) : session ? (
                      // Its menus and its tray, grown upward, open over the thread above it.
                      <div className="relative z-10 flex min-h-0 flex-col has-aria-expanded:z-20">
                        {/* An agent removed or turned off: the session goes on with another one. */}
                        <Composer
                          key={sessionId}
                          sessionId={sessionId}
                          agentName={name}
                          mustSwitch={agentRemoved || agentOff}
                          swarmWorker={swarmDirect && swarmMember ? swarmMember : undefined}
                          trayState={stateRow}
                          trayAgentId={summary.agentId}
                          trayHostId={hostId}
                          trayShowComputer={computer}
                          trayShowBackground={!showFloatingBoard && !swarmDirect}
                        />
                      </div>
                    ) : (
                      <ComposerPlaceholder agentId={summary.agentId} hostId={hostId} />
                    )}
                  </div>
                  <ExtensionWidgets
                    sessionId={sessionId}
                    placement="belowEditor"
                    enabled={!!session && !archived && !away}
                  />
                  <ExtensionStatusBar
                    sessionId={sessionId}
                    enabled={!!session && !archived && !away}
                  />
                </div>
              </div>
            </div>
          </div>
          {mountFloatingBoard && (
            <Suspense fallback={null}>
              <FloatingBoardRail sessionId={sessionId} overlay={overlayFloatingBoard} />
            </Suspense>
          )}
        </div>
        <AnimatePresence>
          {lit && (
            <SurfaceLight
              key="computer"
              placement="inside"
              act={session?.computer?.act?.seq ?? 0}
              radius={SHEET_INSIDE_RADIUS}
            />
          )}
        </AnimatePresence>
        <Announcer summary={summary} name={name} />
      </div>
    </LinkSessionContext>
  )
}

/** 仅沿舞台外壳直接子代链定位悬浮看板过渡所需节点，避免深度遍历长对话消息子树。 */
function queryStageGlideNodes(stage: HTMLElement, composerGutterEl: HTMLElement | null) {
  const mainEl = stage.querySelector<HTMLElement>(':scope > .ks-session-stage__main')
  const bodyEl = mainEl?.querySelector<HTMLElement>(':scope > .ks-session-stage__body') ?? null
  const threadEl = bodyEl?.querySelector<HTMLElement>(':scope > .ks-thread') ?? null
  const railEl = stage.querySelector<HTMLElement>(':scope > .kb-floating-rail')
  const cardEls = railEl
    ? [
        ...railEl.querySelectorAll<HTMLElement>(
          ':scope > .kb-floating-scroll > .kb-float-stack > .kb-project-card, :scope > .kb-floating-scroll > .kb-float-stack > .kb-float-sections > .kb-rail-slot',
        ),
      ]
    : []
  const composerColEl =
    composerGutterEl?.querySelector<HTMLElement>(
      ':scope > .ks-composer-gutter__inner > .ks-composer-column',
    ) ?? null
  const slotEl =
    threadEl?.querySelector<HTMLElement>(
      ':scope > [data-slot="message-scroller-viewport"] > .ks-thread__slot',
    ) ?? null
  const threadColEl = slotEl?.querySelector<HTMLElement>(':scope > .ks-thread__column') ?? null
  const columnScrollerEl =
    bodyEl?.querySelector<HTMLElement>(':scope > .ks-column-scroller') ?? null
  const scrollerBtnEl =
    threadEl?.querySelector<HTMLElement>(
      ':scope > [data-slot="message-scroller-button"], :scope > .ks-jump',
    ) ?? null
  const findEl = threadEl?.querySelector<HTMLElement>(':scope > .ks-find') ?? null
  return {
    bodyEl,
    threadEl,
    railEl,
    cardEls,
    composerColEl,
    slotEl,
    threadColEl,
    columnScrollerEl,
    scrollerBtnEl,
    findEl,
  }
}

/**
 * 控制悬浮看板的滑入/滑出过渡，并在关闭动画结束前保持悬浮轨挂载。
 * 切换会话、切换悬浮可用性、跨越窄窗叠层阈值或启用减少动态效果时直接落位。
 */
function useFloatingBoardGlide(
  sessionId: string,
  open: boolean,
  available: boolean,
  overlay: boolean,
  naturalEndRef?: RefObject<boolean>,
) {
  const [state, setState] = useState(() =>
    initialFloatingBoardGlideState(sessionId, open, available, overlay),
  )
  const next = nextFloatingBoardGlideState(state, {
    sessionId,
    open,
    available,
    overlay,
    reducedMotion: prefersReducedMotion(),
  })
  if (next !== state) setState(next)
  useEffect(() => {
    if (!next.glide) return
    const timer = setTimeout(() => {
      if (naturalEndRef) naturalEndRef.current = true
      setState((current) => finishFloatingBoardGlideState(current))
    }, FLOATING_BOARD_GLIDE_MS)
    return () => clearTimeout(timer)
  }, [next.glide, naturalEndRef])
  return next
}

/** An aria-live region for permission requests, questions and turn ends, which happen out of view. */
function Announcer({ summary, name }: { summary: SessionSummary; name: string }) {
  const { t } = useTranslation('session')
  const [event, setEvent] = useState<'approval' | 'question' | 'finished' | null>(null)
  const asked = useThreadsStore((s) => awaitsAnswer(s.replicas[summary.id]?.state))
  const previous = useRef(summary)
  useEffect(() => {
    const before = previous.current
    previous.current = summary
    if (summary.permissionCount > before.permissionCount) {
      setEvent(asked ? 'question' : 'approval')
    } else if (
      isActivelyRunning(before) &&
      !isActivelyRunning(summary) &&
      (summary.status === 'ready' || summary.phase === 'waiting_background')
    ) {
      setEvent('finished')
    }
  }, [summary, asked])
  // The thread can arrive after the summary that counted the request.
  if (event === 'approval' && asked && summary.permissionCount > 0) setEvent('question')
  return (
    <div aria-live="polite" className="sr-only">
      {event === 'approval'
        ? t('view.announceApproval', { agent: name })
        : event === 'question'
          ? t('view.announceQuestion', { agent: name })
          : event === 'finished'
            ? t('view.announceFinished', { agent: name })
            : ''}
    </div>
  )
}

/** The most rows a number key picks: 1 to 9. */
const NUMBERED = 9

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"], .xterm'))

// What answers Enter itself, so it never also answers a request.
const handlesEnter = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  !!target.closest(
    'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"], [role="checkbox"], [role="switch"]',
  )

/**
 * Number keys 1 to 9 pick a row of the first card waiting for the user (a question or a new site)
 * while the composer is empty, Enter allows a request or takes a card's highlighted option, and
 * Mod+Enter confirms any card, unless the focus is on a control of its own.
 */
function usePermissionKeys(
  sessionId: string,
  focused: boolean,
  containerRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!focused) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.shiftKey || event.repeat) return
      const confirm = event.key === 'Enter' && (isMac ? event.metaKey : event.ctrlKey)
      if (!confirm && (event.metaKey || event.ctrlKey)) return
      const enter = event.key === 'Enter' && !confirm
      const n = Number(event.key)
      if (!enter && !confirm && (!Number.isInteger(n) || n < 1 || n > NUMBERED)) return
      if (event.defaultPrevented || event.isComposing) return
      if (enter && handlesEnter(event.target)) return
      if (
        isEditable(event.target) ||
        isSessionOverlayOpen(containerRef.current) ||
        readDraft(sessionId).trim()
      ) {
        return
      }
      if (pressWaitingCard(sessionId, confirm ? 'confirm' : enter ? 'enter' : n)) {
        event.preventDefault()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionId, focused, containerRef])
}

/**
 * Esc cancels the running turn from anywhere in the session, unless something else takes it; while
 * a card waits for the user it takes Esc as its Deny, as its button shows, and the turn goes on.
 */
function useEscapeToCancel({
  sessionId,
  running,
  focused,
  hostId,
  projectPath,
  allowRestore,
  onError,
  containerRef,
}: {
  sessionId: string
  running: boolean
  focused: boolean
  hostId: string | null
  projectPath: string | null
  allowRestore: boolean
  onError: (error: unknown) => void
  containerRef: RefObject<HTMLElement | null>
}): void {
  useEffect(() => {
    if (!running || !focused) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      // 处于视频等 HTML 全屏态时，首次按 Esc 仅用于退出全屏，不取消会话或拒绝审批卡。
      if (document.fullscreenElement) return
      if (isSessionOverlayOpen(containerRef.current)) return
      const target = event.target
      // The composer handles its own Esc; other fields keep theirs.
      if (isEditable(target)) return
      if (firstWaiting(sessionId)) {
        event.preventDefault()
        pressWaitingCard(sessionId, 'escape')
        return
      }
      cancelTurnWithRestore({
        sessionId,
        hostId,
        projectPath,
        sessionActive: running,
        allowRestore,
        onError,
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionId, running, focused, hostId, projectPath, allowRestore, onError, containerRef])
}
