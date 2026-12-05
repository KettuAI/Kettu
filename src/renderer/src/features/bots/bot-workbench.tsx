import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Archive01Icon,
  ArrowDown01Icon,
  Clock01Icon,
  Folder01Icon,
  Home01Icon,
  Note01Icon,
  Settings02Icon,
  Shield01Icon,
  SparklesIcon,
  SquareLock01Icon,
  Task01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { highestGrantLevel } from '@shared/bot-grants'
import {
  BOT_WORKING_STATUSES,
  botChatCeiling,
  botChatLevel,
  botChats,
  botRequestChatSession,
  isBotPrivate,
  type BotChat,
  type BotView,
} from '@shared/bots'
import { pluginText } from '@shared/plugins'
import type { SlashCommand, UserContent } from '@shared/thread'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { Button } from '@renderer/components/ui/button'
import { ErrorBoundary, ErrorBoundaryFallback } from '@renderer/components/ui/error-boundary'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { useAddMenu } from '@renderer/features/session/composer/add-menu'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { attachmentsBlock } from '@renderer/features/session/composer/attachments'
import { botDraftId, hasMessage } from '@renderer/features/session/composer/drafts'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import { PromptBox } from '@renderer/features/session/composer/prompt-box'
import { SendButton } from '@renderer/features/session/composer/send-button'
import { BotChatLevelMenu } from '@renderer/features/session/composer/session-place'
import { useBlockedEnter } from '@renderer/features/session/composer/use-blocked-enter'
import { useBoxText, usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { useSlashCommands } from '@renderer/features/session/composer/use-slash-commands'
import {
  ColumnScroller,
  FirstMessage,
  StartingComposer,
  ThreadSkeleton,
} from '@renderer/features/session/session-states'
import { SessionView } from '@renderer/features/session/session-view'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { Glyph } from '@renderer/features/shell/glyph'
import { isPhoneWindow, useNarrowWindow, usePhoneWindow } from '@renderer/features/shell/narrow'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { SHEET } from '@renderer/features/shell/sheet'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { botHost, errorMessage, hostAt } from '@renderer/lib/host'
import { onHost } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { useBotPanelStore } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useHostsStore, useLocalHostLabel, useOtherHost } from '@renderer/stores/hosts'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  botPanel,
  closeBotManage,
  openBotEditor,
  openBotManage,
  seedBotSidePanel,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { BotAvatar } from './bot-avatar'
import { buildBotFirstPromptContent } from './bot-first-prompt'
import { useBotChannels } from './bot-page-model'
import { BotPanel, BotPanelOpenButton } from './bot-panel'
import { BotWorkRecord } from './bot-work-record'
import { BotLockedComposer, BotStateBanner } from './bot-state-banner'
import { ChannelMark } from './channel-mark'
import { useChannelView } from './channel-view'
import './bot-pages.css'

const NO_COMMANDS: SlashCommand[] = []

const BotSettings = lazy(() => import('./bot-settings'))

/**
 * A Bot's page: the chat it shows on the standard composer, under a top bar of its own and, once
 * it has more than one chat, a strip to move between them, with its work in the real side panel.
 * The panel is the main chat's once it has one, shared by every chat.
 */
export default function BotWorkbench({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const bot = useBotsStore((s) => s.byId[botId])
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const shownChatId = useBotsStore((s) => s.chatShown?.[botId] ?? null)
  const chats = useMemo(() => (bot ? botChats(bot) : []), [bot])
  const openChats = useMemo(() => chats.filter((chat) => !chat.archived), [chats])
  const chat = openChats.find((item) => item.id === shownChatId) ?? openChats[0] ?? null
  const chatSessionId = chat?.sessionId ?? null
  const mainSummary = useSessionsStore((s) =>
    bot?.mainSessionId ? s.byId[bot.mainSessionId] : undefined,
  )
  const chatSummary = useSessionsStore((s) => (chatSessionId ? s.byId[chatSessionId] : undefined))
  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const homeHostId = useBotsStore((s) => s.homes?.[botId] ?? null) ?? botHost(botId)
  const home = useOtherHost(homeHostId)
  const offline = !!home && isAway(home.connection)
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const webHostName = useWebHostStore((s) => s.host?.name?.trim() || null)
  const hostName = home?.name ?? selfName ?? webHostName ?? localName
  const settingsPage = useViewStore((s) => (s.botManage?.botId === botId ? s.botManage.page : null))
  const [folder, setFolder] = useState<{ botId: string; path: string } | null>(null)
  const [syncedChatKey, setSyncedChatKey] = useState<string | null>(null)

  // If a chat points to a session absent from the local session cache (e.g. startup/first-message
  // race or an earlier remote sessions.list failure), trigger one refresh before falling back.
  const missingChatKey =
    chatSessionId && !chatSummary ? `${homeHostId ?? ''}\0${chatSessionId}` : null
  const waitingInitialLocalSessions = homeHostId === null && !sessionsLoaded
  const needsChatSync =
    missingChatKey !== null &&
    !offline &&
    !waitingInitialLocalSessions &&
    syncedChatKey !== missingChatKey

  useEffect(() => {
    if (!needsChatSync || !missingChatKey) return
    let stale = false
    const sync =
      homeHostId === null
        ? useSessionsStore.getState().refresh()
        : hostAt(homeHostId, 'sessions.list', {}).then((sessions) => {
            useSessionsStore.getState().setAll(sessions, homeHostId)
          })
    void sync
      .catch(() => {})
      .finally(() => {
        if (!stale) setSyncedChatKey(missingChatKey)
      })
    return () => {
      stale = true
    }
  }, [homeHostId, missingChatKey, needsChatSync])

  useEffect(() => {
    void refreshTargets(homeHostId)
  }, [homeHostId, refreshTargets])

  const panel = bot?.mainSessionId ?? botPanel(botId)
  useEffect(() => {
    useViewStore.setState({ botPagePanel: { botId, panel } })
  }, [botId, panel])

  const hasBot = Boolean(bot)
  useEffect(() => {
    if (!hasBot) return
    seedBotSidePanel(botId, panel)
  }, [botId, hasBot, panel])
  // The Bot panel gives way to the side panel while that shows what the chat opened.
  const sideOpen = useViewStore((s) => !!s.sidePane[panel])
  const panelClosed = useBotPanelStore((s) => s.closed[botId] === true)
  const overlayOpen = useBotPanelStore((s) => s.overlay === botId)
  const recordShown = useBotPanelStore((s) => s.record === botId) && settingsPage === null
  // A task opened from a card in the chat shows in the Bot panel, which the side panel would hide.
  const focusHere = useBotPanelStore((s) => s.focus?.botId === botId)
  useEffect(() => {
    if (!focusHere) return
    const pane = useViewStore.getState().sidePane[panel]
    if (pane) toggleSidePane(panel, pane, false)
  }, [focusHere, panel])
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()

  // Before any chat has a session, the side panel works in the Bot's own folder.
  const placeSummary = mainSummary ?? chatSummary
  const needsFolder = !!bot && !placeSummary
  useEffect(() => {
    if (!needsFolder) return
    let stale = false
    listWorkspace(botId)
      .then((list) => {
        if (!stale) {
          setFolder({ botId, path: onHost(homeHostId ?? botHost(botId), list.displayPath) })
        }
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [botId, homeHostId, needsFolder, listWorkspace])
  const projectPath =
    placeSummary?.projectPath ?? (folder?.botId === botId ? folder.path : null) ?? null

  if (!bot || !chat) {
    return (
      <div
        className={cn(
          'flex h-full flex-col items-center justify-center gap-3 p-6 text-center',
          SHEET,
        )}
      >
        <p className="text-small text-secondary">{t('sidebar.empty')}</p>
        <Button type="button" size="sm" onClick={() => openBotEditor(null)}>
          {t('newBot')}
        </Button>
      </div>
    )
  }

  const panelShown =
    !panelClosed && !sideOpen && settingsPage === null && !recordShown && !(narrow || phone)
  const topBar = (
    <BotTopBar
      bot={bot}
      panelButton={
        !sideOpen &&
        settingsPage === null &&
        !recordShown &&
        (narrow || phone ? !overlayOpen : panelClosed)
      }
      overlay={narrow || phone}
      settingsShown={settingsPage !== null}
    />
  )
  const strip = <ChatStrip bot={bot} chats={openChats} shown={chat} />
  const banner = <BotStateBanner bot={bot} home={home} hostName={hostName} />
  const awayBar = offline ? (
    <BotLockedComposer placeholder={t('state.offlineComposer', { host: hostName })} />
  ) : undefined
  // A turn still running in the chat keeps its composer, so it can be answered or stopped.
  const chatIdle =
    chatSummary?.status !== 'running' && chatSummary?.status !== 'awaiting_permission'
  const lockedBar =
    bot.paused && chatIdle ? (
      <BotLockedComposer placeholder={t('state.pausedComposer', { name: bot.name })} />
    ) : undefined

  let content: ReactNode
  if (settingsPage) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <Suspense fallback={null}>
          <BotSettings botId={botId} page={settingsPage} />
        </Suspense>
      </div>
    )
  } else if (recordShown) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <BotWorkRecord bot={bot} homeName={hostName} />
      </div>
    )
  } else if (chatSessionId && chatSummary) {
    content = (
      <SessionView
        key={chatSessionId}
        sessionId={chatSessionId}
        awayBar={awayBar}
        lockedBar={lockedBar}
        header={
          <>
            {topBar}
            {strip}
            {banner}
          </>
        }
      />
    )
  } else if (chatSessionId && (waitingInitialLocalSessions || needsChatSync)) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        {strip}
        {banner}
        <ColumnScroller className="ks-thread">
          <ThreadSkeleton />
        </ColumnScroller>
      </div>
    )
  } else {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        {strip}
        {banner}
        <BotEmptyComposer
          key={`${bot.id}:${chat.id}`}
          bot={bot}
          chat={chat}
          offline={offline}
          homeName={hostName}
          hostId={homeHostId}
        />
      </div>
    )
  }

  // Offline, the page keeps its last records, greyed.
  const bodyResetKey = `${bot.id}:${settingsPage ?? ''}:${recordShown ? 'record' : ''}:${chat.id}:${chatSessionId ?? ''}`
  const chatSheet = (
    <div
      className={cn(
        'h-full min-w-0 flex-1',
        SHEET,
        offline &&
          '[&_.ks-thread]:opacity-60 [&_.ks-thread]:grayscale [&_.ks-thread]:transition-[opacity,filter]',
      )}
    >
      <ErrorBoundary
        label="bot-workbench"
        resetKey={bodyResetKey}
        fallback={({ error, reset }) => (
          <div className="ks-session relative flex h-full min-h-0 flex-col">
            {topBar}
            {banner}
            <ErrorBoundaryFallback error={error} onRetry={reset} />
          </div>
        )}
      >
        {content}
      </ErrorBoundary>
    </div>
  )
  // Narrow windows have no room for both, so the panel lies over the chat once opened there.
  const overlayShown =
    (narrow || phone) && overlayOpen && !sideOpen && settingsPage === null && !recordShown
  const page = (
    <div className="relative flex h-full min-w-0">
      {chatSheet}
      {panelShown && (
        <>
          <span aria-hidden className="w-(--sheet-gap) shrink-0" />
          <div className="kbp-col">
            <BotPanel bot={bot} offlineHost={offline ? hostName : null} overlay={false} />
          </div>
        </>
      )}
      {overlayShown && (
        <div className="kbp-col kbp-col--overlay">
          <BotPanel bot={bot} offlineHost={offline ? hostName : null} overlay />
        </div>
      )}
    </div>
  )
  return projectPath ? (
    <SidePanelArea projectPath={projectPath} panel={panel}>
      {page}
    </SidePanelArea>
  ) : (
    page
  )
}

/**
 * The page's top bar: the Bot's avatar, name and handle, then New chat, the settings toggle and
 * the side panel's button.
 */
export function BotTopBar({
  bot,
  panelButton,
  overlay = false,
  settingsShown = false,
}: {
  bot: BotView
  /** Whether the Bot panel is closed here, so the bar offers to open it. */
  panelButton: boolean
  /** The window is too narrow for the panel beside the chat: it opens over it. */
  overlay?: boolean
  settingsShown?: boolean
}) {
  const { t } = useTranslation('bots')
  const newChat = useNewChat(bot.id)

  return (
    <TopBar>
      <NoDrag className="kbw-ident">
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          size={22}
          status={bot.status}
        />
        <h1 className="kbw-ident__name">{bot.name}</h1>
        {isBotPrivate(bot) && (
          <span className="kbw-ident__lock" title={t('collab.privateMark')}>
            <Glyph icon={SquareLock01Icon} size={13} />
          </span>
        )}
        <span className="kbw-ident__handle">@{bot.handle}</span>
      </NoDrag>
      <span className="flex-1" />
      <NoDrag className="kbw-bar-actions">
        {!settingsShown && (
          <button
            type="button"
            disabled={newChat.busy}
            aria-label={t('newChat')}
            title={t('newChat')}
            className="kbw-bar-btn"
            onClick={newChat.open}
          >
            <Glyph icon={Add01Icon} size={15} />
            <span className="@max-[520px]/top-bar:hidden">{t('newChat')}</span>
          </button>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t('page.settings')}
                aria-pressed={settingsShown}
                className="kbw-bar-icon"
                onClick={() => (settingsShown ? closeBotManage() : openBotManage(bot.id))}
              />
            }
          >
            <Glyph icon={Settings02Icon} size={15} />
          </TooltipTrigger>
          <TooltipContent>{t('page.settings')}</TooltipContent>
        </Tooltip>
        {panelButton && (
          <>
            <span aria-hidden className="kbw-bar-sep" />
            <BotPanelOpenButton botId={bot.id} overlay={overlay} />
          </>
        )}
      </NoDrag>
    </TopBar>
  )
}

/** Opens a new chat of the Bot and shows it, closing its settings. */
function useNewChat(botId: string): { busy: boolean; open: () => void } {
  const newChat = useBotsStore((s) => s.newChat)
  const [busy, setBusy] = useState(false)
  const open = () => {
    if (busy) return
    setBusy(true)
    closeBotManage()
    newChat(botId)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(false))
  }
  return { busy, open }
}

/** How many chats the strip shows beside the main one; the rest are under All. */
const STRIP_CHATS = 4

/** What one chat is doing, for its mark on the strip and its line under All. */
interface ChatState {
  running: boolean
  waiting: boolean
  /** A request waiting for the user, its title. */
  waitingTitle: string | null
  working: number
  queued: number
  at: number
}

function useChatStates(bot: BotView, chats: readonly BotChat[]): Record<string, ChatState> {
  const sessionIds = chats.map((chat) => chat.sessionId ?? '')
  const summaries = useSessionsStore(
    useShallow((s) => sessionIds.map((id) => (id ? s.byId[id] : undefined))),
  )
  const requests = useBotsStore(
    useShallow((s) =>
      Object.values(s.requestsById).filter(
        (request) => request.botId === bot.id && request.archivedAt === null,
      ),
    ),
  )
  return useMemo(() => {
    const states: Record<string, ChatState> = {}
    chats.forEach((chat, index) => {
      const summary = summaries[index]
      states[chat.id] = {
        running:
          summary?.status === 'running' ||
          summary?.status === 'starting' ||
          summary?.status === 'awaiting_permission',
        waiting: (summary?.permissionCount ?? 0) > 0,
        waitingTitle: null,
        working: 0,
        queued: 0,
        at: Math.max(chat.updatedAt, summary?.updatedAt ?? 0),
      }
    })
    for (const reply of bot.channelReplies ?? []) {
      const state = states[reply.chatId]
      if (state) state.waiting = true
    }
    for (const request of requests) {
      const sessionId = botRequestChatSession(bot, request)
      const chat = chats.find((item) => item.sessionId !== null && item.sessionId === sessionId)
      const state = chat ? states[chat.id] : undefined
      if (!state) continue
      if (request.status === 'waiting_user') {
        state.waiting = true
        state.waitingTitle ??= request.waitingTitle ?? request.title
      } else if (request.status === 'queued' || request.status === 'waiting_host') {
        state.queued++
      } else if (BOT_WORKING_STATUSES.has(request.status)) {
        state.working++
      }
    }
    return states
  }, [bot, chats, summaries, requests])
}

/** A chat's name: the main chat's, else its own or its session's title. */
function useChatTitle(chat: BotChat): string {
  const { t } = useTranslation('bots')
  const summary = useSessionsStore((s) => (chat.sessionId ? s.byId[chat.sessionId] : undefined))
  if (chat.kind === 'main') return t('chats.main')
  return chat.title || (summary ? sessionTitle(summary) : t('chats.untitled'))
}

/**
 * The chats under the Bot's top bar once there is more than one: the main chat, the most recent
 * others with their running dots or the needs-you dot, `+` for a new chat and All with the rest.
 */
function ChatStrip(props: { bot: BotView; chats: readonly BotChat[]; shown: BotChat }) {
  return props.chats.length < 2 ? null : <ChatStripRow {...props} />
}

function ChatStripRow({
  bot,
  chats,
  shown,
}: {
  bot: BotView
  chats: readonly BotChat[]
  shown: BotChat
}) {
  const { t } = useTranslation('bots')
  const showChat = useBotsStore((s) => s.showChat)
  const newChat = useNewChat(bot.id)
  const states = useChatStates(bot, chats)
  const [main, ...others] = chats
  const recent = [...others].sort((a, b) => (states[b.id]?.at ?? 0) - (states[a.id]?.at ?? 0))
  let strip = recent.slice(0, STRIP_CHATS)
  if (shown.kind !== 'main' && !strip.some((chat) => chat.id === shown.id)) {
    strip = [...strip.slice(0, STRIP_CHATS - 1), shown]
  }
  return (
    <div className="kbw-chats" role="tablist" aria-label={t('chats.strip')}>
      {[main!, ...strip].map((chat) => (
        <ChatChip
          key={chat.id}
          chat={chat}
          botId={bot.id}
          state={states[chat.id]}
          selected={chat.id === shown.id}
          onSelect={() => {
            closeBotManage()
            showChat(bot.id, chat.id)
          }}
        />
      ))}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="kbw-chats__add"
              aria-label={t('newChat')}
              disabled={newChat.busy}
              onClick={newChat.open}
            />
          }
        >
          <Glyph icon={Add01Icon} size={15} />
        </TooltipTrigger>
        <TooltipContent>{t('newChat')}</TooltipContent>
      </Tooltip>
      <AllChatsMenu bot={bot} chats={chats} shown={shown} states={states} />
    </div>
  )
}

function ChatChip({
  chat,
  botId,
  state,
  selected,
  onSelect,
}: {
  chat: BotChat
  botId: string
  state: ChatState | undefined
  selected: boolean
  onSelect: () => void
}) {
  const title = useChatTitle(chat)
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      className="kbw-chat"
      title={title}
      onClick={onSelect}
    >
      <ChatLead
        chat={chat}
        state={state}
        mark={
          chat.channel && <ChannelChatMark botId={botId} channelKey={chat.channel.channelKey} />
        }
      />
      <span className="kbw-chat__t">{title}</span>
    </button>
  )
}

/** The mark of the channel a chat holds a conversation of. */
function ChannelChatMark({ botId, channelKey }: { botId: string; channelKey: string }) {
  return <ChannelMark channel={useChannelView(botId, channelKey)} size={13} />
}

/** A chat's leading mark: home for the main chat, then its own mark and what it is doing. */
function ChatLead({
  chat,
  state,
  mark,
}: {
  chat: BotChat
  state: ChatState | undefined
  mark?: ReactNode
}) {
  if (chat.kind === 'main') return <Glyph icon={Home01Icon} size={13} />
  return (
    <>
      {mark}
      {state?.waiting ? (
        <span aria-hidden className="kbw-chat__dot" />
      ) : state?.running || (state?.working ?? 0) > 0 ? (
        <TurnDots phase="working" />
      ) : null}
    </>
  )
}

/** Every chat with a line on what it is doing, then the archived ones, under All on the strip. */
function AllChatsMenu({
  bot,
  chats,
  shown,
  states,
}: {
  bot: BotView
  chats: readonly BotChat[]
  shown: BotChat
  states: Record<string, ChatState>
}) {
  const { t, i18n } = useTranslation('bots')
  const channels = useBotChannels(bot.id)
  const showChat = useBotsStore((s) => s.showChat)
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const archived = useMemo(
    () =>
      botChats(bot)
        .filter((chat) => chat.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [bot],
  )
  const now = useNow()
  const [main, ...others] = chats
  const ordered = [
    main!,
    ...[...others].sort((a, b) => (states[b.id]?.at ?? 0) - (states[a.id]?.at ?? 0)),
  ]
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const describe = (chat: BotChat): string => {
    if (chat.kind === 'main') return t('chats.mainHint', { handle: bot.handle })
    const state = states[chat.id]
    const busy = state && (state.waiting || state.running || state.working > 0 || state.queued > 0)
    if (chat.channel && !busy) {
      if (chat.channel.direct) return t('chats.channelDirectHint')
      const channel = channels.find((item) => item.channelKey === chat.channel!.channelKey)
      const ceiling = botChatCeiling(bot, chat)
      return t('chats.channelGroupHint', {
        channel: channel ? pluginText(channel.title, channel.pluginTitle, i18n.language) : '',
        level: ceiling === 'full' ? t('grants.levels.full') : t(`manage.channelMax.${ceiling}`),
      })
    }
    if (!state) return t('chats.idle')
    if (state.waitingTitle) return t('chats.waiting', { title: state.waitingTitle })
    if (state.waiting) return t('chats.waitingAny')
    if (state.running || state.working > 0) {
      return state.queued > 0
        ? t('chats.workingQueued', { count: state.queued })
        : t('chats.working')
    }
    if (state.queued > 0) return t('chats.queued', { count: state.queued })
    return t('chats.idle')
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<button type="button" className="kbw-chats__end" />}>
        <Glyph icon={Clock01Icon} size={13} />
        <span>{t('chats.all', { count: chats.length })}</span>
        <Glyph icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="w-[330px]">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <span>{t('chats.menuTitle', { name: bot.name })}</span>
            <span className="ml-auto font-normal">{t('chats.sharedMemory')}</span>
          </DropdownMenuLabel>
          {ordered.map((chat) => (
            <DropdownMenuItem
              key={chat.id}
              className={cn(chat.id === shown.id && 'bg-(--bg-selected)')}
              onClick={() => {
                closeBotManage()
                showChat(bot.id, chat.id)
              }}
            >
              <span className="grid w-4 shrink-0 place-items-center text-tertiary">
                {chat.channel ? (
                  <ChannelChatMark botId={bot.id} channelKey={chat.channel.channelKey} />
                ) : (
                  <ChatLead chat={chat} state={states[chat.id]} />
                )}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <ChatMenuTitle chat={chat} />
                <span className="truncate text-[11.5px] text-tertiary">{describe(chat)}</span>
              </div>
              <span
                className="shrink-0 text-[11.5px] text-tertiary tabular-nums"
                title={fullTime(states[chat.id]?.at ?? chat.updatedAt)}
              >
                {mediumAgo(states[chat.id]?.at ?? chat.updatedAt, now)}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {shown.kind !== 'main' && (
          <DropdownMenuItem onClick={() => void archiveChat(bot.id, shown.id).catch(fail)}>
            <span className="grid w-4 shrink-0 place-items-center text-(--icon-default)">
              <Glyph icon={Archive01Icon} size={14} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('chats.archive')}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={archived.length === 0}>
            <span className="grid w-4 shrink-0 place-items-center text-(--icon-default)">
              <Glyph icon={Archive01Icon} size={14} />
            </span>
            <span className="min-w-0 flex-1 truncate">{t('chats.archived')}</span>
            <span className="text-[11.5px] text-tertiary tabular-nums">{archived.length}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-72">
            {archived.map((chat) => (
              <DropdownMenuItem
                key={chat.id}
                onClick={() => {
                  closeBotManage()
                  void restoreChat(bot.id, chat.id).catch(fail)
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <ChatMenuTitle chat={chat} />
                  <span className="truncate text-[11.5px] text-tertiary">{t('chats.restore')}</span>
                </div>
                <span
                  className="shrink-0 text-[11.5px] text-tertiary tabular-nums"
                  title={fullTime(chat.updatedAt)}
                >
                  {mediumAgo(chat.updatedAt, now)}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <p className="px-2 pt-1.5 pb-1 text-[11.5px] leading-4 text-tertiary">
          {t('chats.archiveNote')}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ChatMenuTitle({ chat }: { chat: BotChat }) {
  const title = useChatTitle(chat)
  return <span className="truncate text-primary">{title}</span>
}

/**
 * The composer before a chat's first message creates its session, on the same Chat Composer,
 * prompt box, attachments and `+` menu as New session, with the chat's place and level on its
 * tray. The agent, model and effort it starts on are this chat's own, picked here, the Bot's
 * defaults until changed.
 */
export function BotEmptyComposer({
  bot,
  chat,
  offline = false,
  homeName = '',
  hostId = null,
}: {
  bot: BotView
  chat?: BotChat
  offline?: boolean
  /** The home computer's name, for what the box says while it is offline. */
  homeName?: string
  hostId?: string | null
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const shownChat = chat ?? botChats(bot)[0]!
  const isMain = shownChat.kind === 'main'
  const sendMain = useBotsStore((s) => s.sendMain)
  const sendChat = useBotsStore((s) => s.sendChat)
  const storePending = useBotsStore((s) =>
    isMain ? (s.pendingMain?.[bot.id] ?? null) : (s.pendingChat?.[shownChat.id] ?? null),
  )
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const gutter = useScrollbarGutter()
  const [sending, setSending] = useState(false)
  const [pendingPrompt, setPendingPrompt] = useState<{
    key: string
    content: UserContent[]
    startedAt: number
  } | null>(null)
  const [start, setStart] = useState<{
    agentId: BotView['agentId']
    model: string | null
    effort: string | null
  }>({ agentId: bot.agentId, model: bot.model, effort: bot.effort })
  const sendingRef = useRef(false)
  const chatKey = `${bot.id}:${shownChat.id}`
  const draft = isMain ? botDraftId(bot.id) : botDraftId(chatKey)
  const activePending = (pendingPrompt?.key === chatKey ? pendingPrompt : null) ?? storePending
  const disabled = bot.paused || offline || sending || activePending !== null
  const botAgentName = agentName(start.agentId, hostId)

  const drop = useFileDrop(bot.paused || offline ? null : draft, sending || activePending !== null)
  const box = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    noProject: true,
    hostId,
    disabled,
  })
  const { attachments, artifacts, editor } = box
  const slashCommands = useSlashCommands(null, NO_COMMANDS, NO_COMMANDS)
  const commands = useMemo(
    () => slashCommands.filter((command) => command.name !== 'btw'),
    [slashCommands],
  )
  const add = useAddMenu({ box, agentName: botAgentName, commands })

  const heldBy = useBoxText(box, (text) => attachmentsBlock(attachments, text)?.message ?? null)
  const held = heldBy === null ? null : attachmentsBlock(attachments, box.source.text)
  const holdsMessage = useBoxText(box, (text) => hasMessage(text, attachments, artifacts))
  const canSend = !disabled && holdsMessage && !held
  const blocked = bot.paused ? t('paused') : (held?.message ?? null)

  useEffect(() => {
    if (!disabled && !isPhoneWindow()) editor.current?.focus()
  }, [disabled, editor])

  const submitFirstPrompt = async () => {
    if (!canSend || sendingRef.current) return
    const taken = box.take()
    const { text, content } = buildBotFirstPromptContent(taken)
    if (content.length === 0) return
    sendingRef.current = true
    setSending(true)
    setPendingPrompt({ key: chatKey, content, startedAt: Date.now() })
    // Only what differs from the Bot's defaults is sent; the defaults stay as they are.
    const picked =
      start.agentId !== bot.agentId || start.model !== bot.model || start.effort !== bot.effort
        ? start
        : undefined
    try {
      if (isMain) {
        await sendMain(bot.id, text, { content, ...(picked ? { start: picked } : {}) })
      } else {
        await sendChat(bot.id, shownChat.id, text, {
          content,
          ...(picked ? { start: picked } : {}),
        })
      }
    } catch (error) {
      setPendingPrompt(null)
      box.restore(taken)(error)
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const blockedEnter = useBlockedEnter({
    reason: blocked,
    waiting: blocked !== null && blocked === held?.message && held.adding,
    source: box.source,
    attachments,
    send: () => void submitFirstPrompt(),
  })
  const shownError =
    box.error ?? (held && !held.adding ? held.message : null) ?? blockedEnter.refused

  const onKeyDown = (event: globalThis.KeyboardEvent) => {
    if (event.key !== 'Enter') return
    if (event.isComposing || event.keyCode === 229) return
    const sends = sendKey === 'enter' ? !event.shiftKey : isMod(event)
    if (!sends) return
    event.preventDefault()
    if (canSend) void submitFirstPrompt()
    else if (holdsMessage) blockedEnter.enter()
  }

  const applyStarter = (text: string) => {
    if (disabled) return
    box.update(text)
    requestAnimationFrame(() => box.focus())
  }

  const placeholder = offline
    ? t('state.offlineComposer', { host: homeName })
    : bot.paused
      ? t('state.pausedComposer', { name: bot.name })
      : isMain
        ? t('page.placeholder', { name: bot.name })
        : t('chats.placeholderNew')
  const description = (bot.description ?? '').trim()
  const grants = Array.isArray(bot.grants) ? bot.grants : []
  const grantCount = grants.length
  const onlyProjects = grantCount > 0 && grants.every((grant) => grant.kind === 'project')
  const grantsLabel =
    grantCount === 0
      ? t('manage.noGrants')
      : onlyProjects
        ? t('workbench.authorizedProjectCount', { count: grantCount })
        : t('workbench.grantsCount', { count: grantCount })
  const highestGrant = highestGrantLevel(grants)
  const starters = isMain
    ? [
        { text: t('workbench.starter1'), icon: SparklesIcon },
        { text: t('workbench.starter2'), icon: Task01Icon },
      ]
    : [
        { text: t('chats.starterWork'), icon: Task01Icon },
        { text: t('chats.starterWeek'), icon: Note01Icon },
      ]

  if (activePending !== null) {
    return (
      <div
        data-bot-starting-main=""
        className="ks-session flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1 flex-col">
          <FirstMessage
            agentId={start.agentId}
            hostId={hostId}
            content={activePending.content}
            startedAt={activePending.startedAt}
          />
        </div>
        <StartingComposer agentId={start.agentId} hostId={hostId} gutter={gutter} />
      </div>
    )
  }

  const composer = (
    <div
      className="kettu-composer kbw-composer"
      data-composer=""
      data-composer-session={draft}
      data-variant="new"
      data-locked={bot.paused || offline || undefined}
    >
      <ChatComposer
        field={
          <PromptBox
            box={box}
            agentId={start.agentId}
            hostId={hostId}
            agentName={botAgentName}
            commands={commands}
            placeholder={placeholder}
            label={placeholder}
            size={{
              minHeight: 'calc(2 * var(--prose-size) + 14px)',
              padding: '0',
              lineHeight: 'calc(var(--prose-size) + 7px)',
            }}
            onKeyDown={onKeyDown}
          />
        }
        onFieldFocus={box.focus}
        addSections={add.sections.map((section) => ({
          ...section,
          rows: section.rows.map((row) => ({ ...row, disabled: row.disabled || disabled })),
        }))}
        onAttach={(id) => {
          if (!disabled) add.onAttach(id)
        }}
        addRequest={box.addRequest}
        approvalModes={[]}
        models={[]}
        modelSlot={
          <AgentModelPicker
            hostId={hostId}
            owner={bot.name}
            value={start}
            onChange={(next) => setStart((current) => ({ ...current, ...next }))}
          />
        }
        voice={false}
        send={
          blocked && holdsMessage ? (
            <Tooltip>
              <TooltipTrigger render={<span className="kettu-send-wrap" />}>
                <SendButton disabled label={t('workbench.send')} />
              </TooltipTrigger>
              <TooltipContent>{blocked}</TooltipContent>
            </Tooltip>
          ) : (
            <SendButton
              disabled={!canSend}
              busy={sending}
              label={t('workbench.send')}
              onClick={() => void submitFirstPrompt()}
            />
          )
        }
        labels={{
          composer: placeholder,
          add: tc('attachments.add'),
          addMenu: tc('attachments.add'),
          approvalMenu: tc('controls.permissionMode'),
          selected: (label) => tc('controls.selected', { label }),
          voiceInput: tc('controls.voiceInput'),
          discardRecording: tc('controls.discardRecording'),
          useRecording: tc('controls.useRecording'),
        }}
        foot={
          <div className="ui-as-composer__tray kettu-tray">
            <TrayStyles />
            <span className="kettu-tray__group">
              <HostChip hostId={hostId} />
              <span className="ui-as-tray-link kettu-tray-link--project" data-static="">
                <ProjectMark open />
                <span className="kettu-tray-link__text">
                  {t('workbench.space', { name: bot.name })}
                </span>
              </span>
              <BotChatLevelMenu
                botId={bot.id}
                chatId={shownChat.id}
                level={botChatLevel(bot, shownChat)}
                ceiling={botChatCeiling(bot, shownChat)}
                disabled={disabled}
              />
            </span>
            {shownError && (
              <p className="kettu-tray__error" role="alert" title={shownError}>
                {shownError}
              </p>
            )}
          </div>
        }
      />
    </div>
  )

  if (!isMain) {
    // A new chat keeps the composer where a session has it; what the chat shares sits above it.
    return (
      <div
        data-bot-empty-drop-zone=""
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        {...drop.handlers}
      >
        <div className="kbw-chat-empty">
          <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={44} />
          <h2 className="kbw-chat-empty__title">{t('chats.emptyTitle')}</h2>
          <p className="kbw-chat-empty__desc">{t('chats.emptyBody', { name: bot.name })}</p>
          {!offline && (
            <div className="kbw-chat-empty__chips">
              {starters.map((starter) => (
                <Button
                  key={starter.text}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => applyStarter(starter.text)}
                >
                  <Glyph icon={starter.icon} size={14} className="text-(--icon-default)" />
                  {starter.text}
                </Button>
              ))}
            </div>
          )}
        </div>
        <div style={{ paddingRight: gutter }}>
          <div className="px-8 pb-6">
            <div className="kbw-chat-dock mx-auto w-full max-w-(--thread-column)">{composer}</div>
          </div>
        </div>
        <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
      </div>
    )
  }

  return (
    <div
      data-bot-empty-drop-zone=""
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      {...drop.handlers}
    >
      <div className="kbw-empty">
        <div className="kbw-empty__inner">
          <div className="kbw-hero">
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              size={56}
              status={bot.status}
            />
            <h2 className="kbw-hero__title">{bot.name}</h2>
            {description && <p className="kbw-hero__desc">{description}</p>}
            <div className="kbw-hero__meta">
              <button
                type="button"
                className="kbw-hero__meta-link"
                onClick={() => openBotManage(bot.id, 'resources')}
              >
                <Glyph icon={Folder01Icon} size={13} />
                <span>{grantsLabel}</span>
              </button>
              {highestGrant && (
                <>
                  <span aria-hidden className="kbw-hero__meta-dot">
                    ·
                  </span>
                  <span className="kbw-hero__meta-static">
                    <Glyph icon={Shield01Icon} size={13} />
                    <span>
                      {t('workbench.maxGrantLevel', {
                        level: t(`grants.levels.${highestGrant}`),
                      })}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>

          {composer}

          {!offline && (
            <div className="kbw-starters">
              {starters.map((starter) => (
                <button
                  key={starter.text}
                  type="button"
                  disabled={disabled}
                  onClick={() => applyStarter(starter.text)}
                  className="kbw-starter"
                >
                  <Glyph icon={starter.icon} size={13} />
                  <span>{starter.text}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}
