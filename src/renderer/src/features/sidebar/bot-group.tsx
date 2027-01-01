// 侧边栏 Bots 分区：单机视图中独立置于项目列表上方，多机视图中置于每台电脑项目上方。
// 每条 Bot 为与会话行一致的平铺两行结构，右键与 `...` 菜单完全对齐 ProjectMenuItems 视觉规范。

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  Home01Icon,
  MoreHorizontalIcon,
  SquareLock01Icon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { SessionSummary } from '@shared/agent-host'
import type { BotOpenWork } from '@shared/bot-open-work'
import { botChatCount } from '@shared/bot-paging'
import { hostOfScopedBotId } from '@shared/bot-sidebar-dedupe'
import {
  collectBotWorkflowTasks,
  countVisibleRunningBotChats,
  isLiveWorkRunning,
  resolveBotLiveSidebarState,
  resolveBotRowRunningHeader,
} from '@shared/bot-sidebar-state'
import {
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
import { canStartChat, EXTERNAL_NAMES, externalPlace } from '@shared/external-bots'
import { botChatDraftId } from '@shared/sidebar-drafts'
import { sortPinnedEntries } from '@shared/sidebar-pin-model'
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
import { chatTitleText } from '@renderer/features/bots/chat-titles'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { useOpenWork, useSidebarOpenWork } from '@renderer/features/bots/use-bot-open-work'
import { useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { compactAgo } from '@renderer/lib/format'
import { errorMessage, rawBotId } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { opens } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { MenuPress, ThemedControl } from '@renderer/features/theme-components/themed-control'
import { agentName } from '@renderer/stores/agents'
import { openBotColumn } from '@renderer/stores/bot-panel'
import {
  unacknowledgedBotInterruptions,
  useBotTaskDismissals,
} from '@renderer/stores/bot-task-dismissals'
import { pinnedBotOrder, useProjectsStore } from '@renderer/stores/projects'
import { useBotGroupsStore } from '@renderer/stores/bot-groups'
import {
  moveListedBotChat,
  showAllBotChats,
  useBotChatListStore,
} from '@renderer/stores/bot-chat-list'
import { botIdOfSession, loadAllBotChats } from '@renderer/stores/bot-pages'
import { botEmptyStartKey, requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useOtherHost, useResolvedHostLabel } from '@renderer/stores/hosts'
import { botWorkTrees, useSessionsStore, type SessionNode } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  botsGroupKey,
  closeBotManage,
  GLOBAL_BOTS_GROUP,
  isBotsGroupOpen,
  isGlobalBotsGroupOpen,
  openBot,
  openBotEditor,
  openNewSession,
  toggleBotExpanded,
  toggleBotsGroup,
  toggleGlobalBotsGroup,
  useViewStore,
} from '@renderer/stores/view'
import { archivedChatToast } from './archive-toast'
import { countBotRunningSessions } from './bot-group-model'
import {
  isBotHostPinned,
  isBotInTopPinned,
  useBotImportHost,
  useGlobalBots,
  useHiddenPausedHoldsCurrent,
  useHostBots,
  useInGroupOrder,
  useNewBotTarget,
} from './bot-group-hooks'
import { BotFoldAvatars, BotHeadMenuItems, BotHeadMoreButton } from './bot-head'
import { BotSubChatRow } from './bot-chat-row'
import { BotMenuItems, BotSubChatDialogs } from './bot-menu'
import { startNewBotChat } from './bot-menu-model'
import { BotWorkRows } from './bot-work-rows'
import { DraftTag } from './draft-tag'
import { SidebarBotList, type RenderBotRow } from './sidebar-bot-list'
import { RemoteHostPill } from './host-pill'
import { NewBotHostPickerButton, NewBotSlot } from './new-bot-button'
import { resolveRemoteHostPill } from './host-pill-model'

const DeleteBotDialog = lazyPart(() =>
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
import { botWorkStatus, hasSessionIndicator, joinBackground, pendingBackground } from './row-status'
import { useOpenWorkMark } from './open-work-mark'
import { SubagentBadge } from './subagent-badge'
import { useBadgeSubagents, waitsOf } from './use-badge-subagents'
import { useSessionPrefetch } from './use-hover-prefetch'
import { ThemedRowMenu } from './themed-row-menu'
import { statusFields } from './themed-rows'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SortableGroup, SortableList } from './sortable-list'
import { SidebarFold } from './sidebar-fold'
import { TreeLine } from './tree-line'
import { RowHostName } from './row-host-name'

/** The most chats an open Bot lists, the main chat among them, until its last row shows them all. */
const MAX_EXPANDED_CHATS = 6

/** The chats' tree line hangs from the avatar's centre, which the stylesheet sets. */
const CHATS_TREE_LEFT = 'var(--bot-tree-x)'

/** As tall as a row's two lines of text: 19 + 2 + 17. */
const BOT_ROW_AVATAR_SIZE = 38

/** 筛选点击卡片时应落入的对话：若存在未读对话且当前未查看，自动跳至最新未读对话。 */
function openBotSmart(botId: string, unreadState: BotUnreadState, viewing: boolean): void {
  if (!viewing && unreadState.latestUnreadChatId) {
    useBotsStore.getState().showChat(botId, unreadState.latestUnreadChatId)
  }
  openBot(botId)
}

/**
 * A Bot section's heading in the classic sidebar: its name and count fold it, and folded a row
 * of avatars follows them. Its More menu (also its context menu) and New Bot fade in at its end.
 */
function BotsSectionHeader({
  label,
  open,
  entries,
  groupKey,
  onToggle,
  importHost,
  hosts,
  merged = false,
  addControl,
  menuActive = false,
}: {
  label: string
  open: boolean
  entries: readonly { bot: BotView; away: boolean }[]
  groupKey: string
  onToggle: () => void
  importHost: string | null | undefined
  /** The computers whose Bots the section lists, in one list of them all with `merged`. */
  hosts: readonly (string | null)[]
  merged?: boolean
  addControl?: ReactNode
  menuActive?: boolean
}) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  const botIds = useMemo(() => entries.map((entry) => entry.bot.id), [entries])
  const menuItems = (
    <BotHeadMenuItems importHost={importHost} botIds={botIds} hosts={hosts} merged={merged} />
  )
  const folded = !open && entries.length > 0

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
      {entries.length > 0 && <span className="kettu-bots-head__count">{entries.length}</span>}
      <span className="kettu-side-label__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </span>
    </button>
  )

  return (
    <div
      className="kettu-host-head kettu-bots-head"
      data-folded={folded || undefined}
      data-menu={moreOpen || ctxOpen || menuActive || undefined}
    >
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
        {ctxMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
      </ContextMenu>
      <AnimatePresence initial={false}>
        {folded && <BotFoldAvatars entries={entries} size={24} interactive onMore={onToggle} />}
      </AnimatePresence>
      <span className="kettu-bots-head__tools">
        <BotHeadMoreButton
          items={menuItems}
          className="ui-as-chat-row__tool"
          onOpenChange={setMoreOpen}
        />
        {addControl}
      </span>
    </div>
  )
}

/** The Bots of the one computer shown, above its projects, under a heading that folds them. */
export const BotsGroup = memo(function BotsGroup({
  hostId = null,
  away = false,
}: {
  hostId?: string | null
  away?: boolean
}) {
  const { t } = useTranslation('bots')
  const loaded = useBotsStore((s) => s.loaded)
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const allBots = useHostBots(hostId, away)
  const allEntries = useMemo(
    () => allBots.map((bot) => ({ bot, hostId, away })),
    [allBots, hostId, away],
  )
  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const bots = useMemo(
    () =>
      allBots.filter(
        (bot) =>
          !hiddenIds.has(bot.id) && !isBotInTopPinned(botGroupsByHost, hostId, bot.id, false),
      ),
    [allBots, hiddenIds, botGroupsByHost, hostId],
  )
  const hasUnpinnedGroup = useMemo(
    () => botGroupsByHost[hostId ?? '']?.groups.some((g) => g.pinnedAt == null) ?? false,
    [botGroupsByHost, hostId],
  )
  const hosts = useMemo(() => [hostId], [hostId])
  const listed = useMemo(() => bots.map((bot) => ({ bot, hostId, away })), [bots, hostId, away])
  const entries = useInGroupOrder(listed, hosts, false)
  const open = useViewStore((s) => isBotsGroupOpen(s.collapsedProjects, hostId))
  const canCreate = useNewBotTarget(hosts).kind !== 'none'
  const empty = entries.length === 0 && filteredAll.hiddenCount === 0 && !hasUnpinnedGroup
  if (!loaded || (empty && !canCreate)) return null
  // The empty section's slot is its New Bot, so the heading leaves its own out while it shows.
  const slotShown = empty && open
  const label = t('sidebar.section')

  return (
    <section aria-label={label} className="ui-as-side__group">
      <BotsSectionHeader
        label={label}
        open={open}
        entries={entries}
        groupKey={botsGroupKey(hostId)}
        onToggle={() => toggleBotsGroup(hostId)}
        importHost={away ? undefined : hostId}
        hosts={hosts}
        addControl={
          !away && !slotShown ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('sidebar.add')}
              title={t('sidebar.add')}
              onClick={() => openBotEditor(null, { hostId })}
              className="ui-as-chat-row__tool"
            >
              <Glyph icon={Add01Icon} size={14} />
            </button>
          ) : undefined
        }
      />
      <SidebarFold open={open}>
        {empty ? <NewBotSlot hosts={hosts} /> : <BotList hostId={hostId} away={away} />}
      </SidebarFold>
    </section>
  )
})

/**
 * The Flat arrangement's Bot section: every shown computer's Bots in one list with cross-host
 * ordering and host-aware New Bot creation. No row names its computer; hovering one points it out.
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
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const allEntries = useGlobalBots(hosts, away)
  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const remaining = useMemo(
    () =>
      allEntries.filter(
        (entry) =>
          !hiddenIds.has(entry.bot.id) &&
          !isBotInTopPinned(botGroupsByHost, entry.hostId, entry.bot.id, false),
      ),
    [allEntries, hiddenIds, botGroupsByHost],
  )
  const entries = useInGroupOrder(remaining, hosts, true)
  const hasUnpinnedGroup = useMemo(
    () =>
      hosts.some(
        (hostId) => botGroupsByHost[hostId ?? '']?.groups.some((g) => g.pinnedAt == null) ?? false,
      ),
    [hosts, botGroupsByHost],
  )
  const open = useViewStore((s) => isGlobalBotsGroupOpen(s.collapsedProjects))
  const importHost = useBotImportHost(hosts)
  const [addOpen, setAddOpen] = useState(false)
  const canCreate = useNewBotTarget(hosts).kind !== 'none'
  const empty = entries.length === 0 && filteredAll.hiddenCount === 0 && !hasUnpinnedGroup
  if (!loaded || (empty && !canCreate)) return null
  // The empty section's slot is its New Bot, so the heading leaves its own out while it shows.
  const slotShown = empty && open
  const label = t('sidebar.section')

  return (
    <section aria-label={label} className="ui-as-side__group">
      <BotsSectionHeader
        label={label}
        open={open}
        entries={entries}
        groupKey={GLOBAL_BOTS_GROUP}
        onToggle={toggleGlobalBotsGroup}
        menuActive={addOpen}
        importHost={importHost}
        hosts={hosts}
        merged
        addControl={
          slotShown ? undefined : (
            <NewBotHostPickerButton
              hosts={hosts}
              buttonClassName="ui-as-chat-row__tool"
              onOpenChange={setAddOpen}
            />
          )
        }
      />
      <SidebarFold open={open}>
        {empty ? <NewBotSlot hosts={hosts} /> : <GlobalBotList hosts={hosts} away={away} />}
      </SidebarFold>
    </section>
  )
})

/** Merged cross-host Bot list for the Flat arrangement, supporting local cross-host drag ordering. */
export function GlobalBotList({
  hosts,
  away,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
}) {
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const allEntries = useGlobalBots(hosts, away)
  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const hiddenHoldsCurrent = useHiddenPausedHoldsCurrent(filteredAll.hidden)
  const unpinned = useMemo(
    () =>
      allEntries.filter(
        (entry) => !isBotInTopPinned(botGroupsByHost, entry.hostId, entry.bot.id, false),
      ),
    [allEntries, botGroupsByHost],
  )
  const allOrderIds = useMemo(() => unpinned.map((entry) => entry.bot.id), [unpinned])
  const entries = useMemo(
    () => unpinned.filter((entry) => !hiddenIds.has(entry.bot.id)),
    [unpinned, hiddenIds],
  )
  return (
    <SidebarBotList
      entries={entries}
      allOrderIds={allOrderIds}
      hiddenPausedCount={filteredAll.hiddenCount}
      hiddenPausedHoldsCurrent={hiddenHoldsCurrent}
      hosts={hosts}
      away={away}
      merged
      renderRow={botRow}
    />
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
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const botOrder = pinnedBotOrder(noProjects)
  const allBots = useHostBots(hostId, away)
  const allEntries = useMemo(
    () => allBots.map((bot) => ({ bot, hostId, away })),
    [allBots, hostId, away],
  )
  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const hiddenHoldsCurrent = useHiddenPausedHoldsCurrent(filteredAll.hidden)
  const grouped = useMemo(
    () => botGroupsByHost[hostId ?? '']?.groups.some((g) => g.pinnedAt == null) ?? false,
    [botGroupsByHost, hostId],
  )
  const { hostPinned, regular } = useMemo(() => {
    const pinnedRaw: { key: string; pinnedAt: number; bot: BotView }[] = []
    const rest: BotView[] = []
    const hostState = botGroupsByHost[hostId ?? '']
    for (const bot of allBots) {
      if (isBotInTopPinned(botGroupsByHost, hostId, bot.id, true)) continue
      if (isBotHostPinned(botGroupsByHost, hostId, bot.id)) {
        const pin = hostState?.pins?.[rawBotId(bot.id)]
        pinnedRaw.push({ key: bot.id, pinnedAt: pin?.pinnedAt ?? 0, bot })
      } else {
        rest.push(bot)
      }
    }
    return {
      hostPinned: sortPinnedEntries(pinnedRaw, botOrder).map((item) => item.bot),
      regular: rest,
    }
  }, [allBots, botGroupsByHost, botOrder, hostId])
  const hosts = useMemo(() => [hostId], [hostId])
  const awayIds = useMemo(() => (away && hostId !== null ? [hostId] : []), [away, hostId])
  const hostPinnedEntries = useMemo(
    () => hostPinned.filter((bot) => !hiddenIds.has(bot.id)).map((bot) => ({ bot, hostId, away })),
    [hostPinned, hiddenIds, hostId, away],
  )
  const allOrderIds = useMemo(() => regular.map((bot) => bot.id), [regular])
  const entries = useMemo(
    () => regular.filter((bot) => !hiddenIds.has(bot.id)).map((bot) => ({ bot, hostId, away })),
    [regular, hiddenIds, hostId, away],
  )
  if (
    !loaded ||
    (hostPinnedEntries.length === 0 &&
      entries.length === 0 &&
      filteredAll.hiddenCount === 0 &&
      !grouped)
  ) {
    return null
  }
  return (
    <SidebarBotList
      entries={entries}
      hostPinnedEntries={hostPinnedEntries}
      allOrderIds={allOrderIds}
      hiddenPausedCount={filteredAll.hiddenCount}
      hiddenPausedHoldsCurrent={hiddenHoldsCurrent}
      hosts={hosts}
      away={awayIds}
      renderRow={botRow}
    />
  )
})

/** 单台电脑下的 Bot 列表，支持拖拽排序。 */
export function BotList({ hostId, away }: { hostId: string | null; away: boolean }) {
  const botGroupsByHost = useBotGroupsStore((s) => s.byHost)
  const allBots = useHostBots(hostId, away)
  const allEntries = useMemo(
    () => allBots.map((bot) => ({ bot, hostId, away })),
    [allBots, hostId, away],
  )
  const filteredAll = useFilteredBotEntries(allEntries)
  const hiddenIds = useMemo(
    () => new Set(filteredAll.hidden.map((entry) => entry.bot.id)),
    [filteredAll.hidden],
  )
  const hiddenHoldsCurrent = useHiddenPausedHoldsCurrent(filteredAll.hidden)
  const unpinned = useMemo(
    () => allBots.filter((bot) => !isBotInTopPinned(botGroupsByHost, hostId, bot.id, false)),
    [allBots, botGroupsByHost, hostId],
  )
  const allOrderIds = useMemo(() => unpinned.map((bot) => bot.id), [unpinned])
  const hosts = useMemo(() => [hostId], [hostId])
  const awayIds = useMemo(() => (away && hostId !== null ? [hostId] : []), [away, hostId])
  const entries = useMemo(
    () => unpinned.filter((bot) => !hiddenIds.has(bot.id)).map((bot) => ({ bot, hostId, away })),
    [unpinned, hiddenIds, hostId, away],
  )
  return (
    <SidebarBotList
      entries={entries}
      allOrderIds={allOrderIds}
      hiddenPausedCount={filteredAll.hiddenCount}
      hiddenPausedHoldsCurrent={hiddenHoldsCurrent}
      hosts={hosts}
      away={awayIds}
      renderRow={botRow}
    />
  )
}

const botRow: RenderBotRow = ({ bot, hostId, away }, handleRef) => (
  <BotRow bot={bot} hostId={hostId} away={away} handleRef={handleRef} />
)

const EMPTY_BOT_TREES: SessionNode[] = []

const noop = () => {}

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
export const BotRow = memo(function BotRow({
  bot,
  hostId,
  away,
  showHost = false,
  handleRef,
}: {
  bot: BotView
  hostId?: string | null
  away: boolean
  showHost?: boolean
  handleRef: (element: Element | null) => void
}) {
  const { t } = useTranslation(['bots', 'sidebar'])
  const chatCurrent = useViewStore(
    (s) =>
      !s.settings.open &&
      (s.main.kind === 'bot' || s.main.kind === 'bot-edit') &&
      s.main.botId === bot.id,
  )
  // The Bot's work session is in front, and neither its own row nor a folded one shows it.
  const standsForWork = useOpenWorkMark((s) => s.botId === bot.id)
  const viewing = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'bot' && s.main.botId === bot.id,
  )
  const expanded = useViewStore((s) => s.expandedBots[bot.id] === true)
  const chatOrder = useBotChatListStore((s) => s.order[bot.id])
  const allChatsShown = useBotChatListStore((s) => s.all[bot.id] === true)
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
        if (s.pendingChat?.[botEmptyStartKey(bot.id, chat.id)]) map[chat.id] = true
      }
      return map
    }),
  )
  const hasPendingSend = pendingMain || Object.keys(pendingChat).length > 0
  const workflowTasks = useTasksStore(
    useShallow((s) => collectBotWorkflowTasks(bot, requests, s.summaries, botIdOfSession)),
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
    if (!bot.external) openBotColumn(bot.id, 'tasks')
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

  const themed = useThemeComponent('sidebar.bot')
  const { t: ts } = useTranslation('sidebar')
  const moreRef = useRef<HTMLElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const newChatLabel = t('bots:sidebar.newChatIn', { name: bot.name })
  const chatCount = botChatCount(bot, 'open')
  const allOpenWork = useOpenWork(tree, requests, away)
  const openWork = useSidebarOpenWork(bot, allOpenWork)
  const hasMultipleChats = openChats.length > 1
  const expandable = hasMultipleChats || openWork.length > 0
  const showSubchats = expandable && expanded
  // With one chat the pill counts the unlisted work, the only reason the row opens then.
  const expandCount = hasMultipleChats ? chatCount : openWork.length
  const [toggleLabel, countLabel] = hasMultipleChats
    ? [
        t('bots:sidebar.toggleChats', { name: bot.name, count: chatCount }),
        t('bots:sidebar.chatCount', { count: chatCount }),
      ]
    : [
        t('bots:sidebar.toggleWork', { name: bot.name, count: openWork.length }),
        t('bots:sidebar.workCount', { count: openWork.length }),
      ]
  const orderedChats = useMemo(
    () => (showSubchats ? sortBotSidebarChats(bot, openChats, chatSummaries, chatOrder) : []),
    [showSubchats, bot, openChats, chatSummaries, chatOrder],
  )
  const listedCount = allChatsShown ? orderedChats.length : MAX_EXPANDED_CHATS
  const visibleChats = useMemo(
    () => orderedChats.slice(0, listedCount),
    [orderedChats, listedCount],
  )
  const defaultChatId = botDefaultChat(bot)?.id ?? null
  const activeChatId = shownChatId ?? defaultChatId ?? orderedChats[0]?.id ?? null
  // The chat a click shows (openBotSmart).
  const nextChatId = unreadState.latestUnreadChatId ?? activeChatId
  const sessionPrefetch = useSessionPrefetch(
    openChats.find((chat) => chat.id === nextChatId)?.sessionId,
    !away && !viewing,
  )
  // The chats without a row of their own now, whose marks the Bot's row adds up.
  const foldedChats = useMemo(
    () => (showSubchats ? orderedChats.slice(listedCount) : openChats),
    [showSubchats, orderedChats, listedCount, openChats],
  )
  const foldedSessionIds = useMemo(
    () => foldedChats.flatMap((chat) => (chat.sessionId ? [chat.sessionId] : [])),
    [foldedChats],
  )
  const subagents = useBadgeSubagents(foldedSessionIds, away)
  const [badgeOpen, setBadgeOpen] = useState(false)
  const hasDraft = useDraftedSelector(
    (ids) =>
      foldedChats.some(
        (chat) => !(viewing && chat.id === activeChatId) && ids.has(botChatDraftId(bot.id, chat)),
      ),
    false,
  )
  const background = useMemo(() => {
    const shownWorkIds = showSubchats ? new Set(openWork.map((work) => work.id)) : null
    return joinBackground([
      ...foldedSessionIds.map((id) => pendingBackground(chatSummaries[id])),
      ...allOpenWork
        .filter((work) => work.state === 'background' && !shownWorkIds?.has(work.id))
        .map((work) => botWorkStatus(work).background),
    ])
  }, [foldedSessionIds, chatSummaries, showSubchats, openWork, allOpenWork])
  const dismissedInterruptions = useBotTaskDismissals((s) => s.byBot[bot.id]?.interruptions)
  const status = useMemo(() => {
    const own = botStatus(bot, tree, unreadState, away, liveState, background)
    const interrupted =
      own.interrupted &&
      (!dismissedInterruptions ||
        Object.keys(unacknowledgedBotInterruptions(tree, dismissedInterruptions)).length > 0)
    return { ...own, interrupted, waiting: Math.max(own.waiting, waitsOf(subagents)) }
  }, [bot, tree, unreadState, away, liveState, background, subagents, dismissedInterruptions])
  const visibleRunningCount = useMemo(
    () =>
      showSubchats
        ? openWork.filter((work) => isLiveWorkRunning(work.summary)).length +
          countVisibleRunningBotChats({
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
      openWork,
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
        visibleRunningChatCount: visibleRunningCount,
      }),
    [away, bot.paused, showSubchats, status.running, runningSessionCount, visibleRunningCount],
  )
  const headerIndicatorStatus = useMemo(() => {
    if (headerRunning.suppressRunningIndicator) {
      return { ...status, running: false, starting: false }
    }
    if (headerRunning.hasUnshownRunning && !status.running && !status.background) {
      return { ...status, running: true }
    }
    return status
  }, [headerRunning.hasUnshownRunning, headerRunning.suppressRunningIndicator, status])
  const shownStatus = !away && status.waiting > 0 ? status : headerIndicatorStatus
  // 展开子对话时选中高亮落在当前打开的子对话上，与项目会话行一致。
  const childSelected = viewing && visibleChats.some((chat) => chat.id === activeChatId)
  const holdsWork = useViewStore(
    ({ main }) =>
      standsForWork &&
      main.kind === 'session' &&
      openWork.some((work) => work.id === main.sessionId),
  )
  const current = (chatCurrent && !childSelected) || holdsWork

  const menuItems =
    menuMounted || moreMounted ? (
      <BotMenuItems
        bot={bot}
        home={home}
        away={away}
        expandable={expandable}
        expanded={expanded}
        showsWorkOnly={!hasMultipleChats}
        onRequestDelete={() => setDeleteOpen(true)}
      />
    ) : null

  const avatar = (
    <BotAvatar
      avatar={bot.avatar}
      name={bot.name}
      botId={bot.id}
      size={BOT_ROW_AVATAR_SIZE}
      status={liveState.effectiveStatus}
      surface="sidebar"
      className={cn('kettu-bot-card__avatar', away && !bot.paused && 'kettu-bot-row__avatar--dim')}
    />
  )
  const line2 = (
    <BotRowSub
      line={line}
      idleSummary={idleSummary}
      away={away}
      homeName={homeName}
      unread={status.unread}
      onOpenNeedsYou={!away ? openNeedsYou : undefined}
    />
  )
  const rowButton = (
    <button
      ref={handleRef}
      type="button"
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      tabIndex={-1}
      title={bot.name}
      data-bot-row=""
      data-opens="bot"
      aria-current={current ? 'page' : undefined}
      data-viewing-work={(standsForWork && !holdsWork) || undefined}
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
        } else if (expandable && event.key === 'ArrowRight' && !expanded) {
          event.preventDefault()
          toggleBotExpanded(bot.id)
        } else if (expandable && event.key === 'ArrowLeft' && expanded) {
          event.preventDefault()
          toggleBotExpanded(bot.id)
        }
      }}
      className="ui-as-side__item ui-as-chat-folder kettu-bot-row__item"
    >
      <span className="kettu-bot-row__avatar-wrap">{avatar}</span>
      <span className="kettu-bot-row__text">
        <span className="kettu-bot-row__head">
          <span className="ui-as-side__text kettu-bot-row__name">{bot.name}</span>
          {bot.handle && <span className="kettu-bot-row__handle">@{bot.handle}</span>}
          <RowHostName hostId={home} />
          {bot.external ? (
            <span className="kettu-bot-row__external" title={EXTERNAL_NAMES[bot.external.provider]}>
              {t('bots:sidebar.externalBadge')}
            </span>
          ) : (
            <span className="kettu-bot-row__agent" title={modelShort}>
              <AgentMark agent={bot.agentId} hostId={home} size={12} className="shrink-0" />
            </span>
          )}
          {isBotPrivate(bot) && (
            <span className="kettu-bot-row__lock" title={t('bots:collab.privateMark')}>
              <Glyph icon={SquareLock01Icon} size={12} />
            </span>
          )}
          {subagents.length > 0 && (
            <SubagentBadge subagents={subagents} onOpen={noop} onPopupOpenChange={setBadgeOpen} />
          )}
          <span className="kettu-bot-row__top-end">
            {hasDraft && <DraftTag selected={current} />}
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
        {line2}
      </span>
    </button>
  )

  const drawn = themed && (
    <ThemedControl
      of={themed}
      control={rowButton}
      holds
      roving
      data={{
        id: bot.id,
        name: bot.name,
        agent: bot.agentId,
        model: modelShort,
        ...statusFields(ts, away ? null : shownStatus),
        current,
        away,
        host: remoteHostPill?.name,
        paused: bot.paused,
        private: isBotPrivate(bot),
        unread: status.unread,
        chats: openChats.length,
        expanded: showSubchats,
        running: runningSessionCount,
        showsTime: !headerRunning.hideTimeText,
        labels: {
          more: t('sidebar:row.moreFor', { title: bot.name }),
          new: newChatLabel,
          toggle: toggleLabel,
          needs: t('bots:sidebar.openNeedsYou'),
          chats: countLabel,
        },
      }}
      actions={{
        more: opens((trigger) => (
          <MenuPress
            trigger={trigger}
            open={moreOpen}
            onPress={(next) => {
              setMoreOpen(next)
              if (next) setMoreMounted(true)
            }}
            ref={moreRef}
          />
        )),
        new: away || !canStartChat(bot) ? null : () => startNewBotChat(bot.id),
        toggle: expandable ? () => toggleBotExpanded(bot.id) : null,
        needs: away ? null : openNeedsYou,
      }}
      parts={{
        avatar,
        agent: (size = 12) => <AgentMark agent={bot.agentId} hostId={home} size={size} />,
        line: line2,
        time: <BotRowTime away={away} lastActivityAt={lastActivityAt} />,
        status: hasSessionIndicator(shownStatus, null) && (
          <SessionIndicator status={shownStatus} expiring={null} />
        ),
      }}
    />
  )

  return (
    <div className="kettu-bot-card-wrap">
      <div
        ref={rowRef}
        className="ui-as-chat-folder-row kettu-bot-row"
        data-bot-id={bot.id}
        data-has-tools=""
        data-menu={moreOpen || menuOpen || undefined}
        data-away={away || undefined}
        data-has-badges={subagents.length > 0 ? '' : undefined}
        data-badge-open={badgeOpen || undefined}
        data-draft={hasDraft ? '' : undefined}
        data-expandable={expandable ? (expandCount > 99 ? 'wide' : '') : undefined}
        onPointerEnter={sessionPrefetch.onPointerEnter}
        onPointerLeave={sessionPrefetch.onPointerLeave}
        onPointerDown={sessionPrefetch.onPointerDown}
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
          <ContextMenuTrigger render={drawn ?? rowButton} />
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>

        {expandable && !drawn && (
          <button
            type="button"
            tabIndex={-1}
            aria-expanded={expanded}
            aria-label={toggleLabel}
            title={toggleLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              toggleBotExpanded(bot.id)
            }}
            className="kettu-bot-row__expand"
          >
            <span>{expandCount}</span>
            <Glyph icon={ArrowRight01Icon} size={11} />
          </button>
        )}

        {drawn ? (
          <ThemedRowMenu
            open={moreOpen}
            onOpenChange={setMoreOpen}
            onClosed={() => setMoreMounted(false)}
            at={moreRef}
            row={rowRef}
          >
            {moreMounted && menuItems}
          </ThemedRowMenu>
        ) : (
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
            {!away && canStartChat(bot) && (
              <button
                type="button"
                tabIndex={-1}
                aria-label={newChatLabel}
                title={newChatLabel}
                data-opens="bot"
                onClick={() => startNewBotChat(bot.id)}
                className="ui-as-chat-row__tool"
              >
                <Glyph icon={Add01Icon} size={14} />
              </button>
            )}
          </span>
        )}
      </div>

      <SidebarFold open={showSubchats}>
        <BotSubChats
          bot={bot}
          home={home}
          away={away}
          openChats={openChats}
          ordered={orderedChats}
          visible={visibleChats}
          allShown={allChatsShown}
          activeChatId={activeChatId}
          chatSummaries={chatSummaries}
          requests={requests}
          channels={channels}
          viewing={viewing}
          unreadChatIds={unreadState.unreadChatIds}
          work={openWork}
          allWork={allOpenWork}
        />
      </SidebarFold>

      {deleteOpen && (
        <PartBoundary>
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
        </PartBoundary>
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
    case 'external':
      content = (
        <span className="kettu-bot-row__tag" data-tone="attention">
          {t(`external.line.${line.state}`)}
        </span>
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
          content = <span className="kettu-bot-row__summary">{t('sidebar.line.readyHint')}</span>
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
  visible,
  allShown,
  activeChatId,
  chatSummaries,
  requests,
  channels,
  viewing,
  unreadChatIds,
  work,
  allWork,
}: {
  bot: BotView
  home: string | null
  away: boolean
  openChats: readonly BotChat[]
  ordered: readonly BotChat[]
  visible: readonly BotChat[]
  allShown: boolean
  activeChatId: string | null
  chatSummaries: Record<string, SessionSummary>
  requests: readonly BotRequest[]
  channels: readonly BotChannelView[]
  viewing: boolean
  unreadChatIds: ReadonlySet<string>
  /** The Bot's unlisted work sessions under way, listed below its chats. */
  work: readonly BotOpenWork[]
  /** All open work, with what a project lists. */
  allWork: readonly BotOpenWork[]
}) {
  const { t } = useTranslation('bots')
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const setDefaultChat = useBotsStore((s) => s.setDefaultChat)
  const pendingMain = useBotsStore((s) => Boolean(s.pendingMain?.[bot.id]))
  const pendingChat = useBotsStore((s) => s.pendingChat)
  const [renameTarget, setRenameTarget] = useState<BotChat | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)

  const defaultChat = botDefaultChat(bot)
  const hiddenCount = Math.max(ordered.length, botChatCount(bot, 'open')) - visible.length
  const foldable = allShown && visible.length > MAX_EXPANDED_CHATS
  const hasMoreRow = hiddenCount > 0 || foldable
  const closed = !hasMoreRow && work.length === 0

  // Asks again as its host comes back, or after a list that left the older chats out.
  const wanted = allShown && visible.length > 0 && hiddenCount > 0 && !away
  useEffect(() => {
    if (wanted) void loadAllBotChats(bot.id, 'open').catch(() => {})
  }, [bot.id, wanted])
  const showMore = () => {
    showAllBotChats(bot.id, true)
    void loadAllBotChats(bot.id, 'open').catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )
  }

  // The main chat stays first, so only the others can be picked up.
  const [main, movable] =
    visible[0] && visible[0].id === defaultChat?.id
      ? [visible[0], visible.slice(1)]
      : [null, visible]
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null)
  const isLast = (index: number) => {
    if (!closed) return false
    const end = movable.length - 1
    // While a row is over the end, the one that stood there is no longer last.
    if (!drag || drag.from === drag.to) return index === end
    if (drag.to === end) return index === drag.from
    return index === (drag.from === end ? end - 1 : end)
  }

  // Read when asked, so a message in one chat gives the other rows no new handlers.
  const titleOf = useCallback(
    (chat: BotChat) => {
      const summary = chat.sessionId ? useSessionsStore.getState().byId[chat.sessionId] : undefined
      return chatTitleText(chat, summary, t)
    },
    [t],
  )

  const handleArchive = useCallback(
    async (target: BotChat) => {
      const wasDefault = isBotDefaultChat(bot, target)
      const title = titleOf(target)
      try {
        const updated = await archiveChat(bot.id, target.id)
        // 空对话直接静默关闭，避免多余提示。
        if (target.sessionId === null) return
        const nextDefault = wasDefault ? botDefaultChat(updated) : null
        archivedChatToast({
          sessionId: target.sessionId,
          name: title,
          next: nextDefault && nextDefault.sessionId !== null ? titleOf(nextDefault) : null,
          restore: () => restoreChat(bot.id, target.id),
        })
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      }
    },
    [archiveChat, bot, restoreChat, titleOf],
  )

  const handleSetDefault = useCallback(
    async (target: BotChat) => {
      const title = titleOf(target)
      try {
        await setDefaultChat(bot.id, target.id)
        toast(t('chats.setDefaultDone', { title }), undefined, { icon: Home01Icon })
      } catch (error) {
        toast(errorMessage(error), undefined, { tone: 'warning' })
      }
    },
    [bot.id, setDefaultChat, t, titleOf],
  )

  // Escalated approvals and pending channel replies still surface on their owning chat row, while
  // running `bot_work` sessions show on their own rows rather than lighting up an idle chat row.
  const chatWaitingIds = useMemo(() => {
    const waiting = new Set<string>()
    for (const reply of bot.channelReplies ?? []) waiting.add(reply.chatId)
    for (const req of requests) {
      if (req.archivedAt !== null || req.status !== 'waiting_user') continue
      const sid = req.escalatedSessionId ?? botRequestChatSession(bot, req)
      const matched = openChats.find((c) => c.sessionId !== null && c.sessionId === sid)
      if (matched) waiting.add(matched.id)
    }
    return waiting
  }, [bot, openChats, requests])

  // Only the chat that sent the work: a routine's work just reports to the main chat.
  const mainSession = defaultChat?.sessionId
  const workSenders = useMemo(() => {
    const senders = new Set<string>()
    for (const { request } of allWork) {
      if (request?.source.kind !== 'main') continue
      const sender = request.source.sessionId || mainSession
      if (sender) senders.add(sender)
    }
    return senders
  }, [allWork, mainSession])

  const renderChat = (
    chat: BotChat,
    last: boolean,
    handleRef?: (element: Element | null) => void,
  ) => {
    const summary = chat.sessionId ? chatSummaries[chat.sessionId] : undefined
    const isDefault = defaultChat?.id === chat.id
    // The main chat keeps its role label unless the user explicitly renamed it.
    const title = isDefault
      ? chat.titleManuallySet && chat.title
        ? chat.title
        : t('chats.main')
      : titleOf(chat)
    const selected = viewing && activeChatId === chat.id
    const isWaiting =
      (summary?.permissionCount ?? 0) > 0 ||
      summary?.folderAsk !== undefined ||
      chatWaitingIds.has(chat.id)
    const isPending =
      Boolean(pendingChat?.[botEmptyStartKey(bot.id, chat.id)]) || (isDefault && pendingMain)
    const at = Math.max(chat.updatedAt, summary?.lastTurn?.endedAt ?? summary?.updatedAt ?? 0)
    const channelView = chat.channel
      ? channels.find((item) => item.channelKey === chat.channel!.channelKey)
      : undefined

    return (
      <BotSubChatRow
        botId={bot.id}
        agentId={summary?.agentId ?? bot.agentId}
        hostId={home}
        chat={chat}
        summary={summary}
        title={title}
        isDefault={isDefault}
        last={last}
        handleRef={handleRef}
        treeLeft={CHATS_TREE_LEFT}
        openChatCount={openChats.length}
        away={away}
        external={externalPlace(bot, chat)}
        selected={selected}
        isWaiting={isWaiting}
        isWorking={isPending}
        isUnread={!selected && unreadChatIds.has(chat.id)}
        hasOpenWork={Boolean(chat.sessionId && workSenders.has(chat.sessionId))}
        at={at}
        channelView={channelView}
        onRename={setRenameTarget}
        onSetDefault={handleSetDefault}
        onArchive={handleArchive}
        onRequestDelete={setDeleteTarget}
      />
    )
  }

  return (
    <>
      <div className="kettu-bot-subchats" role="group" aria-label={t('chats.strip')}>
        {main && renderChat(main, closed && movable.length === 0)}
        {movable.length > 0 && (
          <SortableList
            className="kettu-bot-subchats__order"
            onMove={(_from, to, id) => {
              const target = movable[to]
              if (target) moveListedBotChat(bot.id, ordered, id, target.id)
            }}
            onPress={(id) => {
              useBotsStore.getState().showChat(bot.id, id)
              openBot(bot.id)
            }}
            onPreview={setDrag}
          >
            {movable.map((chat, index) => (
              <SortableGroup
                key={chat.id}
                id={chat.id}
                index={index}
                disabled={movable.length < 2}
                className="kettu-bot-subchat-slot"
              >
                {(handleRef) => renderChat(chat, isLast(index), handleRef)}
              </SortableGroup>
            ))}
          </SortableList>
        )}
        {work.length > 0 && (
          <BotWorkRows
            bot={bot}
            work={work}
            treeLeft={CHATS_TREE_LEFT}
            hasFollowingRow={hasMoreRow}
          />
        )}
        {hiddenCount > 0 && (
          <MoreChatsRow last={!foldable} disabled={away && allShown} onClick={showMore}>
            {t('sidebar.moreChats', { count: hiddenCount })}
          </MoreChatsRow>
        )}
        {foldable && (
          <MoreChatsRow last onClick={() => showAllBotChats(bot.id, false)}>
            {t('sidebar.fewerChats')}
          </MoreChatsRow>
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

/** The row under a Bot's chats that lists all of them or folds them again. */
function MoreChatsRow({
  last,
  disabled,
  onClick,
  children,
}: {
  last: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <div className="kettu-bot-subchat-row">
      <TreeLine last={last} left={CHATS_TREE_LEFT} />
      <button
        type="button"
        data-sidebar-row=""
        tabIndex={-1}
        disabled={disabled}
        onClick={onClick}
        className="kettu-bot-subchat kettu-bot-subchat--more"
      >
        <span className="kettu-bot-subchat__title">{children}</span>
      </button>
    </div>
  )
}
