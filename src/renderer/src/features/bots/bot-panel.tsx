import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  Folder01Icon,
  GitBranchIcon,
  Idea01Icon,
  LaptopIcon,
  RefreshIcon,
  SidebarRight01Icon,
  StopIcon,
  Task01Icon,
  Tick02Icon,
  ViewIcon,
  WebhookIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_LIMITS,
  botChats,
  botRequestChatSession,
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
import { clockTime, monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import {
  setBotPanelOpen,
  setBotPanelOverlay,
  setBotPanelView,
  useBotPanelStore,
} from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { BotMemoryView, BotSpaceView } from './bot-panel-views'
import { useSpaceFileCount } from './bot-space-store'
import { useBotTaskExtras, type BotTaskExtra } from './bot-task-extras'
import {
  approvalMinutesLeft,
  botDoneWeek,
  botTaskLists,
  expiryHoursLeft,
  isReleasedRequest,
} from './bot-tasks'
import { CopyWorkSessionDialog } from './copy-work-session-dialog'

type T = TFunction<'bots'>

/** What the Tasks view shows: the list, one task's details, or the last week's done list. */
type TasksPage = { kind: 'list' } | { kind: 'task'; id: string } | { kind: 'done' }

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
  const [page, setPage] = useState<TasksPage>({ kind: 'list' })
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
    if (page.kind === 'task') after = null
    else if (offline) {
      after = <LastSync botId={bot.id} />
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
    <div className="kp-pane relative overflow-clip rounded-card border border-(--border-subtle) bg-app">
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
            <PaneIcon icon={SidebarRight01Icon} size={16} />
          </PanelButton>
        </div>
      </div>
      {view === 'tasks' ? (
        <TasksView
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
        <Glyph icon={SidebarRight01Icon} size={16} />
      </TooltipTrigger>
      <TooltipContent>{t('panel.open')}</TooltipContent>
    </Tooltip>
  )
}

function LastSync({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const at = useBotsStore((s) => s.syncedAt[s.homes[botId] ?? ''])
  if (!at) return null
  return <span className="kbp-sub">{t('tasks.lastSync', { time: clockTime(at) })}</span>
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
  const shown = chats.find((chat) => chat.sessionId === value)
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
  const ofChat = (request: BotRequest) =>
    chatFilter === null || botRequestChatSession(bot, request) === chatFilter
  const actions = useTaskActions(bot, setCopy)

  const working = lists.running.length + lists.you.length
  const foot = offline ? null : (
    <div className="kbp-foot">
      <span>
        {t('tasks.today', {
          count: bot.todayCount,
          max: bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily,
        })}
      </span>
      <span className="kbp-dotsep">·</span>
      <span>
        {t('tasks.concurrent', {
          count: working,
          max: bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent,
        })}
      </span>
      <button type="button" className="kbp-foot__end" onClick={() => setPage({ kind: 'done' })}>
        {t('tasks.record')}
        <Glyph icon={ArrowRight01Icon} size={12} />
      </button>
    </div>
  )

  let body: ReactNode
  if (page.kind === 'task') {
    const request = requests.find((item) => item.id === page.id)
    body = request ? (
      <TaskDetail
        bot={bot}
        request={request}
        now={now}
        onBack={() => setPage({ kind: 'list' })}
        actions={actions}
      />
    ) : (
      <div className="kbp-none">{t('tasks.gone')}</div>
    )
  } else if (page.kind === 'done') {
    return (
      <div className="kbp-body">
        <DoneList
          bot={bot}
          requests={requests.filter(ofChat)}
          now={now}
          onBack={() => setPage({ kind: 'list' })}
          onOpen={(id) => setPage({ kind: 'task', id })}
          actions={actions}
        />
        {foot}
        <CopyDialog bot={bot} request={copy} onClose={() => setCopy(null)} />
      </div>
    )
  } else {
    body = (
      <TaskGroups
        bot={bot}
        lists={lists}
        extras={extras.filter((row) => chatFilter === null || row.chatSessionId === chatFilter)}
        ofChat={ofChat}
        filtered={chatFilter !== null}
        now={now}
        offline={offline}
        onOpen={(id) => setPage({ kind: 'task', id })}
        onAll={() => setPage({ kind: 'done' })}
        actions={actions}
      />
    )
  }
  return (
    <div className="kbp-body">
      <div className="kbp-scroll">{body}</div>
      {page.kind === 'list' && foot}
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
  move(request: BotRequest, hostId: string | null): void
  moveTargets(request: BotRequest): BotHostTarget[]
  open(request: BotRequest): void
  openChat(request: BotRequest): void
  copy(request: BotRequest): void
}

function useTaskActions(bot: BotView, setCopy: (request: BotRequest) => void): TaskActions {
  const retryPending = useBotsStore((s) => s.retryPending)
  const cancelRequest = useBotsStore((s) => s.cancelRequest)
  const moveRequest = useBotsStore((s) => s.moveRequest)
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
    move: (request, hostId) => act(request.id, () => moveRequest(request.id, hostId)),
    moveTargets: (request) =>
      targets.filter((target) => target.online && target.hostId !== request.targetHostId),
    open: (request) => {
      if (request.sessionId) {
        openSession(request.sessionId, onHost(request.targetHostId, request.projectPath))
      }
    },
    openChat: (request) => {
      const sessionId = request.escalatedSessionId ?? botRequestChatSession(bot, request)
      const chat = botChats(bot).find((item) => item.sessionId === sessionId)
      if (chat) showChat(bot.id, chat.id)
    },
    copy: setCopy,
  }
}

function TaskGroups({
  bot,
  lists,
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
      at: request.createdAt,
      node: (
        <TaskRow
          key={request.id}
          bot={bot}
          request={request}
          now={now}
          offline={offline}
          position={request.status === 'queued' ? lists.queued.indexOf(request) + 1 : undefined}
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
    { key: 'notDone', title: t('tasks.groups.notDone'), items: rows(lists.notDone, null) },
  ]
  const today = lists.today.filter(ofChat)
  const shown = groups.filter((group) => group.items.length > 0)
  if (shown.length === 0 && today.length === 0 && lists.weekCount === 0) {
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
      {today.length > 0 || lists.weekCount > 0 ? (
        <div className="kbp-grp">
          <div className="kbp-grp__h">
            {t('tasks.groups.today')}
            <em>{today.length}</em>
            {lists.weekCount > 0 && (
              <button type="button" className="kbp-grp__end" onClick={onAll}>
                {t('tasks.all', { count: lists.weekCount })}
                <Glyph icon={ArrowRight01Icon} size={12} />
              </button>
            )}
          </div>
          {today.map((request) => (
            <TaskRow
              key={request.id}
              bot={bot}
              request={request}
              now={now}
              offline={offline}
              onOpen={() => onOpen(request.id)}
              actions={actions}
            />
          ))}
          {today.length === 0 && filtered && (
            <div className="kbp-none">{t('tasks.filteredNone')}</div>
          )}
        </div>
      ) : null}
    </>
  )
}

function DoneList({
  bot,
  requests,
  now,
  onBack,
  onOpen,
  actions,
}: {
  bot: BotView
  requests: BotRequest[]
  now: number
  onBack: () => void
  onOpen: (id: string) => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const week = useMemo(() => botDoneWeek(requests, now), [requests, now])
  return (
    <>
      <div className="kbp-back">
        <PanelButton size="icon-xs" label={t('tasks.backToTasks')} onClick={onBack}>
          <PaneIcon icon={ArrowLeft01Icon} size={14} />
        </PanelButton>
        <b>{t('tasks.doneTitle')}</b>
        <span>{t('tasks.doneSub', { count: week.total })}</span>
      </div>
      <div className="kbp-scroll">
        {week.total === 0 && <div className="kbp-none">{t('tasks.doneEmpty')}</div>}
        {week.notDone.length > 0 && (
          <div className="kbp-grp">
            <div className="kbp-grp__h">
              {t('tasks.groups.notDone')}
              <em>{week.notDone.length}</em>
            </div>
            {week.notDone.map((request) => (
              <TaskRow
                key={request.id}
                bot={bot}
                request={request}
                now={now}
                offline={null}
                onOpen={() => onOpen(request.id)}
                actions={actions}
              />
            ))}
          </div>
        )}
        {week.days.map(({ day, requests: done }) => (
          <div key={day} className="kbp-grp">
            <div className="kbp-grp__h">
              {dayTitle(day, now, t)}
              <em>{done.length}</em>
            </div>
            {done.map((request) => (
              <TaskRow
                key={request.id}
                bot={bot}
                request={request}
                now={now}
                offline={null}
                onOpen={() => onOpen(request.id)}
                actions={actions}
              />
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
          {otherBot ? t('tasks.from.handoff', { name: otherBot.name }) : t('tasks.from.handoffAny')}
        </span>
      </span>
    )
  }
  if (source.kind === 'routine') {
    return (
      <span className="kbp-from kbp-shrink">
        <Glyph icon={Clock01Icon} size={12} />
        <span className="truncate">{t('tasks.from.routine')}</span>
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

/** A row of the Tasks view: the agent's mark, the title and where it stands, then its facts. */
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
  const syncedAt = useBotsStore((s) => s.syncedAt[s.homes[bot.id] ?? ''])
  const status = request.status
  const busy = actions.busy === request.id
  const level = levelLabel(request, t)

  let mark: ReactNode = (
    <AgentMark
      agent={request.agentId}
      size={15}
      hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
    />
  )
  if (status === 'delivered')
    mark = <Glyph icon={Tick02Icon} size={15} className="text-(--success)" />
  else if (status === 'approval_timeout')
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
  if (status === 'waiting_user') end = <span className="kbp-needs">{t('tasks.needsYou')}</span>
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
    end = <span>{t('tasks.queuedAt', { position: position ?? 1 })}</span>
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
  if (status === 'waiting_user') {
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
    meta = (
      <>
        <Pill tone="warn">{t('tasks.timeout')}</Pill>
        <Sep />
        <span className="kbp-shrink">{t('tasks.timeoutNote')}</span>
      </>
    )
    acts = (
      <>
        <TaskButton icon={RefreshIcon} disabled={busy} onClick={() => actions.restart(request)}>
          {t('tasks.restart')}
        </TaskButton>
        <TaskButton variant="ghost" onClick={() => actions.openChat(request)}>
          {t('tasks.seeInChat')}
        </TaskButton>
      </>
    )
  } else if (status === 'failed') {
    meta = (
      <>
        <Pill tone="bad">{t('tasks.failed')}</Pill>
        <Sep />
        <span className="kbp-shrink">
          {[
            request.error,
            request.attempt ? t('tasks.retried', { count: request.attempt - 1 }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </>
    )
    acts = (
      <>
        <TaskButton icon={RefreshIcon} disabled={busy} onClick={() => actions.restart(request)}>
          {t('tasks.retry')}
        </TaskButton>
        {request.sessionId && (
          <TaskButton variant="ghost" onClick={() => actions.open(request)}>
            {t('tasks.openSession')}
          </TaskButton>
        )}
      </>
    )
  } else if (status === 'expired' || status === 'cancelled') {
    meta = (
      <>
        <Pill tone="line">{status === 'expired' ? t('tasks.expired') : t('tasks.cancelled')}</Pill>
        {request.error && (
          <>
            <Sep />
            <span className="kbp-shrink">{request.error}</span>
          </>
        )}
      </>
    )
  } else if (status === 'delivered') {
    const replied = request.source.repliedAt ? request.source.channelTitle : null
    meta = (
      <>
        <Place bot={bot} request={request} />
        {replied ? (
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

  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      data-attn={status === 'waiting_user' ? '' : undefined}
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
          <span className="kbp-row__title" title={request.title}>
            {request.title}
          </span>
          {end && <span className="kbp-row__end">{end}</span>}
        </span>
        <span className="kbp-row__meta">{meta}</span>
        {acts && <span className="kbp-row__acts">{acts}</span>}
      </span>
    </div>
  )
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

/** One task's details: where it came from, where and by whom it runs, and how far it got. */
function TaskDetail({
  bot,
  request,
  now,
  onBack,
  actions,
}: {
  bot: BotView
  request: BotRequest
  now: number
  onBack: () => void
  actions: TaskActions
}) {
  const { t } = useTranslation('bots')
  const status = request.status
  const ended = BOT_TERMINAL_STATUSES.has(status)
  const live = status === 'running' || status === 'received'
  const released = isReleasedRequest(request)
  const sessionId = botRequestChatSession(bot, request)
  const chat = botChats(bot).find((item) => item.sessionId === sessionId)
  const level = levelLabel(request, t)
  const agent = agentName(request.agentId, request.targetHostId)
  const handedBy =
    request.source.kind === 'main'
      ? t('tasks.detail.handedByYou', { time: clockTime(request.createdAt) })
      : t('tasks.detail.receivedAt', { time: clockTime(request.createdAt) })

  const state =
    status === 'running' || status === 'received' ? (
      <Pill>
        {t('tasks.state.running', {
          time: minutesSince(request.startedAt ?? request.createdAt, now, t),
        })}
      </Pill>
    ) : status === 'waiting_user' ? (
      <Pill tone="warn">{t('tasks.needsYou')}</Pill>
    ) : status === 'approval_timeout' ? (
      <Pill tone="warn">{t('tasks.timeout')}</Pill>
    ) : status === 'queued' ? (
      <Pill>{t('tasks.groups.queued')}</Pill>
    ) : status === 'waiting_host' ? (
      <Pill tone="warn">{t('tasks.groups.host')}</Pill>
    ) : status === 'delivered' ? (
      <Pill tone="ok">{t('tasks.state.done')}</Pill>
    ) : status === 'failed' ? (
      <Pill tone="bad">{t('tasks.failed')}</Pill>
    ) : (
      <Pill tone="line">{status === 'expired' ? t('tasks.expired') : t('tasks.cancelled')}</Pill>
    )

  type Step = { state: 'done' | 'run' | 'todo' | 'bad'; title: string; detail: string }
  const steps: Step[] = [
    {
      state: 'done',
      title: t('tasks.steps.received'),
      detail: `${chat ? chatName(chat, t) : t(`sourceShort.${request.source.kind}`)} · ${clockTime(request.createdAt)}`,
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
  steps.push({
    state: !started
      ? 'todo'
      : live || status === 'waiting_user' || released
        ? 'run'
        : status === 'delivered'
          ? 'done'
          : 'bad',
    title: t('tasks.steps.working'),
    detail:
      status === 'waiting_user' || released
        ? (request.waitingTitle ?? t('tasks.steps.waitingAnswer'))
        : [agent, request.model].filter(Boolean).join(' · '),
  })
  steps.push({
    state: status === 'delivered' ? 'done' : ended ? 'bad' : 'todo',
    title: t('tasks.steps.deliver'),
    detail:
      status === 'delivered'
        ? request.source.repliedAt && request.source.channelTitle
          ? t('tasks.repliedTo', { name: request.source.channelTitle })
          : (request.summary?.split('\n')[0] ?? '')
        : ended
          ? (request.error ?? '')
          : t('tasks.steps.deliverTo', { chat: chat ? chatName(chat, t) : t('chats.main') }),
  })

  return (
    <div className="kbp-td">
      <button type="button" className="kbp-td__back" onClick={onBack}>
        <Glyph icon={ArrowLeft01Icon} size={14} />
        {t('panel.tasks')}
      </button>
      <h3 className="kbp-td__title">{request.title}</h3>
      <div className="kbp-td__state">
        {state}
        {request.attempt && <span>{t('work.attempt', { count: request.attempt })}</span>}
      </div>
      <dl className="kbp-facts">
        <dt>{t('tasks.detail.from')}</dt>
        <dd>
          <TaskOrigin bot={bot} request={request} />
          <span className="text-tertiary">· {handedBy}</span>
        </dd>
        <dt>{t('tasks.detail.where')}</dt>
        <dd>
          {request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName} ·{' '}
          {request.targetHostName}
        </dd>
        {request.worktree && (
          <>
            <dt>{t('tasks.detail.worktree')}</dt>
            <dd>{request.branch ? <BranchChip branch={request.branch} /> : '—'}</dd>
          </>
        )}
        <dt>{t('tasks.detail.who')}</dt>
        <dd>
          <AgentMark
            agent={request.agentId}
            size={13}
            hostId={hostOfPath(onHost(request.targetHostId, request.projectPath))}
          />
          {[agent, request.model].filter(Boolean).join(' · ')}
        </dd>
        {level && (
          <>
            <dt>{t('tasks.detail.level')}</dt>
            <dd>{level}</dd>
          </>
        )}
      </dl>
      <ol className="kbp-tl">
        {steps.map((step) => (
          <li key={step.title} data-s={step.state}>
            <span className="kbp-tl__dot">
              {step.state === 'done' ? (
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
      <div className="kbp-td__acts">
        {request.sessionId && (
          <TaskButton size="md" icon={ViewIcon} onClick={() => actions.open(request)}>
            {t('tasks.openSession')}
          </TaskButton>
        )}
        {request.sessionId && (
          <TaskButton size="md" icon={Copy01Icon} onClick={() => actions.copy(request)}>
            {t('tasks.copyAsMine')}
          </TaskButton>
        )}
        {released && (
          <TaskButton
            size="md"
            icon={RefreshIcon}
            disabled={actions.busy === request.id || status === 'queued'}
            onClick={() => actions.restart(request)}
          >
            {t('tasks.restart')}
          </TaskButton>
        )}
        {!ended && (
          <TaskButton
            size="md"
            variant="danger"
            icon={StopIcon}
            disabled={actions.busy === request.id}
            onClick={() => actions.cancel(request)}
          >
            {t('work.stop')}
          </TaskButton>
        )}
      </div>
    </div>
  )
}
