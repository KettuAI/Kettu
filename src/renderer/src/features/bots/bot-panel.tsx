import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  ArrowUpDoubleIcon,
  BubbleChatIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  Delete02Icon,
  Folder01Icon,
  GitBranchIcon,
  GitMergeIcon,
  Idea01Icon,
  LaptopIcon,
  PlayIcon,
  RefreshIcon,
  SidebarRightIcon,
  StopIcon,
  Task01Icon,
  Tick02Icon,
  ViewIcon,
  WebhookIcon,
  WorkflowSquare01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { BotDelivery } from '@shared/bot-delivery'
import {
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_LIMITS,
  botChats,
  botQueueKey,
  botRequestChatSession,
  holdsBotSlot,
  type BotChat,
  type BotHostTarget,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { PanelButton, PaneIcon, PaneSpinner } from '@renderer/features/shell/panel-button'
import { SHEET } from '@renderer/features/shell/sheet'
import { basename, clockTime, monthDay, shortDuration } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import {
  setBotPanelOpen,
  setBotPanelOverlay,
  setBotPanelView,
  setBotRecord,
  takeBotTaskFocus,
  useBotPanelStore,
  type BotTaskFocus,
} from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openSession, openTask } from '@renderer/stores/view'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { BotAvatar } from './bot-avatar'
import { useBotLastSync } from './bot-last-sync'
import { BotLastSyncShort } from './bot-last-sync-line'
import { BotMemoryView, BotSpaceView } from './bot-panel-views'
import { useSpaceFileCount } from './bot-space-store'
import { useBotTaskExtras, type BotTaskExtra } from './bot-task-extras'
import {
  approvalMinutesLeft,
  botDeliveryOutcome,
  botDoneWeek,
  botDoneWeekStart,
  botErrorOneLine,
  botLastLikeRun,
  botNotDoneBuckets,
  botNotDoneCategory,
  botTaskLists,
  botWorkedMs,
  canArchiveBotRequest,
  expiryHoursLeft,
  hasUndeliveredWorktree,
  isInterruptedWaitingRequest,
  isMissingSessionFailure,
  isReleasedRequest,
  needsCleanupConfirm,
  type BotDeliveryOutcome,
} from './bot-tasks'
import { CopyWorkSessionDialog } from './copy-work-session-dialog'
import { revealBotRequest } from './reveal-request'

type T = TFunction<'bots'>

/**
 * What the Tasks view shows: the list, one job's details, a Workflow task's, or the last week's
 * done list.
 */
type TasksPage =
  | { kind: 'list' }
  | { kind: 'task'; id: string }
  | { kind: 'workflow'; id: string }
  | { kind: 'done' }

function focusPage(focus: BotTaskFocus | null): TasksPage | null {
  if (!focus) return null
  return focus.kind === 'request'
    ? { kind: 'task', id: focus.id }
    : { kind: 'workflow', id: focus.id }
}

/**
 * 嵌入原生 SidePanelArea「任务」标签内的纯净任务视图（无重复标题栏，保留紧凑摘要/对话筛选栏与全量任务流）。
 */
export function BotTasksPane({ bot, offlineHost }: { bot: BotView; offlineHost: string | null }) {
  const { t } = useTranslation('bots')
  const focus = useBotPanelStore((s) => (s.focus?.botId === bot.id ? s.focus : null))
  const [page, setPage] = useState<TasksPage>(() => focusPage(focus) ?? { kind: 'list' })
  const [seenFocus, setSeenFocus] = useState(focus)
  if (focus !== seenFocus) {
    setSeenFocus(focus)
    const next = focusPage(focus)
    if (next) setPage(next)
  }
  useEffect(() => {
    if (focus) takeBotTaskFocus()
  }, [focus])
  const [chatFilter, setChatFilter] = useState<string | null>(null)
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const now = useNow()
  const extras = useBotTaskExtras(bot)
  const lists = useMemo(() => botTaskLists(requests, now), [requests, now])
  const chats = useMemo(() => botChats(bot).filter((chat) => !chat.archived), [bot])
  const active = lists.you.length + lists.running.length + lists.queued.length + lists.host.length
  const shownChat = chatFilter && chats.some((chat) => chat.sessionId === chatFilter)
  const filter = shownChat ? chatFilter : null

  return (
    <div className="kbp-native-pane">
      {page.kind === 'list' && (
        <div className="kbp-subbar">
          {offlineHost ? (
            <BotLastSyncShort botId={bot.id} />
          ) : chats.length >= 2 ? (
            <ChatFilter chats={chats} value={filter} onChange={setChatFilter} />
          ) : (
            <span className="kbp-sub">{t('tasks.inProgress', { count: active })}</span>
          )}
        </div>
      )}
      <TasksView
        key={bot.id}
        bot={bot}
        requests={requests}
        lists={lists}
        extras={extras}
        now={now}
        page={page}
        setPage={setPage}
        chatFilter={filter}
        offline={offlineHost}
      />
    </div>
  )
}

/**
 * A Bot's panel beside its chats: its Tasks, Memory and Space, one at a time, under a head with
 * the view's name and one fact about it.
 */
export function BotPanel({
  bot,
  offlineHost,
  overlay,
}: {
  bot: BotView
  offlineHost: string | null
  /** Drawn over the chat in a narrow window, closing only there. */
  overlay: boolean
}) {
  const offline = offlineHost
  const { t } = useTranslation('bots')
  const view = useBotPanelStore((s) => s.view[bot.id] ?? 'tasks')
  const focus = useBotPanelStore((s) => (s.focus?.botId === bot.id ? s.focus : null))
  const [page, setPage] = useState<TasksPage>(() => focusPage(focus) ?? { kind: 'list' })
  const [seenFocus, setSeenFocus] = useState(focus)
  if (focus !== seenFocus) {
    setSeenFocus(focus)
    const next = focusPage(focus)
    if (next) setPage(next)
  }
  useEffect(() => {
    if (focus) takeBotTaskFocus()
  }, [focus])
  const [chatFilter, setChatFilter] = useState<string | null>(null)
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const proposals = useBotsStore((s) => s.memoryProposals[bot.id])
  const loadProposals = useBotsStore((s) => s.loadMemoryProposals)
  const now = useNow()
  const extras = useBotTaskExtras(bot)
  const lists = useMemo(() => botTaskLists(requests, now), [requests, now])
  const chats = useMemo(() => botChats(bot).filter((chat) => !chat.archived), [bot])
  const spaceFiles = useSpaceFileCount(bot.id, view === 'space')

  useEffect(() => {
    void loadProposals(bot.id).catch(() => {})
  }, [bot.id, loadProposals])

  const waiting = {
    tasks: lists.you.length + extras.filter((row) => row.group === 'you').length,
    memory: proposals?.length ?? 0,
    space: 0,
  }
  const names = { tasks: t('panel.tasks'), memory: t('panel.memory'), space: t('panel.space') }
  const active = lists.you.length + lists.running.length + lists.queued.length + lists.host.length
  const shownChat = chatFilter && chats.some((chat) => chat.sessionId === chatFilter)
  const filter = shownChat ? chatFilter : null

  let after: ReactNode = null
  if (view === 'tasks') {
    if (page.kind === 'task' || page.kind === 'workflow') after = null
    else if (offline) {
      after = <BotLastSyncShort botId={bot.id} />
    } else if (chats.length >= 2) {
      after = <ChatFilter chats={chats} value={filter} onChange={setChatFilter} />
    } else {
      after = <span className="kbp-sub">{t('tasks.inProgress', { count: active })}</span>
    }
  } else if (view === 'memory') {
    after = <span className="kbp-sub">{t('memory.countShort', { count: bot.memoryCount })}</span>
  } else if (spaceFiles !== null) {
    after = <span className="kbp-sub">{t('space.filesCount', { count: spaceFiles })}</span>
  }

  const tip = (id: keyof typeof waiting) =>
    waiting[id] > 0 && id !== view
      ? id === 'memory'
        ? t('panel.memoryWaiting', { count: waiting[id] })
        : t('panel.tasksWaiting', { count: waiting[id] })
      : null
  const option = (id: 'tasks' | 'memory' | 'space', icon: typeof Task01Icon) => {
    const note = tip(id)
    return {
      value: id,
      ariaLabel: names[id],
      icon: (
        <>
          <Glyph icon={icon} size={15} />
          <Tooltip>
            <TooltipTrigger render={<span aria-hidden className="kbp-hit" />} />
            <TooltipContent>
              {names[id]}
              {note && <span className="ml-1.5 opacity-70">{note}</span>}
            </TooltipContent>
          </Tooltip>
        </>
      ),
      ...(note ? { badge: '' } : {}),
    }
  }

  return (
    <div className={cn('kp-pane', SHEET)}>
      <div className="kp-head kbp-head app-region-drag">
        <div className="kp-head__main">
          <span className="kbp-title">{names[view]}</span>
          {after}
        </div>
        <div className="kp-head__tools app-region-no-drag">
          <SegmentedControl
            className="kbp-views"
            size="sm"
            variant="tray"
            kind="tabs"
            value={view}
            onChange={(next) => {
              setBotPanelView(bot.id, next)
              if (next === 'tasks') setPage({ kind: 'list' })
            }}
            options={[
              option('tasks', Task01Icon),
              option('memory', Idea01Icon),
              option('space', Folder01Icon),
            ]}
          />
          <span aria-hidden className="kbp-sep" />
          <PanelButton
            label={t('panel.close')}
            pressed
            className="kp-head__toggle"
            onClick={() =>
              overlay ? setBotPanelOverlay(bot.id, false) : setBotPanelOpen(bot.id, false)
            }
          >
            <PaneIcon icon={SidebarRightIcon} size={16} />
          </PanelButton>
        </div>
      </div>
      {view === 'tasks' ? (
        <TasksView
          key={bot.id}
          bot={bot}
          requests={requests}
          lists={lists}
          extras={extras}
          now={now}
          page={page}
          setPage={setPage}
          chatFilter={filter}
          offline={offline}
        />
      ) : view === 'memory' ? (
        <BotMemoryView key={bot.id} bot={bot} proposals={proposals ?? []} />
      ) : (
        <BotSpaceView key={bot.id} bot={bot} />
      )}
    </div>
  )
}

/** The button that opens a Bot's closed panel, on the Bot page's top bar. */
export function BotPanelOpenButton({ botId, overlay }: { botId: string; overlay: boolean }) {
  const { t } = useTranslation('bots')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={t('panel.open')}
            className="kbw-bar-icon"
            onClick={() =>
              overlay ? setBotPanelOverlay(botId, true) : setBotPanelOpen(botId, true)
            }
          />
        }
      >
        <PaneIcon icon={SidebarRightIcon} size={16} />
      </TooltipTrigger>
      <TooltipContent>{t('panel.open')}</TooltipContent>
    </Tooltip>
  )
}

function chatName(chat: Pick<BotChat, 'kind' | 'title'>, t: T): string {
  if (chat.kind === 'main') return t('chats.main')
  return chat.title || t('chats.untitled')
}

function ChatFilter({
  chats,
  value,
  onChange,
}: {
  chats: readonly BotChat[]
  value: string | null
  onChange: (sessionId: string | null) => void
}) {
  const { t } = useTranslation('bots')
  // A chat with no session yet, such as an unused main chat, must not match All chats' null.
  const shown = value === null ? undefined : chats.find((chat) => chat.sessionId === value)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<button type="button" className="kbp-filt" data-on={shown ? '' : undefined} />}
      >
        {shown && <Glyph icon={BubbleChatIcon} size={12} />}
        <span>{shown ? chatName(shown, t) : t('tasks.allChats')}</span>
        <Glyph icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={4} className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={() => onChange(null)}>{t('tasks.allChats')}</DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('tasks.onlyChat')}</DropdownMenuLabel>
          {chats
            .filter((chat) => chat.sessionId)
            .map((chat) => (
              <DropdownMenuItem key={chat.id} onClick={() => onChange(chat.sessionId)}>
                <Glyph icon={BubbleChatIcon} size={14} />
                <span className="truncate">{chatName(chat, t)}</span>
              </DropdownMenuItem>
            ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface DismissUndoState {
  ids: string[]
  count: number
  kind: 'notDone' | 'single'
}

const DISMISS_UNDO_MS = 5_000

function TasksView({
  bot,
  requests,
  lists,
  extras,
  now,
  page,
  setPage,
  chatFilter,
  offline,
}: {
  bot: BotView
  requests: BotRequest[]
  lists: ReturnType<typeof botTaskLists>
  extras: BotTaskExtra[]
  now: number
  page: TasksPage
  setPage: (page: TasksPage) => void
  chatFilter: string | null
  offline: string | null
}) {
  const { t } = useTranslation('bots')
  const [copy, setCopy] = useState<BotRequest | null>(null)
  const dockScope = `${chatFilter ?? ''}:${page.kind}`
  const [dockState, setDockState] = useState<{ open: boolean; scope: string }>({
    open: false,
    scope: dockScope,
  })
  const dockOpen = dockState.open && dockState.scope === dockScope
  const setDockOpen = useCallback(
    (open: boolean) => setDockState({ open, scope: dockScope }),
    [dockScope],
  )
  const [undo, setUndo] = useState<DismissUndoState | null>(null)
  const [undoHover, setUndoHover] = useState(false)
  const ofChat = useCallback(
    (request: BotRequest) =>
      chatFilter === null || botRequestChatSession(bot, request) === chatFilter,
    [bot, chatFilter],
  )
  const visibleNotDone = useMemo(() => lists.notDone.filter(ofChat), [lists.notDone, ofChat])
  const sheetOpen = page.kind === 'list' && dockOpen && visibleNotDone.length >= 2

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
  }, [sheetOpen, setDockOpen])

  useEffect(() => {
    if (!undo || undoHover) return
    const timer = setTimeout(() => setUndo(null), DISMISS_UNDO_MS)
    return () => clearTimeout(timer)
  }, [undo, undoHover])

  const actions = useTaskActions(bot, setCopy, (archived) => {
    setUndo(archived)
    setUndoHover(false)
  })
  const handleUndo = () => {
    if (!undo) return
    const ids = undo.ids
    actions.restore(ids, () => setUndo(null))
  }

  const working = requests.filter(holdsBotSlot).length
  const maxDaily = bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily
  const maxConcurrent = bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent
  const foot = offline ? null : (
    <div className="kbp-foot">
      <span>
        {maxDaily !== null
          ? t('tasks.today', { count: bot.todayCount, max: maxDaily })
          : t('tasks.todayUnlimited', { count: bot.todayCount })}
      </span>
      <span className="kbp-dotsep">·</span>
      <span>
        {maxConcurrent !== null
          ? t('tasks.concurrent', { count: working, max: maxConcurrent })
          : t('tasks.concurrentUnlimited', { count: working })}
      </span>
      <button type="button" className="kbp-foot__end" onClick={() => setBotRecord(bot.id, true)}>
        {t('tasks.record')}
        <Glyph icon={ArrowRight01Icon} size={12} />
      </button>
    </div>
  )

  if (page.kind === 'done') {
    return (
      <div className="kbp-body">
        <DoneList
          bot={bot}
          requests={requests.filter(ofChat)}
          extras={extras.filter(
            (row) =>
              row.group === 'done' && (chatFilter === null || row.chatSessionId === chatFilter),
          )}
          now={now}
          offline={offline}
          onBack={() => setPage({ kind: 'list' })}
          onOpen={(id) => setPage({ kind: 'task', id })}
          actions={actions}
        />
        {foot}
        <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
      </div>
    )
  }

  if (page.kind === 'workflow' || page.kind === 'task') {
    const request = page.kind === 'task' ? requests.find((item) => item.id === page.id) : undefined
    if (page.kind === 'task' && request) {
      return (
        <div className="kbp-body">
          <TaskDetail
            bot={bot}
            request={request}
            requests={requests}
            now={now}
            offline={offline}
            onBack={() => setPage({ kind: 'list' })}
            actions={actions}
          />
          <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
        </div>
      )
    }
    const body =
      page.kind === 'workflow' ? (
        <WorkflowDetail bot={bot} taskId={page.id} onBack={() => setPage({ kind: 'list' })} />
      ) : (
        <div className="kbp-none">{t('tasks.gone')}</div>
      )
    return (
      <div className="kbp-body">
        <div className="kbp-scroll">{body}</div>
        <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
      </div>
    )
  }

  return (
    <div className="kbp-body" data-sheet={sheetOpen ? 'open' : 'closed'}>
      <div className="kbp-main-area">
        <div className="kbp-scroll">
          <TaskGroups
            bot={bot}
            lists={lists}
            notDoneCount={visibleNotDone.length}
            extras={extras.filter((row) => chatFilter === null || row.chatSessionId === chatFilter)}
            ofChat={ofChat}
            filtered={chatFilter !== null}
            now={now}
            offline={offline}
            onOpen={(id) => setPage({ kind: 'task', id })}
            onAll={() => setPage({ kind: 'done' })}
            actions={actions}
          />
        </div>
        {visibleNotDone.length >= 2 && (
          <div className="kbp-scrim" aria-hidden="true" onClick={() => setDockOpen(false)} />
        )}
      </div>
      {visibleNotDone.length > 0 && (
        <NotDoneDock
          requests={visibleNotDone}
          open={sheetOpen}
          onOpenChange={setDockOpen}
          now={now}
          offline={offline}
          onSelect={(id) => {
            setDockOpen(false)
            setPage({ kind: 'task', id })
          }}
          actions={actions}
        />
      )}
      {!offline && undo && (
        <DismissUndoBar
          undo={undo}
          busy={actions.busy === 'undo'}
          onUndo={handleUndo}
          onHoverChange={setUndoHover}
        />
      )}
      {foot}
      <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
    </div>
  )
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
  archive(requests: readonly BotRequest[], kind?: 'notDone' | 'single'): void
  restore(requestIds: readonly string[], onRestored?: () => void): void
  open(request: BotRequest): void
  openChat(request: BotRequest): void
  copy(request: BotRequest): void
}

function useTaskActions(
  bot: BotView,
  setCopy: (request: BotRequest) => void,
  onArchived: (state: DismissUndoState) => void,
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
  const targets = useBotsStore((s) => s.targets)
  const [busy, setBusy] = useState<string | null>(null)
  const act = (id: string, run: () => Promise<unknown>) => {
    setBusy(id)
    run()
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(null))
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
      targets.filter((target) => target.online && target.hostId !== request.targetHostId),
    archive: (items, kind) => {
      const ids = items.filter(canArchiveBotRequest).map((item) => item.id)
      if (ids.length === 0) return
      const key = ids.length === 1 ? ids[0]! : 'archive-all'
      act(key, async () => {
        const archived = await archiveRequests(bot.id, ids)
        if (archived.length > 0) {
          onArchived({
            ids: archived.map((item) => item.id),
            count: archived.length,
            kind: kind ?? (archived.length > 1 ? 'notDone' : 'single'),
          })
        }
      })
    },
    restore: (requestIds, onRestored) => {
      if (requestIds.length === 0) return
      act('undo', async () => {
        await unarchiveRequests(bot.id, requestIds)
        onRestored?.()
      })
    },
    open: (request) => {
      if (request.sessionId) {
        openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
      }
    },
    openChat: (request) => {
      const sessionId = request.escalatedSessionId ?? botRequestChatSession(bot, request)
      const chat = botChats(bot).find((item) => item.sessionId === sessionId)
      if (!chat || !sessionId) return
      void revealBotRequest(sessionId, request)
      showChat(bot.id, chat.id)
    },
    copy: setCopy,
  }
}

function TaskGroups({
  bot,
  lists,
  notDoneCount,
  extras,
  ofChat,
  filtered,
  now,
  offline,
  onOpen,
  onAll,
  actions,
}: {
  bot: BotView
  lists: ReturnType<typeof botTaskLists>
  notDoneCount: number
  extras: BotTaskExtra[]
  ofChat: (request: BotRequest) => boolean
  filtered: boolean
  now: number
  offline: string | null
  onOpen: (id: string) => void
  onAll: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const rows = (requests: BotRequest[], group: BotTaskExtra['group'] | null) => {
    const mine = requests.filter(ofChat).map((request) => ({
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
  const groups: { key: string; title: string; items: { key: string; node: ReactNode }[] }[] = [
    { key: 'you', title: t('tasks.groups.you'), items: rows(lists.you, 'you') },
    { key: 'running', title: t('tasks.groups.running'), items: rows(lists.running, 'running') },
    { key: 'queued', title: t('tasks.groups.queued'), items: rows(lists.queued, 'queued') },
    { key: 'host', title: t('tasks.groups.host'), items: rows(lists.host, 'host') },
    { key: 'paused', title: t('tasks.groups.paused'), items: rows([], 'paused') },
  ]
  const dayStart = startOfDay(now)
  const doneExtras = extras.filter((row) => row.group === 'done')
  const weekCount =
    lists.weekCount + doneExtras.filter((row) => row.at >= botDoneWeekStart(now)).length
  // Finished jobs and hand-offs that ended today, the newest first.
  const today = [
    ...lists.today.filter(ofChat).map((request) => ({
      key: request.id,
      at: request.endedAt ?? request.updatedAt,
      node: (
        <TaskRow
          key={request.id}
          bot={bot}
          request={request}
          now={now}
          offline={offline}
          dismissible={!offline && canArchiveBotRequest(request)}
          onOpen={() => onOpen(request.id)}
          actions={actions}
        />
      ),
    })),
    ...doneExtras.filter((row) => row.at >= dayStart),
  ].sort((a, b) => b.at - a.at)
  const shown = groups.filter((group) => group.items.length > 0)
  if (shown.length === 0 && today.length === 0 && weekCount === 0) {
    if (notDoneCount > 0) {
      return <div className="kbp-none">{t('tasks.onlyNotDone', { count: notDoneCount })}</div>
    }
    if (!filtered && bot.status === 'running') {
      return (
        <div className="kbp-none kbp-none--working">
          <span className="kbp-none__title">
            <PaneSpinner />
            {t('work.mainWorkingTitle')}
          </span>
          {t('work.mainWorkingBody', { name: bot.name })}
        </div>
      )
    }
    return (
      <div className="kbp-none">
        {filtered ? t('tasks.filteredNone') : t('tasks.empty', { name: bot.name })}
      </div>
    )
  }
  return (
    <>
      {shown.map((group) => (
        <div key={group.key} className="kbp-grp">
          <div className="kbp-grp__h">
            {group.title}
            <em>{group.items.length}</em>
          </div>
          {group.items.map((item) => (
            <div key={item.key}>{item.node}</div>
          ))}
        </div>
      ))}
      {today.length > 0 || weekCount > 0 ? (
        <div className="kbp-grp">
          <div className="kbp-grp__h">
            {t('tasks.groups.today')}
            <em>{today.length}</em>
            {weekCount > 0 && (
              <button type="button" className="kbp-grp__end" onClick={onAll}>
                {t('tasks.all', { count: weekCount })}
                <Glyph icon={ArrowRight01Icon} size={12} />
              </button>
            )}
          </div>
          {today.map((item) => (
            <div key={item.key}>{item.node}</div>
          ))}
          {today.length === 0 && filtered && (
            <div className="kbp-none">{t('tasks.filteredNone')}</div>
          )}
        </div>
      ) : null}
    </>
  )
}

/** The chat or entry a finished job came from, as the done list groups it by chat. */
function doneSource(bot: BotView, request: BotRequest, t: T): { key: string; title: string } {
  const source = request.source
  if (source.kind === 'channel') {
    const chat = botChats(bot).find(
      (item) =>
        !!item.channel &&
        item.channel.channelKey === source.channelKey &&
        item.channel.chatId === source.chatId,
    )
    if (chat) return { key: chat.id, title: chatName(chat, t) }
    return {
      key: `channel:${source.channelKey ?? ''}`,
      title: source.channelTitle || t('sourceShort.channel'),
    }
  }
  if (source.kind === 'routine') return { key: 'routine', title: t('record.sources.routine') }
  if (source.kind === 'webhook') return { key: 'webhook', title: t('record.sources.webhook') }
  if (source.kind === 'handoff') return { key: 'handoff', title: t('record.sources.handoff') }
  if (source.kind === 'mention') return { key: 'mention', title: t('tasks.from.mention') }
  const sessionId = botRequestChatSession(bot, request)
  const chat = botChats(bot).find((item) => item.sessionId === sessionId)
  return chat ? { key: chat.id, title: chatName(chat, t) } : { key: 'main', title: t('chats.main') }
}

function DoneList({
  bot,
  requests,
  extras,
  now,
  offline,
  onBack,
  onOpen,
  actions,
}: {
  bot: BotView
  requests: BotRequest[]
  /** Other finished rows, such as hand-offs, by when they ended. */
  extras: BotTaskExtra[]
  now: number
  offline: string | null
  onBack: () => void
  onOpen: (id: string) => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const week = useMemo(() => botDoneWeek(requests, now), [requests, now])
  const [byChat, setByChat] = useState(false)
  const groups = useMemo(() => {
    type Item = { key: string; at: number; node: ReactNode }
    const row = (request: BotRequest): Item => ({
      key: request.id,
      at: request.endedAt ?? request.updatedAt,
      node: (
        <TaskRow
          key={request.id}
          bot={bot}
          request={request}
          now={now}
          offline={offline}
          onOpen={() => onOpen(request.id)}
          actions={actions}
        />
      ),
    })
    const added = extras.filter((item) => item.at >= botDoneWeekStart(now))
    const byKey = new Map<string, { key: string; title: string; items: Item[] }>()
    const put = (key: string, title: string, item: Item) => {
      const group = byKey.get(key)
      if (group) group.items.push(item)
      else byKey.set(key, { key, title, items: [item] })
    }
    for (const request of week.days.flatMap((day) => day.requests)) {
      if (byChat) {
        const source = doneSource(bot, request, t)
        put(source.key, source.title, row(request))
      } else {
        const day = startOfDay(request.endedAt ?? request.updatedAt)
        put(String(day), dayTitle(day, now, t), row(request))
      }
    }
    for (const item of added) {
      if (byChat) {
        const chat = botChats(bot).find((c) => c.sessionId === item.chatSessionId)
        if (chat) put(chat.id, chatName(chat, t), item)
        else put('main', t('chats.main'), item)
      } else {
        const day = startOfDay(item.at)
        put(String(day), dayTitle(day, now, t), item)
      }
    }
    const list = [...byKey.values()]
    for (const group of list) group.items.sort((a, b) => b.at - a.at)
    return byChat ? list : list.sort((a, b) => Number(b.key) - Number(a.key))
  }, [actions, bot, byChat, extras, now, offline, onOpen, t, week.days])
  const total = week.total + extras.filter((item) => item.at >= botDoneWeekStart(now)).length
  const row = (request: BotRequest) => (
    <TaskRow
      key={request.id}
      bot={bot}
      request={request}
      now={now}
      offline={offline}
      onOpen={() => onOpen(request.id)}
      actions={actions}
    />
  )
  return (
    <>
      <div className="kbp-back">
        <PanelButton size="icon-xs" label={t('tasks.backToTasks')} onClick={onBack}>
          <PaneIcon icon={ArrowLeft01Icon} size={14} />
        </PanelButton>
        <b>{t('tasks.doneTitle')}</b>
        <span>{t('tasks.doneSub', { count: total })}</span>
      </div>
      <div className="kbp-scroll">
        {total === 0 && <div className="kbp-none">{t('tasks.doneEmpty')}</div>}
        {week.notDone.length > 0 && (
          <div className="kbp-grp">
            <div className="kbp-grp__h">
              {t('tasks.groups.notDone')}
              <em>{week.notDone.length}</em>
            </div>
            {week.notDone.map(row)}
          </div>
        )}
        {groups.map((group, index) => (
          <div key={group.key} className="kbp-grp">
            <div className="kbp-grp__h">
              <span className="min-w-0 truncate">{group.title}</span>
              <em>{group.items.length}</em>
              {index === 0 && (
                <button
                  type="button"
                  className="kbp-grp__end"
                  aria-pressed={byChat}
                  onClick={() => setByChat(!byChat)}
                >
                  {byChat ? t('tasks.byDay') : t('tasks.byChat')}
                </button>
              )}
            </div>
            {group.items.map((item) => (
              <div key={item.key}>{item.node}</div>
            ))}
          </div>
        ))}
      </div>
    </>
  )
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function dayTitle(day: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (day === today) return t('tasks.groups.today')
  if (day === startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return t('tasks.groups.day', { date: monthDay(day) })
}

/** A time at a row's end: the clock today, yesterday, or the date. */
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
  return request.level ? t(`grants.levels.${request.level}`) : null
}

/** How much faster or slower a done job was than the last done run of its kind, by the minute. */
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

/** A queued job's place in line for a slot; work waiting for other work takes no place. */
function slotPlace(queued: readonly BotRequest[], request: BotRequest): number {
  return queued.filter((item) => !item.waitsFor).indexOf(request) + 1
}

/** Who handed a job over through the tools: the sending Bot, else the sending session's title. */
function useHandoffSender(request: BotRequest): string | null {
  const source = request.source
  const fromBot = useSessionsStore((s) =>
    source.kind === 'handoff' && source.sessionId ? s.byId[source.sessionId]?.bot?.botId : null,
  )
  const botName = useBotsStore((s) => (fromBot ? s.byId[fromBot]?.name : undefined))
  if (source.kind !== 'handoff') return null
  return botName ?? source.senderLabel ?? null
}

/** Where a task came from: a chat, a channel, another Bot, a Routine or a webhook. */
function TaskOrigin({ bot, request }: { bot: BotView; request: BotRequest }) {
  const { t } = useTranslation('bots')
  const source = request.source
  const channelIcon = useBotsStore((s) => {
    if (source.kind !== 'channel' || !source.channelKey) return null
    const home = s.homes[bot.id] ?? null
    const list = home === null ? s.channels : (s.remoteChannels[home] ?? [])
    return list.find((channel) => channel.channelKey === source.channelKey)?.pluginIcon ?? null
  })
  const fromBot = useSessionsStore((s) =>
    source.kind === 'handoff' && source.sessionId ? s.byId[source.sessionId]?.bot?.botId : null,
  )
  const otherBot = useBotsStore((s) => (fromBot ? s.byId[fromBot] : undefined))
  const routineName = useRoutinesStore((s) =>
    source.kind === 'routine' && source.routineId ? s.byId[source.routineId]?.name : undefined,
  )
  if (source.kind === 'channel') {
    const name = [source.channelTitle, source.senderLabel].filter(Boolean).join(' · ')
    return (
      <span className="kbp-from kbp-shrink">
        {channelIcon ? (
          <img src={channelIcon} alt="" width={12} height={12} />
        ) : (
          <Glyph icon={BubbleChatIcon} size={12} />
        )}
        <span className="truncate">{name || t('sourceShort.channel')}</span>
      </span>
    )
  }
  if (source.kind === 'handoff') {
    return (
      <span className="kbp-from kbp-shrink">
        {otherBot && (
          <BotAvatar avatar={otherBot.avatar} name={otherBot.name} botId={otherBot.id} size={14} />
        )}
        <span className="truncate">
          {otherBot
            ? t('tasks.from.handoff', { name: otherBot.name })
            : source.senderLabel
              ? t('tasks.from.handoffSession', { title: source.senderLabel })
              : t('tasks.from.handoffAny')}
        </span>
      </span>
    )
  }
  if (source.kind === 'routine') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={Clock01Icon} size={12} />
        <span className="truncate">
          {(routineName ?? source.senderLabel)
            ? t('tasks.from.routineNamed', { name: routineName ?? source.senderLabel })
            : t('tasks.from.routine')}
        </span>
      </span>
    )
  }
  if (source.kind === 'webhook') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={WebhookIcon} size={12} />
        <span className="truncate">{t('sourceShort.webhook')}</span>
      </span>
    )
  }
  if (source.kind === 'mention') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={BubbleChatIcon} size={12} />
        <span className="truncate">{t('tasks.from.mention')}</span>
      </span>
    )
  }
  const sessionId = botRequestChatSession(bot, request)
  const chat = botChats(bot).find((item) => item.sessionId === sessionId)
  return (
    <span className="kbp-from kbp-shrink">
      <Glyph icon={BubbleChatIcon} size={12} />
      <span className="truncate">{chat ? chatName(chat, t) : t('chats.main')}</span>
    </span>
  )
}

function Pill({
  tone,
  icon,
  children,
}: {
  tone?: string
  icon?: typeof Tick02Icon
  children: ReactNode
}) {
  return (
    <span className="kbp-pill" data-tone={tone}>
      {icon && <Glyph icon={icon} size={12} />}
      {children}
    </span>
  )
}

function Sep() {
  return <span className="kbp-dotsep">·</span>
}

function Place({ bot, request }: { bot: BotView; request: BotRequest }) {
  const { t } = useTranslation('bots')
  return (
    <span className="kbp-shrink">
      {request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName}
    </span>
  )
}

/** Status dot for not-done tasks: danger for failed, warning for timeout, muted for expired. */
function NotDoneDot({ status }: { status: BotRequest['status'] }) {
  const tone = status === 'failed' ? 'bad' : status === 'approval_timeout' ? 'warn' : 'muted'
  return <span className={`kbp-sdot kbp-sdot--${tone}`} aria-hidden="true" />
}

/** Lead status dot for the collapsed dock summary bar: failed takes priority over timeout. */
function dockLeadStatus(requests: readonly BotRequest[]): BotRequest['status'] {
  if (requests.some((item) => item.status === 'failed')) return 'failed'
  if (requests.some((item) => item.status === 'approval_timeout')) return 'approval_timeout'
  return requests[0]?.status ?? 'expired'
}

/** Concise one-line reason string for a not-done row or single-item dock bar. */
function notDoneMetaLine(request: BotRequest, t: T): string {
  if (request.status === 'approval_timeout') {
    return `${t('tasks.timeout')} · ${t('tasks.timeoutNote')}`
  }
  const err = botErrorOneLine(request.error)
  if (request.status === 'expired') {
    return [t('tasks.expired'), err].filter(Boolean).join(' · ')
  }
  if (request.status === 'cancelled') {
    return [t('tasks.cancelled'), err].filter(Boolean).join(' · ')
  }
  return [
    err ?? t('tasks.failed'),
    request.attempt && request.attempt > 1
      ? t('tasks.retried', { count: request.attempt - 1 })
      : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Compact summary string shown on the collapsed 38px not-done dock bar. */
function formatNotDoneSummary(requests: readonly BotRequest[], t: T): string | null {
  const buckets = botNotDoneBuckets(requests, 3)
  if (buckets.length === 0) return null
  if (buckets.length === 1 && buckets[0]!.category === 'failed') {
    const sample = requests.map((item) => botErrorOneLine(item.error)).find(Boolean)
    return sample ?? null
  }
  return buckets
    .map((bucket) =>
      t('tasks.reasonBucket', {
        label: t(`tasks.reasons.${bucket.category}`),
        count: bucket.count,
      }),
    )
    .join(' · ')
}

/** Single row inside the F2 upward not-done sheet: 6px dot, two clean lines, hover micro-actions. */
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
  const hasHoverAct = canRetry || canDismiss
  const timeText = endTime(request.releasedAt ?? request.endedAt ?? request.updatedAt, now, t)

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      data-has-hover-act={hasHoverAct ? '' : undefined}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        onOpen()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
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
      {hasHoverAct && (
        <span className="kbp-hover-pill" aria-label={t('tasks.quickActions')}>
          {canRetry && (
            <button
              type="button"
              className="kbp-mini-btn"
              disabled={busy}
              onClick={() => actions.restart(request)}
            >
              {request.status === 'approval_timeout' ? t('tasks.restart') : t('tasks.retryShort')}
            </button>
          )}
          {canDismiss && (
            <button
              type="button"
              className="kbp-mini-x"
              disabled={busy}
              aria-label={t('tasks.dismiss')}
              title={t('tasks.dismiss')}
              onClick={() => actions.archive([request], 'notDone')}
            >
              <Glyph icon={Cancel01Icon} size={13} />
            </button>
          )}
        </span>
      )}
    </div>
  )
}

/**
 * F2 bottom-docked not-done strip:
 * - When 1 item is not done, renders directly in the bottom bar with one-click retry & dismiss.
 * - When 2+ items are not done, collapses into a 38px summary bar that opens an upward sheet
 *   over the main list without reflowing active work above it.
 */
function NotDoneDock({
  requests,
  open,
  onOpenChange,
  now,
  offline,
  onSelect,
  actions,
}: {
  requests: readonly BotRequest[]
  open: boolean
  onOpenChange: (open: boolean) => void
  now: number
  offline: string | null
  onSelect: (id: string) => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  if (requests.length === 0) return null

  if (requests.length === 1) {
    const request = requests[0]!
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
            if ((event.target as HTMLElement).closest('button')) return
            onSelect(request.id)
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onSelect(request.id)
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
          {(canRetry || canDismiss) && (
            <span className="kbp-dock__single-acts">
              {canRetry && (
                <button
                  type="button"
                  className="kbp-mini-btn"
                  disabled={busy}
                  onClick={() => actions.restart(request)}
                >
                  {request.status === 'approval_timeout'
                    ? t('tasks.restart')
                    : t('tasks.retryShort')}
                </button>
              )}
              {canDismiss && (
                <button
                  type="button"
                  className="kbp-mini-x"
                  disabled={busy}
                  aria-label={t('tasks.dismiss')}
                  title={t('tasks.dismiss')}
                  onClick={() => actions.archive([request], 'notDone')}
                >
                  <Glyph icon={Cancel01Icon} size={13} />
                </button>
              )}
            </span>
          )}
        </div>
      </div>
    )
  }

  const archivable = requests.filter(canArchiveBotRequest)
  const busyAll = actions.busy === 'archive-all'
  const lead = dockLeadStatus(requests)
  const summary = formatNotDoneSummary(requests, t)

  return (
    <div className="kbp-dock">
      <div className="kbp-dock__sheet" aria-hidden={!open} inert={!open || undefined}>
        <div className="kbp-dock__sheet-head">
          <span className="kbp-dock__sheet-title">
            <NotDoneDot status={lead} />
            <strong>{t('tasks.groups.notDone')}</strong>
            <em>{requests.length}</em>
          </span>
          <span className="kbp-dock__sheet-tools">
            {!offline && archivable.length > 0 && (
              <>
                <button
                  type="button"
                  className="kbp-link-act"
                  disabled={busyAll}
                  onClick={() => actions.archive(archivable, 'notDone')}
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
        <div className="kbp-dock__sheet-list">
          {requests.map((request) => (
            <NotDoneRow
              key={request.id}
              request={request}
              now={now}
              offline={offline}
              onOpen={() => onSelect(request.id)}
              actions={actions}
            />
          ))}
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
          <strong>{t('tasks.notDoneCount', { count: requests.length })}</strong>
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
        {!offline && archivable.length > 0 && (
          <>
            <span className="kbp-vsep" aria-hidden="true" />
            <button
              type="button"
              className="kbp-dock__bar-x"
              disabled={busyAll}
              aria-label={t('tasks.dismissAll')}
              title={t('tasks.dismissAll')}
              onClick={() => actions.archive(archivable, 'notDone')}
            >
              <Glyph icon={Cancel01Icon} size={13} />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Inline 38px undo bar anchored right above the panel footer after dismissing task rows. */
function DismissUndoBar({
  undo,
  busy,
  onUndo,
  onHoverChange,
}: {
  undo: DismissUndoState
  busy: boolean
  onUndo: () => void
  onHoverChange: (hovered: boolean) => void
}) {
  const { t } = useTranslation('bots')
  const message =
    undo.kind === 'notDone' && undo.count > 1
      ? t('tasks.dismissedNotDone', { count: undo.count })
      : t('tasks.dismissedOne')
  return (
    <div
      className="kbp-toast-bar"
      role="status"
      aria-live="polite"
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
    >
      <span className="kbp-toast-bar__msg" title={message}>
        {message}
      </span>
      <button type="button" className="kbp-toast-bar__undo" disabled={busy} onClick={onUndo}>
        {t('tasks.undo')}
      </button>
    </div>
  )
}

/** A row of the Tasks view: the agent's mark, the title and where it stands, then its facts. */
function TaskRow({
  bot,
  request,
  now,
  offline,
  position,
  dismissible,
  onOpen,
  actions,
}: {
  bot: BotView
  request: BotRequest
  now: number
  offline: string | null
  position?: number
  dismissible?: boolean
  onOpen: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const syncedAt = useBotLastSync(bot.id).at
  const status = request.status
  const busy = actions.busy === request.id
  const level = levelLabel(request, t)
  const outcome = status === 'delivered' ? botDeliveryOutcome(request.delivery) : null
  const choosing = outcome?.kind === 'choose'
  const title = choosing
    ? outcome.stuck
      ? t('delivery.stuckTitle', { project: request.projectName })
      : t('delivery.waitsTitle', { project: request.projectName })
    : request.title

  let mark: ReactNode = (
    <AgentMark
      agent={request.agentId}
      size={15}
      hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
    />
  )
  const interruptedWaiting = isInterruptedWaitingRequest(request)
  if (status === 'delivered' && !choosing)
    mark = <Glyph icon={Tick02Icon} size={15} className="text-(--success)" />
  else if (status === 'approval_timeout' || interruptedWaiting)
    mark = <Glyph icon={Clock01Icon} size={15} className="text-(--warning)" />
  else if (status === 'failed')
    mark = <Glyph icon={Cancel01Icon} size={15} className="text-danger" />
  else if (status === 'expired' || status === 'cancelled')
    mark = (
      <Glyph
        icon={status === 'expired' ? LaptopIcon : StopIcon}
        size={15}
        className="text-tertiary"
      />
    )
  else if (status === 'waiting_host')
    mark = <Glyph icon={LaptopIcon} size={15} className="text-(--warning)" />

  let end: ReactNode = null
  const live = status === 'running' || status === 'received'
  if (interruptedWaiting) end = <span className="kbp-interrupted">{t('tasks.interrupted')}</span>
  else if (status === 'waiting_user' || choosing)
    end = <span className="kbp-needs">{t('tasks.needsYou')}</span>
  else if (live && offline && syncedAt)
    end = <span>{t('tasks.syncedAt', { time: clockTime(syncedAt) })}</span>
  else if (live) {
    end = (
      <>
        <TurnDots phase="working" className="text-(--thread-fox)" />
        <span>{minutesSince(request.startedAt ?? request.createdAt, now, t)}</span>
      </>
    )
  } else if (status === 'queued') {
    end = request.waitsFor ? (
      <span>{t('tasks.afterPrevious')}</span>
    ) : (
      <span>{t('tasks.queuedAt', { position: position ?? 1 })}</span>
    )
  } else if (status === 'waiting_host') {
    const hours = expiryHoursLeft(request, now)
    end = hours !== null ? <span>{t('tasks.hoursLeft', { count: hours })}</span> : null
  } else if (status === 'approval_timeout') {
    end = <span>{endTime(request.releasedAt ?? request.updatedAt, now, t)}</span>
  } else if (status === 'failed' && request.attempt) {
    end = <span>{t('work.attempt', { count: request.attempt })}</span>
  } else if (BOT_TERMINAL_STATUSES.has(status)) {
    end = <span>{endTime(request.endedAt ?? request.updatedAt, now, t)}</span>
  }

  let meta: ReactNode
  let acts: ReactNode = null
  let hoverActs: ReactNode = null
  if (interruptedWaiting) {
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <span className="kbp-shrink">{t('tasks.interruptedMeta')}</span>
      </>
    )
    if (!offline) {
      hoverActs = (
        <>
          <button
            type="button"
            className="kbp-mini-btn"
            disabled={busy}
            onClick={() => actions.restart(request)}
          >
            {t('tasks.resumeShort')}
          </button>
          <button
            type="button"
            className="kbp-mini-x"
            disabled={busy}
            aria-label={t('tasks.stopAndCleanup')}
            title={t('tasks.stopAndCleanup')}
            onClick={() => {
              if (needsCleanupConfirm(request)) onOpen()
              else actions.cleanup([request])
            }}
          >
            <Glyph icon={Delete02Icon} size={13} />
          </button>
        </>
      )
    }
  } else if (status === 'waiting_user') {
    const minutes = approvalMinutesLeft(request, now)
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        {level && (
          <>
            <Sep />
            <span>{level}</span>
          </>
        )}
        {minutes !== null && (
          <>
            <Sep />
            <span>{t('tasks.expiresIn', { count: minutes })}</span>
          </>
        )}
      </>
    )
  } else if (status === 'approval_timeout') {
    const line = notDoneMetaLine(request, t)
    meta = (
      <span className="kbp-shrink" title={line}>
        {line}
      </span>
    )
    if (!offline) {
      hoverActs = (
        <button
          type="button"
          className="kbp-mini-btn"
          disabled={busy}
          onClick={() => actions.restart(request)}
        >
          {t('tasks.restart')}
        </button>
      )
    }
  } else if (status === 'failed') {
    const line = notDoneMetaLine(request, t)
    meta = (
      <span className="kbp-shrink" title={line}>
        {line}
      </span>
    )
    if (!offline) {
      hoverActs = (
        <button
          type="button"
          className="kbp-mini-btn"
          disabled={busy}
          onClick={() => actions.restart(request)}
        >
          {t('tasks.retryShort')}
        </button>
      )
    }
  } else if (status === 'expired' || status === 'cancelled') {
    const line = notDoneMetaLine(request, t)
    meta = (
      <span className="kbp-shrink" title={line}>
        {line}
      </span>
    )
    if (!offline) {
      hoverActs = (
        <button
          type="button"
          className="kbp-mini-btn"
          disabled={busy}
          onClick={() => actions.restart(request)}
        >
          {t('tasks.retryShort')}
        </button>
      )
    }
  } else if (choosing) {
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <Place bot={bot} request={request} />
        {request.branch && (
          <>
            <Sep />
            <BranchChip branch={request.branch} />
          </>
        )}
      </>
    )
  } else if (status === 'delivered') {
    const replied = request.source.repliedAt ? request.source.channelTitle : null
    meta = (
      <>
        <Place bot={bot} request={request} />
        {outcome ? (
          <>
            <Sep />
            <DeliveryPill outcome={outcome} />
          </>
        ) : replied ? (
          <>
            <Sep />
            <span className="kbp-shrink">{t('tasks.repliedTo', { name: replied })}</span>
          </>
        ) : request.branch ? (
          <>
            <Sep />
            <BranchChip branch={request.branch} />
          </>
        ) : null}
      </>
    )
  } else if (status === 'queued') {
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <Place bot={bot} request={request} />
        {level && (
          <>
            <Sep />
            <span>{level}</span>
          </>
        )}
      </>
    )
    acts = (
      <>
        {!request.waitsFor && (position ?? 1) > 1 && (
          <TaskButton
            icon={ArrowUpDoubleIcon}
            disabled={busy}
            onClick={() => actions.moveToFront(request)}
          >
            {t('tasks.moveToFront')}
          </TaskButton>
        )}
        <TaskButton variant="ghost" disabled={busy} onClick={() => actions.cancel(request)}>
          {t('work.cancel')}
        </TaskButton>
      </>
    )
  } else if (status === 'waiting_host') {
    const targets = actions.moveTargets(request)
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <span className="kbp-shrink">
          {t('tasks.hostOffline', { host: request.targetHostName })}
        </span>
      </>
    )
    acts = (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button type="button" className="kbp-btn" disabled={busy || targets.length === 0} />
            }
          >
            <Glyph icon={ArrowDataTransferHorizontalIcon} size={14} />
            {t('work.moveTo')}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={4} className="w-52">
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('work.moveTo')}</DropdownMenuLabel>
              {targets.map((target) => (
                <DropdownMenuItem
                  key={target.hostId ?? 'self'}
                  onClick={() => actions.move(request, target.hostId)}
                >
                  <span className="truncate">{target.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <TaskButton variant="ghost" disabled={busy} onClick={() => actions.cancel(request)}>
          {t('work.cancel')}
        </TaskButton>
      </>
    )
  } else if (live && offline) {
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <span className="kbp-shrink">{t('tasks.offlineProgress', { host: offline })}</span>
      </>
    )
  } else {
    meta = (
      <>
        <TaskOrigin bot={bot} request={request} />
        <Sep />
        <Place bot={bot} request={request} />
        {request.branch && (
          <>
            <Sep />
            <BranchChip branch={request.branch} />
          </>
        )}
        {level && !request.branch && (
          <>
            <Sep />
            <span>{level}</span>
          </>
        )}
      </>
    )
  }

  if (dismissible && !offline) {
    hoverActs = (
      <>
        {hoverActs}
        <button
          type="button"
          className="kbp-mini-x"
          disabled={busy}
          aria-label={t('tasks.dismiss')}
          title={t('tasks.dismiss')}
          onClick={() => actions.archive([request], 'single')}
        >
          <Glyph icon={Cancel01Icon} size={13} />
        </button>
      </>
    )
  }

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      data-attn={status === 'waiting_user' || choosing ? '' : undefined}
      data-has-hover-act={hoverActs ? '' : undefined}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return
        onOpen()
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
    >
      <span className="kbp-row__mk">{mark}</span>
      <span className="kbp-row__main">
        <span className="kbp-row__top">
          <span className="kbp-row__title" title={title}>
            {title}
          </span>
          {end && <span className="kbp-row__end">{end}</span>}
        </span>
        <span className="kbp-row__meta">{meta}</span>
        {acts && <span className="kbp-row__acts">{acts}</span>}
      </span>
      {hoverActs && (
        <span className="kbp-hover-pill" aria-label={t('tasks.quickActions')}>
          {hoverActs}
        </span>
      )}
    </div>
  )
}

/** How a delivered code change ended up: merged, waiting for the user, discarded or on its way. */
function DeliveryPill({ outcome }: { outcome: BotDeliveryOutcome }) {
  const { t } = useTranslation('bots')
  switch (outcome.kind) {
    case 'merged':
      return (
        <Pill tone="merged" icon={GitMergeIcon}>
          {outcome.pr
            ? t('delivery.outcome.prMerged', { number: outcome.pr })
            : t('delivery.outcome.merged')}
        </Pill>
      )
    case 'waitsMerge':
      return (
        <Pill tone="attn">
          {outcome.pr
            ? t('delivery.outcome.prOpen', { number: outcome.pr })
            : t('delivery.outcome.waitsMerge')}
        </Pill>
      )
    case 'choose':
      return (
        <Pill tone="attn">
          {outcome.stuck ? t('delivery.outcome.stuck') : t('delivery.outcome.choose')}
        </Pill>
      )
    case 'discarded':
      return <Pill tone="line">{t('delivery.outcome.discarded')}</Pill>
    case 'delivering':
      return (
        <Pill>
          {outcome.pr
            ? t('delivery.outcome.prOpen', { number: outcome.pr })
            : t('delivery.outcome.delivering')}
        </Pill>
      )
  }
}

function BranchChip({ branch }: { branch: string }) {
  return (
    <span className="kbp-chip" title={branch}>
      <Glyph icon={GitBranchIcon} size={11} />
      {branch}
    </span>
  )
}

function TaskButton({
  icon,
  variant,
  size,
  disabled,
  onClick,
  children,
}: {
  icon?: typeof Tick02Icon
  variant?: 'primary' | 'ghost' | 'danger'
  size?: 'md'
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className="kbp-btn"
      data-variant={variant}
      data-size={size}
      disabled={disabled}
      onClick={onClick}
    >
      {icon && <Glyph icon={icon} size={14} />}
      {children}
    </button>
  )
}

type TimelineStep = { state: 'done' | 'run' | 'todo' | 'bad'; title: string; detail: string }

/** A delivered code change in a job's timeline: its self-check, its delivery and the cleanup. */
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
  out.push({
    state: discarded
      ? 'bad'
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
      : delivery.rule !== null
        ? delivery.rule
        : delivery.choice === 'merge'
          ? t('delivery.merge', { base: delivery.base ?? '' })
          : delivery.choice === 'push_pr'
            ? t('delivery.pushPr')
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

/** 任务详情页一体化状态/异常说明卡：覆盖报错复制、会话失效、中断待恢复、审批等待与过期/已停止提示。 */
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
    if (!raw || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return
    void navigator.clipboard
      .writeText(raw)
      .then(() => setCopied(true))
      .catch(() => {})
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

/** 任务详情页（方案 A v2）：顶栏收纳会话查看/复制，正文展示去重后的状态卡、元信息卡与轨迹，底栏固定主次去留处置与原地清理确认。 */
function TaskDetail({
  bot,
  request,
  requests,
  now,
  offline,
  onBack,
  actions,
}: {
  bot: BotView
  request: BotRequest
  requests: readonly BotRequest[]
  now: number
  offline: string | null
  onBack: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const [confirmKey, setConfirmKey] = useState<string | null>(null)
  const currentConfirmKey = `${request.id}:${request.status}`
  const confirmCleanup = confirmKey === currentConfirmKey

  const status = request.status
  const ended = BOT_TERMINAL_STATUSES.has(status)
  const live = status === 'running' || status === 'received'
  const released = isReleasedRequest(request)
  const interruptedWaiting = isInterruptedWaitingRequest(request)
  const approvalWaiting = status === 'waiting_user' && !interruptedWaiting
  const sessionLost = isMissingSessionFailure(request)
  const sessionId = botRequestChatSession(bot, request)
  const chat = botChats(bot).find((item) => item.sessionId === sessionId)
  const level = levelLabel(request, t)
  const agent = agentName(request.agentId, request.targetHostId)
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
  const sender = useHandoffSender(request)

  // 状态行语义与文案（克制圆点 + 状态词，替代大块杂乱胶囊）
  let stateTone: DetailTone
  let stateText: string
  if (live) {
    stateTone = 'run'
    stateText = t('tasks.state.running', {
      time: minutesSince(request.startedAt ?? request.createdAt, now, t),
    })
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

  const stateTime =
    status === 'delivered' || ended
      ? clockTime(request.endedAt ?? request.updatedAt)
      : status === 'approval_timeout'
        ? clockTime(request.releasedAt ?? request.updatedAt)
        : live
          ? clockTime(request.startedAt ?? request.createdAt)
          : clockTime(request.updatedAt)

  const minutesLeft = approvalWaiting ? approvalMinutesLeft(request, now) : null

  const steps: (TimelineStep & { warn?: boolean })[] = [
    {
      state: 'done',
      title: t('tasks.steps.received'),
      detail: `${handedIn ? (sender ?? t('sourceShort.handoff')) : chat ? chatName(chat, t) : t(`sourceShort.${request.source.kind}`)} · ${clockTime(request.createdAt)}`,
    },
  ]
  const started = request.startedAt !== null
  if (request.worktree) {
    steps.push({
      state: started ? 'done' : 'todo',
      title: t('tasks.steps.worktree'),
      detail: [request.branch, request.targetHostName].filter(Boolean).join(' · '),
    })
  }
  const workingState: TimelineStep['state'] = !started
    ? 'todo'
    : live
      ? 'run'
      : status === 'delivered'
        ? 'done'
        : status === 'waiting_user' || released
          ? 'run'
          : 'bad'
  const workingWarn = status === 'waiting_user' || released
  const workingDetail = interruptedWaiting
    ? t('tasks.stepInterrupted', { time: clockTime(request.updatedAt) })
    : approvalWaiting || released
      ? (request.waitingTitle ?? t('tasks.steps.waitingAnswer'))
      : sessionLost
        ? t('tasks.stepSessionLost')
        : status === 'failed' || status === 'cancelled' || status === 'expired'
          ? t('tasks.stepStopped', { time: clockTime(request.endedAt ?? request.updatedAt) })
          : awaited
            ? t('tasks.steps.waitingFor', { title: awaited.title })
            : [agent, request.model].filter(Boolean).join(' · ')
  steps.push({
    state: workingState,
    warn: workingWarn,
    title: t('tasks.steps.working'),
    detail: workingDetail,
  })
  if (delivery) {
    steps.push(...deliverySteps(delivery, request.projectName, t))
  } else {
    // 交付步骤不再重复粘贴原始报错正文（报错已在顶部异常卡完整展示）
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
              : t('tasks.steps.deliverTo', { chat: chat ? chatName(chat, t) : t('chats.main') }),
    })
  }

  // 触发清理动作：有未交付工作树或仍在活动/挂起时先展开原地确认条，否则直接清理返回列表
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
  const hasUsableSession = Boolean(request.sessionId) && !sessionLost

  // 顶栏轻工具组：已完成态提供「移出」；其余有会话时提供「打开会话 | 复制」
  let topTools: ReactNode = null
  if (deliveredClean) {
    if (!offline && canArchiveBotRequest(request)) {
      topTools = (
        <button
          type="button"
          className="kbp-subbar__tool"
          disabled={busy}
          title={t('tasks.dismiss')}
          onClick={() => {
            actions.archive([request], 'single')
            onBack()
          }}
        >
          <Glyph icon={Cancel01Icon} size={13} />
          <span>{t('tasks.removeFromList')}</span>
        </button>
      )
    }
  } else if (hasUsableSession) {
    topTools = (
      <>
        <button
          type="button"
          className="kbp-subbar__tool"
          title={t('tasks.openSession')}
          onClick={() => actions.open(request)}
        >
          <Glyph icon={ViewIcon} size={13} />
          <span>{t('tasks.openSession')}</span>
        </button>
        <span className="kbp-subbar__sep" aria-hidden="true" />
        <button
          type="button"
          className="kbp-subbar__tool"
          title={t('tasks.copyAsMine')}
          onClick={() => actions.copy(request)}
        >
          <Glyph icon={Copy01Icon} size={13} />
          <span>{t('tasks.copyShort')}</span>
        </button>
      </>
    )
  }

  // 底栏固定处置按钮：严格一行等高，聚焦任务去留（重试/继续/去处理 vs 停止并清理/清理任务）
  const busyIcon = <TurnDots phase="working" className="size-3" />
  let bottomBar: ReactNode = null
  if (deliveredClean) {
    if (hasUsableSession) {
      bottomBar = (
        <>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--outline kbp-td-btn--grow"
            onClick={() => actions.open(request)}
          >
            <Glyph icon={ViewIcon} size={14} />
            <span>{t('tasks.openSession')}</span>
          </button>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--outline"
            onClick={() => actions.copy(request)}
          >
            <Glyph icon={Copy01Icon} size={14} />
            <span>{t('tasks.copyAsMine')}</span>
          </button>
        </>
      )
    }
  } else if (!offline) {
    if (choosing || approvalWaiting) {
      bottomBar = (
        <>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--primary kbp-td-btn--grow"
            disabled={busy}
            onClick={() => actions.openChat(request)}
          >
            {busy ? busyIcon : <Glyph icon={BubbleChatIcon} size={14} />}
            <span>{choosing ? t('tasks.seeInChat') : t('tasks.handleInChat')}</span>
          </button>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--danger"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={StopIcon} size={14} />
            <span>{t('tasks.stopAndCleanup')}</span>
          </button>
        </>
      )
    } else if (interruptedWaiting) {
      bottomBar = (
        <>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--primary kbp-td-btn--grow"
            disabled={busy}
            onClick={() => actions.restart(request)}
          >
            {busy ? busyIcon : <Glyph icon={PlayIcon} size={14} />}
            <span>{t('tasks.resume')}</span>
          </button>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--danger"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={StopIcon} size={14} />
            <span>{t('tasks.stopAndCleanup')}</span>
          </button>
        </>
      )
    } else if (status === 'failed' || status === 'expired' || status === 'cancelled' || released) {
      const retryLabel = released || sessionLost ? t('tasks.restart') : t('tasks.retry')
      bottomBar = (
        <>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--primary kbp-td-btn--grow"
            disabled={busy || status === 'queued'}
            onClick={() => actions.restart(request)}
          >
            {busy ? busyIcon : <Glyph icon={RefreshIcon} size={14} />}
            <span>{retryLabel}</span>
          </button>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--danger"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} />
            <span>{t('tasks.cleanup')}</span>
          </button>
        </>
      )
    } else {
      // 进行中 / 排队 / 等电脑上线：提供「仅停止」（保留现场复盘或重试）与「停止并清理」（一步停掉删工作树清出列表）
      bottomBar = (
        <>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--outline kbp-td-btn--grow"
            disabled={busy}
            onClick={() => actions.cancel(request)}
          >
            {busy ? busyIcon : <Glyph icon={StopIcon} size={14} />}
            <span>{t('tasks.stopOnly')}</span>
          </button>
          <button
            type="button"
            className="kbp-td-btn kbp-td-btn--danger"
            disabled={busy}
            onClick={requestCleanup}
          >
            <Glyph icon={Delete02Icon} size={14} />
            <span>{t('tasks.stopAndCleanup')}</span>
          </button>
        </>
      )
    }
  } else if (hasUsableSession) {
    bottomBar = (
      <button
        type="button"
        className="kbp-td-btn kbp-td-btn--outline kbp-td-btn--grow"
        onClick={() => actions.open(request)}
      >
        <Glyph icon={ViewIcon} size={14} />
        <span>{t('tasks.openSession')}</span>
      </button>
    )
  }

  return (
    <div className="kbp-td-shell">
      <div className="kbp-subbar">
        <button type="button" className="kbp-subbar__back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          <span>{t('panel.tasks')}</span>
        </button>
        <div className="kbp-subbar__tools">{topTools}</div>
      </div>

      <div className="kbp-scroll">
        <div className="kbp-td">
          <h3 className="kbp-td__title">{request.title}</h3>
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
                {request.targetHostName}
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
                <AgentMark
                  agent={request.agentId}
                  size={13}
                  hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
                />
                <span>{[agent, request.model].filter(Boolean).join(' · ')}</span>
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
            <button
              type="button"
              className="kbp-td-btn kbp-td-btn--outline"
              disabled={busy}
              onClick={() => setConfirmKey(null)}
            >
              {t('tasks.cancelAction')}
            </button>
            <button
              type="button"
              className="kbp-td-btn kbp-td-btn--danger-solid"
              disabled={busy}
              onClick={executeCleanup}
            >
              {busy ? busyIcon : null}
              <span>
                {isActiveCleanup ? t('tasks.confirmStopCleanup') : t('tasks.confirmCleanup')}
              </span>
            </button>
          </div>
        </div>
      ) : (
        bottomBar && <div className="kbp-td-bar">{bottomBar}</div>
      )}
    </div>
  )
}

/** A Workflow task the Bot started: its steps, who does each and how far it got. */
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
  if (!task) {
    return (
      <div className="kbp-td">
        <button type="button" className="kbp-td__back" onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
          {t('panel.tasks')}
        </button>
        <div className="kbp-none">{t('tasks.gone')}</div>
      </div>
    )
  }
  const running = task.status === 'running'
  const current = task.at !== null ? task.steps[task.at - 1] : undefined
  const fromId = task.from?.sessionId ?? null
  const chat = fromId ? botChats(bot).find((item) => item.sessionId === fromId) : undefined
  const fromRequest = fromId ? requests.find((item) => item.sessionId === fromId) : undefined
  const from = chat ? chatName(chat, t) : (fromRequest?.title ?? t('chats.main'))

  const state = running ? (
    <Pill tone={task.needsYou ? 'warn' : undefined}>
      {current
        ? t('workflow.step', { at: task.at, total: task.steps.length, name: current.name })
        : t('tasks.groups.queued')}
    </Pill>
  ) : task.status === 'done' ? (
    <Pill tone="ok">{t('tasks.state.done')}</Pill>
  ) : (
    <Pill tone="line">{t('tasks.cancelled')}</Pill>
  )

  return (
    <div className="kbp-td">
      <button type="button" className="kbp-td__back" onClick={onBack}>
        <Glyph icon={ArrowLeft01Icon} size={14} />
        {t('panel.tasks')}
      </button>
      <h3 className="kbp-td__title">{task.title}</h3>
      <div className="kbp-td__state">
        {state}
        {running && task.needsYou && <span className="kbp-needs">{t('tasks.needsYou')}</span>}
        <span>{t('workflow.startedAt', { time: clockTime(task.createdAt) })}</span>
      </div>
      <dl className="kbp-facts">
        <dt>{t('tasks.detail.from')}</dt>
        <dd>
          <span className="kbp-from kbp-shrink">
            <Glyph icon={BubbleChatIcon} size={12} />
            <span className="truncate">{from}</span>
          </span>
        </dd>
        <dt>{t('workflow.workflow')}</dt>
        <dd>
          <Glyph icon={WorkflowSquare01Icon} size={13} />
          {task.workflowName}
        </dd>
        <dt>{t('tasks.detail.where')}</dt>
        <dd>
          {basename(task.projectPath)}
          {task.branch && <BranchChip branch={task.branch} />}
        </dd>
      </dl>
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
      <div className="kbp-td__acts">
        <TaskButton size="md" icon={ViewIcon} onClick={() => openTask(task.id)}>
          {t('workflow.openTask')}
        </TaskButton>
        {running && (
          <TaskButton size="md" variant="danger" icon={StopIcon} onClick={() => setStopping(true)}>
            {t('workflow.stop')}
          </TaskButton>
        )}
      </div>
      <CancelTaskDialog task={task} open={stopping} onOpenChange={setStopping} />
    </div>
  )
}
