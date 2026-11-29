import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { AlertCircleIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { isActivelyRunning, type SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { SurfaceLight } from '@renderer/components/control/surface-light'
import { Button } from '@renderer/components/ui/button'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { HarnessPageButton } from '@renderer/features/agents/fix-button'
import { harnessAtFault } from '@renderer/features/agents/problem-fix'
import { openHostSettings } from '@renderer/features/settings/host-sections'
import { FloatingBoardRail } from '@renderer/features/board/board-pane'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { SHEET_INSIDE_RADIUS } from '@renderer/features/shell/sheet'
import { usePane } from '@renderer/features/split/pane-context'
import { StepSentBack } from '@renderer/features/tasks/step-crumb'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { errorMessage, host } from '@renderer/lib/host'
import { isMac, isWeb } from '@renderer/lib/platform'
import { AccountMovedAlert } from '@renderer/features/agents/moved-accounts'
import { useMissingCopy } from '@renderer/features/settings/harness-install'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { ensureFiles, ensureFreshFiles } from '@renderer/stores/files'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import {
  findProjectForSession,
  isProjectArchived,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, sessionArchived, useSessionsStore } from '@renderer/stores/sessions'
import { focusSession, reloadSession, useThreadsStore } from '@renderer/stores/threads'
import {
  isFloatingBoardOpen,
  MIN_FLOATING_BOARD_STAGE_PX,
  openAgentSettings,
  openHarnessSettings,
  addSideTab,
  setPanelBoardNarrow,
  shownPanel,
  useViewStore,
} from '@renderer/stores/view'
import { DropOverlay } from './attachments/drop-overlay'
import { useFileDrop } from './attachments/use-file-drop'
import { Composer } from './composer/composer'
import { readDraft } from './composer/drafts'
import { ExtensionStatusBar, ExtensionWidgets } from './extension-ui'
import { preloadRenderers, useRenderersReady } from './markdown/preload'
import { LinkSessionContext } from './open-link'
import { QueueStack } from './queue-stack'
import { SessionHeader } from './session-header'
import { SessionLiveDock } from './session-live-dock'
import {
  ArchivedComposer,
  ArchivedProjectComposer,
  ColumnScroller,
  ComposerPlaceholder,
  FailedState,
  HostAway,
  InstallCopyButton,
  StartingAgent,
  ThreadSkeleton,
} from './session-states'
import { SignIn } from './sign-in'
import { SubagentBar } from './subagent-bar'
import { Thread } from './thread'
import { ThreadWidthGrips } from './thread-width-grips'
import { awaitsAnswer } from './turn-phase'
import { useSessionView } from './use-thread'
import { firstWaiting, pressWaitingCard } from './waiting-card'
import { sessionFolder } from '@renderer/lib/session-folder'
import { WorktreeGoneComposer, WorktreeState } from './worktree/worktree-state'

/** A session: its thread, and the composer or the subagent bar under it. */
export function SessionView({
  sessionId,
  hideHeader = false,
  archivedBar,
}: {
  sessionId: string
  /** Omits the standalone SessionHeader when embedded inside a host view such as BotWorkbench. */
  hideHeader?: boolean
  /** Optional custom footer replacing the default ArchivedComposer when viewing archived sessions. */
  archivedBar?: ReactNode
}) {
  const summary = useSessionsStore((s) => s.byId[sessionId])
  if (!summary) return null
  return <SessionBody summary={summary} hideHeader={hideHeader} archivedBar={archivedBar} />
}

function SessionBody({
  summary,
  hideHeader,
  archivedBar,
}: {
  summary: SessionSummary
  hideHeader: boolean
  archivedBar?: ReactNode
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
  const agentRemoved = useAgentsStore(
    (s) => agentsOn(s, hostId).byId[summary.agentId]?.registered === false,
  )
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
  const lit = computer && session?.computer?.control !== 'you' && !paneShown
  // The Computer tab joins the side panel's row by itself once the session uses this computer.
  const computerTab = computer && !isWeb && hostId === null
  useEffect(() => {
    if (computerTab) addSideTab(sessionId, 'computer')
  }, [computerTab, sessionId])

  useEffect(() => {
    preloadRenderers()
    void focusSession(sessionId)
  }, [sessionId])

  const folder = sessionFolder(summary)

  const [actionError, setActionError] = useState<string | null>(null)
  // A queued message's failed action; the stack clears it with its next action or its last item.
  const [queueError, setQueueError] = useState<string | null>(null)
  const gutter = useScrollbarGutter()
  const status = session?.status ?? summary.status
  // Idle-waiting on background tasks keeps the underlying prompt open, but the thread and
  // composer present as stopped (matching Claude Code between turns with background work).
  const waitingBackground =
    status === 'running' &&
    (session ? session.waitingBackground === true : summary.phase === 'waiting_background')
  const running = (status === 'running' && !waitingBackground) || status === 'awaiting_permission'
  // File references in replies link to the project's files once their list is known: read when
  // the session shows, and again after a turn that changed the files.
  useEffect(() => {
    if (running) ensureFiles(folder)
    else ensureFreshFiles(folder)
  }, [folder, running])
  const fail = useCallback((e: unknown) => setActionError(errorMessage(e)), [])
  // Settings › Agents of the host the agent is on.
  const openAgents = (agentId: AgentId | null) => {
    openHostSettings(hostId)
    openAgentSettings(agentId)
  }
  const retry = () => {
    setActionError(null)
    host('sessions.retry', { sessionId }).catch(fail)
  }

  const pane = usePane()
  const focused = pane?.focused ?? true
  usePermissionKeys(sessionId, focused)
  useEscapeToCancel(sessionId, !!session && running, focused, fail)
  const drop = useFileDrop(
    session && !archived && summary.origin !== 'subagent' ? sessionId : null,
    status === 'starting',
  )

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
  } else if (status === 'auth_required' && empty) {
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
        <p className="animate-in text-ui text-muted-foreground fade-in animation-duration-(--duration-slow)">
          {t('newSession.whatToWorkOn', { agent: name })}
        </p>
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
            !!session &&
            !away &&
            !archived &&
            summary.origin !== 'subagent' &&
            summary.worktree?.state !== 'gone'
          }
        />
        <ThreadWidthGrips gutter={gutter} />
      </>
    )
  }

  const stageRef = useRef<HTMLDivElement>(null)
  const phone = usePhoneWindow()
  const boardHost = !hideHeader && summary.origin !== 'subagent'

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !boardHost) return
    const check = (): void => {
      const width = stage.clientWidth
      if (width <= 0) return
      setPanelBoardNarrow(sessionId, width < MIN_FLOATING_BOARD_STAGE_PX)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [boardHost, sessionId])

  const floatingBoardOpen = useViewStore((s) => isFloatingBoardOpen(s, sessionId, phone))
  const showFloatingBoard = boardHost && floatingBoardOpen

  return (
    <LinkSessionContext value={sessionId}>
      <div className="ks-session relative flex h-full min-h-0 flex-col" {...drop.handlers}>
        {!hideHeader && <SessionHeader summary={summary} session={session} />}
        <div
          ref={stageRef}
          className="ks-session-stage relative flex min-h-0 flex-1"
          data-floating-board={showFloatingBoard ? 'true' : undefined}
          style={{ '--kb-scrollbar-gutter': `${gutter}px` } as CSSProperties}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ProjectPathContext value={folder}>
              {/* The drop zone covers the thread and leaves the composer in view. */}
              <div className="relative flex min-h-0 flex-1 flex-col" data-thread-body={sessionId}>
                {summary.task && <StepSentBack summary={summary} />}
                {body}
                <DropOverlay shown={drop.over} starting={status === 'starting'} agentName={name} />
              </div>
            </ProjectPathContext>
            {/* Leaves the width the column's scrollbar and floating rail take, so the composer centres on the thread. */}
            <div
              className="ks-composer-gutter"
              style={{ '--kb-gutter': `${gutter}px` } as CSSProperties}
            >
              <div className="px-8 pb-6">
                <div className="mx-auto flex w-full max-w-(--thread-column) flex-col gap-2">
                  {session &&
                  status === 'failed' &&
                  movedTo &&
                  agentStatus?.movedAccounts?.refused ? (
                    <AccountMovedAlert
                      agent={name}
                      to={movedToName ?? movedTo}
                      message={
                        session.error?.message ?? t('view.couldNotContinue', { agent: name })
                      }
                      onRetry={retry}
                      onOpen={() => {
                        openHostSettings(hostId)
                        openHarnessSettings(movedTo)
                      }}
                    />
                  ) : session && status === 'failed' ? (
                    <FailedState
                      title={t('view.stopped', { agent: name })}
                      message={
                        session.error?.message ?? t('view.couldNotContinue', { agent: name })
                      }
                      detail={session.error?.detail}
                      onRetry={retry}
                      action={
                        missingCopy ? (
                          <InstallCopyButton missing={missingCopy} />
                        ) : (
                          harnessAtFault(agentStatus) && (
                            <HarnessPageButton status={agentStatus} hostId={hostId} />
                          )
                        )
                      }
                      report={{
                        hostId: otherHost?.id ?? null,
                        sessionId,
                        agentId: summary.agentId,
                      }}
                    />
                  ) : null}
                  {session && status === 'auth_required' && !empty && (
                    <Alert variant="warning" className="has-data-[slot=alert-action]:pr-36">
                      <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
                      <AlertTitle>{t('view.signInToContinue', { agent: name })}</AlertTitle>
                      <AlertDescription>{t('view.historyStays')}</AlertDescription>
                      <AlertAction className="flex gap-1.5">
                        <Button size="xs" variant="outline" onClick={retry}>
                          {t('common:actions.retry')}
                        </Button>
                        <Button size="xs" onClick={() => openAgents(summary.agentId)}>
                          {t('view.signIn')}
                        </Button>
                      </AlertAction>
                    </Alert>
                  )}
                  {agentRemoved && (
                    <Alert variant="warning">
                      <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
                      <AlertTitle>{t('view.agentRemoved', { agent: name })}</AlertTitle>
                      <AlertDescription>{t('view.agentRemovedBody')}</AlertDescription>
                      <AlertAction>
                        <Button size="xs" variant="outline" onClick={() => openAgents(null)}>
                          {t('view.openAgents')}
                        </Button>
                      </AlertAction>
                    </Alert>
                  )}
                  {agentOff && !agentRemoved && (
                    <Alert variant="warning">
                      <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
                      <AlertTitle>{t('view.agentTurnedOff', { agent: name })}</AlertTitle>
                      <AlertDescription>{t('view.agentTurnedOffBody')}</AlertDescription>
                      <AlertAction>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => openAgents(summary.agentId)}
                        >
                          {t('view.openAgent')}
                        </Button>
                      </AlertAction>
                    </Alert>
                  )}
                  {summary.worktree && !archived && summary.origin !== 'subagent' && (
                    <WorktreeState sessionId={sessionId} worktree={summary.worktree} />
                  )}
                  {(actionError || queueError) && (
                    <p role="alert" className="animate-in px-1 text-xs text-danger fade-in">
                      {actionError ?? queueError}
                    </p>
                  )}
                  <SessionLiveDock
                    sessionId={sessionId}
                    agentId={summary.agentId}
                    hostId={hostId}
                    computerView={session && computer ? (session.computer ?? null) : null}
                    showSurfaces={!archived && !away && summary.origin !== 'subagent'}
                    showBackground={!!session && !archived && !away && !running}
                    onError={setQueueError}
                  />
                  <ExtensionWidgets
                    sessionId={sessionId}
                    placement="aboveEditor"
                    enabled={!!session && !archived && !away}
                  />
                  <div className="flex flex-col">
                    {/* Mounted only while something waits; its cards sit behind the composer. */}
                    {session &&
                      !archived &&
                      summary.origin !== 'subagent' &&
                      session.queue.length > 0 && (
                        <QueueStack session={session} onError={setQueueError} />
                      )}
                    {away ? (
                      session && <HostAway host={away} inline />
                    ) : summary.origin === 'subagent' ? (
                      <SubagentBar summary={summary} session={session} />
                    ) : sessionIsArchived ? (
                      archivedBar !== undefined ? (
                        archivedBar
                      ) : (
                        <ArchivedComposer sessionId={sessionId} />
                      )
                    ) : archivedProject ? (
                      <ArchivedProjectComposer project={archivedProject} />
                    ) : summary.worktree?.state === 'gone' ? (
                      // Its history stays readable; nothing more can run without the branch.
                      <WorktreeGoneComposer />
                    ) : session ? (
                      // Its menus open inside it, so while one is open it rises over the computer label.
                      <div className="relative z-10 has-aria-expanded:z-20">
                        {/* An agent removed or turned off: the session goes on with another one. */}
                        <Composer
                          key={sessionId}
                          session={session}
                          agentName={name}
                          mustSwitch={agentRemoved || agentOff}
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
          {showFloatingBoard && <FloatingBoardRail sessionId={sessionId} />}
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

// A waiting permission card is a dialog of the thread's own, not one over it.
// The composer keeps its menus mounted, hidden and inert, while they are closed.
const overlayOpen = () =>
  [
    ...document.querySelectorAll<HTMLElement>(
      '[role="menu"], [role="dialog"]:not(.ui-prc__card), [role="alertdialog"], [role="listbox"]',
    ),
  ].some((el) => !el.closest('[inert]') && el.checkVisibility({ visibilityProperty: true }))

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
function usePermissionKeys(sessionId: string, focused: boolean): void {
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
      if (isEditable(event.target) || overlayOpen() || readDraft(sessionId).trim()) return
      if (pressWaitingCard(sessionId, confirm ? 'confirm' : enter ? 'enter' : n)) {
        event.preventDefault()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionId, focused])
}

/**
 * Esc cancels the running turn from anywhere in the session, unless something else takes it; while
 * a card waits for the user it takes Esc as its Deny, as its button shows, and the turn goes on.
 */
function useEscapeToCancel(
  sessionId: string,
  running: boolean,
  focused: boolean,
  onError: (error: unknown) => void,
): void {
  useEffect(() => {
    if (!running || !focused) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (overlayOpen()) return
      const target = event.target
      // The composer handles its own Esc; other fields keep theirs.
      if (isEditable(target)) return
      if (firstWaiting(sessionId)) {
        event.preventDefault()
        pressWaitingCard(sessionId, 'escape')
        return
      }
      host('sessions.cancel', { sessionId }).catch(onError)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionId, running, focused, onError])
}
