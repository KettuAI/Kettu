import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  ArrowUpDoubleIcon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder01Icon,
  FolderOpenIcon,
  GitBranchIcon,
  Idea01Icon,
  InformationCircleIcon,
  PlayIcon,
  RefreshIcon,
  Settings02Icon,
  SidebarRightIcon,
  Task01Icon,
  Tick02Icon,
  Undo02Icon,
  Upload01Icon,
  ViewOffSlashIcon,
  WebhookIcon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  botDeliveryHasPr,
  botDeliveryMerged,
  botDeliveryPr,
  type BotDelivery,
  type BotDeliveryAction,
} from '@shared/bot-delivery'
import { effectiveBotRequestLevel } from '@shared/bot-grants'
import { aggregateBotNeedsYou, type BotNeedsYouAggregation } from '@shared/bot-needs-you'
import { resolveBotPanelStatus, resolveBotTasksEmptyState } from '@shared/bot-sidebar-state'
import {
  BOT_TODAY_INITIAL_LIMIT,
  localStartOfDay,
  nextLocalMidnight,
  resolveBotNotDoneTasks,
  resolveBotTodayTasks,
  type BotNotDoneItem,
  type BotTodaySummary,
} from '@shared/bot-today-tasks'
import {
  BOT_SPACE_ADD_MAX_BYTES,
  BOT_TERMINAL_STATUSES,
  botChatOfSession,
  botQueueKey,
  botRequestChatSession,
  holdsBotSlot,
  isBotRequestWaitingLimit,
  type BotChat,
  type BotHostTarget,
  type BotRequest,
  type BotView,
  type BotWorkspaceEntry,
} from '@shared/bots'
import { hostReachable } from '@shared/host-reach'
import { taskStepPlace } from '@shared/task-steps'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { droppedFiles } from '@renderer/features/files/upload'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { basename, clockTime, monthDay, shortAgo, shortDuration } from '@renderer/lib/format'
import { botHost, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import {
  setBotTasksDismissed,
  unacknowledgedBotInterruptions,
  useBotTaskDismissals,
  useDismissedHandoffs,
  type BotInterruptions,
} from '@renderer/stores/bot-task-dismissals'
import {
  closeBotMemoryDoc,
  setBotPanelView,
  setBotRecord,
  takeBotFileFocus,
  takeBotFolderFocus,
  takeBotTaskFocus,
  useBotPanelStore,
  type BotPanelView,
  type BotSpaceFileFocus,
  type BotTaskFocus,
} from '@renderer/stores/bot-panel'
import { ensureBotChat, useBotChatOfSession, useBotRequest } from '@renderer/stores/bot-pages'
import { requestsOfBot, useBotsStore, useBotWorkVisibility } from '@renderer/stores/bots'
import { useResolvedHostLabel, useResolveHostLabel } from '@renderer/stores/hosts'
import { findProjectForSession, useProjectsStore } from '@renderer/stores/projects'
import { botWorkTrees, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import { openBotManage, openSession, openTask } from '@renderer/stores/view'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { pageGlide } from '@renderer/lib/row-glide'
import { BotAvatar } from './bot-avatar'
import { useBotAvatarStatus } from './bot-avatar-status'
import { HandoffTaskRow, NotDoneHandoffRow, NotDoneSingleHandoff } from './bot-handoff-task-row'
import { useBotLastSync } from './bot-last-sync'
import { useBotChannels, useCachedBotTargets } from './bot-page-model'
import {
  BotMemoryFooter,
  BotMemorySection,
  BotSpaceFooter,
  BotSpacePreview,
  BotSpaceSection,
} from './bot-panel-views'
import { refreshBotMemory } from './bot-memory-store'
import { useRequestAgent, useRequestWorker } from './request-worker'
import { refreshSpace, useSpaceStore } from './bot-space-store'
import {
  useBotOpenChatSummaries,
  useBotRunningWorkflowTasks,
  useBotTaskExtras,
  type BotTaskExtra,
} from './bot-task-extras'
import { TaskPart } from './bot-task-part'
import { ChatWaitingRow, GrantAskRow, NeedsYouBadge, WorkflowRow } from './bot-task-rows'
import { GroupRow, ReplyRow } from './channel-waits'
import {
  approvalMinutesLeft,
  botDeliveryOutcome,
  deliveryBaseName,
  botErrorOneLine,
  botLastLikeRun,
  botNotDoneCategory,
  botTaskDetailTimestamp,
  botTaskLists,
  botTaskRowPartState,
  botWorkedMs,
  canArchiveBotRequest,
  dockLeadStatus,
  expiryHoursLeft,
  archiveBotTaskBatches,
  forEachBotArchiveBatch,
  formatNotDoneSummary,
  hasUndeliveredWorktree,
  hasUsableBotSession,
  isInteractiveRowTarget,
  isInterruptedWaitingRequest,
  isMissingSessionFailure,
  isReleasedRequest,
  needsCleanupConfirm,
  notDoneMetaLine,
  type BotDeliveryOutcome,
} from './bot-tasks'
import { useNotCarried } from './bot-not-carried'
import { TaskUnlisted } from './task-unlisted'
import { CopyWorkSessionDialog } from './copy-work-session-dialog'
import { DeliveryMergeButton } from './delivery-merge-button'
import { answerDelivery } from './discard-work'
import { revealBotRequest } from './reveal-request'
import { useBotMemoryAccess } from './use-bot-memory-access'
import { useBotRequestSource } from './use-bot-request-source'
import { BotScheduledGroup } from './bot-scheduled'
import { useBotScheduledTasks, type BotScheduledSummary } from './use-bot-scheduled'
import { BotProfileStatus, ProfilePart } from './profile-part'

/** The section's rows; the cards that ask for an answer keep a surface of their own. */
const glideSection = pageGlide(
  '.kbp-trow, .kbp-it[data-clickable], .kbp-it--btn, .kbp-grp-v__toggle, .kbp-ask--clickable',
  '.kbp-ask--clickable',
)
const glideNotDone = pageGlide('.kbp-row')

type T = TFunction<'bots'>

type TasksPage =
  | { kind: 'list' }
  | { kind: 'task'; id: string; highlight?: number }
  | { kind: 'workflow'; id: string }

function focusPage(focus: BotTaskFocus | null): TasksPage | null {
  if (!focus) return null
  return focus.kind === 'request'
    ? { kind: 'task', id: focus.id, highlight: focus.highlight }
    : { kind: 'workflow', id: focus.id }
}

interface BotPreviewTarget {
  entry: BotWorkspaceEntry
  root?: string
  sessionId?: string
}

function focusSpaceEntry(botId: string, focus: BotSpaceFileFocus | null): BotPreviewTarget | null {
  if (!focus) return null
  if (focus.root) {
    return {
      entry: {
        name: basename(focus.path) || focus.path,
        path: focus.path,
        kind: 'file',
        size: 0,
        updatedAt: 0,
      },
      root: focus.root,
      ...(focus.sessionId && { sessionId: focus.sessionId }),
    }
  }
  const list = useSpaceStore.getState().lists[botId]
  const existing = list
    ? [...list.notes, ...list.inbox, ...list.temp].find((entry) => entry.path === focus.path)
    : undefined
  if (existing && existing.kind === 'file') return { entry: existing }
  return {
    entry: {
      name: basename(focus.path) || focus.path,
      path: focus.path,
      kind: 'file',
      size: 0,
      updatedAt: 0,
    },
  }
}

/** Extracts the first plain sentence from a Bot's ROLE.md text for the profile header. */
function firstRoleSentence(role: string | null | undefined): string {
  if (!role) return ''
  for (const raw of role.split(/\r?\n/)) {
    const clean = raw
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]/g, '')
      .trim()
    if (!clean) continue
    const match = clean.match(/^.+?[。！？.!?](?:\s|$)/)
    return (match ? match[0] : clean).trim()
  }
  return ''
}

/**
 * The Bot's own profile column on the right side of the Bot page:
 * identity header (collapsing to a single line on scroll), Tasks / Memory / Files switcher,
 * grouped items, in-column task detail and file preview, and contextual footer.
 */
export const BotProfileColumn = memo(function BotProfileColumn({
  bot,
  hostName,
  offlineHost,
  floating,
  iconsOnly,
  onClose,
}: {
  bot: BotView
  hostName: string
  offlineHost: string | null
  floating: boolean
  iconsOnly: boolean
  onClose: () => void
}) {
  const { t } = useTranslation('bots')
  const view = useBotPanelStore((s) => s.view[bot.id] ?? 'tasks')
  const focus = useBotPanelStore((s) => (s.focus?.botId === bot.id ? s.focus : null))
  const [tasksPage, setTasksPage] = useState<TasksPage>(() => focusPage(focus) ?? { kind: 'list' })
  const [seenFocus, setSeenFocus] = useState(focus)
  const [seenView, setSeenView] = useState(view)
  if (focus !== seenFocus) {
    setSeenFocus(focus)
    const next = focusPage(focus)
    if (next) setTasksPage(next)
  }
  if (view !== seenView) {
    setSeenView(view)
    if (view === 'tasks' && !focus) setTasksPage({ kind: 'list' })
  }
  useEffect(() => {
    if (focus) takeBotTaskFocus()
  }, [focus])

  const fileFocus = useBotPanelStore((s) => (s.fileFocus?.botId === bot.id ? s.fileFocus : null))
  const folderFocus = useBotPanelStore((s) =>
    s.folderFocus?.botId === bot.id ? s.folderFocus : null,
  )
  const [spaceFolder, setSpaceFolder] = useState<string | null>(() => folderFocus?.path ?? null)
  const [spaceRefreshSeq, setSpaceRefreshSeq] = useState(0)
  const [previewFile, setPreviewFile] = useState<BotPreviewTarget | null>(() =>
    focusSpaceEntry(bot.id, fileFocus),
  )
  const [seenFileFocus, setSeenFileFocus] = useState(fileFocus)
  const [seenFolderFocus, setSeenFolderFocus] = useState(folderFocus)
  if (fileFocus !== seenFileFocus) {
    setSeenFileFocus(fileFocus)
    const next = focusSpaceEntry(bot.id, fileFocus)
    if (next) setPreviewFile(next)
  }
  if (folderFocus !== seenFolderFocus) {
    setSeenFolderFocus(folderFocus)
    if (folderFocus) {
      setSpaceFolder(folderFocus.path)
      setPreviewFile(null)
    }
  }
  useEffect(() => {
    if (fileFocus) takeBotFileFocus()
  }, [fileFocus])
  useEffect(() => {
    if (folderFocus) takeBotFolderFocus()
  }, [folderFocus])
  const [compact, setCompact] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [copy, setCopy] = useState<BotRequest | null>(null)
  const [todayOpen, setTodayOpen] = useState(true)
  const [dockOpen, setDockOpen] = useState(false)

  const miniRef = useRef<HTMLDivElement>(null)
  const segRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const idRef = useRef<HTMLDivElement>(null)
  const scrollFrame = useRef(0)

  const memoryAccess = useBotMemoryAccess(bot.id, { offlineHint: Boolean(offlineHost) })
  const home = memoryAccess.homeHostId
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const proposals = useBotsStore((s) => s.memoryProposals[bot.id])
  const addToSpace = useBotsStore((s) => s.addToSpace)
  const channels = useBotChannels(bot.id)
  const chatSummaries = useBotOpenChatSummaries(bot)
  const workflowTasks = useBotRunningWorkflowTasks(bot, requests)
  const avatarStatus = useBotAvatarStatus(bot, workflowTasks, Boolean(offlineHost))
  // A task opened from an old card may be of a request this window has not loaded.
  useBotRequest(bot.id, tasksPage.kind === 'task' ? tasksPage.id : null)
  const clockNow = useNow()
  const [midnightNow, setMidnightNow] = useState(0)
  const now = Math.max(clockNow, midnightNow)
  const currentDayStart = localStartOfDay(now)
  useEffect(() => {
    const delay = Math.max(50, nextLocalMidnight(currentDayStart) - Date.now() + 50)
    const timer = window.setTimeout(() => setMidnightNow(Date.now()), delay)
    return () => window.clearTimeout(timer)
  }, [currentDayStart])
  const todayScopeKey = `${bot.id}:${currentDayStart}`
  const [todayExpandedScope, setTodayExpandedScope] = useState<string | null>(null)
  const todayShowAll = todayExpandedScope === todayScopeKey
  const extras = useBotTaskExtras(bot)
  const scheduled = useBotScheduledTasks(bot)
  const lists = useMemo(() => botTaskLists(requests, now), [requests, now])
  const todaySummary = useMemo(
    () =>
      resolveBotTodayTasks({
        bot,
        requests,
        now,
        showAll: todayShowAll,
      }),
    [bot, requests, now, todayShowAll],
  )
  const needsYou = useMemo(
    () =>
      aggregateBotNeedsYou({
        bot,
        requests,
        channels,
        sessionsById: chatSummaries,
        workflowTasks,
      }),
    [bot, channels, chatSummaries, requests, workflowTasks],
  )

  useEffect(() => {
    if (!memoryAccess.canAccessHost) return
    // 仅预热轻量记忆列表（命中同版本缓存时零 RPC）；记忆提案由 BotWorkbench 统一拉取，工作区文件清单延迟至切入「文件」Tab 后按需扫描。
    void refreshBotMemory(bot.id, { home }).catch(() => {})
  }, [bot.id, home, memoryAccess.canAccessHost])

  const actions = useTaskActions(bot, currentDayStart, setCopy)

  const waitingTasks = needsYou.total
  const waitingMemory = proposals?.length ?? 0
  const runningCount = lists.running.length + extras.filter((row) => row.group === 'running').length
  const workingSlots = requests.filter(holdsBotSlot).length
  const workingTotal = Math.max(runningCount, workingSlots)
  const totalWaiting = waitingTasks + waitingMemory
  const isSubpage =
    (view === 'tasks' && tasksPage.kind !== 'list') || (view === 'space' && previewFile !== null)

  // The collapsing header follows the scroll through CSS variables only: a class toggled at the
  // threshold that changed the switcher's padding moved everything below it by 4px each time the
  // scroll crossed it, and the profile showed through the bar while it faded in.
  const ownProfile = useThemeComponent('bots.profile') === null
  const syncScroll = useCallback(() => {
    scrollFrame.current = 0
    const el = scrollRef.current
    const idEl = idRef.current
    if (!el || !idEl) {
      setCompact(false)
      return
    }
    const y = el.scrollTop
    const threshold = Math.max(40, idEl.offsetHeight - 52)
    // Set on the two small elements that read them, not the list's ancestor, so a scroll frame
    // never restyles every row.
    for (const node of [miniRef.current, segRef.current]) {
      node?.style.setProperty('--kbp-y', String(y))
      node?.style.setProperty('--kbp-th', String(threshold))
    }
    setCompact((was) => (was ? y > threshold - 8 : y >= threshold))
  }, [])

  const onListScroll = useCallback(() => {
    if (!scrollFrame.current) scrollFrame.current = requestAnimationFrame(syncScroll)
  }, [syncScroll])

  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), [])

  // The list remounts after a subpage at the top; the profile's height changes with its role line
  // and the column's width.
  useLayoutEffect(() => {
    if (isSubpage) return
    syncScroll()
    const idEl = idRef.current
    if (!idEl) return
    const observer = new ResizeObserver(() => syncScroll())
    observer.observe(idEl)
    return () => observer.disconnect()
  }, [isSubpage, syncScroll, ownProfile])

  const handleViewChange = (next: BotPanelView) => {
    setBotPanelView(bot.id, next)
    if (next === 'tasks') setTasksPage({ kind: 'list' })
    if (next !== 'space') {
      setPreviewFile(null)
      setSpaceFolder(null)
    }
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    syncScroll()
  }

  const openSettings = () => {
    guardMainNavigation(() => {
      closeBotMemoryDoc()
      setBotRecord(bot.id, false)
      openBotManage(bot.id, 'brain')
    })
  }

  const handleSpaceDrop = async (event: DragEvent) => {
    if (view !== 'space') return
    event.preventDefault()
    setDragOver(false)
    const incoming = droppedFiles(event.dataTransfer)
    const hasFolders = incoming.some((item) => item.folder)
    const files = incoming.filter((item) => !item.folder).map((item) => item.file)
    if (hasFolders) {
      toast(i18n.t('files:upload.noFolders'), undefined, { tone: 'warning' })
    }
    if (files.length === 0) return
    let added = 0
    for (const file of files) {
      if (file.size > BOT_SPACE_ADD_MAX_BYTES) {
        toast(t('space.tooLarge', { name: file.name }), undefined, { tone: 'warning' })
        continue
      }
      try {
        await addToSpace(bot.id, file)
        added++
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      }
    }
    if (added > 0) {
      toast(t('space.added', { count: added, name: bot.name }), undefined, { tone: 'success' })
      setSpaceRefreshSeq((n) => n + 1)
      await refreshSpace(bot.id, { force: true }).catch(() => {})
    }
  }

  // Profile status indicator shared between full identity header and scrolled compact bar.
  const panelStatus = resolveBotPanelStatus({
    offline: Boolean(offlineHost),
    paused: bot.paused,
    status: bot.status,
    workingTotal,
    totalWaiting,
    scheduledCount: scheduled.count,
  })
  const statusNode = (
    <BotProfileStatus
      status={panelStatus}
      workingTotal={workingTotal}
      scheduledCount={scheduled.count}
    />
  )

  const roleLine = firstRoleSentence(bot.description || bot.roleMarkdown)
  const dismissedHandoffs = useDismissedHandoffs(bot.id, currentDayStart)
  const visibleNotDone = useMemo(
    () =>
      resolveBotNotDoneTasks({ bot, requests, now }).filter(
        (item) => item.kind === 'request' || !dismissedHandoffs?.includes(item.handoff.id),
      ),
    [bot, requests, now, dismissedHandoffs],
  )
  const sheetOpen =
    view === 'tasks' && tasksPage.kind === 'list' && dockOpen && visibleNotDone.length >= 2

  useEffect(() => {
    if (!sheetOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setDockOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sheetOpen])

  const tasksFoot = offlineHost ? null : (
    <div className="kbp-foot-v">
      <span className="truncate">
        <span>{t('profile.footToday', { count: todaySummary.footerCount })}</span>
        <span className="kbp-sep-dot mx-1">·</span>
        <span>
          {workingTotal > 0
            ? t('profile.footWorking', { count: workingTotal })
            : panelStatus === 'replying'
              ? t('profile.replying')
              : scheduled.count > 0
                ? t('profile.footScheduled', { count: scheduled.count })
                : t('profile.footNothingRunning')}
        </span>
      </span>
      <button type="button" className="kbp-foot-v__link" onClick={() => setBotRecord(bot.id, true)}>
        <span>{t('tasks.record')}</span>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </button>
    </div>
  )

  return (
    <aside
      className={cn('kbp-side', floating && 'kbp-side--float')}
      aria-label={bot.name}
      onDragOver={(event) => {
        if (view !== 'space' || previewFile !== null) return
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false)
      }}
      onDrop={(event) => void handleSpaceDrop(event)}
    >
      {!floating && (
        <div
          aria-hidden="true"
          data-kettu-region="topbar"
          className="kbp-drag-bar app-region-drag"
        />
      )}
      <div className="kbp-tools app-region-no-drag">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('page.settings')}
                onClick={openSettings}
              />
            }
          >
            <Glyph icon={Settings02Icon} size={15} />
          </TooltipTrigger>
          <TooltipContent>{t('page.settings')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('panel.close')}
                aria-pressed="true"
                className="text-foreground"
                onClick={onClose}
              />
            }
          >
            <Glyph icon={SidebarRightIcon} size={15} />
          </TooltipTrigger>
          <TooltipContent>{t('panel.close')}</TooltipContent>
        </Tooltip>
      </div>

      {view === 'tasks' && tasksPage.kind !== 'list' ? (
        <div className="kbp-body">
          {tasksPage.kind === 'task' ? (
            (() => {
              const request = requests.find((item) => item.id === tasksPage.id)
              return request ? (
                <TaskDetail
                  bot={bot}
                  request={request}
                  requests={requests}
                  now={now}
                  offline={offlineHost}
                  highlight={tasksPage.highlight}
                  onBack={() => setTasksPage({ kind: 'list' })}
                  actions={actions}
                />
              ) : (
                <>
                  <div className="kbp-subhead">
                    <button
                      type="button"
                      className="kbp-subhead__back app-region-no-drag"
                      onClick={() => setTasksPage({ kind: 'list' })}
                    >
                      <Glyph icon={ArrowLeft01Icon} size={14} />
                      <span>{t('panel.tasks')}</span>
                    </button>
                  </div>
                  <div className="kbp-scroll">
                    <div className="kbp-none">{t('tasks.gone')}</div>
                  </div>
                </>
              )
            })()
          ) : (
            <WorkflowDetail
              bot={bot}
              taskId={tasksPage.id}
              onBack={() => setTasksPage({ kind: 'list' })}
            />
          )}
        </div>
      ) : view === 'space' && previewFile !== null ? (
        <div className="kbp-body">
          <BotSpacePreview
            bot={bot}
            entry={previewFile.entry}
            root={previewFile.root}
            sessionId={previewFile.sessionId}
            currentFolder={spaceFolder}
            onBack={() => setPreviewFile(null)}
          />
          <BotSpaceFooter botId={bot.id} currentFolder={spaceFolder} />
        </div>
      ) : (
        <div className="kbp-body" data-sheet={sheetOpen ? 'open' : 'closed'}>
          <div
            ref={miniRef}
            className="kbp-mini"
            data-shown={compact ? '' : undefined}
            aria-hidden={!compact}
          >
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              size={22}
              status={avatarStatus}
            />
            <span className="kbp-mini__name">{bot.name}</span>
            <span className="kbp-mini__st">{statusNode}</span>
          </div>

          <div className="kbp-main-area">
            <div ref={scrollRef} className="kbp-scroll-main" onScroll={onListScroll}>
              <ProfilePart
                bot={bot}
                state={panelStatus}
                face={avatarStatus}
                working={workingTotal}
                waiting={totalWaiting}
                scheduled={scheduled.count}
                today={todaySummary.footerCount}
                role={roleLine}
                hostId={botHost(bot.id)}
                hostName={hostName}
                ref={idRef}
                onSettings={openSettings}
              >
                <div ref={idRef} className="kbp-id">
                  <BotAvatar
                    avatar={bot.avatar}
                    name={bot.name}
                    botId={bot.id}
                    size={64}
                    status={avatarStatus}
                  />
                  <div className="kbp-id__name">{bot.name}</div>
                  <div className="kbp-id__st">
                    {statusNode}
                    <i>·</i>
                    <span className="truncate">{hostName}</span>
                  </div>
                  {roleLine && <div className="kbp-id__role">{roleLine}</div>}
                </div>
              </ProfilePart>

              <div ref={segRef} className="kbp-seg">
                <SegmentedControl
                  variant="tray"
                  size="lg"
                  fullWidth
                  kind="tabs"
                  aria-label={bot.name}
                  value={view}
                  onChange={handleViewChange}
                  options={[
                    {
                      value: 'tasks',
                      icon: <Glyph icon={Task01Icon} size={16} />,
                      label: iconsOnly ? undefined : t('panel.tasks'),
                      ariaLabel: iconsOnly ? t('panel.tasks') : undefined,
                      count: waitingTasks > 0 ? waitingTasks : undefined,
                    },
                    {
                      value: 'memory',
                      icon: <Glyph icon={Idea01Icon} size={16} />,
                      label: iconsOnly ? undefined : t('panel.memory'),
                      ariaLabel: iconsOnly ? t('panel.memory') : undefined,
                      count: waitingMemory > 0 ? waitingMemory : undefined,
                    },
                    {
                      value: 'space',
                      icon: <Glyph icon={Folder01Icon} size={16} />,
                      label: iconsOnly ? undefined : t('panel.files'),
                      ariaLabel: iconsOnly ? t('panel.files') : undefined,
                    },
                  ]}
                />
              </div>

              <div ref={glideSection} className="kbp-body-inner">
                {view === 'tasks' ? (
                  <TaskGroups
                    bot={bot}
                    lists={lists}
                    todaySummary={todaySummary}
                    needsYou={needsYou}
                    scheduled={scheduled}
                    notDoneCount={visibleNotDone.length}
                    extras={extras}
                    now={now}
                    offline={offlineHost}
                    todayOpen={todayOpen}
                    onToggleToday={() => setTodayOpen((prev) => !prev)}
                    todayShowAll={todayShowAll}
                    onToggleTodayShowAll={() =>
                      setTodayExpandedScope(todayShowAll ? null : todayScopeKey)
                    }
                    onOpen={(id) => setTasksPage({ kind: 'task', id })}
                    actions={actions}
                  />
                ) : view === 'memory' ? (
                  <BotMemorySection
                    bot={bot}
                    proposals={proposals ?? []}
                    offlineHost={offlineHost}
                  />
                ) : (
                  <BotSpaceSection
                    bot={bot}
                    currentFolder={spaceFolder}
                    refreshKey={spaceRefreshSeq}
                    onOpenFolder={setSpaceFolder}
                    onSelectFile={(entry) => setPreviewFile({ entry })}
                  />
                )}
              </div>
            </div>

            {view === 'tasks' && visibleNotDone.length >= 2 && (
              <div className="kbp-scrim" aria-hidden="true" onClick={() => setDockOpen(false)} />
            )}
          </div>

          {view === 'tasks' && visibleNotDone.length > 0 && (
            <NotDoneDock
              bot={bot}
              items={visibleNotDone}
              open={sheetOpen}
              onOpenChange={setDockOpen}
              now={now}
              offline={offlineHost}
              onSelect={(id) => {
                setDockOpen(false)
                setTasksPage({ kind: 'task', id })
              }}
              actions={actions}
            />
          )}

          {view === 'tasks' ? (
            tasksFoot
          ) : view === 'memory' ? (
            <BotMemoryFooter botName={bot.name} count={bot.memoryCount} />
          ) : (
            <BotSpaceFooter botId={bot.id} currentFolder={spaceFolder} />
          )}
        </div>
      )}

      {dragOver && view === 'space' && previewFile === null && (
        <div className="kbp-drop-overlay" aria-hidden>
          <div className="kbp-drop-overlay__card">
            <Glyph icon={Upload01Icon} size={20} />
            <span>{t('space.drop', { name: bot.name })}</span>
          </div>
        </div>
      )}

      <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
    </aside>
  )
})

function chatName(chat: Pick<BotChat, 'kind' | 'title'>, t: T): string {
  if (chat.title) return chat.title
  return chat.kind === 'main' ? t('chats.main') : t('chats.untitled')
}

function CopyDialog({
  bot,
  request,
  onClose,
}: {
  bot: BotView
  request: BotRequest | null
  onClose: () => void
}) {
  if (!request?.sessionId) return null
  return (
    <CopyWorkSessionDialog
      open
      onOpenChange={(open) => !open && onClose()}
      sessionId={request.sessionId}
      botId={bot.id}
      botName={bot.name}
      projectName={request.projectName}
    />
  )
}

interface TaskActions {
  busy: string | null
  restart(request: BotRequest): void
  cancel(request: BotRequest): void
  cleanup(requests: readonly BotRequest[], onDone?: () => void): void
  moveToFront(request: BotRequest): void
  move(request: BotRequest, hostId: string | null): void
  moveTargets(request: BotRequest): BotHostTarget[]
  archive(
    requests: readonly BotRequest[],
    options?: { handoffIds?: string[]; dismissInterruptions?: boolean },
  ): void
  deliver(request: BotRequest, action: BotDeliveryAction): void
  open(request: BotRequest): void
  openChat(request: BotRequest): void
  copy(request: BotRequest): void
}

/** Whether work asks and reports in its own session, as a webhook's does, rather than in a chat. */
function inOwnSession(request: BotRequest): boolean {
  return request.source.kind === 'webhook' && !request.escalatedSessionId
}

function useTaskActions(
  bot: BotView,
  dayStart: number,
  setCopy: (request: BotRequest) => void,
): TaskActions {
  const { t } = useTranslation('bots')
  const retryPending = useBotsStore((s) => s.retryPending)
  const cancelRequest = useBotsStore((s) => s.cancelRequest)
  const cleanupRequests = useBotsStore((s) => s.cleanupRequests)
  const moveToFront = useBotsStore((s) => s.moveToFront)
  const moveRequest = useBotsStore((s) => s.moveRequest)
  const archiveRequests = useBotsStore((s) => s.archiveRequests)
  const unarchiveRequests = useBotsStore((s) => s.unarchiveRequests)
  const showChat = useBotsStore((s) => s.showChat)
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const targets = useCachedBotTargets(botHome)
  const resolveTargetName = useResolveHostLabel(botHome)
  const [busy, setBusy] = useState<string | null>(null)
  const act = (id: string, run: () => Promise<unknown>) => {
    setBusy(id)
    run()
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(null))
  }
  const showDismissUndoToast = (
    ids: string[],
    handoffIds: string[],
    interruptions: BotInterruptions,
    failure?: { error: unknown },
  ) => {
    const count = ids.length + handoffIds.length
    if (count === 0 && failure) throw failure.error
    if (count === 0) return
    const message = failure
      ? errorMessage(failure.error)
      : count > 1
        ? t('tasks.dismissedNotDone', { count })
        : t('tasks.dismissedOne')
    const undo = {
      label: t('tasks.undo'),
      icon: Undo02Icon,
      onClick: () =>
        act('undo', async () => {
          try {
            await forEachBotArchiveBatch(ids, async (batch) => {
              await unarchiveRequests(bot.id, batch)
            })
          } finally {
            await setBotTasksDismissed(bot.id, dayStart, handoffIds, interruptions, false)
          }
        }),
    }
    toast(message, undo, failure ? { tone: 'warning' } : undefined)
  }
  return {
    busy,
    restart: (request) => act(request.id, () => retryPending(request.id)),
    cancel: (request) => act(request.id, () => cancelRequest(request.id)),
    cleanup: (items, onDone) => {
      const ids = items.map((item) => item.id)
      if (ids.length === 0) return
      const key = ids.length === 1 ? ids[0]! : 'cleanup-all'
      act(key, async () => {
        const cleaned = await cleanupRequests(bot.id, ids)
        if (cleaned.length > 0) {
          toast(
            cleaned.length > 1
              ? t('tasks.cleanedCount', { count: cleaned.length })
              : t('tasks.cleanedOne'),
          )
          onDone?.()
        }
      })
    },
    moveToFront: (request) => act(request.id, () => moveToFront(request.id)),
    move: (request, hostId) => act(request.id, () => moveRequest(request.id, hostId)),
    moveTargets: (request) =>
      targets
        .filter((target) => hostReachable(target) && target.hostId !== request.targetHostId)
        .map((target) => ({ ...target, name: resolveTargetName(target.hostId, target.name) })),
    archive: (items, { handoffIds = [], dismissInterruptions } = {}) => {
      const ids = items.filter(canArchiveBotRequest).map((item) => item.id)
      const count = ids.length + handoffIds.length
      if (count === 0) return
      const interruptions = dismissInterruptions
        ? unacknowledgedBotInterruptions(
            botWorkTrees(useSessionsStore.getState().byId).get(bot.id) ?? [],
            useBotTaskDismissals.getState().byBot[bot.id]?.interruptions,
          )
        : {}
      const key = count === 1 && ids.length === 1 ? ids[0]! : 'archive-all'
      act(key, async () => {
        const { archivedIds, failure } = await archiveBotTaskBatches(ids, (batch) =>
          archiveRequests(bot.id, batch),
        )
        const acknowledged =
          !failure && (archivedIds.length || handoffIds.length) ? interruptions : {}
        await setBotTasksDismissed(bot.id, dayStart, handoffIds, acknowledged, true)
        showDismissUndoToast(archivedIds, handoffIds, acknowledged, failure)
      })
    },
    deliver: (request, action) => act(request.id, () => answerDelivery(request, action)),
    open: (request) => {
      if (request.sessionId) {
        openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
      }
    },
    openChat: (request) => {
      const sessionId = request.escalatedSessionId ?? botRequestChatSession(bot, request)
      // A webhook's work is in no chat: its own session asks and answers.
      const openWork = () => {
        if (hasUsableBotSession(request)) {
          openSession(request.sessionId!, onHost(request.targetHostId, request.projectPath))
        }
      }
      if (!sessionId) return openWork()
      const open = () => {
        const chat = botChatOfSession(useBotsStore.getState().byId[bot.id] ?? bot, sessionId)
        if (!chat) return openWork()
        void revealBotRequest(sessionId, request)
        showChat(bot.id, chat.id)
      }
      void ensureBotChat(bot.id, { sessionId }).then(open, open)
    },
    copy: setCopy,
  }
}

function TaskGroups({
  bot,
  lists,
  todaySummary,
  needsYou,
  scheduled,
  notDoneCount,
  extras,
  now,
  offline,
  todayOpen,
  onToggleToday,
  todayShowAll,
  onToggleTodayShowAll,
  onOpen,
  actions,
}: {
  bot: BotView
  lists: ReturnType<typeof botTaskLists>
  todaySummary: BotTodaySummary
  needsYou: BotNeedsYouAggregation
  scheduled: BotScheduledSummary
  notDoneCount: number
  extras: BotTaskExtra[]
  now: number
  offline: string | null
  todayOpen: boolean
  onToggleToday: () => void
  todayShowAll: boolean
  onToggleTodayShowAll: () => void
  onOpen: (id: string) => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const rows = (requests: BotRequest[], group: BotTaskExtra['group'] | null) => {
    const mine = requests.map((request) => ({
      key: request.id,
      at: request.status === 'queued' ? botQueueKey(request) : request.createdAt,
      node: (
        <TaskRow
          key={request.id}
          bot={bot}
          request={request}
          now={now}
          offline={offline}
          position={request.status === 'queued' ? slotPlace(lists.queued, request) : undefined}
          onOpen={() => onOpen(request.id)}
          actions={actions}
        />
      ),
    }))
    const added = group ? extras.filter((row) => row.group === group) : []
    return added.length === 0 ? mine : [...added, ...mine].sort((a, b) => a.at - b.at)
  }

  const activeGroups: {
    key: string
    title: string
    tone?: 'fox'
    items: { key: string; node: ReactNode }[]
  }[] = [
    { key: 'running', title: t('tasks.groups.running'), items: rows(lists.running, 'running') },
    { key: 'queued', title: t('tasks.groups.queued'), items: rows(lists.queued, 'queued') },
    { key: 'host', title: t('tasks.groups.host'), items: rows(lists.host, 'host') },
    { key: 'paused', title: t('tasks.groups.paused'), items: rows([], 'paused') },
  ]

  const shownActive = activeGroups.filter((group) => group.items.length > 0)
  const isIdle = needsYou.items.length === 0 && shownActive.length === 0 && scheduled.count === 0
  const emptyState = resolveBotTasksEmptyState({
    isIdle,
    notDoneCount,
    offline: Boolean(offline),
    paused: bot.paused,
    status: bot.status,
  })

  return (
    <>
      {emptyState === 'replying' && (
        <div className="kbp-empty-card">
          <TurnDots phase="working" className="mb-1 text-(--thread-fox)" />
          <b>{t('profile.replyingEmptyTitle')}</b>
          <span>{t('profile.replyingEmptyHint', { name: bot.name })}</span>
        </div>
      )}

      {emptyState === 'idle' && (
        <div className="kbp-empty-card">
          <Glyph icon={CheckmarkCircle02Icon} size={18} />
          <b>{t('profile.idleTitle')}</b>
          <span>{t('profile.idleHint', { name: bot.name })}</span>
        </div>
      )}

      {isIdle && notDoneCount > 0 && todaySummary.headerCount === 0 && (
        <div className="kbp-none-v">{t('tasks.onlyNotDone', { count: notDoneCount })}</div>
      )}

      {needsYou.items.length > 0 && (
        <div className="kbp-grp-v" data-bot-needs-you="">
          <div className="kbp-grp-v__h" data-tone="fox">
            <span>{t('tasks.groups.you')}</span>
            <em>{needsYou.total}</em>
          </div>
          {needsYou.items.map((item) => {
            switch (item.kind) {
              case 'request_waiting_user':
              case 'request_delivery':
                return (
                  <div key={item.key}>
                    <TaskRow
                      bot={bot}
                      request={item.request}
                      now={now}
                      offline={offline}
                      onOpen={() => onOpen(item.requestId)}
                      actions={actions}
                    />
                  </div>
                )
              case 'grant_ask':
                return (
                  <div key={item.key}>
                    <GrantAskRow bot={bot} ask={item.ask} request={item.request} />
                  </div>
                )
              case 'channel_reply':
                return (
                  <div key={item.key}>
                    <ReplyRow bot={bot} reply={item.reply} channel={item.channel} />
                  </div>
                )
              case 'channel_group':
                return (
                  <div key={item.key}>
                    <GroupRow bot={bot} channel={item.channel} group={item.group} />
                  </div>
                )
              case 'workflow_needs_you':
                return (
                  <div key={item.key}>
                    <WorkflowRow bot={bot} task={item.task} />
                  </div>
                )
              case 'chat_waiting':
                return (
                  <div key={item.key}>
                    <ChatWaitingRow
                      bot={bot}
                      chat={item.chat}
                      summary={item.summary}
                      waitingCount={item.waitingCount}
                      now={now}
                    />
                  </div>
                )
            }
          })}
        </div>
      )}

      {shownActive.map((group) => (
        <div key={group.key} className="kbp-grp-v">
          <div className="kbp-grp-v__h" data-tone={group.tone}>
            <span>{group.title}</span>
            <em>{group.items.length}</em>
          </div>
          {group.items.map((item) => (
            <div key={item.key}>{item.node}</div>
          ))}
        </div>
      ))}

      <BotScheduledGroup bot={bot} summary={scheduled} now={now} offline={offline} />

      {todaySummary.headerCount > 0 && (
        <div className="kbp-grp-v" data-bot-today="">
          <button
            type="button"
            className="kbp-grp-v__h kbp-grp-v__toggle"
            aria-expanded={todayOpen}
            onClick={onToggleToday}
          >
            <span>{t('tasks.groups.today')}</span>
            <em>{todaySummary.headerCount}</em>
            <span className="kbp-grp-v__chev" aria-hidden>
              <Glyph icon={todayOpen ? ArrowDown01Icon : ArrowRight01Icon} size={14} />
            </span>
          </button>
          {todayOpen && (
            <>
              {todaySummary.visibleItems.map((item) => (
                <div key={item.key}>
                  {item.kind === 'request' ? (
                    <TaskRow
                      bot={bot}
                      request={item.request}
                      now={now}
                      offline={offline}
                      onOpen={() => onOpen(item.request.id)}
                      actions={actions}
                    />
                  ) : (
                    <HandoffTaskRow bot={bot} handoff={item.handoff} />
                  )}
                </div>
              ))}
              {todaySummary.headerCount > BOT_TODAY_INITIAL_LIMIT && (
                <button type="button" className="kbp-mem-more" onClick={onToggleTodayShowAll}>
                  {todayShowAll
                    ? t('tasks.showLessToday')
                    : t('tasks.showAllToday', { count: todaySummary.headerCount })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </>
  )
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function endTime(at: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (at >= today) return clockTime(at)
  if (at >= startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return monthDay(at)
}

function minutesSince(from: number, now: number, t: T): string {
  const minutes = Math.max(1, Math.round((now - from) / 60_000))
  return minutes < 60
    ? t('tasks.minutes', { count: minutes })
    : t('tasks.hours', { count: Math.floor(minutes / 60) })
}

function levelLabel(request: BotRequest, t: T): string | null {
  return request.level ? t(`grants.levels.${effectiveBotRequestLevel(request)}`) : null
}

function ThanLastRun({
  request,
  requests,
}: {
  request: BotRequest
  requests: readonly BotRequest[]
}) {
  const { t } = useTranslation('bots')
  const last = useMemo(() => botLastLikeRun(requests, request), [requests, request])
  if (!last) return null
  const minutes = Math.round((botWorkedMs(last) - botWorkedMs(request)) / 60_000)
  if (minutes === 0) return null
  return (
    <span>
      {minutes > 0
        ? t('tasks.fasterThanLast', { count: minutes })
        : t('tasks.slowerThanLast', { count: -minutes })}
    </span>
  )
}

function slotPlace(queued: readonly BotRequest[], request: BotRequest): number {
  return queued.filter((item) => !item.waitsFor).indexOf(request) + 1
}

function TaskOrigin({ bot, request }: { bot: BotView; request: BotRequest }) {
  const source = request.source
  const channelIcon = useBotsStore((s) => {
    if (source.kind !== 'channel' || !source.channelKey) return null
    const home = s.homes[bot.id] ?? null
    const list = home === null ? s.channels : (s.remoteChannels[home] ?? [])
    return list.find((channel) => channel.channelKey === source.channelKey)?.pluginIcon ?? null
  })
  const resolved = useBotRequestSource(bot, request, 'detail')
  if (resolved.kind === 'channel') {
    return (
      <span className="kbp-from kbp-shrink">
        {channelIcon ? (
          <img src={channelIcon} alt="" width={12} height={12} />
        ) : (
          <Glyph icon={BubbleChatIcon} size={12} />
        )}
        <span className="truncate">{resolved.label}</span>
      </span>
    )
  }
  if (resolved.kind === 'handoff') {
    return (
      <span className="kbp-from kbp-shrink">
        {resolved.fromBot && (
          <BotAvatar
            avatar={resolved.fromBot.avatar}
            name={resolved.fromBot.name}
            botId={resolved.fromBot.id}
            size={14}
          />
        )}
        <span className="truncate">{resolved.label}</span>
      </span>
    )
  }
  if (resolved.kind === 'routine') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={Clock01Icon} size={12} />
        <span className="truncate">{resolved.label}</span>
      </span>
    )
  }
  if (resolved.kind === 'webhook') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={WebhookIcon} size={12} />
        <span className="truncate">{resolved.label}</span>
      </span>
    )
  }
  return (
    <span className="kbp-from kbp-shrink">
      <Glyph icon={BubbleChatIcon} size={12} />
      <span className="truncate">{resolved.label}</span>
    </span>
  )
}

function Sep() {
  return <span className="kbp-sep-dot">·</span>
}

function SolidStopIcon({
  size = 10,
  'data-icon': slot,
}: {
  size?: number
  'data-icon'?: 'inline-start' | 'inline-end'
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      data-icon={slot}
    >
      <rect x="5" y="5" width="14" height="14" rx="3.2" />
    </svg>
  )
}

function NotDoneDot({ status }: { status: BotRequest['status'] }) {
  const tone = status === 'failed' ? 'bad' : status === 'approval_timeout' ? 'warn' : 'muted'
  return <span className={`kbp-sdot kbp-sdot--${tone}`} aria-hidden="true" />
}

function NotDoneRow({
  request,
  now,
  offline,
  onOpen,
  actions,
}: {
  request: BotRequest
  now: number
  offline: string | null
  onOpen: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const busy =
    actions.busy === request.id || actions.busy === 'archive-all' || actions.busy === 'cleanup-all'
  const metaText = notDoneMetaLine(request, t)
  const canRetry =
    !offline &&
    (request.status === 'failed' ||
      request.status === 'approval_timeout' ||
      request.status === 'expired' ||
      request.status === 'cancelled')
  const canDismiss = !offline && canArchiveBotRequest(request)
  const hasUsableSession = hasUsableBotSession(request)
  const openPrimary = () => (hasUsableSession ? actions.open(request) : onOpen())
  const timeText = endTime(request.releasedAt ?? request.endedAt ?? request.updatedAt, now, t)

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      data-has-hover-act=""
      onClick={(event) => {
        if (isInteractiveRowTarget(event.target)) return
        openPrimary()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          openPrimary()
        }
      }}
    >
      <span className="kbp-row__mk">
        <NotDoneDot status={request.status} />
      </span>
      <span className="kbp-row__main">
        <span className="kbp-row__top">
          <span className="kbp-row__title" title={request.title}>
            {request.title}
          </span>
          <span className="kbp-row__end">{timeText}</span>
        </span>
        <span className="kbp-row__meta">
          <span className="kbp-shrink" title={metaText}>
            {metaText}
          </span>
        </span>
      </span>
      <span className="kbp-hover-pill" aria-label={t('tasks.quickActions')}>
        <Button type="button" variant="outline" size="xs" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
          <span>{t('tasks.detailShort')}</span>
        </Button>
        {canRetry && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => actions.restart(request)}
          >
            {request.status === 'approval_timeout' ? t('tasks.restart') : t('tasks.retryShort')}
          </Button>
        )}
        {canDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={busy}
            aria-label={t('tasks.dismiss')}
            title={t('tasks.dismiss')}
            onClick={() => actions.archive([request])}
          >
            <Glyph icon={Cancel01Icon} size={13} />
          </Button>
        )}
      </span>
    </div>
  )
}

function NotDoneDock({
  bot,
  items,
  open,
  onOpenChange,
  now,
  offline,
  onSelect,
  actions,
}: {
  bot: BotView
  items: readonly BotNotDoneItem[]
  open: boolean
  onOpenChange: (open: boolean) => void
  now: number
  offline: string | null
  onSelect: (id: string) => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  if (items.length === 0) return null

  if (items.length === 1) {
    const item = items[0]!
    if (item.kind === 'handoff') {
      return (
        <NotDoneSingleHandoff
          bot={bot}
          handoff={item.handoff}
          now={now}
          busy={actions.busy !== null}
          onDismiss={
            offline
              ? undefined
              : () =>
                  actions.archive([], { handoffIds: [item.handoff.id], dismissInterruptions: true })
          }
        />
      )
    }
    const request = item.request
    const busy =
      actions.busy === request.id ||
      actions.busy === 'archive-all' ||
      actions.busy === 'cleanup-all'
    const canRetry =
      !offline &&
      (request.status === 'failed' ||
        request.status === 'approval_timeout' ||
        request.status === 'expired' ||
        request.status === 'cancelled')
    const canDismiss = !offline && canArchiveBotRequest(request)
    const hasUsableSession = hasUsableBotSession(request)
    const openPrimary = () => (hasUsableSession ? actions.open(request) : onSelect(request.id))
    const reason =
      request.status === 'approval_timeout'
        ? t('tasks.timeout')
        : request.status === 'expired'
          ? t('tasks.expired')
          : (botErrorOneLine(request.error) ?? t('tasks.failed'))
    const sub = `${t('tasks.groups.notDone')} · ${reason}`

    return (
      <div className="kbp-dock" data-single="true">
        <div
          role="button"
          tabIndex={0}
          className="kbp-dock__single"
          onClick={(event) => {
            if (isInteractiveRowTarget(event.target)) return
            openPrimary()
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openPrimary()
            }
          }}
        >
          <NotDoneDot status={request.status} />
          <span className="kbp-dock__single-copy">
            <span className="kbp-dock__single-title" title={request.title}>
              {request.title}
            </span>
            <span className="kbp-dock__single-sub" title={sub}>
              {sub}
            </span>
          </span>
          <span className="kbp-dock__single-acts">
            <Button type="button" variant="outline" size="xs" onClick={() => onSelect(request.id)}>
              <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
              <span>{t('tasks.detailShort')}</span>
            </Button>
            {canRetry && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => actions.restart(request)}
              >
                {request.status === 'approval_timeout' ? t('tasks.restart') : t('tasks.retryShort')}
              </Button>
            )}
            {canDismiss && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={busy}
                aria-label={t('tasks.dismiss')}
                title={t('tasks.dismiss')}
                onClick={() => actions.archive([request], { dismissInterruptions: true })}
              >
                <Glyph icon={Cancel01Icon} size={13} />
              </Button>
            )}
          </span>
        </div>
      </div>
    )
  }

  const archivable = items.flatMap((item) =>
    item.kind === 'request' && canArchiveBotRequest(item.request) ? [item.request] : [],
  )
  const handoffIds = items.flatMap((item) => (item.kind === 'handoff' ? [item.handoff.id] : []))
  const canDismissAll = !offline && archivable.length + handoffIds.length > 0
  const dismissAll = () => actions.archive(archivable, { handoffIds, dismissInterruptions: true })
  const busyAll = actions.busy !== null
  const lead = dockLeadStatus(items)
  const summary = formatNotDoneSummary(items, t)

  return (
    <div className="kbp-dock">
      <div className="kbp-dock__sheet" aria-hidden={!open} inert={!open || undefined}>
        <div className="kbp-dock__sheet-head">
          <span className="kbp-dock__sheet-title">
            <NotDoneDot status={lead} />
            <strong>{t('tasks.groups.notDone')}</strong>
            <em>{items.length}</em>
          </span>
          <span className="kbp-dock__sheet-tools">
            {canDismissAll && (
              <>
                <button
                  type="button"
                  className="kbp-link-act"
                  disabled={busyAll}
                  onClick={dismissAll}
                >
                  {t('tasks.dismissAll')}
                </button>
                <span className="kbp-vsep" aria-hidden="true" />
              </>
            )}
            <button
              type="button"
              className="kbp-dock__close"
              aria-label={t('tasks.dockCollapse')}
              title={t('tasks.dockCollapse')}
              onClick={() => onOpenChange(false)}
            >
              <Glyph icon={ArrowDown01Icon} size={12} />
            </button>
          </span>
        </div>
        <div ref={glideNotDone} className="kbp-dock__sheet-list">
          {items.map((item) =>
            item.kind === 'request' ? (
              <NotDoneRow
                key={item.key}
                request={item.request}
                now={now}
                offline={offline}
                onOpen={() => onSelect(item.request.id)}
                actions={actions}
              />
            ) : (
              <NotDoneHandoffRow
                key={item.key}
                bot={bot}
                handoff={item.handoff}
                now={now}
                onOpen={() => onOpenChange(false)}
              />
            ),
          )}
        </div>
      </div>

      <div className="kbp-dock__bar">
        <button
          type="button"
          className="kbp-dock__bar-main"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          <NotDoneDot status={lead} />
          <strong>{t('tasks.notDoneCount', { count: items.length })}</strong>
          {summary && (
            <span className="kbp-dock__bar-hint" title={summary}>
              {summary}
            </span>
          )}
        </button>
        <button
          type="button"
          className="kbp-dock__bar-act"
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          {t('tasks.dockInspect')}
          <Glyph icon={ArrowUp01Icon} size={12} />
        </button>
        {canDismissAll && (
          <>
            <span className="kbp-vsep" aria-hidden="true" />
            <button
              type="button"
              className="kbp-dock__bar-x"
              disabled={busyAll}
              aria-label={t('tasks.dismissAll')}
              title={t('tasks.dismissAll')}
              onClick={dismissAll}
            >
              <Glyph icon={Cancel01Icon} size={13} />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function deliveryLeadDesc(
  outcome: BotDeliveryOutcome | null,
  request: BotRequest,
  t: T,
): string | null {
  if (outcome) {
    if (outcome.kind === 'merged') {
      return outcome.pr
        ? t('delivery.outcome.prMerged', { number: outcome.pr })
        : t('delivery.outcome.merged')
    }
    if (outcome.kind === 'waitsMerge') {
      return outcome.pr
        ? t('delivery.outcome.prOpen', { number: outcome.pr })
        : t('delivery.outcome.waitsMerge')
    }
    if (outcome.kind === 'discarded') return t('delivery.outcome.discarded')
    if (outcome.kind === 'delivering') {
      return outcome.pr
        ? t('delivery.outcome.prOpen', { number: outcome.pr })
        : t('delivery.outcome.delivering')
    }
  }
  if (request.source.repliedAt && request.source.channelTitle) {
    return t('tasks.repliedTo', { name: request.source.channelTitle })
  }
  return request.summary?.split('\n')[0]?.trim() || null
}

function CompactBranchPill({ branch }: { branch: string }) {
  return (
    <span className="kbp-branch-pill" title={branch}>
      <Glyph icon={GitBranchIcon} size={10} />
      <span className="kbp-branch-pill__text">{branch}</span>
    </span>
  )
}

/** A single task item: attention card when waiting/offline-host, or 2A dual-row tile otherwise. */
function TaskRow({
  bot,
  request,
  now,
  offline,
  position,
  onOpen,
  actions,
}: {
  bot: BotView
  request: BotRequest
  now: number
  offline: string | null
  position?: number
  onOpen: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const syncedAt = useBotLastSync(bot.id).at
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const targetHostName = useResolvedHostLabel(request.targetHostId, request.targetHostName, botHome)
  const targetHostInfo = useHostInfo(request.targetHostId ?? botHome)
  const targets = useCachedBotTargets(botHome)
  const fallbackTargetPlatform = request.targetPlatform
    ? ''
    : (targets.find((target) => target.hostId === request.targetHostId)?.platform ?? '')
  const targetPlatform = request.targetPlatform || fallbackTargetPlatform || targetHostInfo.platform
  const status = request.status
  const busy = actions.busy === request.id
  const outcome = status === 'delivered' ? botDeliveryOutcome(request.delivery) : null
  const choosing = outcome?.kind === 'choose'
  const interruptedWaiting = isInterruptedWaitingRequest(request)
  const hasUsableSession = hasUsableBotSession(request)
  const openPrimary = () => (hasUsableSession ? actions.open(request) : onOpen())
  const place = request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName
  const agentId = useRequestAgent(request)
  const agentTile = (
    <AgentMark
      agent={agentId}
      size={16}
      hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
    />
  )

  // Waiting-for-user items render inside the soft-orange attention card with inline action buttons.
  if (status === 'waiting_user' || choosing) {
    const title = choosing
      ? outcome.stuck
        ? t('delivery.stuckTitle', { project: request.projectName })
        : t('delivery.waitsTitle', { project: request.projectName })
      : request.title
    const minutes = approvalMinutesLeft(request, now)
    const desc = interruptedWaiting
      ? t('tasks.interruptedMeta')
      : choosing
        ? request.delivery?.summary || request.title
        : request.waitingTitle || t('tasks.approvalWaitingHint')

    const why = choosing
      ? t('needsYou.kinds.delivery')
      : interruptedWaiting
        ? t('needsYou.kinds.interrupted')
        : t('needsYou.kinds.waiting')
    const since = shortAgo(request.waitingUserSince ?? request.endedAt ?? request.updatedAt, now)
    const acts = (
      <>
        {!offline &&
          (choosing ? (
            <>
              {(request.delivery?.base || botDeliveryHasPr(request.delivery)) && (
                <DeliveryMergeButton
                  type="button"
                  size="xs"
                  disabled={busy}
                  onClick={() => actions.deliver(request, 'merge')}
                  base={request.delivery?.base ?? null}
                  label={
                    request.delivery?.base
                      ? t('delivery.merge', { base: deliveryBaseName(request.delivery.base) })
                      : t('delivery.mergeAny')
                  }
                />
              )}
              {!botDeliveryHasPr(request.delivery) && (
                <Button
                  type="button"
                  variant={request.delivery?.base ? 'outline' : 'default'}
                  size="xs"
                  disabled={busy}
                  onClick={() => actions.deliver(request, 'push_pr')}
                >
                  {t('delivery.pushPr')}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => actions.deliver(request, 'discard')}
              >
                {t('delivery.discard')}
              </Button>
            </>
          ) : interruptedWaiting ? (
            <>
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => actions.restart(request)}
              >
                {t('tasks.resumeShort')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => {
                  if (needsCleanupConfirm(request)) onOpen()
                  else actions.cleanup([request])
                }}
              >
                {t('tasks.stopAndCleanup')}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="xs"
              disabled={busy}
              onClick={() => actions.openChat(request)}
            >
              {t(inOwnSession(request) ? 'tasks.openSession' : 'tasks.handleInChat')}
            </Button>
          ))}
        <Button type="button" variant="ghost" size="xs" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
          <span>{t('tasks.detailShort')}</span>
        </Button>
      </>
    )

    return (
      <TaskPart
        kind="session"
        state="needs_you"
        title={title}
        detail={desc}
        status={why}
        time={
          minutes !== null && !interruptedWaiting && !choosing
            ? t('tasks.expiresIn', { count: minutes })
            : since
        }
        project={place}
        branch={request.branch}
        mark={agentTile}
        actions={acts}
        onOpen={openPrimary}
      >
        <div
          role="button"
          tabIndex={0}
          className="kbp-ask kbp-ask--clickable"
          onClick={(event) => {
            if (isInteractiveRowTarget(event.target)) return
            openPrimary()
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openPrimary()
            }
          }}
        >
          <span className="kbp-it__tile">{agentTile}</span>
          <div className="kbp-it__main">
            <span className="kbp-it__t" title={title}>
              {title}
            </span>
            {desc && <span className="kbp-it__d">{desc}</span>}
            <span className="kbp-it__m">
              <NeedsYouBadge>{why}</NeedsYouBadge>
              {minutes !== null && !interruptedWaiting && !choosing ? (
                <span>{t('tasks.expiresIn', { count: minutes })}</span>
              ) : (
                <>
                  <span>{place}</span>
                  {request.branch && <BranchChip branch={request.branch} />}
                </>
              )}
              <Sep />
              <span>{since}</span>
            </span>
            <div className="kbp-ask__acts">{acts}</div>
          </div>
        </div>
      </TaskPart>
    )
  }

  // Waiting-for-host keeps its clear inline host-move & cancel controls plus Detail entry.
  if (status === 'waiting_host') {
    const targets = actions.moveTargets(request)
    const hours = expiryHoursLeft(request, now)
    const away = t('tasks.hostOffline', { host: targetHostName })
    const hostMark = <HostIcon platform={targetPlatform} className="size-4" />
    const acts = (
      <>
        {!offline && (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || targets.length === 0}
                  />
                }
              >
                <Glyph icon={ArrowDataTransferHorizontalIcon} size={13} data-icon="inline-start" />
                {t('work.moveTo')}
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                sideOffset={4}
                className="min-w-[calc(184px*var(--ui-scale))] max-w-[calc(260px*var(--ui-scale))]"
              >
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{t('work.moveTo')}</DropdownMenuLabel>
                  {targets.map((target) => (
                    <DropdownMenuItem
                      key={target.hostId ?? 'self'}
                      onClick={(event) => {
                        event.stopPropagation()
                        actions.move(request, target.hostId)
                      }}
                    >
                      <HostIcon platform={target.platform} className="size-3.5 shrink-0" />
                      <span className="truncate">{target.name}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() => actions.cancel(request)}
            >
              {t('work.cancel')}
            </Button>
          </>
        )}
        <Button type="button" variant="ghost" size="xs" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} data-icon="inline-start" />
          <span>{t('tasks.detailShort')}</span>
        </Button>
      </>
    )
    return (
      <TaskPart
        kind="session"
        state="waiting_host"
        title={request.title}
        detail={away}
        time={hours === null ? null : t('tasks.hoursLeft', { count: hours })}
        project={place}
        branch={request.branch}
        mark={hostMark}
        actions={acts}
        onOpen={openPrimary}
      >
        <div
          role="button"
          tabIndex={0}
          className="kbp-it"
          data-clickable=""
          onClick={(event) => {
            if (isInteractiveRowTarget(event.target)) return
            openPrimary()
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openPrimary()
            }
          }}
        >
          <span className="kbp-it__tile">{hostMark}</span>
          <span className="kbp-it__main">
            <span className="kbp-it__t" title={request.title}>
              {request.title}
            </span>
            <span className="kbp-it__d">{away}</span>
            <span className="kbp-it__m">
              <TaskOrigin bot={bot} request={request} />
              {hours !== null && (
                <>
                  <Sep />
                  <span>{t('tasks.hoursLeft', { count: hours })}</span>
                </>
              )}
            </span>
            <div className="kbp-ask__acts">{acts}</div>
          </span>
        </div>
      </TaskPart>
    )
  }

  let tile: ReactNode = agentTile
  let tileTone: 'done' | undefined
  let when: string
  let said: string | null = null
  let endNode: ReactNode
  let meta: ReactNode
  let quickActs: ReactNode
  const live = status === 'running' || status === 'received'
  const waitingLimit = isBotRequestWaitingLimit(request)

  if (status === 'delivered') {
    tile = <Glyph icon={CheckmarkCircle02Icon} size={15.5} />
    tileTone = 'done'
    when = endTime(request.endedAt ?? request.updatedAt, now, t)
    endNode = <span>{when}</span>
    const lead = deliveryLeadDesc(outcome, request, t)
    said = lead
    meta = lead ? (
      <>
        <span className="kbp-trow__lead" title={lead}>
          {lead}
        </span>
        {!request.workspace && request.projectName && (
          <>
            <Sep />
            <span className="kbp-trow__project" title={request.projectName}>
              {request.projectName}
            </span>
          </>
        )}
      </>
    ) : (
      <span className="kbp-trow__tail" title={place}>
        {place}
      </span>
    )
    quickActs = (
      <>
        <button type="button" className="kbp-q2a" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} />
          <span>{t('tasks.detailShort')}</span>
        </button>
        {!offline && hasUsableSession && (
          <button type="button" className="kbp-q2a" onClick={() => actions.copy(request)}>
            <Glyph icon={Copy01Icon} size={11.5} />
            <span>{t('tasks.copyShort')}</span>
          </button>
        )}
      </>
    )
  } else if (live) {
    const elapsed = minutesSince(request.startedAt ?? request.createdAt, now, t)
    const summaryLine = request.summary?.split('\n')[0]?.trim() || null
    said = summaryLine
    if (waitingLimit) tile = <Glyph icon={Clock01Icon} size={15} />
    when = waitingLimit
      ? t('tasks.waitingLimitAt', { time: clockTime(request.continuesAt!) })
      : offline && syncedAt
        ? t('tasks.syncedAt', { time: clockTime(syncedAt) })
        : elapsed
    endNode =
      waitingLimit || (offline && syncedAt) ? (
        <span>{when}</span>
      ) : (
        <>
          <TurnDots phase="working" className="text-(--thread-fox)" />
          <span>{elapsed}</span>
        </>
      )
    meta = request.branch ? (
      <>
        <span className="kbp-trow__place" title={place}>
          {place}
        </span>
        <Sep />
        <CompactBranchPill branch={request.branch} />
      </>
    ) : summaryLine ? (
      <>
        <span className="kbp-trow__place" title={place}>
          {place}
        </span>
        <Sep />
        <span className="kbp-trow__tail" title={summaryLine}>
          {summaryLine}
        </span>
      </>
    ) : (
      <span className="kbp-trow__lead" title={place}>
        {place}
      </span>
    )
    quickActs = (
      <>
        <button type="button" className="kbp-q2a" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} />
          <span>{t('tasks.detailShort')}</span>
        </button>
        {!offline && hasUsableSession && (
          <button type="button" className="kbp-q2a" onClick={() => actions.copy(request)}>
            <Glyph icon={Copy01Icon} size={11.5} />
            <span>{t('tasks.copyShort')}</span>
          </button>
        )}
        {!offline && (
          <button
            type="button"
            className="kbp-q2a"
            data-tone="danger"
            disabled={busy}
            onClick={() => actions.cancel(request)}
          >
            <SolidStopIcon size={10} />
            <span>{t('tasks.stopShort')}</span>
          </button>
        )}
      </>
    )
  } else if (status === 'queued') {
    tile = <Glyph icon={Clock01Icon} size={15} />
    when = request.waitsFor
      ? t('tasks.afterPrevious')
      : t('tasks.queuedAt', { position: position ?? 1 })
    endNode = <span>{when}</span>
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <span className="kbp-trow__tail" title={place}>
          {place}
        </span>
      </>
    )
    quickActs = (
      <>
        <button type="button" className="kbp-q2a" onClick={onOpen}>
          <Glyph icon={InformationCircleIcon} size={12} />
          <span>{t('tasks.detailShort')}</span>
        </button>
        {!offline && !request.waitsFor && (position ?? 1) > 1 && (
          <button
            type="button"
            className="kbp-q2a"
            disabled={busy}
            onClick={() => actions.moveToFront(request)}
          >
            <Glyph icon={ArrowUpDoubleIcon} size={11.5} />
            <span>{t('tasks.moveToFront')}</span>
          </button>
        )}
        {!offline && (
          <button
            type="button"
            className="kbp-q2a"
            data-tone="danger"
            disabled={busy}
            onClick={() => actions.cancel(request)}
          >
            <Glyph icon={Cancel01Icon} size={11.5} />
            <span>{t('work.cancel')}</span>
          </button>
        )}
      </>
    )
  } else {
    when = endTime(request.endedAt ?? request.updatedAt, now, t)
    endNode = <span>{when}</span>
    meta = (
      <span className="kbp-trow__tail" title={place}>
        {place}
      </span>
    )
    quickActs = (
      <button type="button" className="kbp-q2a" onClick={onOpen}>
        <Glyph icon={InformationCircleIcon} size={12} />
        <span>{t('tasks.detailShort')}</span>
      </button>
    )
  }

  return (
    <TaskPart
      kind="session"
      state={botTaskRowPartState(request, tileTone === 'done')}
      title={request.title}
      detail={said}
      working={live && !waitingLimit && !(offline && syncedAt)}
      time={when}
      project={place}
      branch={request.branch}
      mark={tile}
      actions={quickActs}
      onOpen={openPrimary}
    >
      <div
        role="button"
        tabIndex={0}
        className="kbp-trow"
        data-has-acts=""
        onClick={(event) => {
          if (isInteractiveRowTarget(event.target)) return
          openPrimary()
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openPrimary()
          }
        }}
      >
        <span className="kbp-trow__tile" data-tone={tileTone}>
          {tile}
        </span>
        <div className="kbp-trow__main">
          <div className="kbp-trow__top">
            <span className="kbp-trow__title" title={request.title}>
              {request.title}
            </span>
            <span className="kbp-trow__end">
              {endNode}
              {hasUsableSession && (
                <span className="kbp-trow__jump" aria-hidden="true">
                  <Glyph icon={ArrowUpRight01Icon} size={12} />
                </span>
              )}
            </span>
          </div>
          <div className="kbp-trow__slot">
            <div className="kbp-trow__meta">{meta}</div>
            <div className="kbp-trow__acts" aria-label={t('tasks.quickActions')}>
              {quickActs}
            </div>
          </div>
        </div>
        <button
          type="button"
          className="kbp-trow__touch-detail"
          aria-label={t('tasks.detailShort')}
          onClick={onOpen}
        >
          <Glyph icon={InformationCircleIcon} size={15} />
        </button>
      </div>
    </TaskPart>
  )
}

function BranchChip({ branch }: { branch: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="kbp-chip" />}>
        <Glyph icon={GitBranchIcon} size={11} />
        <span className="kbp-chip__text">{branch}</span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="font-mono break-all">{branch}</span>
      </TooltipContent>
    </Tooltip>
  )
}

type TimelineStep = { state: 'done' | 'run' | 'todo' | 'bad'; title: string; detail: string }

function deliverySteps(delivery: BotDelivery, project: string, t: T): TimelineStep[] {
  const out: TimelineStep[] = []
  if (delivery.checks.length > 0 || (delivery.checksMs ?? 0) > 0) {
    const names = delivery.checks.map((check) =>
      check.count !== undefined
        ? t('delivery.checkCount', { name: check.name, count: check.count })
        : check.name,
    )
    if ((delivery.checksMs ?? 0) > 0) names.push(shortDuration(delivery.checksMs ?? 0))
    out.push({
      state: delivery.checks.every((check) => check.ok) ? 'done' : 'bad',
      title: t('tasks.steps.selfCheck'),
      detail: names.join(' · '),
    })
  }
  if (delivery.empty) {
    out.push({ state: 'done', title: t('tasks.steps.deliver'), detail: t('delivery.nothing') })
    out.push({
      state: delivery.cleanedAt !== undefined ? 'done' : 'todo',
      title: t('delivery.steps.cleanup'),
      detail: delivery.cleanedAt !== undefined ? t('delivery.outcome.cleaned') : '',
    })
    return out
  }
  const steps = delivery.steps.filter((step) => step.kind !== 'cleanup')
  const discarded = delivery.choice === 'discard'
  const merged = botDeliveryMerged(delivery)
  const passed = delivery.passedAt !== undefined && !discarded && !merged
  const triaging = delivery.triaging === true && !discarded && !merged && !passed
  const pr = botDeliveryPr(delivery)
  out.push({
    state: discarded
      ? 'bad'
      : passed
        ? 'done'
        : triaging
          ? 'run'
          : steps.some((step) => step.state === 'failed')
            ? 'bad'
            : steps.length > 0 && steps.every((step) => step.state === 'done')
              ? 'done'
              : steps.some((step) => step.state === 'running')
                ? 'run'
                : 'todo',
    title: t('tasks.steps.deliver'),
    detail: discarded
      ? t('delivery.outcome.discarded')
      : passed
        ? t('delivery.handledInChat')
        : delivery.choice === 'merge'
          ? t('delivery.merge', { base: deliveryBaseName(delivery.base ?? '') })
          : delivery.choice === 'push_pr'
            ? t('delivery.pushPr')
            : delivery.rule !== null
              ? delivery.rule
              : pr !== null
                ? t('delivery.outcome.prOpen', { number: pr })
                : steps.length > 0
                  ? t('delivery.steps.push')
                  : t('delivery.noRule', { project }),
  })
  const cleanup = delivery.steps.some((step) => step.kind === 'cleanup')
  if (cleanup || discarded || delivery.cleanedAt !== undefined) {
    out.push({
      state: delivery.cleanedAt !== undefined ? 'done' : 'todo',
      title: t('delivery.steps.cleanup'),
      detail:
        delivery.cleanedAt !== undefined
          ? t('delivery.outcome.cleaned')
          : discarded
            ? t('delivery.outcome.kept')
            : '',
    })
  }
  return out
}

type DetailTone = 'bad' | 'warn' | 'ok' | 'attn' | 'muted' | 'run'

function TaskAlertCard({ request }: { request: BotRequest }) {
  const { t } = useTranslation('bots')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1_800)
    return () => clearTimeout(timer)
  }, [copied])

  const status = request.status
  const raw = request.error?.trim() ?? ''
  const interruptedWaiting = isInterruptedWaitingRequest(request)
  const sessionLost = isMissingSessionFailure(request)

  let tone: 'bad' | 'warn' | 'muted' = 'bad'
  let label: string
  let hint = ''
  let code = ''

  if (interruptedWaiting) {
    tone = 'warn'
    label = t('tasks.interruptedTitle')
    hint = t('tasks.interruptedHint')
    code = raw
  } else if (status === 'waiting_user') {
    tone = 'warn'
    label = t('tasks.approvalWaitingTitle')
    hint = t('tasks.approvalWaitingHint')
  } else if (status === 'approval_timeout') {
    tone = 'warn'
    label = t('tasks.timeout')
    hint = raw || t('tasks.timeoutNote')
  } else if (status === 'expired') {
    tone = 'muted'
    label = t('tasks.expired')
    hint = raw || t('tasks.expiredHint')
  } else if (status === 'cancelled') {
    tone = 'muted'
    label = t('tasks.cancelled')
    hint = raw || t('tasks.cancelledHint')
  } else if (sessionLost) {
    tone = 'bad'
    label = t('tasks.sessionLostTitle')
    hint = t('tasks.sessionLostHint')
    code = raw && !/^Work session no longer exists\.?$/i.test(raw) ? raw : ''
  } else if (status === 'failed') {
    const category = botNotDoneCategory(request)
    const baseLabel =
      category === 'failed' ? t('tasks.errorDetailTitle') : t(`tasks.reasons.${category}`)
    label =
      request.attempt && request.attempt > 1
        ? `${baseLabel} · ${t('work.attempt', { count: request.attempt })}`
        : baseLabel
    code = raw
    if (!code) hint = t('tasks.failed')
  } else {
    return null
  }

  const handleCopy = () => {
    if (!raw) return
    void copyOrTell(raw, () => setCopied(true))
  }

  return (
    <div className="kbp-err" data-tone={tone}>
      <div className="kbp-err__head">
        <span className="kbp-err__label">
          <span className="kbp-td-dot" aria-hidden="true" />
          {label}
        </span>
        {code && (
          <button type="button" className="kbp-err__copy" onClick={handleCopy}>
            <Glyph icon={copied ? Tick02Icon : Copy01Icon} size={12} />
            {copied ? t('tasks.copiedError') : t('tasks.copyError')}
          </button>
        )}
      </div>
      {hint && <p className="kbp-err__hint">{hint}</p>}
      {code && <pre className="kbp-err__body">{code}</pre>}
    </div>
  )
}

function TaskDetail({
  bot,
  request,
  requests,
  now,
  offline,
  highlight,
  onBack,
  actions,
}: {
  bot: BotView
  request: BotRequest
  requests: readonly BotRequest[]
  now: number
  offline: string | null
  highlight?: number
  onBack: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const botHome = useBotsStore((s) => s.homes[bot.id] ?? null) ?? botHost(bot.id)
  const targetHostName = useResolvedHostLabel(request.targetHostId, request.targetHostName, botHome)
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const currentConfirmKey = `${request.id}:${request.status}`
  const confirmCleanup = confirmKey === currentConfirmKey

  const status = request.status
  const ended = BOT_TERMINAL_STATUSES.has(status)
  const waitingLimit = isBotRequestWaitingLimit(request)
  const live = (status === 'running' || status === 'received') && !waitingLimit
  const released = isReleasedRequest(request)
  const interruptedWaiting = isInterruptedWaitingRequest(request)
  const approvalWaiting = status === 'waiting_user' && !interruptedWaiting
  const sessionLost = isMissingSessionFailure(request)
  const reportSessionId = botRequestChatSession(bot, request)
  const reportChat = useBotChatOfSession(bot, reportSessionId)
  const resolvedSource = useBotRequestSource(bot, request, 'detail')
  const level = levelLabel(request, t)
  const delivery = request.delivery
  const outcome = status === 'delivered' ? botDeliveryOutcome(delivery) : null
  const choosing = outcome?.kind === 'choose'
  const deliveredClean = status === 'delivered' && !choosing
  const busy = actions.busy === request.id
  const hasWorktree = hasUndeliveredWorktree(request)
  const askConfirm = needsCleanupConfirm(request)
  const awaited = useBotsStore((s) =>
    status === 'queued' && request.waitsFor ? s.requestsById[request.waitsFor] : undefined,
  )
  const handedIn = request.source.kind === 'handoff' && !request.parentRequestId
  const sender = request.source.kind === 'handoff' ? resolvedSource.name : null
  const targetHostId = hostOfPath(onHost(request.targetHostId, request.projectPath))
  const worker = useRequestWorker(request, targetHostId)
  const who = [agentName(worker.agentId, request.targetHostId), worker.model, worker.effort]
    .filter(Boolean)
    .join(' · ')
  const workSummary = useSessionsStore((s) =>
    request.sessionId ? s.byId[request.sessionId] : undefined,
  )
  useEffect(() => {
    if (!request.sessionId || workSummary || offline) return
    void hydrateSessionSummary(request.sessionId, request.targetHostId ?? botHome)
  }, [request.sessionId, workSummary, offline, request.targetHostId, botHome])

  let stateTone: DetailTone
  let stateText: string
  if (live) {
    stateTone = 'run'
    stateText = t('tasks.state.running', {
      time: minutesSince(request.startedAt ?? request.createdAt, now, t),
    })
  } else if (waitingLimit) {
    stateTone = 'warn'
    stateText = t('tasks.waitingLimit')
  } else if (interruptedWaiting) {
    stateTone = 'warn'
    stateText = t('tasks.interrupted')
  } else if (approvalWaiting || choosing) {
    stateTone = 'attn'
    stateText = t('tasks.needsYou')
  } else if (status === 'approval_timeout') {
    stateTone = 'warn'
    stateText = t('tasks.timeout')
  } else if (status === 'queued') {
    stateTone = 'muted'
    stateText = t('tasks.groups.queued')
  } else if (status === 'waiting_host') {
    stateTone = 'warn'
    stateText = t('tasks.groups.host')
  } else if (status === 'delivered') {
    stateTone = 'ok'
    stateText =
      outcome?.kind === 'merged'
        ? outcome.pr
          ? t('delivery.outcome.prMerged', { number: outcome.pr })
          : t('delivery.outcome.merged')
        : outcome?.kind === 'waitsMerge'
          ? outcome.pr
            ? t('delivery.outcome.prOpen', { number: outcome.pr })
            : t('delivery.outcome.waitsMerge')
          : outcome?.kind === 'discarded'
            ? t('delivery.outcome.discarded')
            : t('tasks.state.done')
  } else if (sessionLost) {
    stateTone = 'bad'
    stateText = t('tasks.sessionLost')
  } else if (status === 'failed') {
    stateTone = 'bad'
    const cat = botNotDoneCategory(request)
    stateText =
      cat === 'failed' ? t('tasks.failed') : `${t('tasks.failed')} · ${t(`tasks.reasons.${cat}`)}`
  } else {
    stateTone = 'muted'
    stateText = status === 'expired' ? t('tasks.expired') : t('tasks.cancelled')
  }

  const stateTime = clockTime(botTaskDetailTimestamp(request))

  const minutesLeft = approvalWaiting ? approvalMinutesLeft(request, now) : null

  const receivedFrom = handedIn
    ? (sender ?? t('sourceShort.handoff'))
    : request.source.kind === 'main'
      ? resolvedSource.label
      : (resolvedSource.name ?? t(`sourceShort.${request.source.kind}`))

  const steps: (TimelineStep & { warn?: boolean })[] = [
    {
      state: 'done',
      title: t('tasks.steps.received'),
      detail: `${receivedFrom} · ${clockTime(request.createdAt)}`,
    },
  ]
  const started = request.startedAt !== null
  if (request.worktree) {
    steps.push({
      state: started ? 'done' : 'todo',
      title: t('tasks.steps.worktree'),
      detail: [request.branch, targetHostName].filter(Boolean).join(' · '),
    })
  }
  const notCarried = useNotCarried(request, targetHostName)
  if (notCarried) steps.push({ state: 'done', title: notCarried, detail: '' })
  const workingState: TimelineStep['state'] = !started
    ? 'todo'
    : live || waitingLimit
      ? 'run'
      : status === 'delivered'
        ? 'done'
        : status === 'waiting_user' || released
          ? 'run'
          : 'bad'
  const workingWarn = waitingLimit || status === 'waiting_user' || released
  const workingDetail = waitingLimit
    ? t('tasks.stepWaitingLimit', { time: clockTime(request.continuesAt!) })
    : interruptedWaiting
      ? t('tasks.stepInterrupted', { time: clockTime(request.updatedAt) })
      : approvalWaiting || released
        ? (request.waitingTitle ?? t('tasks.steps.waitingAnswer'))
        : sessionLost
          ? t('tasks.stepSessionLost')
          : status === 'failed' || status === 'cancelled' || status === 'expired'
            ? t('tasks.stepStopped', { time: clockTime(request.endedAt ?? request.updatedAt) })
            : awaited
              ? t('tasks.steps.waitingFor', { title: awaited.title })
              : who
  steps.push({
    state: workingState,
    warn: workingWarn,
    title: t('tasks.steps.working'),
    detail: workingDetail,
  })
  if (delivery) {
    steps.push(...deliverySteps(delivery, request.projectName, t))
  } else {
    steps.push({
      state: status === 'delivered' ? 'done' : 'todo',
      title: t('tasks.steps.deliver'),
      detail:
        status === 'delivered'
          ? request.source.repliedAt && request.source.channelTitle
            ? t('tasks.repliedTo', { name: request.source.channelTitle })
            : (request.summary?.split('\n')[0] ?? '')
          : ended
            ? t('tasks.stepNotRun')
            : handedIn
              ? sender
                ? t('tasks.steps.handBackTo', { name: sender })
                : t('tasks.steps.handBack')
              : request.source.kind === 'webhook'
                ? ''
                : t('tasks.steps.deliverTo', {
                    chat: reportChat ? chatName(reportChat, t) : t('chats.main'),
                  }),
    })
  }

  const requestCleanup = () => {
    if (askConfirm) {
      setConfirmKey(currentConfirmKey)
      return
    }
    actions.cleanup([request], onBack)
  }

  const executeCleanup = () => {
    setConfirmKey(null)
    actions.cleanup([request], onBack)
  }

  const cleanupConfirmText = hasWorktree
    ? t('tasks.cleanupConfirmWorktree', { branch: request.branch ?? 'worktree' })
    : !ended || status === 'approval_timeout' || choosing
      ? t('tasks.cleanupConfirmActive')
      : t('tasks.cleanupConfirmPlain')

  const isActiveCleanup = !ended || status === 'approval_timeout' || choosing
  const hasUsableSession = hasUsableBotSession(request)
  const workVisibility = useBotWorkVisibility(workSummary)
  const canToggleVisibility = useProjectsStore((s) =>
    Boolean(
      !offline &&
      hasUsableSession &&
      workSummary &&
      !request.workspace &&
      !workSummary.scratch &&
      findProjectForSession(s.projects, workSummary),
    ),
  )
  const [togglingVisibility, setTogglingVisibility] = useState(false)
  const toggleVisibility = async () => {
    if (!workSummary || togglingVisibility) return
    const next = workVisibility === 'project' ? 'bot_private' : 'project'
    setTogglingVisibility(true)
    try {
      await host('sessions.setBotWorkVisibility', {
        sessionId: workSummary.id,
        visibility: next,
      })
      toast(t(next === 'project' ? 'work.movedToProject' : 'work.movedToBotPrivate'))
    } catch (error) {
      toast(errorMessage(error))
    } finally {
      setTogglingVisibility(false)
    }
  }
  const visibilityLabel = t(
    workVisibility === 'project' ? 'work.moveToBotPrivate' : 'work.showInProject',
  )

  const primaryRow = hasUsableSession ? (
    <div className="kbp-td-primary-row">
      <Button
        type="button"
        size="sm"
        className="min-w-0 flex-1"
        onClick={() => actions.open(request)}
      >
        <Glyph icon={ArrowUpRight01Icon} size={14} data-icon="inline-start" />
        <span>{t('tasks.openSession')}</span>
      </Button>
      {!offline && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={t('tasks.copyAsMine')}
                onClick={() => actions.copy(request)}
              />
            }
          >
            <Glyph icon={Copy01Icon} size={14} />
          </TooltipTrigger>
          <TooltipContent>{t('tasks.copyAsMine')}</TooltipContent>
        </Tooltip>
      )}
      {canToggleVisibility && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                disabled={togglingVisibility}
                aria-label={visibilityLabel}
                onClick={() => void toggleVisibility()}
              />
            }
          >
            <Glyph
              icon={workVisibility === 'project' ? ViewOffSlashIcon : FolderOpenIcon}
              size={14}
            />
          </TooltipTrigger>
          <TooltipContent>{visibilityLabel}</TooltipContent>
        </Tooltip>
      )}
    </div>
  ) : null

  const busyIcon = <Spinner data-icon="inline-start" className="size-3.5" />
  let bottomBar: ReactNode = null
  if (!deliveredClean && !offline) {
    if (choosing || approvalWaiting) {
      bottomBar = (
        <>
          <Button
            type="button"
            size="dialog"
            className="min-w-0 flex-1"
            disabled={busy}
            onClick={() => actions.openChat(request)}
          >
            {busy ? busyIcon : <Glyph icon={BubbleChatIcon} size={14} data-icon="inline-start" />}
            <span>
              {inOwnSession(request)
                ? t('tasks.openSession')
                : choosing
                  ? t('tasks.seeInChat')
                  : t('tasks.handleInChat')}
            </span>
          </Button>
          <Button
            type="button"
            variant="destructive-tint"
            size="dialog"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} data-icon="inline-start" />
            <span>{t('tasks.stopAndCleanup')}</span>
          </Button>
        </>
      )
    } else if (interruptedWaiting) {
      bottomBar = (
        <>
          <Button
            type="button"
            size="dialog"
            className="min-w-0 flex-1"
            disabled={busy}
            onClick={() => actions.restart(request)}
          >
            {busy ? busyIcon : <Glyph icon={PlayIcon} size={14} data-icon="inline-start" />}
            <span>{t('tasks.resume')}</span>
          </Button>
          <Button
            type="button"
            variant="destructive-tint"
            size="dialog"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} data-icon="inline-start" />
            <span>{t('tasks.stopAndCleanup')}</span>
          </Button>
        </>
      )
    } else if (status === 'failed' || status === 'expired' || status === 'cancelled' || released) {
      const retryLabel = released || sessionLost ? t('tasks.restart') : t('tasks.retry')
      bottomBar = (
        <>
          <Button
            type="button"
            size="dialog"
            className="min-w-0 flex-1"
            disabled={busy || status === 'queued'}
            onClick={() => actions.restart(request)}
          >
            {busy ? busyIcon : <Glyph icon={RefreshIcon} size={14} data-icon="inline-start" />}
            <span>{retryLabel}</span>
          </Button>
          <Button
            type="button"
            variant="destructive-tint"
            size="dialog"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} data-icon="inline-start" />
            <span>{t('tasks.cleanup')}</span>
          </Button>
        </>
      )
    } else {
      bottomBar = (
        <>
          <Button
            type="button"
            variant="outline"
            size="dialog"
            className="min-w-0 flex-1"
            disabled={busy}
            onClick={() => actions.cancel(request)}
          >
            {busy ? busyIcon : <SolidStopIcon size={11} data-icon="inline-start" />}
            <span>{t('tasks.stopOnly')}</span>
          </Button>
          <Button
            type="button"
            variant="destructive-tint"
            size="dialog"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} data-icon="inline-start" />
            <span>{t('tasks.stopAndCleanup')}</span>
          </Button>
        </>
      )
    }
  }

  return (
    <div className="kbp-td-shell">
      <div className="kbp-subhead">
        <button type="button" className="kbp-subhead__back app-region-no-drag" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{t('panel.tasks')}</span>
        </button>
      </div>

      <div className="kbp-scroll">
        <div className="kbp-td">
          <h3
            key={highlight}
            className="kbp-td__title"
            data-reveal-pulse={highlight !== undefined ? '' : undefined}
          >
            {request.title}
          </h3>
          <div className="kbp-td__state">
            <span className="kbp-td-state" data-tone={stateTone}>
              {stateTone === 'run' ? (
                <TurnDots phase="working" className="text-(--thread-fox)" />
              ) : (
                <span className="kbp-td-dot" aria-hidden="true" />
              )}
              {stateText}
            </span>
            <Sep />
            <span>{stateTime}</span>
            {minutesLeft !== null && (
              <>
                <Sep />
                <span>{t('tasks.expiresIn', { count: minutesLeft })}</span>
              </>
            )}
            {request.attempt && request.attempt > 1 && (
              <>
                <Sep />
                <span>{t('work.attempt', { count: request.attempt })}</span>
              </>
            )}
            {status === 'delivered' && <ThanLastRun request={request} requests={requests} />}
          </div>

          {primaryRow}

          <TaskAlertCard request={request} />

          <div className="kbp-facts-card">
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('tasks.detail.from')}</span>
              <span className="kbp-fact-row__v">
                <TaskOrigin bot={bot} request={request} />
                <Sep />
                <span className="text-tertiary">{clockTime(request.createdAt)}</span>
              </span>
            </div>
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('tasks.detail.where')}</span>
              <span className="kbp-fact-row__v">
                {request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName} ·{' '}
                {targetHostName}
              </span>
            </div>
            {request.worktree && (
              <div className="kbp-fact-row">
                <span className="kbp-fact-row__k">{t('tasks.detail.worktree')}</span>
                <span className="kbp-fact-row__v">
                  {request.branch ? <BranchChip branch={request.branch} /> : '—'}
                </span>
              </div>
            )}
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('tasks.detail.who')}</span>
              <span className="kbp-fact-row__v">
                <AgentMark agent={worker.agentId} size={13} hostId={targetHostId} />
                <span>{who}</span>
              </span>
            </div>
            {level && (
              <div className="kbp-fact-row">
                <span className="kbp-fact-row__k">{t('tasks.detail.level')}</span>
                <span className="kbp-fact-row__v">{level}</span>
              </div>
            )}
          </div>

          <div className="kbp-td__sec">{t('tasks.timelineHeading')}</div>
          <ol className="kbp-tl">
            {steps.map((step) => (
              <li key={step.title} data-s={step.warn ? 'warn' : step.state}>
                <span className="kbp-tl__dot">
                  {step.warn ? (
                    <Glyph icon={Clock01Icon} size={14} />
                  ) : step.state === 'done' ? (
                    <Glyph icon={CheckmarkCircle02Icon} size={14} />
                  ) : step.state === 'bad' ? (
                    <Glyph icon={Cancel01Icon} size={14} />
                  ) : step.state === 'run' ? (
                    <TurnDots phase="working" className="text-(--thread-fox)" />
                  ) : (
                    <span className="kbp-ring" />
                  )}
                </span>
                <span className="min-w-0">
                  {step.title}
                  {step.detail && <small>{step.detail}</small>}
                </span>
              </li>
            ))}
          </ol>
        </div>
      </div>

      {confirmCleanup ? (
        <div className="kbp-td-confirm" role="alertdialog" aria-label={t('tasks.cleanup')}>
          <div className="kbp-td-confirm__text">
            <Glyph icon={Delete02Icon} size={14} />
            <span>{cleanupConfirmText}</span>
          </div>
          <div className="kbp-td-confirm__acts">
            <Button
              type="button"
              variant="outline"
              size="dialog"
              disabled={busy}
              onClick={() => setConfirmKey(null)}
            >
              {t('tasks.cancelAction')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="dialog"
              disabled={busy}
              onClick={executeCleanup}
            >
              {busy ? busyIcon : null}
              <span>
                {isActiveCleanup ? t('tasks.confirmStopCleanup') : t('tasks.confirmCleanup')}
              </span>
            </Button>
          </div>
        </div>
      ) : (
        bottomBar && <div className="kbp-td-bar">{bottomBar}</div>
      )}
    </div>
  )
}

function WorkflowDetail({
  bot,
  taskId,
  onBack,
}: {
  bot: BotView
  taskId: string
  onBack: () => void
}) {
  const { t } = useTranslation('bots')
  const task = useTasksStore((s) => s.summaries[taskId])
  const taskHost = useTasksStore((s) => s.hosts[taskId] ?? null)
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const [stopping, setStopping] = useState(false)
  const fromId = task?.from?.sessionId ?? null
  const chat = useBotChatOfSession(bot, fromId)
  if (!task) {
    return (
      <div className="kbp-td-shell">
        <div className="kbp-subhead">
          <button type="button" className="kbp-subhead__back app-region-no-drag" onClick={onBack}>
            <Glyph icon={ArrowLeft01Icon} size={14} />
            <span>{t('panel.tasks')}</span>
          </button>
        </div>
        <div className="kbp-scroll">
          <TaskUnlisted taskId={taskId} />
        </div>
      </div>
    )
  }
  const running = task.status === 'running'
  const current = task.at !== null ? task.steps[task.at - 1] : undefined
  const place = taskStepPlace(task)
  const fromRequest = fromId ? requests.find((item) => item.sessionId === fromId) : undefined
  const from = chat ? chatName(chat, t) : (fromRequest?.title ?? t('chats.main'))

  const state = running ? (
    <Badge variant={task.needsYou ? 'warning' : 'info'}>
      {current && place
        ? t('workflow.step', { ...place, name: current.name })
        : t('tasks.groups.queued')}
    </Badge>
  ) : task.status === 'done' ? (
    <Badge variant="success">{t('tasks.state.done')}</Badge>
  ) : (
    <Badge variant="neutral">{t('tasks.cancelled')}</Badge>
  )

  return (
    <div className="kbp-td-shell">
      <div className="kbp-subhead">
        <button type="button" className="kbp-subhead__back app-region-no-drag" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{t('panel.tasks')}</span>
        </button>
      </div>
      <div className="kbp-scroll">
        <div className="kbp-td">
          <h3 className="kbp-td__title">{task.title}</h3>
          <div className="kbp-td__state">
            {state}
            {running && task.needsYou && <span className="kbp-needs">{t('tasks.needsYou')}</span>}
            <span>{t('workflow.startedAt', { time: clockTime(task.createdAt) })}</span>
          </div>
          <div className="kbp-td-primary-row">
            <Button
              type="button"
              size="sm"
              className="min-w-0 flex-1"
              onClick={() => openTask(task.id)}
            >
              <Glyph icon={ArrowUpRight01Icon} size={14} data-icon="inline-start" />
              <span>{t('workflow.openTask')}</span>
            </Button>
          </div>
          <div className="kbp-facts-card">
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('tasks.detail.from')}</span>
              <span className="kbp-fact-row__v">
                <span className="kbp-from kbp-shrink">
                  <Glyph icon={BubbleChatIcon} size={12} />
                  <span className="truncate">{from}</span>
                </span>
              </span>
            </div>
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('workflow.workflow')}</span>
              <span className="kbp-fact-row__v">
                <Glyph icon={WorkflowSquare01Icon} size={13} />
                <span>{task.workflowName}</span>
              </span>
            </div>
            <div className="kbp-fact-row">
              <span className="kbp-fact-row__k">{t('tasks.detail.where')}</span>
              <span className="kbp-fact-row__v">
                <span>{basename(task.projectPath)}</span>
                {task.branch && <BranchChip branch={task.branch} />}
              </span>
            </div>
          </div>
          <div className="kbp-td__sec">{t('tasks.timelineHeading')}</div>
          <ol className="kbp-tl">
            {task.steps.map((step) => {
              const shown =
                step.state === 'done'
                  ? 'done'
                  : step.state === 'running' || step.state === 'needs_you'
                    ? 'run'
                    : step.state === 'error'
                      ? 'bad'
                      : 'todo'
              const detail = step.agentId
                ? [
                    agentName(step.agentId, step.hostId ?? taskHost),
                    step.startedAt !== null ? clockTime(step.startedAt) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : t('workflow.stepWaits')
              return (
                <li key={step.id} data-s={shown}>
                  <span className="kbp-tl__dot">
                    {shown === 'done' ? (
                      <Glyph icon={CheckmarkCircle02Icon} size={14} />
                    ) : shown === 'bad' ? (
                      <Glyph icon={Cancel01Icon} size={14} />
                    ) : shown === 'run' ? (
                      <TurnDots phase="working" className="text-(--thread-fox)" />
                    ) : (
                      <span className="kbp-ring" />
                    )}
                  </span>
                  <span className="min-w-0">
                    {step.name}
                    <small>{step.state === 'needs_you' ? t('tasks.needsYou') : detail}</small>
                  </span>
                </li>
              )
            })}
          </ol>
        </div>
      </div>
      {running && (
        <div className="kbp-td-bar">
          <Button
            type="button"
            variant="default"
            size="dialog"
            className="min-w-0 flex-1"
            onClick={() => setStopping(true)}
          >
            <SolidStopIcon size={11} data-icon="inline-start" />
            <span>{t('workflow.stop')}</span>
          </Button>
        </div>
      )}
      <CancelTaskDialog task={task} open={stopping} onOpenChange={setStopping} />
    </div>
  )
}
