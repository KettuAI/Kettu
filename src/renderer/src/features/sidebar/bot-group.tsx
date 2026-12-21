// 侧边栏 Bots 分区：单机视图中独立置于项目列表上方，多机视图中置于每台电脑项目上方。
// 每条 Bot 为与会话行一致的平铺两行结构，右键与 `...` 菜单完全对齐 ProjectMenuItems 视觉规范。

import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  Archive01Icon,
  ArrowRight01Icon,
  Home01Icon,
  InboxDownloadIcon,
  MoreHorizontalIcon,
  SquareLock01Icon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { hostOfScopedBotId } from '@shared/bot-sidebar-dedupe'
import {
  collectBotWorkflowTasks,
  countVisibleRunningBotChats,
  resolveBotLiveSidebarState,
  resolveBotRowRunningHeader,
} from '@shared/bot-sidebar-state'
import { reorderGlobalBotOrder, resolveGlobalNewBotTarget } from '@shared/sidebar-bots'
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
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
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
import { BotAvatar, type BotAvatarSize } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { compactAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostPlatform } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { openBotColumn } from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import {
  isHostOnline,
  useOtherHost,
  useOtherHosts,
  useResolvedHostLabel,
} from '@renderer/stores/hosts'
import {
  botWorkTrees,
  sessionTitle,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openImportBotDialog } from '@renderer/stores/import-bot'
import {
  botsGroupKey,
  closeBotManage,
  GLOBAL_BOTS_GROUP,
  isBotsGroupOpen,
  isGlobalBotsGroupOpen,
  openBot,
  openBotEditor,
  openNewSession,
  setBotDensity,
  THIS_COMPUTER,
  toggleBotExpanded,
  toggleBotsGroup,
  toggleGlobalBotsGroup,
  useViewStore,
  type BotSidebarDensity,
} from '@renderer/stores/view'
import { countBotRunningSessions, shouldShowBotsSectionRunningBadge } from './bot-group-model'
import {
  useGlobalBots,
  useGlobalBotsRunningCount,
  useHostBots,
  useHostBotsRunningCount,
} from './bot-group-hooks'
import {
  BotMenuItems,
  BotSizeMenuItems,
  BotSubChatDialogs,
  BotSubChatMenuItems,
  SidebarBotsMenu,
} from './bot-menu'
import { startNewBotChat } from './bot-menu-model'
import { useHostLabel } from './host-label'
import { RemoteHostPill } from './host-pill'
import { resolveRemoteHostPill, showsHostAcrossHosts } from './host-pill-model'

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
import { hasSessionIndicator } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SortableGroup, SortableList } from './sortable-list'
import { TreeLine } from './tree-line'

/** The most chats an open Bot lists, the main chat among them; a last row links to the rest. */
const MAX_EXPANDED_CHATS = 6

/** The chats' tree line hangs from the avatar's centre, which the stylesheet sets per density. */
const CHATS_TREE_LEFT = 'var(--bot-tree-x)'

/** 各行尺寸档位下与两行文字总高度严格对齐的头像边长（S 32 / M 38 / L 44）。 */
const DENSITY_AVATAR_SIZE: Record<BotSidebarDensity, BotAvatarSize> = {
  compact: 32,
  comfortable: 38,
  detailed: 44,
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

/** Updates the cross-host drag order for `global` Bots placement on this device. */
function moveGlobalBot(visibleIds: readonly string[], from: number, to: number): void {
  useViewStore.setState((s) => ({
    globalBotOrder: reorderGlobalBotOrder(s.globalBotOrder, visibleIds, from, to),
  }))
}

function HostPickerMenuItem({ hostId, onSelect }: { hostId: string | null; onSelect: () => void }) {
  const other = useOtherHost(hostId)
  const label = useHostLabel(hostId)
  const system = hostId === null ? hostPlatform() : (other?.platform ?? 'linux')
  return (
    <DropdownMenuItem onClick={onSelect}>
      <HostIcon platform={system} className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </DropdownMenuItem>
  )
}

/**
 * "New Bot" trigger for multi-host global Bot headers: opens a small host picker when more than
 * one shown host is online, creates directly on the only online host when one is online, and hides
 * when no shown host is online.
 */
export function NewBotHostPickerButton({
  hosts,
  buttonClassName,
  align = 'start',
  withTooltip = false,
  onOpenChange,
}: {
  hosts: readonly (string | null)[]
  buttonClassName: string
  align?: 'start' | 'end'
  withTooltip?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('bots')
  const others = useOtherHosts()
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const target = useMemo(() => {
    const byId = new Map(others.map((host) => [host.id, host]))
    return resolveGlobalNewBotTarget(hosts, (hostId) =>
      hostId === null ? true : isHostOnline(byId.get(hostId)?.connection ?? { state: 'offline' }),
    )
  }, [hosts, others])

  if (target.kind === 'none') return null

  const label = t('sidebar.add')

  if (target.kind === 'direct') {
    const button = (
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        title={withTooltip ? undefined : label}
        onClick={() => openBotEditor(null, { hostId: target.hostId })}
        className={buttonClassName}
      >
        <Glyph icon={Add01Icon} size={14} />
      </button>
    )
    if (!withTooltip) return button
    return (
      <Tooltip>
        <TooltipTrigger delay={400} render={button} />
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setMounted(true)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={label}
            title={label}
            className={buttonClassName}
          />
        }
      >
        <Glyph icon={Add01Icon} size={14} />
      </DropdownMenuTrigger>
      {mounted && (
        <DropdownMenuContent align={align}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('sidebar.newOnHostTitle')}</DropdownMenuLabel>
            {target.hostIds.map((hostId) => (
              <HostPickerMenuItem
                key={hostId ?? THIS_COMPUTER}
                hostId={hostId}
                onSelect={() => openBotEditor(null, { hostId })}
              />
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

/** 筛选点击卡片时应落入的对话：若存在未读对话且当前未查看，自动跳至最新未读对话。 */
function openBotSmart(botId: string, unreadState: BotUnreadState, viewing: boolean): void {
  if (!viewing && unreadState.latestUnreadChatId) {
    useBotsStore.getState().showChat(botId, unreadState.latestUnreadChatId)
  }
  openBot(botId)
}

/**
 * Collapsible Bots section header for single-host and global views: collapse toggle, running
 * indicator, hover/context row-size and placement menu, and New Bot action.
 */
function BotsSectionHeader({
  label,
  open,
  runningCount,
  showSizeControl,
  showPlacementControl = false,
  density,
  groupKey,
  onToggle,
  importControl,
  addControl,
  menuActive = false,
}: {
  label: string
  open: boolean
  runningCount: number
  showSizeControl: boolean
  showPlacementControl?: boolean
  density: BotSidebarDensity
  groupKey: string
  onToggle: () => void
  importControl?: ReactNode
  addControl?: ReactNode
  menuActive?: boolean
}) {
  const { t } = useTranslation('bots')
  const [sizeOpen, setSizeOpen] = useState(false)
  const [sizeMounted, setSizeMounted] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  const showHeaderMenu = showSizeControl || showPlacementControl
  const headerMenuItems =
    sizeMounted || ctxMounted ? (
      <>
        {showSizeControl && <BotSizeMenuItems value={density} onChange={setBotDensity} />}
        {showSizeControl && showPlacementControl && <DropdownMenuSeparator />}
        {showPlacementControl && <SidebarBotsMenu />}
      </>
    ) : null
  const headerToolLabel = showSizeControl ? t('sidebar.menu.rowSize') : t('sidebar.placementLabel')
  const showRunningBadge = shouldShowBotsSectionRunningBadge({ open, runningCount })
  const runningLabel = showRunningBadge ? t('sidebar.runningCount', { count: runningCount }) : ''

  const headerButton = (
    <button
      type="button"
      data-sidebar-row=""
      data-bots-group-toggle={groupKey}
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
        <span
          role="img"
          aria-label={runningLabel}
          title={runningLabel}
          className="kettu-bot-section-running ml-auto grid size-4 shrink-0 place-items-center"
        >
          <TurnDots phase="working" />
        </span>
      )}
    </button>
  )

  return (
    <div
      className="kettu-host-head kettu-bots-head"
      data-menu={sizeOpen || ctxOpen || menuActive || undefined}
    >
      {showHeaderMenu ? (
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
          {ctxMounted && <ContextMenuContent>{headerMenuItems}</ContextMenuContent>}
        </ContextMenu>
      ) : (
        headerButton
      )}
      {showHeaderMenu && (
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
                aria-label={headerToolLabel}
                title={headerToolLabel}
                className="ui-as-chat-row__tool kettu-bot-size-tool"
              />
            }
          >
            <Glyph icon={showSizeControl ? UnfoldMoreIcon : MoreHorizontalIcon} size={14} />
          </DropdownMenuTrigger>
          {sizeMounted && (
            <DropdownMenuContent align="start">{headerMenuItems}</DropdownMenuContent>
          )}
        </DropdownMenu>
      )}
      {importControl}
      {addControl}
    </div>
  )
}

/**
 * 单主机视图下位于项目列表上方的 Bots 分区：支持折叠、对齐 Pinned 的悬停行尺寸菜单（含右键）及新建 Bot。
 */
export const BotsGroup = memo(function BotsGroup({
  hostId = null,
  away = false,
}: {
  hostId?: string | null
  away?: boolean
}) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const botCount = useHostBots(hostId, away).length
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
        density={density}
        groupKey={botsGroupKey(hostId)}
        onToggle={() => toggleBotsGroup(hostId)}
        importControl={
          !away ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('sidebar.importBot')}
              title={t('sidebar.importBot')}
              onClick={() => openImportBotDialog(hostId)}
              className="ui-as-chat-row__tool kettu-import-bot"
            >
              <Glyph icon={InboxDownloadIcon} size={14} />
            </button>
          ) : undefined
        }
        addControl={
          !away ? (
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
          ) : undefined
        }
      />
      {open && <BotList hostId={hostId} away={away} />}
    </section>
  )
})

/**
 * Multi-host global Bots section placed above Needs you when `appearance.sidebarBots === 'global'`:
 * merges Bots of all shown hosts with cross-host ordering, RemoteHostPill on remote rows, and
 * host-aware New Bot creation.
 */
export const GlobalBotsGroup = memo(function GlobalBotsGroup({
  hosts,
  away,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
}) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const entries = useGlobalBots(hosts, away)
  const runningCount = useGlobalBotsRunningCount(hosts, away)
  const density = useViewStore((s) => s.botDensity)
  const open = useViewStore((s) => isGlobalBotsGroupOpen(s.collapsedProjects))
  const others = useOtherHosts()
  const importTargetHost = useMemo(() => {
    const byId = new Map(others.map((host) => [host.id, host]))
    return resolveGlobalNewBotTarget(hosts, (hostId) =>
      hostId === null ? true : isHostOnline(byId.get(hostId)?.connection ?? { state: 'offline' }),
    )
  }, [hosts, others])
  const [addOpen, setAddOpen] = useState(false)
  if (!loaded) return null
  const label = t('sidebar.section')

  return (
    <section aria-label={label} className="ui-as-side__group">
      <BotsSectionHeader
        label={label}
        open={open}
        runningCount={runningCount}
        showSizeControl={entries.length > 0}
        showPlacementControl={showsHostAcrossHosts(hosts)}
        density={density}
        groupKey={GLOBAL_BOTS_GROUP}
        onToggle={toggleGlobalBotsGroup}
        menuActive={addOpen}
        importControl={
          importTargetHost.kind !== 'none' ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('sidebar.importBot')}
              title={t('sidebar.importBot')}
              onClick={() =>
                openImportBotDialog(
                  importTargetHost.kind === 'direct'
                    ? importTargetHost.hostId
                    : (importTargetHost.hostIds[0] ?? null),
                )
              }
              className="ui-as-chat-row__tool kettu-import-bot"
            >
              <Glyph icon={InboxDownloadIcon} size={14} />
            </button>
          ) : undefined
        }
        addControl={
          <NewBotHostPickerButton
            hosts={hosts}
            buttonClassName="ui-as-chat-row__tool kettu-add-project"
            onOpenChange={setAddOpen}
          />
        }
      />
      {open && <GlobalBotList hosts={hosts} away={away} />}
    </section>
  )
})

/** Merged cross-host Bot list for global placement, supporting local cross-host drag ordering. */
export function GlobalBotList({
  hosts,
  away,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
}) {
  const entries = useGlobalBots(hosts, away)
  const density = useViewStore((s) => s.botDensity)
  const showHost = showsHostAcrossHosts(hosts)
  const movable = entries.length > 1
  return (
    <div className="kettu-bot-list" data-density={density}>
      <SortableList
        className="kettu-bot-rows"
        onMove={(from, to) =>
          moveGlobalBot(
            entries.map((entry) => entry.bot.id),
            from,
            to,
          )
        }
        onPress={(id) => openBot(id)}
      >
        {entries.map((entry, index) => (
          <SortableGroup key={entry.bot.id} id={entry.bot.id} index={index} disabled={!movable}>
            {(handleRef) => (
              <BotRow
                bot={entry.bot}
                hostId={entry.hostId}
                away={entry.away}
                showHost={showHost}
                density={density}
                handleRef={handleRef}
              />
            )}
          </SortableGroup>
        ))}
      </SortableList>
    </div>
  )
}

/** A host's Bots under its heading in the all-hosts view, with no heading of their own. */
export const HostBots = memo(function HostBots({
  hostId,
  away,
}: {
  hostId: string | null
  away: boolean
}) {
  const loaded = useBotsStore((s) => s.loaded)
  const botCount = useHostBots(hostId, away).length
  if (!loaded || botCount === 0) return null
  return <BotList hostId={hostId} away={away} />
})

/** 单台电脑下的 Bot 列表，支持拖拽排序。 */
export function BotList({ hostId, away }: { hostId: string | null; away: boolean }) {
  const bots = useHostBots(hostId, away)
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
              <BotRow
                bot={bot}
                hostId={hostId}
                away={away}
                density={density}
                handleRef={handleRef}
              />
            )}
          </SortableGroup>
        ))}
      </SortableList>
    </div>
  )
}

const EMPTY_BOT_TREES: SessionNode[] = []

function subscribeViewAndSessions(listener: () => void): () => void {
  const unsubView = useViewStore.subscribe(listener)
  const unsubSessions = useSessionsStore.subscribe(listener)
  return () => {
    unsubView()
    unsubSessions()
  }
}

/** 独立时间叶子组件，避免每 30 秒时钟刷新带动整张 Bot 卡片重渲染。 */
const BotRowTime = memo(function BotRowTime({
  away,
  lastActivityAt,
}: {
  away: boolean
  lastActivityAt: number | null
}) {
  useTranslation('common')
  const now = useNow()
  if (away || !lastActivityAt) return null
  return <span className="kettu-bot-row__time">{compactAgo(lastActivityAt, now)}</span>
})

/**
 * 侧边栏单条 Bot 行：平铺两行结构，支持右键菜单、`...` 更多菜单与 `+` 一键新建对话。
 */
const BotRow = memo(function BotRow({
  bot,
  hostId,
  away,
  showHost = false,
  density,
  handleRef,
}: {
  bot: BotView
  hostId?: string | null
  away: boolean
  showHost?: boolean
  density: BotSidebarDensity
  handleRef: (element: Element | null) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const getCurrent = useCallback((): boolean => {
    const view = useViewStore.getState()
    if (view.settings.open) return false
    if (view.main.kind === 'bot' || view.main.kind === 'bot-edit') return view.main.botId === bot.id
    if (view.main.kind !== 'session') return false
    const active = useSessionsStore.getState().byId[view.main.sessionId]
    return active?.origin === 'bot_work' && active.bot?.botId === bot.id
  }, [bot.id])
  const current = useSyncExternalStore(subscribeViewAndSessions, getCurrent, getCurrent)
  const viewing = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'bot' && s.main.botId === bot.id,
  )
  const expanded = useViewStore((s) => s.expandedBots[bot.id] === true)
  const shownChatId = useBotsStore((s) => s.chatShown?.[bot.id] ?? null)
  const storedHome = useBotsStore((s) => s.homes[bot.id] ?? null)
  const home = hostId !== undefined ? hostId : (hostOfScopedBotId(bot.id) ?? storedHome)
  const otherHost = useOtherHost(home)
  const homeName = otherHost?.name
  const remoteHostPill = resolveRemoteHostPill({
    showHost,
    hostId: home,
    remoteHost: otherHost,
    away,
  })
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
  const pendingMain = useBotsStore((s) => Boolean(s.pendingMain?.[bot.id]))
  const pendingChat = useBotsStore(
    useShallow((s) => {
      const map: Record<string, boolean> = {}
      for (const chat of openChats) {
        if (s.pendingChat?.[chat.id]) map[chat.id] = true
      }
      return map
    }),
  )
  const hasPendingSend = pendingMain || Object.keys(pendingChat).length > 0
  const workflowTasks = useTasksStore(
    useShallow((s) => collectBotWorkflowTasks(bot, requests, s.summaries)),
  )
  const channels = useBotChannels(bot.id)

  const { providers: hostProviders } = useHostModelProviders(home)
  const modelChoices = useAgentOptionsStore(
    (s) =>
      optionsOn(s, home)[bot.agentId]?.config?.find((option) => option.category === 'model')
        ?.choices,
  )
  const modelShort = useMemo(
    () =>
      formatBotModelShort(
        bot.agentId,
        bot.model,
        agentName(bot.agentId),
        modelChoices,
        hostProviders,
      ),
    [bot.agentId, bot.model, modelChoices, hostProviders],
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
    () => botRowLine(bot, requests, undefined, liveState, home),
    [bot, home, liveState, requests],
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
  const visibleChats = useMemo(() => orderedChats.slice(0, MAX_EXPANDED_CHATS), [orderedChats])
  const defaultChatId = botDefaultChat(bot)?.id ?? null
  const activeChatId = shownChatId ?? defaultChatId ?? orderedChats[0]?.id ?? null
  const visibleRunningChatCount = useMemo(
    () =>
      showSubchats
        ? countVisibleRunningBotChats({
            openChats,
            visibleChats,
            chatSummaries,
            defaultChatId,
            pendingMain,
            pendingChatIds: pendingChat,
            away,
          })
        : 0,
    [
      showSubchats,
      openChats,
      visibleChats,
      chatSummaries,
      defaultChatId,
      pendingMain,
      pendingChat,
      away,
    ],
  )
  const headerRunning = useMemo(
    () =>
      resolveBotRowRunningHeader({
        away,
        paused: bot.paused,
        showSubchats,
        running: status.running,
        totalRunningCount: runningSessionCount,
        visibleRunningChatCount,
      }),
    [away, bot.paused, showSubchats, status.running, runningSessionCount, visibleRunningChatCount],
  )
  const headerIndicatorStatus = useMemo(() => {
    if (headerRunning.suppressRunningIndicator) {
      return { ...status, running: false, starting: false }
    }
    if (headerRunning.hasUnshownRunning && !status.running) {
      return { ...status, running: true }
    }
    return status
  }, [headerRunning.hasUnshownRunning, headerRunning.suppressRunningIndicator, status])
  // 展开子对话时选中高亮落在当前打开的子对话上，与项目会话行一致。
  const chatSelected = viewing && visibleChats.some((chat) => chat.id === activeChatId)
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
      data-kettu-slot="sidebar-item"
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
            {remoteHostPill && <RemoteHostPill host={remoteHostPill} />}
            {!headerRunning.hideTimeText && (
              <BotRowTime away={away} lastActivityAt={lastActivityAt} />
            )}
            {!away && status.waiting > 0 ? (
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
              <RowEnd empty={!hasSessionIndicator(headerIndicatorStatus, null)}>
                <SessionIndicator status={headerIndicatorStatus} expiring={null} />
              </RowEnd>
            )}
          </span>
        </span>
        <BotRowSub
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
          home={home}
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
  line,
  idleSummary,
  away,
  homeName,
  unread,
  onOpenNeedsYou,
}: {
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
  // `lineHost.hostId` comes from renderer-stored `BotRequest.targetHostId` (`seenFrom`-translated),
  // where `null` always means this computer rather than the Bot's remote home host.
  const resolvedLineHostName = useResolvedHostLabel(lineHost?.hostId, lineHost?.name)
  const hostMark = (host: BotLineHost) => <HostIcon platform={host.platform} className="size-3" />

  if (away && homeName) {
    return (
      <span className="kettu-bot-row__sub" data-unread={unread ? '' : undefined}>
        <span className="kettu-bot-row__tag" data-tone="warning">
          {t('sidebar.line.offline', { host: homeName })}
        </span>
      </span>
    )
  }

  let content: ReactNode
  // The ready hint after the handle drops as a whole when line 2 is too narrow for it.
  let fit = false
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
          fit = true
          content = (
            <>
              <span className="kettu-bot-row__summary">@{idleSummary.handle}</span>
              <span className="kettu-bot-row__summary">{t('sidebar.line.readyHint')}</span>
            </>
          )
          break
      }
      break
  }

  return (
    <span
      className="kettu-bot-row__sub"
      data-unread={unread ? '' : undefined}
      data-fit={fit ? '' : undefined}
    >
      {content}
    </span>
  )
}

/**
 * A Bot's chats on a tree line from its avatar, the main chat first: each shows its own status,
 * and has the same context and hover `...` menu.
 */
function BotSubChats({
  bot,
  home,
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
  home: string | null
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
      const sid =
        req.status === 'waiting_user'
          ? (req.escalatedSessionId ?? botRequestChatSession(bot, req))
          : botRequestChatSession(bot, req)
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
        {visible.map((chat, index) => {
          const summary = chat.sessionId ? chatSummaries[chat.sessionId] : undefined
          const isDefault = defaultChat?.id === chat.id
          // The main chat goes by its role unless it was given a name.
          const title = isDefault ? chat.title || t('chats.main') : titleOf(chat)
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
              agentId={bot.agentId}
              hostId={home}
              chat={chat}
              title={title}
              isDefault={isDefault}
              last={index === visible.length - 1 && hiddenCount === 0}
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
          <div className="kettu-bot-subchat-row">
            <TreeLine last left={CHATS_TREE_LEFT} />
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
          </div>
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

/** One chat on the Bot's tree line, aligned with session rows, with context and hover menus. */
function BotSubChatRow({
  botId,
  agentId,
  hostId,
  chat,
  title,
  isDefault,
  last,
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
  agentId: AgentId
  hostId: string | null
  chat: BotChat
  title: string
  isDefault: boolean
  /** The tree line turns here and stops: the last row of the list. */
  last: boolean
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
        ) : isDefault ? (
          <Glyph icon={Home01Icon} size={13} />
        ) : (
          <AgentMark agent={agentId} hostId={hostId} size={13} />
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
          <span className="kettu-bot-subchat__time">{compactAgo(at, now)}</span>
        ) : null}
      </span>
    </button>
  )

  return (
    <div className="kettu-bot-subchat-row" data-menu={moreOpen || menuOpen || undefined}>
      <TreeLine last={last} left={CHATS_TREE_LEFT} />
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
