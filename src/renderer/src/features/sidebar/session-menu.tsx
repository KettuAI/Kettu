import { ReminderMenu } from '@renderer/features/reminders/reminder-menu'
import { useRemindable } from '@renderer/features/reminders/use-remindable'
import { StepLeaveOutMenu } from '@renderer/features/tasks/leave-out-menu'
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react'
import {
  Add01Icon,
  Archive03Icon,
  ArrowMoveDownRightIcon,
  Cancel01Icon,
  CancelCircleIcon,
  FolderRemoveIcon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete02Icon,
  Download04Icon,
  FolderOpenIcon,
  GitBranchIcon,
  Layout2ColumnIcon,
  Link01Icon,
  LinkSquare02Icon,
  MessageAdd01Icon,
  PencilEdit02Icon,
  PictureInPictureExitIcon,
  PinIcon,
  RefreshIcon,
  SidebarBottomIcon,
  SidebarRightIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  StopCircleIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import { resumeCommand } from '@shared/resume-command'
import type { SessionSummary } from '@shared/agent-host'
import { botWorkVisibility, isActiveBotRequest, resolveShownBotChatSession } from '@shared/bots'
import { canStartNewSessionInWorktree } from '@shared/existing-worktree'
import { sessionPinScope, supportsProjectPin } from '@shared/session-pin'
import { planMultiPinMenu, planPinMenu, type PlanPinMenuInput } from '@shared/sidebar-pin-model'
import type { SessionView } from '@shared/thread'
import {
  deleteSession,
  descendantCount,
  forkSession,
  leaveSession,
  markSessionUnread,
  openNewSessionInWorktree,
  regenerateSessionTitle,
  retrySession,
  treeIds,
} from '@renderer/app/actions'
import { pinOwnWindow } from '@renderer/app/always-on-top'
import { emitAppEvent } from '@renderer/app/events'
import { bringHere, openInOwnWindow, putBack } from '@renderer/app/session-window'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ForkIcon } from '@renderer/components/fork-icon'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { DialogNote } from '@renderer/components/ui/dialog-parts'
import { Button } from '@renderer/components/ui/button'
import { RingSpinner } from '@renderer/components/ui/spinner'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { mapWslPathToWindows } from '@shared/wsl-path'
import { OpenInEditorMenu } from '@renderer/features/files/open-in-editor-menu'
import { isLocalProject } from '@renderer/features/files/operations'
import { useLocalWslDistroForPath } from '@renderer/features/files/wsl-local'
import { ReferenceIcon } from '@renderer/features/git/gh-reference'
import { PrIcon } from '@renderer/features/git/pr-icon'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { modelName } from '@renderer/features/session/conversation-markdown'
import {
  evaluateSessionsForComposer,
  findFrontComposer,
} from '@renderer/features/session/composer/composer-targets'
import {
  exportConversation,
  exportedConversation,
} from '@renderer/features/session/export-conversation'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { ExportFormats, MenuSlot } from '@renderer/features/slots/menu-slot'
import { ProjectScriptsMenu } from '@renderer/features/session/project-scripts-menu'
import type { SessionWorkspaceModel } from '@renderer/features/session/session-header-hooks'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { copySessionId, copyWithToast } from '@renderer/lib/clipboard'
import { basename, tokens } from '@renderer/lib/format'
import { errorMessage, host, sessionHost } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { fileManagerName, formatShortcut, isMac, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { ownSession } from '@renderer/lib/window-role'
import {
  agentName,
  agentsOn,
  isRunnableHarness,
  usableAgents,
  useAgentsStore,
} from '@renderer/stores/agents'
import { useBotsStore, useBotWorkVisibility } from '@renderer/stores/bots'
import { issueOf, pullRequestOf, useGitStore } from '@renderer/stores/git'
import {
  isAway,
  useHostSupportsExistingWorktree,
  useOtherHost,
  useOtherHosts,
  useTerminalAllowed,
} from '@renderer/stores/hosts'
import {
  findProjectForSession,
  hostSupportsSidebarPins,
  useProjectsStore,
} from '@renderer/stores/projects'
import { clearSelection } from '@renderer/stores/session-selection'
import {
  closeOwnWindow,
  showOwnWindow,
  useInOwnWindow,
  useSessionWindows,
} from '@renderer/stores/session-windows'
import {
  isMarkedUnread,
  hostOfSession,
  listedSubSessions,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
export { SessionTitleField } from './session-title-field'
import {
  allPanes,
  canSplit,
  focusedPane,
  paneWithSession,
  type SplitReason,
} from '@renderer/features/split/layout'
import { usePane } from '@renderer/features/split/pane-context'
import { splitSize } from '@renderer/features/split/session-drag-model'
import {
  openInSplit,
  openNewSubSession,
  openSession,
  shownBotId,
  shownLayoutSessions,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'
import { askRestart, cancelRestart, continueInNewSession, useRestartOption } from './restart-model'
import {
  ACCELERATORS,
  canArchiveSession,
  canDeleteAtOnce,
  isAccidentalMenuStop,
  isRunning,
  MULTI_ACCELERATORS,
  multiSessionMenuGroups,
  QUICK_DELETE,
  rootSessionIds,
  rowCopyItems,
  rowWorktreeItems,
  runSessionMenuAccelerator,
  sessionMenuGroups,
  settle,
  SPLIT_ACCELERATORS,
  ARCHIVE_ALONE,
  type SessionMenuItem,
  type SessionMenuPlace,
} from './session-menu-model'
import { useHostLabel } from './host-label'
import { runPinSession, runPinSessions, useHasHostLayer } from './pin-actions'
import { PinMenuEntry } from './pin-menu'
import {
  useAnyArchiveChecking,
  useAnyArchivePending,
  useArchiveChecking,
  useArchivePending,
} from './archive-confirm-model'
import { archiveWithUndo } from './archive-with-undo'
import { workAtStake, type WorkAtStake } from './running-work'
import { RunningWorkList } from './running-work-list'
import { dissolveRows } from './row-dust'
import { markReturning } from './row-exit'
import { setLinkDialog } from '@renderer/stores/board'
import { linkedIssues } from './row-badges'
import { sessionPullRequests } from './session-prs'
import { MenuWhat } from './sidebar-menu-parts'
import { SubagentsMenu } from './subagents-menu'
import { UnreadMenuItem } from './unread-menu-item'
import { listedSubagents } from './subagents'
import { sessionFolder } from '@renderer/lib/session-folder'
import {
  refreshSessionTerminals,
  requestCloseAllTerminals,
} from '@renderer/features/terminal/close-all-terminals-model'
import {
  askRemoveWorktree,
  canRemoveWorktree,
  hasLiveWorktree,
  offerWorktreeRemoval,
} from '@renderer/features/worktrees/remove-worktree-model'
import { terminalsOf, useTerminalsStore } from '@renderer/stores/terminals'

/** An accelerator as the menu shows it: macOS's symbols, or the key names elsewhere. */
function shortcutLabel(shortcut: string): string {
  if (shortcut === 'Backspace') return isMac ? '⌫' : 'Backspace'
  return formatShortcut(shortcut)
}

/** Whether a session in a pane in view shows the given session. */
function useInFront(sessionId: string): boolean {
  return useViewStore(
    (s) =>
      !s.settings.open &&
      allPanes(s.layout).some(
        (pane) =>
          s.visiblePanes.includes(pane.id) &&
          pane.view.kind === 'session' &&
          pane.view.sessionId === sessionId,
      ),
  )
}

/** The sessions the host counts as in view: those of the panes, and the chat a Bot's page shows. */
function useShownSessions(): readonly string[] {
  const panes = useViewStore(useShallow(shownLayoutSessions))
  const botId = useViewStore(shownBotId)
  const chat = useBotsStore((s) =>
    botId === null ? null : resolveShownBotChatSession(s.byId[botId], s.chatShown),
  )
  return chat === null ? panes : [...panes, chat]
}

/** How many unselected sub-sessions in the list these sessions have, which archiving alone leaves there. */
function useListedSubSessions(ids: readonly string[]): number {
  return useSessionsStore((s) => {
    const picked = new Set(ids)
    return ids.reduce(
      (n, id) => n + listedSubSessions(s.byId, id).filter((child) => !picked.has(child.id)).length,
      0,
    )
  })
}

/**
 * A session's actions. A context menu is a Base UI menu, so the same items serve the row's context
 * menu and the top bar's More menu (`place`); each passes `runSessionMenuAccelerator` as its
 * popup's `onKeyDown`.
 */
export function SessionMenuItems({
  summary,
  place = 'row',
  onRename,
  onNewSubSession,
  onDelete,
  subagents,
  scripts,
  what = false,
  onClose,
}: {
  summary: SessionSummary
  place?: SessionMenuPlace
  /** Starts the menu with the session's title and computer, as a sidebar row's menu does. */
  what?: boolean
  /**
   * Closes the menu. Given, the pin keys run from the top level too, though their items sit in the
   * Pin submenu.
   */
  onClose?: () => void
  /** The project's scripts, which the More menu runs and opens the workspace popover to manage. */
  scripts?: { model: SessionWorkspaceModel; onManage: () => void }
  /** Left out where nothing renames the session, which leaves Rename out of the menu. */
  onRename?: () => void
  /** New session opens for a sub-session, and its composer takes the focus from the menu. */
  onNewSubSession: () => void
  onDelete: () => void
  /** The row's sub-agents, which the menu lists as its badge does; left out where it has none. */
  subagents?: readonly SessionSummary[]
}) {
  const { t } = useTranslation(['sidebar', 'common', 'shell', 'bots', 'composer'])
  const pane = usePane()
  const own = ownSession()
  const canLeave = place === 'more' && !own && !!pane && !pane.split && pane.view.kind === 'session'
  const elsewhere = useInOwnWindow(summary.id)
  const pinnedWindow = useSessionWindows((s) => s.byId[summary.id]?.pinned === true)
  // The agents of the session's host that can run one now; More options opens New session with
  // every agent.
  const hostId = hostOfSession(summary)
  const agents = useAgentsStore(
    useShallow((s) => {
      const { order, byId } = agentsOn(s, hostId)
      return usableAgents(order, byId).filter(
        (a) => isRunnableHarness(a) && !a.hidden && !a.disabled,
      )
    }),
  )
  const canFork = useAgentsStore(
    (s) => !!agentsOn(s, hostId).byId[summary.agentId]?.capabilities?.forkSession,
  )
  const inFront = useInFront(summary.id)
  const restart = useRestartOption(summary)
  const frontComposer = place === 'row' ? findFrontComposer() : null
  const isCurrentForReference =
    frontComposer?.sessionId === summary.id || (frontComposer === null && inFront)
  const referenceEval =
    place === 'row' && !isCurrentForReference
      ? evaluateSessionsForComposer([summary], frontComposer, (key, options) =>
          String(t(key as never, options as never)),
        )
      : null
  // A session a pane shows already, in view or folded, has no Open in split view.
  const inSplit = useViewStore((s) => !!paneWithSession(s.layout, summary.id))
  const terminal = useTerminalAllowed(summary.projectPath)
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostId)
  const unread = isMarkedUnread(summary)
  const shownSessions = useShownSessions()
  const running = isRunning(summary)
  const botWorkActive = useBotsStore((s) =>
    summary.origin === 'bot_work'
      ? isActiveBotRequest(findBotWorkRequest(s.requestsById, summary))
      : false,
  )
  const botWorkVisibility = useBotWorkVisibility(summary)
  const remind = useRemindable(
    summary,
    summary.origin === 'bot_work' && botWorkVisibility !== 'project',
  )
  const canToggleBotWorkVisibility = useProjectsStore((s) =>
    Boolean(
      summary.origin === 'bot_work' &&
      !summary.scratch &&
      findProjectForSession(s.projects, summary),
    ),
  )
  const archiveDisabled =
    summary.origin === 'bot_work' &&
    !canArchiveSession(botWorkActive ? { ...summary, activeBotRequest: true } : summary)
  // Only this computer's (and same-machine WSL 2 on Windows) folders open in its file manager and editors.
  const sessionDir = sessionFolder(summary)
  const wslDistro = useLocalWslDistroForPath(sessionDir)
  const localSessionDir = isLocalProject(sessionDir)
    ? sessionDir
    : wslDistro
      ? mapWslPathToWindows(hostPath(sessionDir), wslDistro)
      : null
  const local = localSessionDir !== null
  const resume = resumeCommand(summary, hostPath(sessionDir))
  const { id } = summary
  const regeneratingTitle = useSessionsStore((s) => Boolean(s.regeneratingTitles?.[id]))
  const archiveChecking = useArchiveChecking(id)
  const archivePending = useArchivePending(id)
  const terminalCount = useTerminalsStore((s) => (terminal ? terminalsOf(s.byId, id).length : 0))
  const subSessions = useListedSubSessions([id])
  const showFinished = useViewStore((s) => s.showFinishedSubagents)
  const listed = subagents ? listedSubagents(subagents, showFinished) : []

  const openedAtRef = useRef<number | null>(null)
  useEffect(() => {
    openedAtRef.current = performance.now()
    return () => {
      openedAtRef.current = null
    }
  }, [])

  useEffect(() => {
    if (terminal) void refreshSessionTerminals(summary.projectPath)
  }, [terminal, summary.projectPath])

  const hasHostLayer = useHasHostLayer()
  const hostLabel = useHostLabel(hostId)
  const hostAway = isAway(useOtherHost(hostId)?.connection ?? null)
  const supportsSidebarPins = useProjectsStore((s) => hostSupportsSidebarPins(s.noProjects, hostId))
  const pinPlan = planPinMenu({
    kind: 'session',
    scope: sessionPinScope(summary),
    hasHostLayer,
    hostSupportsSidebarPins: supportsSidebarPins,
    canProjectPin: supportsProjectPin(
      { parentId: summary.parentId, origin: summary.origin, scratch: summary.scratch },
      { allowScratch: supportsSidebarPins },
    ),
    away: hostAway,
  })
  const acceleratorOf = (name: SessionMenuItem) => ACCELERATORS[name]

  const item = (name: SessionMenuItem): ReactNode => {
    const accelerator = acceleratorOf(name)
    const shortcut = accelerator && (
      <DropdownMenuShortcut>{shortcutLabel(accelerator)}</DropdownMenuShortcut>
    )
    const props = { 'data-accelerator': accelerator }
    switch (name) {
      case 'stop':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            variant="destructive"
            onClick={(event) => {
              if (isAccidentalMenuStop(openedAtRef.current, performance.now(), event?.detail)) {
                event?.preventBaseUIHandler?.()
                return
              }
              void host('sessions.cancel', { sessionId: id }).catch((error: unknown) =>
                toast(errorMessage(error)),
              )
            }}
          >
            <Glyph icon={StopCircleIcon} size={15} />
            {t('row.stop')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'retry':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => void retrySession(id)}>
            <MenuGlyph icon={RefreshIcon} />
            {t('row.retry')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'restart':
        if (!restart) return null
        return (
          <Fragment key={name}>
            <DropdownMenuItem
              {...props}
              data-reason={restart.state === 'refused' ? '' : undefined}
              disabled={restart.state === 'refused' || restart.state === 'running'}
              title={restart.state === 'refused' ? restart.reason : undefined}
              className={cn(restart.state === 'refused' && 'h-auto items-start py-1.5')}
              onClick={() =>
                restart.state === 'waiting' ? cancelRestart(id) : void askRestart(summary)
              }
            >
              <Glyph
                icon={RefreshIcon}
                size={15}
                className={cn('shrink-0 text-icon', restart.state === 'refused' && 'mt-0.5')}
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">
                  {t(
                    restart.state === 'waiting'
                      ? 'restart.cancelLong'
                      : restart.state === 'running'
                        ? 'restart.running'
                        : 'restart.menu',
                  )}
                </span>
                {restart.state === 'refused' && (
                  <span className="mt-0.5 text-caption leading-snug text-tertiary">
                    {restart.reason}
                  </span>
                )}
              </span>
            </DropdownMenuItem>
            {restart.state === 'refused' && restart.by === 'agent' && (
              <DropdownMenuItem onClick={() => continueInNewSession(summary)}>
                <MenuGlyph icon={MessageAdd01Icon} />
                {t('restart.continueInNew')}
              </DropdownMenuItem>
            )}
          </Fragment>
        )
      case 'open':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            disabled={inFront}
            onClick={() => openSession(id, summary.projectPath)}
          >
            <MenuGlyph icon={LinkSquare02Icon} />
            {t('row.open')}
            {/* What opens it from its row; in the menu Enter runs the highlighted item. */}
            <DropdownMenuShortcut>{formatShortcut('Enter')}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'pin':
      case 'pinProject':
      case 'pinGlobal':
      case 'unpin':
        return null
      case 'unread':
        return (
          <UnreadMenuItem
            key={name}
            targets={[{ hostId, shown: shownSessions.includes(id) }]}
            unread={!unread}
            accelerator={accelerator}
            shortcut={shortcut}
            onMark={() =>
              void markSessionUnread(id, !unread).catch((error: unknown) =>
                toast(errorMessage(error)),
              )
            }
          />
        )
      case 'rename':
        return (
          <DropdownMenuItem key={name} {...props} onClick={onRename}>
            <MenuGlyph icon={PencilEdit02Icon} />
            {t('row.rename')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'regenerateTitle':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            disabled={regeneratingTitle}
            onClick={() =>
              void regenerateSessionTitle(id).catch((error: unknown) => toast(errorMessage(error)))
            }
          >
            {regeneratingTitle ? (
              <TurnDots phase="working" className="size-3.5" />
            ) : (
              <MenuGlyph icon={SparklesIcon} />
            )}
            {regeneratingTitle ? t('row.regeneratingTitle') : t('row.regenerateTitle')}
          </DropdownMenuItem>
        )
      case 'fork':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() =>
              void forkSession(id).catch((error: unknown) => toast(errorMessage(error)))
            }
          >
            <ForkIcon />
            {summary.worktree && hasLiveWorktree(summary)
              ? t('worktree.forkNew')
              : place === 'more'
                ? t('row.forkFromHere')
                : t('row.fork')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'forkSame':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() =>
              void forkSession(id, undefined, 'same').catch((error: unknown) =>
                toast(errorMessage(error)),
              )
            }
          >
            <ForkIcon />
            {t('worktree.forkSame')}
          </DropdownMenuItem>
        )
      case 'newInWorktree':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() => {
              if (!summary.worktree) return
              openNewSessionInWorktree(summary.projectPath, {
                path: summary.worktree.path,
                branch: summary.worktree.branch,
              })
            }}
          >
            <MenuGlyph icon={Add01Icon} />
            {t('worktree.newSession')}
          </DropdownMenuItem>
        )
      case 'removeWorktree':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => void askRemoveWorktree(summary)}>
            <MenuGlyph icon={FolderRemoveIcon} />
            {t('worktree.menu')}
          </DropdownMenuItem>
        )
      case 'newSubSession':
        return (
          <DropdownMenuSub key={name}>
            <DropdownMenuSubTrigger>
              <MenuGlyph icon={ArrowMoveDownRightIcon} />
              {t('row.newSubSession')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-59">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('row.runItWith')}</DropdownMenuLabel>
                {agents.map((agent) => (
                  <DropdownMenuItem
                    key={agent.id}
                    onClick={() => {
                      onNewSubSession()
                      openNewSubSession(summary, agent.id)
                    }}
                  >
                    <AgentMark agent={agent.id} size={15} hostId={hostId} />
                    <span className="min-w-0 flex-1 truncate">{agent.harnessName}</span>
                    {agent.name !== agent.harnessName && (
                      <span className="max-w-24 shrink-0 truncate pl-4 text-hint text-tertiary">
                        {agent.name}
                      </span>
                    )}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  onNewSubSession()
                  openNewSubSession(summary, summary.agentId)
                }}
              >
                <MenuGlyph icon={SlidersHorizontalIcon} />
                {t('row.moreOptions')}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )
      case 'pinMenu':
        return (
          <Fragment key={name}>
            <PinMenuEntry
              plan={pinPlan}
              hostName={hostLabel}
              onChoose={(nextPlace) => void runPinSession(summary, nextPlace, hasHostLayer)}
            />
            {/* The pin keys work from the top level as well, through these inert stand-ins. */}
            {pinPlan.mode === 'submenu' &&
              pinPlan.options.map(
                (opt) =>
                  opt.shortcut &&
                  !opt.disabled && (
                    <span
                      key={`pin-${opt.place}`}
                      hidden
                      data-accelerator={opt.shortcut}
                      onClick={(event) => {
                        event.stopPropagation()
                        void runPinSession(summary, opt.place, hasHostLayer)
                        onClose?.()
                      }}
                    />
                  ),
              )}
            {pinPlan.mode === 'submenu' &&
              pinPlan.canUnpin &&
              pinPlan.unpinShortcut &&
              !pinPlan.unpinDisabled && (
                <span
                  key="pin-unpin"
                  hidden
                  data-accelerator={pinPlan.unpinShortcut}
                  onClick={(event) => {
                    event.stopPropagation()
                    void runPinSession(summary, null, hasHostLayer)
                    onClose?.()
                  }}
                />
              )}
          </Fragment>
        )
      case 'worktreeMenu':
        return (
          <DropdownMenuSub key={name}>
            <DropdownMenuSubTrigger>
              <MenuGlyph icon={GitBranchIcon} />
              {t('worktree.worktreeMeta')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>{worktreeItems.map(item)}</DropdownMenuSubContent>
          </DropdownMenuSub>
        )
      case 'remindMenu':
        return <ReminderMenu key={name} summary={summary} />
      case 'copyMenu':
        return (
          <Fragment key={name}>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <MenuGlyph icon={Copy01Icon} />
                {t('rowMenu.copy')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
              >
                {copyItems.map((copyItem) =>
                  copyItem === 'copyResume' ? (
                    resume && (
                      <DropdownMenuItem
                        key={copyItem}
                        onClick={() => copyWithToast(resume, t('row.copiedResume'))}
                      >
                        <MenuGlyph icon={ComputerTerminal01Icon} />
                        {t('rowMenu.copyResume')}
                      </DropdownMenuItem>
                    )
                  ) : copyItem === 'copySessionId' ? (
                    <DropdownMenuItem key={copyItem} onClick={() => copySessionId(summary)}>
                      <MenuGlyph icon={Copy01Icon} />
                      {t('rowMenu.copySessionId')}
                    </DropdownMenuItem>
                  ) : (
                    item(copyItem)
                  ),
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {/* Export's key works from the top level as well, through this inert stand-in. */}
            <span
              hidden
              data-accelerator={ACCELERATORS.exportConversation}
              onClick={(event) => {
                event.stopPropagation()
                exportConversation(summary)
                onClose?.()
              }}
            />
          </Fragment>
        )
      case 'subagents':
        return (
          <SubagentsMenu key={name} parent={summary} listed={listed} showFinished={showFinished} />
        )
      case 'referenceInConversation': {
        const disabled = !referenceEval || !referenceEval.ok
        const reason = referenceEval && !referenceEval.ok ? referenceEval.message : null
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            data-reason={reason ? '' : undefined}
            disabled={disabled}
            title={reason ?? undefined}
            className={cn(reason && 'h-auto items-start py-1.5')}
            onClick={() => {
              if (!frontComposer || !referenceEval?.ok) return
              emitAppEvent({
                kind: 'session-into-composer',
                draft: frontComposer.draft,
                paneId: frontComposer.paneId,
                sessions: referenceEval.refs,
              })
            }}
          >
            <Glyph
              icon={MessageAdd01Icon}
              size={15}
              className={cn('shrink-0 text-icon', reason && 'mt-0.5')}
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{t('shell:surfaces.reference')}</span>
              {reason && (
                <span className="mt-0.5 text-caption leading-snug text-tertiary">{reason}</span>
              )}
            </span>
          </DropdownMenuItem>
        )
      }
      case 'openInSplit':
        return <OpenInSplit summary={summary} key={name} />
      case 'openInWindow':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => void openInOwnWindow(summary)}>
            <MenuGlyph icon={LinkSquare02Icon} />
            {t('row.openInWindow')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'showWindow':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => showOwnWindow(id)}>
            <MenuGlyph icon={LinkSquare02Icon} />
            {t('row.showWindow')}
          </DropdownMenuItem>
        )
      case 'putBack':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => void putBack(id)}>
            <MenuGlyph icon={PictureInPictureExitIcon} />
            {t('row.putBack')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'pinWindow':
        return (
          <DropdownMenuCheckboxItem
            key={name}
            checked={pinnedWindow}
            onCheckedChange={() => pinOwnWindow(id)}
          >
            <MenuGlyph icon={PinIcon} />
            {t('row.pinWindow')}
          </DropdownMenuCheckboxItem>
        )
      case 'closeWindow':
        return (
          <DropdownMenuItem key={name} onClick={() => closeOwnWindow()}>
            <MenuGlyph icon={Cancel01Icon} />
            {t('row.closeWindow')}
            <DropdownMenuShortcut>{formatShortcut('Mod+W')}</DropdownMenuShortcut>
          </DropdownMenuItem>
        )
      case 'referencesMenu': {
        const prs = sessionPullRequests(summary)
        const issues = linkedIssues(summary)
        return (
          <DropdownMenuSub key={name}>
            <DropdownMenuSubTrigger>
              <PrIcon state={null} />
              {t('row.references')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-80">
              {prs.map((pr) => (
                <DropdownMenuItem key={pr.url} render={<a {...sessionLinkProps(pr.url, id)} />}>
                  <PrIcon state={pr.state} />
                  <ReferenceName repo={pr.repo} number={pr.number} />
                  <ReferenceTitle url={pr.url} hostId={hostId} />
                </DropdownMenuItem>
              ))}
              {issues.map((issue) => (
                <DropdownMenuItem
                  key={issue.url}
                  render={<a {...sessionLinkProps(issue.url, id)} />}
                >
                  <IssueMenuIcon url={issue.url} hostId={hostId} />
                  <ReferenceName repo={issue.repo} number={issue.number} />
                  <ReferenceTitle url={issue.url} hostId={hostId} />
                </DropdownMenuItem>
              ))}
              {context.link && (
                <>
                  <DropdownMenuSeparator />
                  {item('linkReference')}
                </>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )
      }
      case 'linkReference':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => setLinkDialog(summary.id)}>
            <MenuGlyph icon={Link01Icon} />
            {t('row.linkReference')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'openInEditor':
        return localSessionDir ? <OpenInEditorMenu key={name} path={localSessionDir} /> : null
      case 'showInFolder':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() => {
              if (localSessionDir) void window.kettu.shell.showItem(localSessionDir)
            }}
          >
            <MenuGlyph icon={FolderOpenIcon} />
            {t('row.showIn', { name: fileManagerName() })}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'openTerminal':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => toggleTerminal(summary.id, true)}>
            <MenuGlyph icon={ComputerTerminal01Icon} />
            {t('row.openTerminal')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'projectScripts':
        return (
          scripts && (
            <ProjectScriptsMenu
              key={name}
              summary={summary}
              model={scripts.model}
              onManage={scripts.onManage}
            />
          )
        )
      case 'closeTerminals':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() => void requestCloseAllTerminals(id, { notify: true })}
          >
            <MenuGlyph icon={CancelCircleIcon} />
            <span className="min-w-0 flex-1 truncate">{t('row.closeTerminals')}</span>
            <span className="shrink-0 pl-4 text-hint text-tertiary tabular-nums">
              {terminalCount}
            </span>
          </DropdownMenuItem>
        )
      case 'copyResume':
        return (
          resume && (
            <DropdownMenuItem
              key={name}
              {...props}
              onClick={() => copyWithToast(resume, t('row.copiedResume'))}
            >
              {place === 'more' ? (
                <MenuGlyph icon={Copy01Icon} />
              ) : (
                <MenuGlyph icon={ComputerTerminal01Icon} />
              )}
              {t('row.copyResume')}
            </DropdownMenuItem>
          )
        )
      case 'copySessionId':
        return (
          <DropdownMenuItem key={name} {...props} onClick={() => copySessionId(summary)}>
            <MenuGlyph icon={Copy01Icon} />
            {t('row.copySessionId')}
          </DropdownMenuItem>
        )
      case 'exportConversation':
        return (
          <Fragment key={name}>
            <DropdownMenuItem {...props} onClick={() => exportConversation(summary)}>
              <MenuGlyph icon={Download04Icon} />
              {t('export.menu')}
              {shortcut}
            </DropdownMenuItem>
            <ExportFormats hostId={hostId} exported={() => exportedConversation(summary)} />
          </Fragment>
        )
      case 'showInParent':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() => {
              const parent = summary.parentId
                ? useSessionsStore.getState().byId[summary.parentId]
                : undefined
              if (parent) openSessionHome(parent)
            }}
          >
            <MenuGlyph icon={ArrowMoveDownRightIcon} />
            {t('row.showInParent')}
          </DropdownMenuItem>
        )
      case 'leave':
        return (
          <DropdownMenuItem key={name} onClick={() => leaveSession(summary)}>
            <MenuGlyph icon={Cancel01Icon} />
            {t('shell:headerTools.leaveSession')}
            {/* 浏览器端由浏览器自身占用 Mod+W 快捷键。 */}
            {!isWeb && <DropdownMenuShortcut>{formatShortcut('Mod+W')}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        )
      case 'archive': {
        if (archiveDisabled) {
          return (
            <DropdownMenuItem
              key={name}
              {...props}
              disabled
              title={t('row.archiveBotWorkRunningTooltip')}
            >
              <MenuGlyph icon={Archive03Icon} />
              {t('row.archive')}
              <span className="ml-auto pl-3 text-xs text-tertiary">
                {t('row.archiveBotWorkRunningHint')}
              </span>
            </DropdownMenuItem>
          )
        }
        const archiveIcon = archivePending ? (
          <RingSpinner aria-hidden className="size-3.5" />
        ) : (
          <MenuGlyph icon={Archive03Icon} />
        )
        if (subSessions === 0) {
          return (
            <DropdownMenuItem
              key={name}
              {...props}
              disabled={archiveChecking}
              onClick={() => archiveWithUndo([id])}
            >
              {archiveIcon}
              {t('row.archive')}
              {shortcut}
            </DropdownMenuItem>
          )
        }
        return (
          <Fragment key={name}>
            <DropdownMenuItem
              {...props}
              disabled={archiveChecking}
              onClick={() => archiveWithUndo([id], true)}
            >
              {archiveIcon}
              {t('row.archiveAll')}
              {shortcut}
            </DropdownMenuItem>
            <DropdownMenuItem
              data-accelerator={ARCHIVE_ALONE}
              disabled={archiveChecking}
              onClick={() => archiveWithUndo([id], false)}
            >
              {archiveIcon}
              {t('row.archiveAlone')}
              <DropdownMenuShortcut>{shortcutLabel(ARCHIVE_ALONE)}</DropdownMenuShortcut>
            </DropdownMenuItem>
          </Fragment>
        )
      }
      case 'delete':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            data-quick-accelerator={QUICK_DELETE}
            variant="destructive"
            // A session cannot be removed mid-write; Stop comes first.
            disabled={running}
            // As drawn, a disabled Delete keeps its color and fades only its icon.
            className="data-disabled:opacity-100 data-disabled:[&>svg]:opacity-50"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey) void deleteUnlessAtStake([summary], onDelete)
              else onDelete()
            }}
          >
            <Glyph icon={Delete02Icon} size={15} />
            {t('row.deleteMenu')}
            {shortcut}
          </DropdownMenuItem>
        )
      case 'showInProject':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() =>
              void host('sessions.setBotWorkVisibility', {
                sessionId: id,
                visibility: 'project',
              })
                .then(() => toast(t('bots:work.movedToProject')))
                .catch((error: unknown) => toast(errorMessage(error)))
            }
          >
            <MenuGlyph icon={FolderOpenIcon} />
            {t('row.showInProject')}
          </DropdownMenuItem>
        )
      case 'moveToBotPrivate':
        return (
          <DropdownMenuItem
            key={name}
            {...props}
            onClick={() =>
              void host('sessions.setBotWorkVisibility', {
                sessionId: id,
                visibility: 'bot_private',
              })
                .then(() => toast(t('bots:work.movedToBotPrivate')))
                .catch((error: unknown) => toast(errorMessage(error)))
            }
          >
            <MenuGlyph icon={ViewOffSlashIcon} />
            {t('row.moveToBotPrivate')}
          </DropdownMenuItem>
        )
    }
  }

  const context = {
    canFork,
    shown: inSplit,
    current: isCurrentForReference,
    place,
    local,
    terminal,
    hasTerminals: terminalCount > 0,
    resume: resume !== null,
    rename: onRename !== undefined,
    worktree: hasLiveWorktree(summary),
    newInWorktree: canStartNewSessionInWorktree(summary, hostSupportsExistingWorktree),
    removeWorktree: canRemoveWorktree(summary),
    subagents: listed.length > 0,
    leave: canLeave,
    botWorkActive,
    botWorkVisibility,
    canToggleBotWorkVisibility,
    restart: restart !== null,
    scripts: place === 'more' && scripts !== undefined,
    remind,
    link: summary.origin !== 'bot_work' || botWorkVisibility === 'project',
    ownWindow: !window.kettu.sessionWindows
      ? undefined
      : own
        ? ('this' as const)
        : elsewhere
          ? ('open' as const)
          : ('none' as const),
  }
  const worktreeItems = rowWorktreeItems({
    topLevel: summary.parentId === null && summary.origin !== 'task',
    canFork,
    worktree: context.worktree,
    newInWorktree: context.newInWorktree,
    removeWorktree: context.removeWorktree,
  })
  const copyItems = rowCopyItems({ resume: context.resume })
  const groups = sessionMenuGroups(summary, context)
  return (
    <>
      {what && <MenuWhat name={sessionTitle(summary)} hostId={hostId} />}
      {groups.map((group, index) => (
        <Fragment key={group[0]}>
          {index === groups.length - 1 && summary.task && (
            <StepLeaveOutMenu summary={summary} disabled={hostAway} />
          )}
          <DropdownMenuGroup>
            {index === groups.length - 1 && (
              <MenuSlot
                place="session"
                hostId={hostId}
                sessionId={id}
                subject={() => ({ kind: 'session', id })}
              />
            )}
            {index > 0 && <DropdownMenuSeparator />}
            {group.map(item)}
          </DropdownMenuGroup>
        </Fragment>
      ))}
    </>
  )
}

/**
 * The More menu's head: the agent that runs the session, its model and the tokens the session has
 * used, as far as the agent reports them.
 */
export function SessionMenuHeader({
  summary,
  session,
}: {
  summary: SessionSummary
  session: SessionView | undefined
}) {
  const { t } = useTranslation('sidebar')
  const tokenUnit = useTokenUnit()
  const hostId = hostOfSession(summary)
  const agent = useAgentsStore((s) => agentsOn(s, hostId).byId[summary.agentId])
  const harness = agent?.harnessName ?? agent?.name ?? agentName(summary.agentId, hostId)
  const name =
    agent && agent.name !== agent.harnessName
      ? t('row.agentOf', { harness, agent: agent.name })
      : harness
  const model = modelName(session)
  const used = session?.usage?.tokens?.total
  const detail = [
    model,
    used !== undefined && used > 0
      ? t('row.tokensUsed', { tokens: tokens(used, tokenUnit) })
      : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <>
      <div className="flex gap-2.5 px-2 pt-2 pb-2.5">
        <AgentMark agent={summary.agentId} size={28} hostId={hostId} />
        <div className="min-w-0">
          <div className="truncate text-ui font-semibold text-primary">{name}</div>
          {detail && <div className="mt-0.5 truncate text-meta text-tertiary">{detail}</div>}
        </div>
      </div>
      <DropdownMenuSeparator />
    </>
  )
}

/**
 * The menu for several sessions picked together: only the actions that apply to every one of them,
 * each acting on all of them.
 */
export function MultiSessionMenuItems({
  ids,
  onDelete,
  onClose,
}: {
  ids: readonly string[]
  onDelete: () => void
  onClose?: () => void
}) {
  const { t } = useTranslation(['sidebar', 'composer'])
  const hasHostLayer = useHasHostLayer()
  const others = useOtherHosts()
  const noProjects = useProjectsStore((s) => s.noProjects)
  const summaries = useSessionsStore(
    useShallow((s) => ids.map((id) => s.byId[id]).filter((x): x is SessionSummary => !!x)),
  )
  const frontComposer = findFrontComposer()
  const referenceEval = evaluateSessionsForComposer(summaries, frontComposer, (key, options) =>
    String(t(key as never, options as never)),
  )
  const shownSessions = useShownSessions()
  const openedAtRef = useRef<number | null>(null)
  useEffect(() => {
    openedAtRef.current = performance.now()
    return () => {
      openedAtRef.current = null
    }
  }, [])
  const count = summaries.length
  const each = (run: (summary: SessionSummary) => Promise<unknown>) => () => {
    clearSelection()
    void Promise.all(summaries.map(run)).catch((error: unknown) => toast(errorMessage(error)))
  }
  const activeBotWork = useBotsStore(
    useShallow((s) =>
      summaries.map(
        (summary) =>
          summary.origin === 'bot_work' &&
          isActiveBotRequest(findBotWorkRequest(s.requestsById, summary)),
      ),
    ),
  )
  const projectBotWork = useBotsStore(
    useShallow((s) =>
      summaries.map(
        (summary) =>
          summary.origin === 'bot_work' &&
          botWorkVisibility(summary, s.byId[summary.bot?.botId ?? '']) === 'project',
      ),
    ),
  )
  const listed = summaries.map((s) => s.id)
  const subSessions = useListedSubSessions(listed)
  const archiveChecking = useAnyArchiveChecking(listed)
  const archivePending = useAnyArchivePending(listed)
  const groups = multiSessionMenuGroups(
    summaries,
    (index) => projectBotWork[index] ?? false,
    (index) => activeBotWork[index] ?? false,
  )
  const multiPinInputs: PlanPinMenuInput[] = summaries.map((s) => {
    const h = hostOfSession(s)
    const supportsSidebar = hostSupportsSidebarPins(noProjects, h)
    const away = isAway(others.find((o) => o.id === h)?.connection ?? null)
    return {
      kind: 'session',
      scope: sessionPinScope(s),
      hasHostLayer,
      hostSupportsSidebarPins: supportsSidebar,
      canProjectPin: supportsProjectPin(
        { parentId: s.parentId, origin: s.origin, scratch: s.scratch },
        { allowScratch: supportsSidebar },
      ),
      away,
    }
  })
  const multiPinPlan = planMultiPinMenu(multiPinInputs)
  const unsupportedHostId =
    summaries.map((s) => hostOfSession(s)).find((h) => !hostSupportsSidebarPins(noProjects, h)) ??
    null
  const unsupportedHostName =
    unsupportedHostId === null
      ? t('rowMenu.thisComputer')
      : (others.find((o) => o.id === unsupportedHostId)?.name ?? t('hosts.unknown'))
  const shortcut = (accelerator: string | undefined) =>
    accelerator && <DropdownMenuShortcut>{shortcutLabel(accelerator)}</DropdownMenuShortcut>

  return (
    <>
      {groups.map((group, index) => (
        <DropdownMenuGroup key={group[0]}>
          {index > 0 ? (
            <DropdownMenuSeparator />
          ) : (
            <DropdownMenuLabel>{t('row.sessionsCount', { count })}</DropdownMenuLabel>
          )}
          {group.map((name) => {
            const accelerator = MULTI_ACCELERATORS[name]
            const props = { 'data-accelerator': accelerator }
            switch (name) {
              case 'referenceInConversation': {
                const disabled = !referenceEval.ok
                const reason = !referenceEval.ok ? referenceEval.message : null
                return (
                  <DropdownMenuItem
                    key={name}
                    {...props}
                    data-reason={reason ? '' : undefined}
                    disabled={disabled}
                    title={reason ?? undefined}
                    className={cn(reason && 'h-auto items-start py-1.5')}
                    onClick={() => {
                      if (!frontComposer || !referenceEval.ok) return
                      clearSelection()
                      emitAppEvent({
                        kind: 'session-into-composer',
                        draft: frontComposer.draft,
                        paneId: frontComposer.paneId,
                        sessions: referenceEval.refs,
                      })
                    }}
                  >
                    <Glyph
                      icon={MessageAdd01Icon}
                      size={15}
                      className={cn('shrink-0 text-icon', reason && 'mt-0.5')}
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{t('row.referenceCount', { count })}</span>
                      {reason && (
                        <span className="mt-0.5 text-caption leading-snug text-tertiary">
                          {reason}
                        </span>
                      )}
                    </span>
                  </DropdownMenuItem>
                )
              }
              case 'stop':
                return (
                  <DropdownMenuItem
                    key={name}
                    {...props}
                    variant="destructive"
                    onClick={(event) => {
                      if (
                        isAccidentalMenuStop(openedAtRef.current, performance.now(), event?.detail)
                      ) {
                        event?.preventBaseUIHandler?.()
                        return
                      }
                      each((s) => host('sessions.cancel', { sessionId: s.id }))()
                    }}
                  >
                    <Glyph icon={StopCircleIcon} size={15} />
                    {t('row.stopCount', { count })}
                    {shortcut(accelerator)}
                  </DropdownMenuItem>
                )
              case 'read':
              case 'unread':
                return (
                  <UnreadMenuItem
                    key={name}
                    targets={listed.map((id) => ({
                      hostId: sessionHost(id),
                      shown: shownSessions.includes(id),
                    }))}
                    unread={name === 'unread'}
                    accelerator={accelerator}
                    shortcut={shortcut(accelerator)}
                    onMark={each((s) => markSessionUnread(s.id, name === 'unread'))}
                  />
                )
              case 'pinMenu':
                return (
                  <Fragment key={name}>
                    <PinMenuEntry
                      plan={multiPinPlan}
                      hostName={unsupportedHostName}
                      onChoose={(nextPlace) => {
                        clearSelection()
                        void runPinSessions(summaries, nextPlace, hasHostLayer)
                      }}
                    />
                    {multiPinPlan.mode === 'submenu' &&
                      multiPinPlan.options.map(
                        (opt) =>
                          opt.shortcut &&
                          !opt.disabled && (
                            <span
                              key={`mpin-${opt.place}`}
                              hidden
                              data-accelerator={opt.shortcut}
                              onClick={(event) => {
                                event.stopPropagation()
                                clearSelection()
                                void runPinSessions(summaries, opt.place, hasHostLayer)
                                onClose?.()
                              }}
                            />
                          ),
                      )}
                    {multiPinPlan.mode === 'submenu' &&
                      multiPinPlan.canUnpin &&
                      multiPinPlan.unpinShortcut &&
                      !multiPinPlan.unpinDisabled && (
                        <span
                          key="mpin-unpin"
                          hidden
                          data-accelerator={multiPinPlan.unpinShortcut}
                          onClick={(event) => {
                            event.stopPropagation()
                            clearSelection()
                            void runPinSessions(summaries, null, hasHostLayer)
                            onClose?.()
                          }}
                        />
                      )}
                  </Fragment>
                )
              case 'pin':
              case 'pinProject':
              case 'pinGlobal':
              case 'unpin':
                return null
              case 'archive': {
                const archive = (subSessions?: boolean) => () => {
                  clearSelection()
                  archiveWithUndo(listed, subSessions)
                }
                const archiveIcon = archivePending ? (
                  <RingSpinner aria-hidden className="size-3.5" />
                ) : (
                  <MenuGlyph icon={Archive03Icon} />
                )
                if (subSessions === 0) {
                  return (
                    <DropdownMenuItem
                      key={name}
                      {...props}
                      disabled={archiveChecking}
                      onClick={archive()}
                    >
                      {archiveIcon}
                      {t('row.archiveCount', { count })}
                      {shortcut(accelerator)}
                    </DropdownMenuItem>
                  )
                }
                return (
                  <Fragment key={name}>
                    <DropdownMenuItem {...props} disabled={archiveChecking} onClick={archive(true)}>
                      {archiveIcon}
                      {t('row.archiveAll')}
                      {shortcut(accelerator)}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-accelerator={ARCHIVE_ALONE}
                      disabled={archiveChecking}
                      onClick={archive(false)}
                    >
                      {archiveIcon}
                      {t('row.archiveAloneCount', { count })}
                      {shortcut(ARCHIVE_ALONE)}
                    </DropdownMenuItem>
                  </Fragment>
                )
              }
              case 'delete':
                return (
                  <DropdownMenuItem
                    key={name}
                    {...props}
                    variant="destructive"
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey) {
                        void deleteUnlessAtStake(summaries, onDelete)
                      } else onDelete()
                    }}
                  >
                    <Glyph icon={Delete02Icon} size={15} />
                    {t('row.deleteCount', { count })}
                  </DropdownMenuItem>
                )
            }
          })}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/**
 * **Open in split view** with its sides, each disabled, saying why, when the split cannot take
 * that side: a tenth pane, or no room in the window.
 */
function OpenInSplit({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('sidebar')
  const layout = useViewStore((s) => s.layout)
  const size = splitSize()
  const beside = size ? canSplit(layout, focusedPane(layout).id, 'right', size) : null
  const below = size ? canSplit(layout, focusedPane(layout).id, 'bottom', size) : null
  const open = (side: 'right' | 'bottom') => {
    if (!size) return
    void bringHere(summary.id, () =>
      openInSplit(
        { kind: 'session', sessionId: summary.id, projectPath: summary.projectPath },
        side,
        size,
      ),
    )
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={Layout2ColumnIcon} />
        {t('row.openInSplit')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        className="w-49"
        onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
      >
        <OpenInSplitItem
          side="right"
          label={t('row.splitRight')}
          reason={beside?.ok ? null : (beside?.reason ?? 'room')}
          onClick={() => open('right')}
        />
        <OpenInSplitItem
          side="below"
          label={t('row.splitBelow')}
          reason={below?.ok ? null : (below?.reason ?? 'room')}
          onClick={() => open('bottom')}
        />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

function OpenInSplitItem({
  side,
  label,
  reason,
  onClick,
}: {
  side: 'right' | 'below'
  label: string
  /** Why the split cannot take that side; null when it can. */
  reason: SplitReason | null
  onClick: () => void
}) {
  const { t } = useTranslation('sidebar')
  const accelerator = SPLIT_ACCELERATORS[side]
  return (
    <DropdownMenuItem
      data-accelerator={accelerator}
      data-reason={reason ? '' : undefined}
      disabled={reason !== null}
      className={cn(reason && 'h-auto items-start py-1.5')}
      onClick={onClick}
    >
      <Glyph
        icon={side === 'right' ? SidebarRightIcon : SidebarBottomIcon}
        size={15}
        className={cn('shrink-0 text-icon', reason && 'mt-0.5')}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {reason && (
          <span className="mt-0.5 text-caption leading-snug text-tertiary">
            {t(`row.noRoom.${reason}`)}
          </span>
        )}
      </span>
      {!reason && <DropdownMenuShortcut>{shortcutLabel(accelerator)}</DropdownMenuShortcut>}
    </DropdownMenuItem>
  )
}

/**
 * The session's title as a text field. Enter or a blur saves, Esc cancels, and an empty title
 * returns to the agent's. The field stays until the host has the new title, so the old one never
 * flashes back.
 */
/** Uncommitted work in a session's folder, and whether that folder is a linked git worktree. */
interface AtStake {
  /** Null when the host could not read the folder. */
  files: number | null
  worktree: boolean
}

/**
 * Reads what deleting would leave behind: the folder's uncommitted files, from a one-off look that
 * starts no watch. A folder outside git has none.
 */
async function readAtStake(projectPath: string): Promise<AtStake> {
  const files = await host('git.changes', { projectPath }).then(
    (changes) => changes.length,
    () => null,
  )
  const gitDir = useGitStore.getState().status[projectPath]?.repo?.gitDir ?? ''
  return { files, worktree: /[\\/]worktrees[\\/][^\\/]+$/.test(gitDir) }
}

function useAtStake(paths: readonly string[], open: boolean): Map<string, AtStake> | null {
  const key = paths.join('\n')
  // Kept with the paths it was read for, so a dialog for other sessions never shows it.
  const [read, setRead] = useState<{ key: string; stake: Map<string, AtStake> } | null>(null)
  useEffect(() => {
    if (!open) return
    let cancelled = false
    const unique = [...new Set(key.split('\n'))]
    void Promise.all(unique.map(async (path) => [path, await readAtStake(path)] as const)).then(
      (entries) => !cancelled && setRead({ key, stake: new Map(entries) }),
    )
    return () => {
      cancelled = true
    }
  }, [key, open])
  return open && read?.key === key ? read.stake : null
}

/** What deleting the sessions would stop, read each time the dialog opens. */
function useWorkAtStake(ids: readonly string[], open: boolean): WorkAtStake | null {
  const key = ids.join('\n')
  const [read, setRead] = useState<{ key: string; stake: WorkAtStake } | null>(null)
  useEffect(() => {
    if (!open || !key) return
    let cancelled = false
    const targetIds = key.split('\n')
    void workAtStake(targetIds)
      .then((stake) => !cancelled && setRead({ key, stake }))
      .catch((error: unknown) => {
        if (!cancelled) {
          setRead({
            key,
            stake: {
              items: [],
              failedHosts: [{ hostId: null, sessionIds: targetIds, error }],
              unverifiedSessionIds: targetIds,
              unverified: true,
            },
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [key, open])
  return open && read?.key === key ? read.stake : null
}

async function deleteAll(ids: readonly string[]): Promise<void> {
  const { byId } = useSessionsStore.getState()
  await offerWorktreeRemoval(
    ids.flatMap((id) => (byId[id] ? [byId[id]] : [])),
    'deleting',
  )
  const dust = await dissolveRows(ids)
  const roots = rootSessionIds(ids, useSessionsStore.getState().byId)
  const { errors } = await settle(roots, (id) => {
    const affected = treeIds(id)
    return deleteSession(id, {
      onRestore: () => {
        markReturning(affected)
        dust.restore(affected)
      },
    })
  })
  if (errors.length > 0) throw errors[0]
}

/**
 * The folder whose uncommitted files a delete puts at stake: its worktree's while Kettu has not
 * removed it, else its project's. A removed worktree leaves nothing on disk to lose.
 */
function stakeFolder(summary: SessionSummary): string | null {
  if (!summary.worktree) return summary.projectPath
  return hasLiveWorktree(summary) ? summary.worktree.path : null
}

/** The Delete item's second key or a Mod-click: deletes at once when nothing is at stake. */
async function deleteUnlessAtStake(
  summaries: readonly SessionSummary[],
  confirm: () => void,
): Promise<void> {
  const paths = [...new Set(summaries.flatMap((s) => stakeFolder(s) ?? []))]
  const [stakes, work] = await Promise.all([
    Promise.all(paths.map(readAtStake)),
    workAtStake(summaries.map((s) => s.id)).catch(() => null),
  ])
  const files = stakes.map((stake) => stake.files)
  const withChildren = summaries.some((s) => descendantCount(s.id) > 0)
  if (!canDeleteAtOnce(files, withChildren, work)) return confirm()
  clearSelection()
  try {
    await deleteAll(summaries.map((summary) => summary.id))
  } catch (error) {
    toast(errorMessage(error))
  }
}

/**
 * Deletes one session or several after one confirmation, which calls out the uncommitted files in
 * their folders and offers to archive instead, which keeps them.
 * Mounted lazily on first open so hundreds of sidebar rows pay zero store subscriptions while closed.
 */
export function DeleteSessionDialog(props: {
  sessionId: string
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
  /** Several sessions picked together, this one among them. */
  ids?: readonly string[]
}) {
  const [mounted, setMounted] = useState(props.open)
  if (props.open && !mounted) setMounted(true)
  if (!mounted) return null
  return <DeleteSessionDialogInner {...props} />
}

function DeleteSessionDialogInner({
  sessionId,
  title,
  open,
  onOpenChange,
  onDeleted,
  ids,
}: {
  sessionId: string
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
  /** Several sessions picked together, this one among them. */
  ids?: readonly string[]
}) {
  const { t } = useTranslation(['sidebar', 'common'])
  const targets = useSessionsStore(
    useShallow((s) =>
      (ids ?? [sessionId]).map((id) => s.byId[id]).filter((x): x is SessionSummary => !!x),
    ),
  )
  const several = targets.length > 1
  const count = open ? targets.reduce((sum, s) => sum + descendantCount(s.id), 0) : 0
  const stake = useAtStake(
    targets.flatMap((s) => stakeFolder(s) ?? []),
    open,
  )
  const work = useWorkAtStake(
    targets.map((s) => s.id),
    open,
  )
  // The branch of each worktree Kettu made for them, which the note names with it.
  const branches = new Map(
    targets.flatMap((s) =>
      s.worktree && hasLiveWorktree(s) ? [[s.worktree.path, s.worktree.branch] as const] : [],
    ),
  )
  // An agent that shares its history with its vendor's app keeps its own copy there.
  const sharedWith = useAgentsStore(
    (s) =>
      targets
        .map((target) => agentsOn(s, hostOfSession(target)).byId[target.agentId])
        .find((status) => status?.sharesSignIn)?.harnessName ?? null,
  )
  // Archive keeps what it archives for every session that supports archiving.
  const targetIds = targets.map((s) => s.id)
  const canArchive = targets.length > 0 && targets.every(canArchiveSession)
  const archiveChecking = useAnyArchiveChecking(targetIds)
  const archivePending = useAnyArchivePending(targetIds)
  const remove = async () => {
    // Closed first: the rows turn to dust once nothing covers them.
    onOpenChange(false)
    clearSelection()
    try {
      await deleteAll(targets.map((target) => target.id))
      onDeleted?.()
    } catch (error) {
      toast(errorMessage(error))
    }
  }
  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {several
              ? t('row.deleteCountTitle', { count: targets.length })
              : t('row.deleteTitle', { title })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {count > 0
              ? t('row.deleteBodyWithSub', { count })
              : several
                ? t('row.deleteBodyCount')
                : t('row.deleteBody')}
            {sharedWith && ` ${t('row.deleteKeepsAppCopy', { agent: sharedWith })}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {stake &&
          [...stake.entries()]
            .filter(([path, { files }]) => files !== 0 || branches.has(path))
            .map(([path, { files, worktree }]) => (
              <DialogNote key={path} tone="warn">
                {/* A folder the host could not read says so, as the reason this asks. */}
                <Trans
                  t={t}
                  i18nKey={
                    files === null
                      ? 'row.atStakeUnknown'
                      : branches.has(path)
                        ? files === 0
                          ? 'row.inWorktree'
                          : 'row.atStakeWorktreeBranch'
                        : worktree
                          ? 'row.atStakeWorktree'
                          : 'row.atStakeFolder'
                  }
                  count={files ?? undefined}
                  values={{ name: basename(hostPath(path)), branch: branches.get(path) ?? '' }}
                  components={{
                    name: <span className="font-mono text-xs text-primary" />,
                    files: <b className="font-semibold text-primary" />,
                  }}
                />
              </DialogNote>
            ))}
        {work && work.items.length > 0 && (
          <div className="flex flex-col gap-1.5 text-control leading-normal text-secondary">
            <span>{t('row.deleteStops')}</span>
            <RunningWorkList items={work.items} />
          </div>
        )}
        {work?.unverified && (
          <DialogNote tone="warn">
            {work.items.length > 0 ? t('row.deleteWorkPartialUnknown') : t('row.deleteWorkUnknown')}
          </DialogNote>
        )}
        <AlertDialogFooter>
          {canArchive && (
            <Button
              variant="outline"
              size="md"
              className="sm:mr-auto"
              disabled={archiveChecking}
              onClick={() => {
                onOpenChange(false)
                clearSelection()
                archiveWithUndo(targetIds)
              }}
            >
              {archivePending && <RingSpinner aria-hidden />}
              {t('row.archiveInstead')}
            </Button>
          )}
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void remove()}>
            {t('row.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ReferenceName({ repo, number }: { repo: string; number: number }) {
  return (
    <span className="shrink-0 text-tertiary tabular-nums">
      {repo}#{number}
    </span>
  )
}

/** A linked pull request's or issue's title in the menu, once its details have loaded somewhere. */
function ReferenceTitle({ url, hostId }: { url: string; hostId: string | null }) {
  const title = useGitStore(
    (s) => pullRequestOf(s, hostId, url)?.title ?? issueOf(s, hostId, url)?.title ?? '',
  )
  return <span className="min-w-0 flex-1 truncate">{title}</span>
}

/** A linked issue's state icon, or the plain issue icon until its details load. */
function IssueMenuIcon({ url, hostId }: { url: string; hostId: string | null }) {
  const issue = useGitStore((s) => issueOf(s, hostId, url))
  return <ReferenceIcon kind="issue" data={issue ? { kind: 'issue', issue } : null} />
}
