// 侧边栏 Bots 分区：单机视图中独立置于项目列表上方，多机视图中置于每台电脑项目上方。
// 每条 Bot 为与会话行一致的平铺两行结构，右键与 `...` 菜单完全对齐 ProjectMenuItems 视觉规范。

import { lazy, memo, Suspense, useMemo, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Archive01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Home01Icon,
  MoreHorizontalIcon,
  SquareLock01Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { collectBotWorkflowTasks, resolveBotLiveSidebarState } from '@shared/bot-sidebar-state'
import {
  BOT_WORKING_STATUSES,
  botChats,
  botDefaultChat,
  botRequestChatSession,
  isBotDefaultChat,
  isBotPrivate,
  type BotChannelView,
  type BotChat,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar, type BotAvatarSize } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { openBotColumn } from '@renderer/stores/bot-panel'
import { botsOn, requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useOtherHost, useResolvedHostLabel } from '@renderer/stores/hosts'
import {
  activeBotSessionsByBotId,
  botWorkTrees,
  sessionTitle,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  botsGroupKey,
  closeBotManage,
  isBotsGroupOpen,
  openBot,
  openBotEditor,
  openNewSession,
  setBotDensity,
  THIS_COMPUTER,
  toggleBotExpanded,
  toggleBotsGroup,
  useViewStore,
  type BotSidebarDensity,
} from '@renderer/stores/view'
import {
  countBotRunningSessions,
  countHostRunningBots,
  resolveHostBotsSection,
  shouldShowBotsSectionRunningBadge,
} from './bot-group-model'
import { BotMenuItems, BotSizeMenuItems, BotSubChatDialogs, BotSubChatMenuItems } from './bot-menu'
import { startNewBotChat } from './bot-menu-model'

const DeleteBotDialog = lazy(() =>
  import('@renderer/features/bots/delete-bot-dialog').then((m) => ({ default: m.DeleteBotDialog })),
)
import {
  botIdleSummary,
  botLastActivityAt,
  botRowLine,
  botStatus,
  botUnreadState,
  formatBotModelShort,
  sortBotSidebarChats,
  type BotIdleSummary,
  type BotLine,
  type BotLineHost,
  type BotUnreadState,
} from './bot-row-line'
import { SidebarRunningPill } from './nav-ends'
import { hasSessionIndicator } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SortableGroup, SortableList } from './sortable-list'

/** 侧边栏单 Bot 展开后最多展示的对话条数，超出部分通过底行直达全部。 */
const MAX_EXPANDED_CHATS = 6

/** 各行尺寸档位下与两行文字总高度严格对齐的头像边长（S 32 / M 38 / L 44）。 */
const DENSITY_AVATAR_SIZE: Record<BotSidebarDensity, BotAvatarSize> = {
  compact: 32,
  comfortable: 38,
  detailed: 44,
}

/** 获取指定主机的 Bot 列表，按本机拖拽排序优先，其余按创建时间排序。 */
function useHostBots(hostId: string | null): BotView[] {
  const bots = useBotsStore(useShallow((s) => botsOn(s.byId, s.homes, hostId)))
  const order = useViewStore((s) => s.botOrder[hostId ?? THIS_COMPUTER])
  return useMemo(() => {
    const place = (id: string) => {
      const at = order?.indexOf(id) ?? -1
      return at < 0 ? Number.MAX_SAFE_INTEGER : at
    }
    return [...bots].sort((a, b) => place(a.id) - place(b.id) || a.createdAt - b.createdAt)
  }, [bots, order])
}

/** 调整单主机内 Bot 的拖拽顺序并持久化到本设备。 */
function moveBot(hostId: string | null, bots: readonly BotView[], from: number, to: number): void {
  const order = bots.map((bot) => bot.id)
  const [moved] = order.splice(from, 1)
  order.splice(to, 0, moved!)
  useViewStore.setState((s) => ({
    botOrder: { ...s.botOrder, [hostId ?? THIS_COMPUTER]: order },
  }))
}

/** 筛选点击卡片时应落入的对话：若存在未读对话且当前未查看，自动跳至最新未读对话。 */
function openBotSmart(botId: string, unreadState: BotUnreadState, viewing: boolean): void {
  if (!viewing && unreadState.latestUnreadChatId) {
    useBotsStore.getState().showChat(botId, unreadState.latestUnreadChatId)
  }
  openBot(botId)
}

/**
 * 订阅指定主机下所有 Bot 的实时运行会话总数：返回原始数值，仅在运行数真正变化时触发重渲染。
 */
function useHostBotsRunningCount(hostId: string | null, away: boolean): number {
  const bots = useBotsStore(useShallow((s) => botsOn(s.byId, s.homes, hostId)))
  const requestsById = useBotsStore((s) => s.requestsById)
  const pendingCount = useBotsStore((s) => {
    if (away) return 0
    let count = 0
    for (const bot of bots) {
      if (bot.paused) continue
      if (
        Boolean(s.pendingMain?.[bot.id]) ||
        botChats(bot).some((chat) => !chat.archived && Boolean(s.pendingChat?.[chat.id]))
      ) {
        count++
      }
    }
    return count
  })
  const sessionRunning = useSessionsStore(
    (s) =>
      countHostRunningBots({
        bots,
        sessionsById: s.byId,
        requestsById,
        away,
        activeBotSessionsByBot: activeBotSessionsByBotId(s.byId),
      }).runningSessions,
  )
  return Math.max(sessionRunning, pendingCount)
}

/**
 * Collapsible Bots section header for single-host view: collapse toggle, running badge,
 * hover/context row-size menu, and New Bot action.
 */
function BotsSectionHeader({
  label,
  open,
  runningCount,
  showSizeControl,
  showAdd,
  density,
  hostId,
  onToggle,
}: {
  label: string
  open: boolean
  runningCount: number
  showSizeControl: boolean
  showAdd: boolean
  density: BotSidebarDensity
  hostId: string | null
  onToggle: () => void
}) {
  const { t } = useTranslation('bots')
  const [sizeOpen, setSizeOpen] = useState(false)
  const [sizeMounted, setSizeMounted] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  const sizeMenuItems =
    sizeMounted || ctxMounted ? <BotSizeMenuItems value={density} onChange={setBotDensity} /> : null
  const showRunningBadge = shouldShowBotsSectionRunningBadge({ open, runningCount })
  const runningLabel = showRunningBadge ? t('sidebar.runningCount', { count: runningCount }) : ''

  const headerButton = (
    <button
      type="button"
      data-sidebar-row=""
      data-bots-group-toggle={botsGroupKey(hostId)}
      tabIndex={-1}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' && !open) onToggle()
        else if (event.key === 'ArrowLeft' && open) onToggle()
      }}
      className="ui-as-side__label kettu-host-label kettu-side-label"
    >
      <span className="kettu-host-label__name">{label}</span>
      <span className="kettu-side-label__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </span>
      {showRunningBadge && (
        <SidebarRunningPill
          count={runningCount}
          label={runningLabel}
          tone="subtle"
          className="kettu-bot-section-running"
        />
      )}
    </button>
  )

  return (
    <div className="kettu-host-head kettu-bots-head" data-menu={sizeOpen || ctxOpen || undefined}>
      {showSizeControl ? (
        <ContextMenu
          onOpenChange={(next) => {
            setCtxOpen(next)
            if (next) setCtxMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setCtxMounted(false)
          }}
        >
          <ContextMenuTrigger render={headerButton} />
          {ctxMounted && <ContextMenuContent>{sizeMenuItems}</ContextMenuContent>}
        </ContextMenu>
      ) : (
        headerButton
      )}
      {showSizeControl && (
        <DropdownMenu
          open={sizeOpen}
          onOpenChange={(next) => {
            setSizeOpen(next)
            if (next) setSizeMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setSizeMounted(false)
          }}
        >
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('sidebar.menu.rowSize')}
                title={t('sidebar.menu.rowSize')}
                className="ui-as-chat-row__tool kettu-bot-size-tool"
              />
            }
          >
            <Glyph icon={UnfoldMoreIcon} size={13.5} />
          </DropdownMenuTrigger>
          {sizeMounted && <DropdownMenuContent align="start">{sizeMenuItems}</DropdownMenuContent>}
        </DropdownMenu>
      )}
      {showAdd && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('sidebar.add')}
          title={t('sidebar.add')}
          onClick={() => openBotEditor(null, { hostId })}
          className="ui-as-chat-row__tool kettu-add-project"
        >
          <Glyph icon={Add01Icon} size={14} />
        </button>
      )}
    </div>
  )
}

/**
 * 单主机视图下位于项目列表上方的 Bots 分区：支持折叠、对齐 Pinned 的悬停行尺寸菜单（含右键）及新建 Bot。
 */
export function BotsGroup({
  hostId = null,
  away = false,
}: {
  hostId?: string | null
  away?: boolean
}) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const botCount = useBotsStore((s) => botsOn(s.byId, s.homes, hostId).length)
  const runningCount = useHostBotsRunningCount(hostId, away)
  const density = useViewStore((s) => s.botDensity)
  const open = useViewStore((s) => isBotsGroupOpen(s.collapsedProjects, hostId))
  if (!loaded) return null
  const label = t('sidebar.section')

  return (
    <section aria-label={label} className="ui-as-side__group">
      <BotsSectionHeader
        label={label}
        open={open}
        runningCount={runningCount}
        showSizeControl={botCount > 0}
        showAdd={!away}
        density={density}
        hostId={hostId}
        onToggle={() => toggleBotsGroup(hostId)}
      />
      {open && <BotList hostId={hostId} away={away} />}
    </section>
  )
}

/**
 * Multi-host "All computers" nested Bots subsection under each computer heading:
 * matches the symmetric Projects subsection with plain counts (no parentheses), direct
 * per-host creation, hover density menu, and a single-line quiet empty state when empty.
 */
export function HostBots({ hostId, away }: { hostId: string | null; away: boolean }) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const botCount = useBotsStore((s) => botsOn(s.byId, s.homes, hostId).length)
  const runningCount = useHostBotsRunningCount(hostId, away)
  const density = useViewStore((s) => s.botDensity)
  const open = useViewStore((s) => isBotsGroupOpen(s.collapsedProjects, hostId))
  const [sizeOpen, setSizeOpen] = useState(false)
  const [sizeMounted, setSizeMounted] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)

  if (!loaded) return null

  const section = resolveHostBotsSection({
    hostId,
    botCount,
    open,
    runningCount,
    title: t('sidebar.section'),
  })
  const runningLabel = section.showRunningBadge
    ? t('sidebar.runningCount', { count: runningCount })
    : ''
  const sizeMenuItems =
    sizeMounted || ctxMounted ? <BotSizeMenuItems value={density} onChange={setBotDensity} /> : null

  const headerLeft = section.collapsible ? (
    <button
      type="button"
      data-sidebar-row=""
      data-bots-group-toggle={section.foldKey}
      tabIndex={-1}
      aria-expanded={section.open}
      onClick={() => toggleBotsGroup(hostId)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowRight' && !section.open) toggleBotsGroup(hostId)
        else if (event.key === 'ArrowLeft' && section.open) toggleBotsGroup(hostId)
      }}
      className="kettu-host-sub__btn kettu-side-label"
    >
      <span className="kettu-host-sub__title">{section.title}</span>
      <span className="kettu-host-sub__count tabular-nums">{section.count}</span>
      <span className="kettu-side-label__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={11} />
      </span>
      {section.showRunningBadge && (
        <SidebarRunningPill
          count={runningCount}
          label={runningLabel}
          tone="subtle"
          className="kettu-bot-section-running"
        />
      )}
    </button>
  ) : (
    <div className="kettu-host-sub__btn kettu-host-sub__btn--static">
      <span className="kettu-host-sub__title">{section.title}</span>
      <span className="kettu-host-sub__empty">{t('sidebar.emptyInline')}</span>
    </div>
  )

  return (
    <div className="kettu-host-sub kettu-host-bots" role="group" aria-label={section.title}>
      <div
        className="kettu-host-sub__head kettu-host-bots__head"
        data-menu={sizeOpen || ctxOpen || undefined}
      >
        {section.collapsible ? (
          <ContextMenu
            onOpenChange={(next) => {
              setCtxOpen(next)
              if (next) setCtxMounted(true)
            }}
            onOpenChangeComplete={(next) => {
              if (!next) setCtxMounted(false)
            }}
          >
            <ContextMenuTrigger render={headerLeft} />
            {ctxMounted && <ContextMenuContent>{sizeMenuItems}</ContextMenuContent>}
          </ContextMenu>
        ) : (
          headerLeft
        )}
        <span className="kettu-host-sub__tools">
          {section.collapsible && (
            <DropdownMenu
              open={sizeOpen}
              onOpenChange={(next) => {
                setSizeOpen(next)
                if (next) setSizeMounted(true)
              }}
              onOpenChangeComplete={(next) => {
                if (!next) setSizeMounted(false)
              }}
            >
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={t('sidebar.menu.rowSize')}
                    title={t('sidebar.menu.rowSize')}
                    className="ui-as-chat-row__tool kettu-bot-size-tool"
                  />
                }
              >
                <Glyph icon={UnfoldMoreIcon} size={13} />
              </DropdownMenuTrigger>
              {sizeMounted && (
                <DropdownMenuContent align="end">{sizeMenuItems}</DropdownMenuContent>
              )}
            </DropdownMenu>
          )}
          {!away &&
            (section.empty ? (
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('sidebar.add')}
                title={t('sidebar.add')}
                onClick={() => openBotEditor(null, { hostId })}
                className="kettu-host-sub__new"
              >
                <Glyph icon={Add01Icon} size={11.5} />
                <span>{t('sidebar.newShort')}</span>
              </button>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('sidebar.add')}
                title={t('sidebar.add')}
                onClick={() => openBotEditor(null, { hostId })}
                className="ui-as-chat-row__tool kettu-host-sub__add"
              >
                <Glyph icon={Add01Icon} size={13.5} />
              </button>
            ))}
        </span>
      </div>
      {section.showList && <BotList hostId={hostId} away={away} />}
    </div>
  )
}

/** 单台电脑下的 Bot 列表，支持拖拽排序。 */
function BotList({ hostId, away }: { hostId: string | null; away: boolean }) {
  const bots = useHostBots(hostId)
  const density = useViewStore((s) => s.botDensity)
  const movable = !away && bots.length > 1
  return (
    <div className="kettu-bot-list" data-density={density}>
      <SortableList
        className="kettu-bot-rows"
        onMove={(from, to) => moveBot(hostId, bots, from, to)}
        onPress={(id) => openBot(id)}
      >
        {bots.map((bot, index) => (
          <SortableGroup key={bot.id} id={bot.id} index={index} disabled={!movable}>
            {(handleRef) => (
              <BotRow bot={bot} away={away} density={density} handleRef={handleRef} />
            )}
          </SortableGroup>
        ))}
      </SortableList>
    </div>
  )
}

const EMPTY_BOT_TREES: SessionNode[] = []

/** 独立时间叶子组件，避免每 30 秒时钟刷新带动整张 Bot 卡片重渲染。 */
const BotRowTime = memo(function BotRowTime({
  away,
  running,
  lastActivityAt,
}: {
  away: boolean
  running: boolean
  lastActivityAt: number | null
}) {
  const { t } = useTranslation('bots')
  const now = useNow()
  if (away) return null
  const text = running
    ? t('sidebar.activeNow')
    : lastActivityAt
      ? shortAgo(lastActivityAt, now)
      : null
  if (!text) return null
  return <span className="kettu-bot-row__time">{text}</span>
})

/**
 * 侧边栏单条 Bot 行：平铺两行结构，支持右键菜单、`...` 更多菜单与 `+` 一键新建对话。
 */
const BotRow = memo(function BotRow({
  bot,
  away,
  density,
  handleRef,
}: {
  bot: BotView
  away: boolean
  density: BotSidebarDensity
  handleRef: (element: Element | null) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const activeSessionId = useViewStore((s) =>
    !s.settings.open && s.main.kind === 'session' ? s.main.sessionId : null,
  )
  const viewingOwnWork = useSessionsStore((s) => {
    if (!activeSessionId) return false
    const active = s.byId[activeSessionId]
    return active?.origin === 'bot_work' && active.bot?.botId === bot.id
  })
  const current =
    useViewStore(
      (s) =>
        !s.settings.open &&
        ((s.main.kind === 'bot' && s.main.botId === bot.id) ||
          (s.main.kind === 'bot-edit' && s.main.botId === bot.id)),
    ) || viewingOwnWork
  const viewing = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'bot' && s.main.botId === bot.id,
  )
  const expanded = useViewStore((s) => s.expandedBots[bot.id] === true)
  const shownChatId = useBotsStore((s) => s.chatShown?.[bot.id] ?? null)
  const home = useBotsStore((s) => s.homes[bot.id] ?? null)
  const homeName = useOtherHost(home)?.name
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const openChats = useMemo(() => botChats(bot).filter((chat) => !chat.archived), [bot])

  // 仅订阅该 Bot 关联的开放对话会话，避免其他普通会话更新导致 Bot 卡片无谓重渲染。
  const chatSummaries = useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary> = {}
      for (const chat of openChats) {
        if (chat.sessionId) {
          const summary = s.byId[chat.sessionId]
          if (summary) map[chat.sessionId] = summary
        }
      }
      return map
    }),
  )
  const tree = useSessionsStore(
    useShallow((s) => botWorkTrees(s.byId).get(bot.id) ?? EMPTY_BOT_TREES),
  )
  const hasPendingSend = useBotsStore(
    (s) =>
      Boolean(s.pendingMain?.[bot.id]) ||
      openChats.some((chat) => Boolean(s.pendingChat?.[chat.id])),
  )
  const workflowTasks = useTasksStore(
    useShallow((s) => collectBotWorkflowTasks(bot, requests, s.summaries)),
  )
  const channels = useBotChannels(bot.id)

  const modelChoices = useAgentOptionsStore(
    (s) =>
      optionsOn(s, home)[bot.agentId]?.config?.find((option) => option.category === 'model')
        ?.choices,
  )
  const modelShort = useMemo(
    () => formatBotModelShort(bot.agentId, bot.model, agentName(bot.agentId), modelChoices),
    [bot.agentId, bot.model, modelChoices],
  )

  const liveState = useMemo(
    () =>
      resolveBotLiveSidebarState({
        bot,
        openChats,
        chatSummaries,
        workSummaries: tree.map((node) => node.summary),
        workflowTasks,
        hasPendingSend,
        away,
      }),
    [away, bot, chatSummaries, hasPendingSend, openChats, tree, workflowTasks],
  )

  const line = useMemo(
    () => botRowLine(bot, requests, undefined, liveState),
    [bot, liveState, requests],
  )
  const idleSummary = useMemo(
    () => botIdleSummary(bot, openChats, chatSummaries, requests),
    [bot, openChats, chatSummaries, requests],
  )
  const unreadState = useMemo(
    () => botUnreadState(bot, openChats, chatSummaries, viewing),
    [bot, openChats, chatSummaries, viewing],
  )
  const status = useMemo(
    () => botStatus(bot, tree, unreadState, away, liveState),
    [bot, tree, unreadState, away, liveState],
  )
  const runningSessionCount = useMemo(() => {
    const ownSummaries: Record<string, SessionSummary> = { ...chatSummaries }
    for (const node of tree) ownSummaries[node.summary.id] = node.summary
    return Math.max(
      countBotRunningSessions(bot, ownSummaries, requests, away),
      liveState.liveWorkingCount,
    )
  }, [bot, chatSummaries, tree, requests, away, liveState.liveWorkingCount])
  const showRowRunningBadge =
    !away && status.waiting === 0 && !status.failed && runningSessionCount > 0
  const openNeedsYou = () => {
    openBot(bot.id)
    openBotColumn(bot.id, 'tasks')
  }
  const lastActivityAt = useMemo(
    () => botLastActivityAt(bot, openChats, chatSummaries, requests),
    [bot, openChats, chatSummaries, requests],
  )

  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const newChatLabel = t('bots:sidebar.newChatIn', { name: bot.name })
  const hasMultipleChats = openChats.length > 1
  const showExpandPill = hasMultipleChats && density !== 'compact'
  const showSubchats = hasMultipleChats && expanded
  const orderedChats = useMemo(
    () => (showSubchats ? sortBotSidebarChats(bot, openChats, chatSummaries) : []),
    [showSubchats, bot, openChats, chatSummaries],
  )
  const defaultChatId = botDefaultChat(bot)?.id ?? null
  const activeChatId = shownChatId ?? defaultChatId ?? orderedChats[0]?.id ?? null
  // 展开子对话时选中高亮落在当前打开的子对话上，与项目会话行一致。
  const chatSelected =
    viewing && orderedChats.slice(0, MAX_EXPANDED_CHATS).some((chat) => chat.id === activeChatId)
  const avatarSize = DENSITY_AVATAR_SIZE[density]

  const menuItems =
    menuMounted || moreMounted ? (
      <BotMenuItems
        bot={bot}
        home={home}
        away={away}
        hasMultipleChats={hasMultipleChats}
        expanded={expanded}
        density={density}
        onRequestDelete={() => setDeleteOpen(true)}
      />
    ) : null

  const rowButton = (
    <button
      ref={handleRef}
      type="button"
      data-sidebar-row=""
      tabIndex={-1}
      title={bot.name}
      aria-current={current && !chatSelected ? 'page' : undefined}
      onClick={(event) => {
        // 拖拽结束在行上时会触发一次带 defaultPrevented 的点击，交由 SortableList 判定。
        if (!event.defaultPrevented) openBotSmart(bot.id, unreadState, viewing)
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreMounted(true)
          setMoreOpen(true)
        } else if (hasMultipleChats && event.key === 'ArrowRight' && !expanded) {
          event.preventDefault()
          toggleBotExpanded(bot.id)
        } else if (hasMultipleChats && event.key === 'ArrowLeft' && expanded) {
          event.preventDefault()
          toggleBotExpanded(bot.id)
        }
      }}
      className="ui-as-side__item ui-as-chat-folder kettu-bot-row__item"
    >
      <span className="kettu-bot-row__avatar-wrap">
        <BotAvatar
          avatar={bot.avatar}
          name={bot.name}
          botId={bot.id}
          size={avatarSize}
          status={liveState.effectiveStatus}
          surface="sidebar"
          className={cn(
            'kettu-bot-card__avatar',
            away && !bot.paused && 'kettu-bot-row__avatar--dim',
          )}
        />
      </span>
      <span className="kettu-bot-row__text">
        <span className="kettu-bot-row__head">
          <span className="ui-as-side__text kettu-bot-row__name">{bot.name}</span>
          <span className="kettu-bot-row__agent" title={modelShort}>
            <AgentMark agent={bot.agentId} hostId={home} size={12} className="shrink-0" />
          </span>
          {isBotPrivate(bot) && (
            <span className="kettu-bot-row__lock" title={t('bots:collab.privateMark')}>
              <Glyph icon={SquareLock01Icon} size={12} />
            </span>
          )}
          <span className="kettu-bot-row__top-end">
            <BotRowTime away={away} running={status.running} lastActivityAt={lastActivityAt} />
            {showRowRunningBadge ? (
              <SidebarRunningPill
                count={runningSessionCount}
                label={t('bots:sidebar.runningCount', { count: runningSessionCount })}
                className="ml-0"
              />
            ) : !away && status.waiting > 0 ? (
              <RowEnd empty={false}>
                <span
                  role="button"
                  tabIndex={-1}
                  data-bot-needs-dot=""
                  aria-label={t('bots:sidebar.openNeedsYou')}
                  title={t('bots:sidebar.openNeedsYou')}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    openNeedsYou()
                  }}
                  className="inline-flex cursor-pointer items-center justify-center rounded-full"
                >
                  <SessionIndicator status={status} expiring={null} />
                </span>
              </RowEnd>
            ) : (
              <RowEnd empty={!hasSessionIndicator(status, null)}>
                <SessionIndicator status={status} expiring={null} />
              </RowEnd>
            )}
          </span>
        </span>
        <BotRowSub
          home={home}
          line={line}
          idleSummary={idleSummary}
          away={away}
          homeName={homeName}
          unread={status.unread}
          onOpenNeedsYou={!away ? openNeedsYou : undefined}
        />
      </span>
    </button>
  )

  return (
    <div className="kettu-bot-card-wrap">
      <div
        className="ui-as-chat-folder-row kettu-bot-row"
        data-has-tools=""
        data-menu={moreOpen || menuOpen || undefined}
        data-away={away || undefined}
        data-expandable={showExpandPill ? '' : undefined}
      >
        <ContextMenu
          onOpenChange={(next) => {
            setMenuOpen(next)
            if (next) setMenuMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setMenuMounted(false)
          }}
        >
          <ContextMenuTrigger render={rowButton} />
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>

        {showExpandPill && (
          <button
            type="button"
            tabIndex={-1}
            aria-expanded={expanded}
            aria-label={t('bots:sidebar.toggleChats', {
              name: bot.name,
              count: openChats.length,
            })}
            title={t('bots:sidebar.toggleChats', {
              name: bot.name,
              count: openChats.length,
            })}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              toggleBotExpanded(bot.id)
            }}
            className="kettu-bot-row__expand"
          >
            <span>{t('bots:sidebar.chatCount', { count: openChats.length })}</span>
            <Glyph icon={ArrowRight01Icon} size={11} />
          </button>
        )}

        <span className="ui-as-chat-row__tools">
          <DropdownMenu
            open={moreOpen}
            onOpenChange={(next) => {
              setMoreOpen(next)
              if (next) setMoreMounted(true)
            }}
            onOpenChangeComplete={(next) => {
              if (!next) setMoreMounted(false)
            }}
          >
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('sidebar:row.moreFor', { title: bot.name })}
                  title={t('sidebar:row.more')}
                  className="ui-as-chat-row__tool"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={15} />
            </DropdownMenuTrigger>
            {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
          </DropdownMenu>
          {!away && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={newChatLabel}
              title={newChatLabel}
              onClick={() => startNewBotChat(bot.id)}
              className="ui-as-chat-row__tool"
            >
              <Glyph icon={Add01Icon} size={14} />
            </button>
          )}
        </span>
      </div>

      {showSubchats && (
        <BotSubChats
          bot={bot}
          away={away}
          openChats={openChats}
          ordered={orderedChats}
          activeChatId={activeChatId}
          chatSummaries={chatSummaries}
          requests={requests}
          channels={channels}
          viewing={viewing}
          unreadChatIds={unreadState.unreadChatIds}
        />
      )}

      {deleteOpen && (
        <Suspense fallback={null}>
          <DeleteBotDialog
            bot={bot}
            open={deleteOpen}
            onOpenChange={setDeleteOpen}
            onDeleted={() => {
              const main = useViewStore.getState().main
              if ((main.kind === 'bot' || main.kind === 'bot-edit') && main.botId === bot.id) {
                closeBotManage()
                openNewSession(null, null)
              }
            }}
          />
        </Suspense>
      )}
    </div>
  )
})

/** 卡片第二行：高可读实时状态、最新消息预览或职责摘要。 */
function BotRowSub({
  home,
  line,
  idleSummary,
  away,
  homeName,
  unread,
  onOpenNeedsYou,
}: {
  home: string | null
  line: BotLine
  idleSummary: BotIdleSummary
  away: boolean
  homeName: string | undefined
  unread: boolean
  onOpenNeedsYou?: () => void
}) {
  const { t } = useTranslation('bots')
  const lineHost =
    line.kind === 'working' ? line.host : line.kind === 'waiting-host' ? line.host : null
  const resolvedLineHostName = useResolvedHostLabel(lineHost?.hostId, lineHost?.name, home)
  const hostMark = (host: BotLineHost) => <HostIcon platform={host.platform} className="size-3" />

  if (away && homeName) {
    return (
      <span className="kettu-bot-row__sub" data-unread={unread ? '' : undefined}>
        <span className="kettu-bot-row__tag" data-tone="attention">
          {t('sidebar.line.offline', { host: homeName })}
        </span>
      </span>
    )
  }

  let content: ReactNode
  switch (line.kind) {
    case 'needs':
      content = (
        <>
          <span
            role={onOpenNeedsYou ? 'button' : undefined}
            tabIndex={onOpenNeedsYou ? -1 : undefined}
            title={onOpenNeedsYou ? t('sidebar.openNeedsYou') : undefined}
            onPointerDown={onOpenNeedsYou ? (event) => event.stopPropagation() : undefined}
            onClick={
              onOpenNeedsYou
                ? (event) => {
                    event.stopPropagation()
                    onOpenNeedsYou()
                  }
                : undefined
            }
            className={cn('kettu-bot-row__tag', onOpenNeedsYou && 'cursor-pointer hover:underline')}
            data-tone="attention"
          >
            {t('sidebar.line.needsYou')}
          </span>
          {line.title && <span className="kettu-bot-row__summary">{line.title}</span>}
        </>
      )
      break
    case 'failed':
      content = (
        <>
          <span className="kettu-bot-row__tag" data-tone="danger">
            {t('sidebar.line.failed')}
          </span>
          <span className="kettu-bot-row__summary">{line.title}</span>
        </>
      )
      break
    case 'working': {
      const label = line.title
        ? t('sidebar.line.working')
        : line.working === 0 && line.queued === 0
          ? t('sidebar.line.working')
          : [
              line.working > 0 ? t('sidebar.line.workingCount', { count: line.working }) : '',
              line.queued > 0 ? t('sidebar.line.queuedCount', { count: line.queued }) : '',
            ]
              .filter(Boolean)
              .join(' · ')
      content = (
        <>
          <span className="kettu-bot-row__tag" data-tone="strong">
            {label}
          </span>
          {line.title && <span className="kettu-bot-row__summary">{line.title}</span>}
          {line.host && (
            <span className="kettu-bot-row__host-chip">
              {hostMark(line.host)}
              <span>{resolvedLineHostName}</span>
            </span>
          )}
        </>
      )
      break
    }
    case 'waiting-host':
      content = (
        <span className="kettu-bot-row__host-chip">
          {hostMark(line.host)}
          <span>{t('sidebar.line.waitingFor', { host: resolvedLineHostName })}</span>
        </span>
      )
      break
    case 'done':
      content = (
        <>
          <span className="kettu-bot-row__tag" data-tone="strong">
            {t('sidebar.line.done')}
          </span>
          <span className="kettu-bot-row__summary">{line.title}</span>
        </>
      )
      break
    case 'paused':
      content = (
        <>
          <span className="kettu-bot-row__tag">{t('sidebar.line.paused')}</span>
          {line.finishing > 0 && (
            <span className="kettu-bot-row__summary">
              {t('sidebar.line.finishing', { count: line.finishing })}
            </span>
          )}
        </>
      )
      break
    case 'idle':
      switch (idleSummary.kind) {
        case 'preview':
          content = <span className="kettu-bot-row__summary">{idleSummary.text}</span>
          break
        case 'role':
          content = (
            <>
              <span className="kettu-bot-row__tag">{t('sidebar.line.roleTag')}</span>
              <span className="kettu-bot-row__summary">{idleSummary.text}</span>
            </>
          )
          break
        case 'private':
          content = <span className="kettu-bot-row__summary">{t('sidebar.line.private')}</span>
          break
        case 'empty':
          content = (
            <span className="kettu-bot-row__summary">
              {t('sidebar.line.emptyHint', { handle: idleSummary.handle })}
            </span>
          )
          break
      }
      break
  }

  return (
    <span className="kettu-bot-row__sub" data-unread={unread ? '' : undefined}>
      {content}
    </span>
  )
}

/** 单 Bot 展开后的子对话快捷树：每条对话独立展示状态标，并支持右键与悬浮 `...` 统一菜单。 */
function BotSubChats({
  bot,
  away,
  openChats,
  ordered,
  activeChatId,
  chatSummaries,
  requests,
  channels,
  viewing,
  unreadChatIds,
}: {
  bot: BotView
  away: boolean
  openChats: readonly BotChat[]
  ordered: readonly BotChat[]
  activeChatId: string | null
  chatSummaries: Record<string, SessionSummary>
  requests: readonly BotRequest[]
  channels: readonly BotChannelView[]
  viewing: boolean
  unreadChatIds: ReadonlySet<string>
}) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const setDefaultChat = useBotsStore((s) => s.setDefaultChat)
  const pendingMain = useBotsStore((s) => Boolean(s.pendingMain?.[bot.id]))
  const pendingChat = useBotsStore((s) => s.pendingChat)
  const [renameTarget, setRenameTarget] = useState<BotChat | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)

  const defaultChat = botDefaultChat(bot)
  const visible = ordered.slice(0, MAX_EXPANDED_CHATS)
  const hiddenCount = ordered.length - visible.length

  const titleOf = (chat: BotChat) => {
    const summary = chat.sessionId ? chatSummaries[chat.sessionId] : undefined
    return chat.title || (summary ? sessionTitle(summary) : t('chats.untitled'))
  }

  const handleArchive = async (target: BotChat) => {
    const wasDefault = isBotDefaultChat(bot, target)
    const isEmpty = target.sessionId === null
    const title = titleOf(target)
    try {
      const updated = await archiveChat(bot.id, target.id)
      // 空对话直接静默关闭，避免多余提示。
      if (isEmpty) return
      const nextDefault = wasDefault ? botDefaultChat(updated) : null
      const message =
        wasDefault && nextDefault && nextDefault.sessionId !== null
          ? t('chats.archivedDefaultToast', { title, next: titleOf(nextDefault) })
          : t('chats.archivedToast', { title })
      toast(
        message,
        {
          label: t('chats.archivedUndo'),
          onClick: () =>
            void restoreChat(bot.id, target.id).catch((error: unknown) =>
              toast(errorMessage(error), undefined, { tone: 'warning' }),
            ),
        },
        { icon: Archive01Icon },
      )
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  const handleSetDefault = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await setDefaultChat(bot.id, target.id)
      toast(t('chats.setDefaultDone', { title }), undefined, { icon: Home01Icon })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  // 预计算每个对话关联的运行中/待审批工作请求，便于子对话行显示精准状态标。
  const chatReqState = useMemo(() => {
    const waiting = new Set<string>()
    const working = new Set<string>()
    for (const reply of bot.channelReplies ?? []) waiting.add(reply.chatId)
    for (const req of requests) {
      if (req.archivedAt !== null) continue
      const sid = botRequestChatSession(bot, req)
      const matched = openChats.find((c) => c.sessionId !== null && c.sessionId === sid)
      if (!matched) continue
      if (req.status === 'waiting_user') waiting.add(matched.id)
      else if (BOT_WORKING_STATUSES.has(req.status)) working.add(matched.id)
    }
    return { waiting, working }
  }, [bot, openChats, requests])

  return (
    <>
      <div className="kettu-bot-subchats" role="group" aria-label={t('chats.strip')}>
        {visible.map((chat) => {
          const summary = chat.sessionId ? chatSummaries[chat.sessionId] : undefined
          const title = titleOf(chat)
          const isDefault = defaultChat?.id === chat.id
          const selected = viewing && activeChatId === chat.id
          const isWaiting = (summary?.permissionCount ?? 0) > 0 || chatReqState.waiting.has(chat.id)
          const isPending = Boolean(pendingChat?.[chat.id]) || (isDefault && pendingMain)
          const isRunning =
            isPending ||
            summary?.status === 'running' ||
            summary?.status === 'starting' ||
            summary?.status === 'awaiting_permission' ||
            chatReqState.working.has(chat.id)
          const isUnread = !selected && unreadChatIds.has(chat.id)
          const at = Math.max(chat.updatedAt, summary?.lastTurn?.endedAt ?? summary?.updatedAt ?? 0)
          const channelView = chat.channel
            ? channels.find((item) => item.channelKey === chat.channel!.channelKey)
            : undefined

          return (
            <BotSubChatRow
              key={chat.id}
              botId={bot.id}
              chat={chat}
              title={title}
              isDefault={isDefault}
              openChatCount={openChats.length}
              away={away}
              selected={selected}
              isWaiting={isWaiting}
              isRunning={isRunning}
              isUnread={isUnread}
              at={at}
              now={now}
              channelView={channelView}
              onRename={() => setRenameTarget(chat)}
              onSetDefault={() => void handleSetDefault(chat)}
              onArchive={() => void handleArchive(chat)}
              onRequestDelete={() => setDeleteTarget(chat)}
            />
          )
        })}
        {hiddenCount > 0 && (
          <button
            type="button"
            tabIndex={-1}
            onClick={() => openBot(bot.id)}
            className="kettu-bot-subchat kettu-bot-subchat--more"
          >
            <span className="kettu-bot-subchat__title">
              {t('sidebar.moreChats', { count: hiddenCount })}
            </span>
          </button>
        )}
      </div>

      {(renameTarget !== null || deleteTarget !== null) && (
        <BotSubChatDialogs
          bot={bot}
          chatSummaries={chatSummaries}
          renameTarget={renameTarget}
          deleteTarget={deleteTarget}
          onCloseRename={() => setRenameTarget(null)}
          onCloseDelete={() => setDeleteTarget(null)}
          onArchive={handleArchive}
        />
      )}
    </>
  )
}

/** 展开子对话树的单行：对齐普通会话行，支持右键菜单与悬停 `...` 菜单。 */
function BotSubChatRow({
  botId,
  chat,
  title,
  isDefault,
  openChatCount,
  away,
  selected,
  isWaiting,
  isRunning,
  isUnread,
  at,
  now,
  channelView,
  onRename,
  onSetDefault,
  onArchive,
  onRequestDelete,
}: {
  botId: string
  chat: BotChat
  title: string
  isDefault: boolean
  openChatCount: number
  away: boolean
  selected: boolean
  isWaiting: boolean
  isRunning: boolean
  isUnread: boolean
  at: number
  now: number
  channelView: BotChannelView | undefined
  onRename: () => void
  onSetDefault: () => void
  onArchive: () => void
  onRequestDelete: () => void
}) {
  const { t } = useTranslation('sidebar')
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)

  const menuItems =
    menuMounted || moreMounted ? (
      <BotSubChatMenuItems
        chat={chat}
        isDefault={isDefault}
        openChatCount={openChatCount}
        away={away}
        onRename={onRename}
        onSetDefault={onSetDefault}
        onArchive={onArchive}
        onRequestDelete={onRequestDelete}
      />
    ) : null

  const rowButton = (
    <button
      type="button"
      tabIndex={-1}
      title={title}
      aria-current={selected ? 'page' : undefined}
      onClick={() => {
        useBotsStore.getState().showChat(botId, chat.id)
        openBot(botId)
      }}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreMounted(true)
          setMoreOpen(true)
        }
      }}
      className="kettu-bot-subchat"
    >
      <span className="kettu-bot-subchat__icon" aria-hidden>
        {chat.channel ? (
          <ChannelMark channel={channelView} size={13} />
        ) : (
          <Glyph icon={isDefault ? Home01Icon : BubbleChatIcon} size={13} />
        )}
      </span>
      <span className="kettu-bot-subchat__title">{title}</span>
      <span className="kettu-bot-subchat__end">
        {isWaiting ? (
          <span className="kettu-bot-subchat__dot kettu-bot-subchat__dot--attention" />
        ) : isRunning ? (
          <TurnDots phase="working" />
        ) : isUnread ? (
          <span className="kettu-bot-subchat__dot kettu-bot-subchat__dot--unread" />
        ) : at > 0 ? (
          <span className="kettu-bot-subchat__time">{shortAgo(at, now)}</span>
        ) : null}
      </span>
    </button>
  )

  return (
    <div className="kettu-bot-subchat-row" data-menu={moreOpen || menuOpen || undefined}>
      <ContextMenu
        onOpenChange={(next) => {
          setMenuOpen(next)
          if (next) setMenuMounted(true)
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setMenuMounted(false)
        }}
      >
        <ContextMenuTrigger render={rowButton} />
        {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
      </ContextMenu>
      <span className="kettu-bot-subchat__tools">
        <DropdownMenu
          open={moreOpen}
          onOpenChange={(next) => {
            setMoreOpen(next)
            if (next) setMoreMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setMoreMounted(false)
          }}
        >
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('row.moreFor', { title })}
                title={t('row.more')}
                className="ui-as-chat-row__tool"
              />
            }
          >
            <Glyph icon={MoreHorizontalIcon} size={14} />
          </DropdownMenuTrigger>
          {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
        </DropdownMenu>
      </span>
    </div>
  )
}
