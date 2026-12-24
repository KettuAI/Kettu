import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  Archive03Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  Folder01Icon,
  Globe02Icon,
  Home01Icon,
  Note01Icon,
  PencilEdit01Icon,
  Settings02Icon,
  Shield01Icon,
  SidebarRightIcon,
  SparklesIcon,
  SquareLock01Icon,
  Task01Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { highestGrantLevel } from '@shared/bot-grants'
import { orderBotChats } from '@shared/bot-chat-order'
import { botChatCount, botHasMoreChats } from '@shared/bot-paging'
import { resolveBotHomeHostId } from '@shared/bot-memory-access'
import { shouldAnchorBotToastToChatColumn } from '@shared/bot-open-targets'
import {
  botAccessOfLevel,
  BOT_WORKING_STATUSES,
  botChatCeiling,
  botChatLevel,
  botChats,
  botDefaultChat,
  botRequestChatSession,
  isBotDefaultCandidate,
  isBotDefaultChat,
  isBotOutsideChat,
  isBotPrivate,
  resolveBotEmptyPermissionMode,
  type BotChat,
  type BotStatus,
  type BotView,
} from '@shared/bots'
import { saveBotChatRename } from '@shared/bot-chat-rename'
import { activeBrowserControl } from '@shared/browser'
import { botModeAllowedByCeiling } from '@shared/permission-modes'
import { resolveBotChatSessionId } from '@shared/prompt-stash'
import { resolveBotEmptyComposerTarget } from '@shared/sidebar-drafts'
import { botDraftSlashCommands } from '@shared/slash'
import type { UserContent } from '@shared/thread'
import { onAppEvent } from '@renderer/app/events'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { GlideList } from '@renderer/components/glide-list'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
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
import { toast, useToastArea } from '@renderer/components/ui/toast'
import { BotChatDeleteDialog, BotChatRenameDialog } from './bot-chat-dialogs'
import { LoadOlder } from './load-older'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { useAddMenu } from '@renderer/features/session/composer/add-menu'
import { attachmentsBlock } from '@renderer/features/session/composer/attachments'
import { COMPOSER_EDITOR_SIZE } from '@renderer/features/session/composer/box-height'
import { hasMessage } from '@renderer/features/session/composer/drafts'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import { useModeControl } from '@renderer/features/session/composer/mode-control'
import { isSelect, onCycleKeys } from '@renderer/features/session/composer/options'
import { PromptBox, type SlashNote } from '@renderer/features/session/composer/prompt-box'
import { PromptStashTray } from '@renderer/features/session/composer/prompt-stash-tray'
import { PromptStashTrigger } from '@renderer/features/session/composer/prompt-stash-trigger'
import {
  migrateStashedPromptsScope,
  usePromptStash,
} from '@renderer/features/session/composer/use-prompt-stash'
import { SendButton } from '@renderer/features/session/composer/send-button'
import { dropUngrantedDraftMentions } from '@renderer/features/session/composer/session-mentions'
import { StartFoot } from '@renderer/features/session/composer/start-foot'
import { ThemedTools } from '@renderer/features/session/composer/themed-tools'
import { useBlockedEnter } from '@renderer/features/session/composer/use-blocked-enter'
import { useBoxText, usePromptBox } from '@renderer/features/session/composer/use-prompt-box'
import { readFirstOptions } from '@renderer/features/session/new-session/prepared'
import {
  botChatSessionStarted,
  claimBotPreparedForSend,
  enterBotEmptyComposer,
  leaveBotEmptyComposer,
  noteBotPreparedActivity,
  prepareBotChatFor,
  useBotPreparedOpening,
} from './bot-prepared'
import { useStartConfig } from '@renderer/features/session/new-session/use-start-config'
import {
  ColumnScroller,
  FirstMessage,
  StartingComposer,
  ThreadSkeleton,
} from '@renderer/features/session/session-states'
import { SessionFamilyMenu } from '@renderer/features/session/session-family-menu'
import { useSessionFamily } from '@renderer/features/session/session-header-hooks'
import { SessionView } from '@renderer/features/session/session-view'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useScrollbarGutter } from '@renderer/hooks/use-scrollbar-gutter'
import { RowEndContext } from '@renderer/features/shell/corner'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { isPhoneWindow } from '@renderer/features/shell/narrow'
import { OverlayBoundaryContext } from '@renderer/features/shell/overlay-boundary'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { SHEET } from '@renderer/features/shell/sheet'
import { readTranslateX } from '@renderer/features/shell/side-panel-glide'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { botHost, errorMessage, hostOfBotKey, rawBotId } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { timedOut } from '@shared/pending-send'
import { draftSend, keepDraftSend } from '@renderer/features/session/composer/draft-send'
import { planBotChatStrip, resolveBotChatChipFlex } from '@renderer/lib/bot-chat-strip'
import { onHost } from '@renderer/lib/host-paths'
import { isMod, isWeb } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { resolveAgentSourceStatus } from '@shared/agent-availability'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotChatListStore } from '@renderer/stores/bot-chat-list'
import { loadBotCommands, useBotCommands } from '@renderer/stores/bot-commands'
import { loadKettuCommands, useKettuCommands } from '@renderer/stores/kettu-commands'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import {
  botPanelWidth,
  closeBotBrowser,
  closeBotMemoryDoc,
  closeBotRightDrawer,
  closeBotSwarm,
  estimateBotSheetWidth,
  ICONS_ONLY_BOT_PANEL_WIDTH,
  openBotBrowser,
  openBotColumn,
  openBotSwarm,
  resolveBotBrowserButtonState,
  resolveBotSheetLayout,
  sameBotSheetLayout,
  setBotPanelOpen,
  setBotPanelOverlay,
  setBotRecord,
  useBotPanelStore,
  type BotSheetLayout,
  type BotSheetMeasurement,
} from '@renderer/stores/bot-panel'
import { useBrowserStore } from '@renderer/stores/browser'
import { rawBotIdFromKey, synthesizeOfflineBackupBotView } from '@shared/bot-sidebar-dedupe'
import { useConfigSyncStore } from '@renderer/stores/config-sync'
import {
  botEmptyStartKey,
  isDefaultBotEmptyStart,
  resolveBotEmptyStart,
  useBotsStore,
  type BotEmptyComposerStart,
} from '@renderer/stores/bots'
import {
  loadAllBotChats,
  loadOlderBotChats,
  useShownBotChatLoaded,
} from '@renderer/stores/bot-pages'
import {
  isAway,
  useHostsStore,
  useLocalHostLabel,
  useOtherHost,
  useTerminalAllowed,
} from '@renderer/stores/hosts'
import { hydrateSessionSummary, refreshHostSessions } from '@renderer/stores/archived-sessions'
import { useOverlayStore } from '@renderer/stores/overlays'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import {
  createTerminal,
  finishTerminalLoad,
  loadTerminals,
  terminalPanel,
  trackTerminalOpen,
  useTerminalsStore,
} from '@renderer/stores/terminals'
import { useWebHostStore } from '@renderer/stores/web-host'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import {
  botPanel,
  closeBotManage,
  openBotEditor,
  openBotManage,
  setBotPagePanel,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'
import { AgentModelPicker } from './agent-model-picker'
import { BotAvatar } from './bot-avatar'
import { BotBrowserDrawer } from './bot-browser-drawer'
import { BotDiffDialog } from './bot-diff-dialog'
import { BotSwarmDrawer } from './bot-swarm-drawer'
import { SwarmHeaderChip } from '@renderer/features/swarm/swarm-header-chip'
import { buildBotFirstPromptContent } from './bot-first-prompt'
import { BotMemoryDocPage } from './bot-memory-doc'
import { BotProfileColumn } from './bot-panel'
import { BotColumnResizer } from './bot-panel-resizer'
import { useBotColumnCounts, useBotOpenChatSummaries } from './bot-task-extras'
import { BotWorkNow } from './bot-work-now'
import { BotWorkRecord } from './bot-work-record'
import { useBotOpenWork } from './use-bot-open-work'
import { BotLockedComposer, BotStateBanner } from './bot-state-banner'
import { ChannelMark } from './channel-mark'
import { useChannelChatHint } from './channel-roles'
import { useChannelView } from './channel-view'
import './bot-pages.css'
import './bot-column-glide.css'

/** 传入 `useStartConfig` 的稳定空对象，隔离常规「新会话」的临时 picks，避免污染 Bot 空对话权限模式。 */
const EMPTY_START_PICKS: Readonly<Record<string, never>> = {}
/** 右侧 Bot 独立列纯合成器滑入/滑出动画时长（毫秒），与 CSS 动画保持一致。 */
const BOT_COLUMN_GLIDE_MS = 320
/** 窄窗浮层模式进出场动画时长（毫秒）。 */
const BOT_FLOAT_GLIDE_MS = 220

/** 跨切页缓存最近一次观测到的 Bot 单卡片宽度与窗口宽度，避免重挂首帧同步回流与二次渲染。 */
let lastBotSheetMeasurement: BotSheetMeasurement | null = null

function currentWindowWidth(): number {
  return typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0
}

const BotSettings = lazyPart(() => import('./bot-settings'))
const TerminalBottomDock = lazyPart(() =>
  import('@renderer/features/terminal/terminal-bottom-dock').then((module) => ({
    default: module.TerminalBottomDock,
  })),
)

/**
 * Bot workbench page: single sheet holding the Bot chat on the left (with optional bottom terminal
 * dock) and the Bot's own profile column (Tasks / Memory / Files) on the right across a 1px rule.
 */
export default function BotWorkbench({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const liveBot = useBotsStore((s) => s.byId[botId])
  const backupHostId = hostOfBotKey(botId)
  const backupBot = useConfigSyncStore((s) => {
    if (liveBot || !backupHostId) return undefined
    const rawId = rawBotIdFromKey(botId)
    return s.state?.remoteBotBackups?.find((b) => b.id === rawId && b.homeHostId === backupHostId)
  })
  const bot = useMemo(
    () =>
      liveBot ??
      (backupBot && backupHostId
        ? synthesizeOfflineBackupBotView(backupBot, backupHostId)
        : undefined),
    [liveBot, backupBot, backupHostId],
  )
  const refreshTargets = useBotsStore((s) => s.refreshTargets)
  const listWorkspace = useBotsStore((s) => s.listWorkspace)
  const loadMemoryProposals = useBotsStore((s) => s.loadMemoryProposals)
  const shownChatId = useBotsStore((s) => s.chatShown?.[botId] ?? null)
  const chats = useMemo(() => (bot ? botChats(bot) : []), [bot])
  const openChats = useMemo(() => chats.filter((chat) => !chat.archived), [chats])
  const chat = openChats.find((item) => item.id === shownChatId) ?? openChats[0] ?? null
  useShownBotChatLoaded(botId, shownChatId)
  const chatSessionId = chat?.sessionId ?? null
  const mainSessionId = bot?.mainSessionId ?? null
  const hasChatSummary = useSessionsStore((s) =>
    chatSessionId ? Boolean(s.byId[chatSessionId]) : false,
  )
  const placeProjectPath = useSessionsStore((s) => {
    const summary =
      (chatSessionId ? s.byId[chatSessionId] : undefined) ??
      (mainSessionId ? s.byId[mainSessionId] : undefined)
    return summary?.projectPath || null
  })
  const chatIdle = useSessionsStore((s) => {
    const status = chatSessionId ? s.byId[chatSessionId]?.status : undefined
    return status !== 'running' && status !== 'awaiting_permission'
  })
  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const mappedHome = useBotsStore((s) =>
    s.homes && Object.hasOwn(s.homes, botId) ? (s.homes[botId] ?? null) : undefined,
  )
  const homeHostId =
    resolveBotHomeHostId({
      botId,
      homes: mappedHome === undefined ? undefined : { [botId]: mappedHome },
      learnedHostId: botHost(botId),
    }) ?? backupHostId
  const home = useOtherHost(homeHostId)
  const offline = Boolean(home && isAway(home.connection)) || Boolean(!liveBot && backupBot)
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const webHostName = useWebHostStore((s) => s.host?.name?.trim() || null)
  const hostName = home?.name ?? backupBot?.homeHostName ?? selfName ?? webHostName ?? localName
  const settingsPage = useViewStore((s) => (s.botManage?.botId === botId ? s.botManage.page : null))
  const memoryDoc = useBotPanelStore((s) => (s.memoryDoc?.botId === botId ? s.memoryDoc : null))
  const recordShown =
    useBotPanelStore((s) => s.record === botId) && settingsPage === null && memoryDoc === null
  const [folder, setFolder] = useState<{ botId: string; path: string } | null>(null)
  const [syncedChatKey, setSyncedChatKey] = useState<string | null>(null)

  // Measure the single card to switch the right column into a floating sheet below 560px chat room.
  const sheetRef = useRef<HTMLDivElement>(null)
  const oneRef = useRef<HTMLDivElement>(null)
  const chatColRef = useRef<HTMLDivElement>(null)
  const [chatColEl, setChatColEl] = useState<HTMLDivElement | null>(null)
  const setChatColNode = useCallback((node: HTMLDivElement | null) => {
    chatColRef.current = node
    setChatColEl(node)
  }, [])
  const slotRef = useRef<HTMLDivElement>(null)
  const preferredWidth = useBotPanelStore((s) => botPanelWidth(s, botId))
  const dockedOpen = useBotPanelStore((s) => !s.closed[botId])
  const overlayOpen = useBotPanelStore((s) => s.overlay === botId)
  const sheetWidthRef = useRef<number>(
    estimateBotSheetWidth(lastBotSheetMeasurement, currentWindowWidth(), preferredWidth),
  )
  const [sheetLayout, setSheetLayout] = useState<BotSheetLayout>(() =>
    resolveBotSheetLayout(
      estimateBotSheetWidth(lastBotSheetMeasurement, currentWindowWidth(), preferredWidth),
      preferredWidth,
    ),
  )
  const [liveIconsOnly, setLiveIconsOnly] = useState<boolean | null>(null)
  const [resizing, setResizing] = useState(false)

  const hasBot = Boolean(bot)
  useLayoutEffect(() => {
    const el = sheetRef.current
    if (!el) return
    const syncLayout = (rawWidth: number, recordMeasurement: boolean) => {
      const width = Math.round(rawWidth)
      if (width > 0) {
        sheetWidthRef.current = width
        if (recordMeasurement) {
          lastBotSheetMeasurement = {
            sheetWidth: width,
            windowWidth: currentWindowWidth(),
          }
        }
      }
      const next = resolveBotSheetLayout(sheetWidthRef.current, preferredWidth)
      setSheetLayout((prev) => (sameBotSheetLayout(prev, next) ? prev : next))
    }
    // 仅按内存中的已知宽度校对偏好列宽，绝不在挂载期同步读取 el.clientWidth 触发强制回流；
    // 真实容器尺寸由 ResizeObserver 在浏览器自然布局后异步校对，且仅在布局状态变更时触发更新。
    syncLayout(sheetWidthRef.current, false)
    const observer = new ResizeObserver(([entry]) => {
      if (entry) syncLayout(entry.contentRect.width, true)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [botId, hasBot, preferredWidth])

  const { floating, drawerFloating, dockedWidth, floatWidth } = sheetLayout
  const columnOpen = floating ? overlayOpen : dockedOpen
  const showColumnArea = settingsPage === null && memoryDoc === null && !recordShown
  const browserOpen = useViewStore(
    (s) =>
      !isWeb && showColumnArea && chatSessionId !== null && s.sidePane[chatSessionId] === 'browser',
  )
  const swarmOpen = useViewStore(
    (s) => showColumnArea && chatSessionId !== null && s.sidePane[chatSessionId] === 'swarm',
  )
  const rightDrawerOpen = browserOpen || swarmOpen
  const showProfileArea = showColumnArea && !rightDrawerOpen
  // A docked column has the title row's right end; a floating one lies below the row.
  const columnDocked = rightDrawerOpen
    ? !drawerFloating
    : showProfileArea && !floating && dockedOpen
  useToastArea(
    'content',
    chatColRef,
    shouldAnchorBotToastToChatColumn({
      hasChatCol: Boolean(chatColEl),
      rightDrawerOpen,
      showProfileArea,
      floating,
      dockedOpen,
    }),
  )

  // 使用纯 GPU 合成器动画驱动展开/收起，避免逐帧 width 过渡引发左侧会话区全量重排；
  // 收起后保留已打开过的列实例（隐藏且 inert），再次展开时零重挂载、零重复拉取。
  const [dockedGlide, setDockedGlide] = useState<'open' | 'close' | null>(null)
  const [floatGlide, setFloatGlide] = useState<'open' | 'close' | null>(null)
  const [slotHydrated, setSlotHydrated] = useState({ botId, ready: dockedOpen })
  const [prevColumn, setPrevColumn] = useState({
    botId,
    dockedOpen,
    overlayOpen,
    floating,
    showColumnArea: showProfileArea,
  })
  if (
    slotHydrated.botId !== botId ||
    (dockedOpen && !floating && showProfileArea && !slotHydrated.ready)
  ) {
    setSlotHydrated({ botId, ready: dockedOpen && !floating && showProfileArea })
  }
  if (
    prevColumn.botId !== botId ||
    prevColumn.dockedOpen !== dockedOpen ||
    prevColumn.overlayOpen !== overlayOpen ||
    prevColumn.floating !== floating ||
    prevColumn.showColumnArea !== showProfileArea
  ) {
    const sameContext =
      prevColumn.botId === botId &&
      prevColumn.floating === floating &&
      prevColumn.showColumnArea &&
      showProfileArea &&
      !prefersReducedMotion()
    const nextDockedGlide: 'open' | 'close' | null =
      sameContext && !floating && prevColumn.dockedOpen !== dockedOpen
        ? dockedOpen
          ? 'open'
          : 'close'
        : null
    const nextFloatGlide: 'open' | 'close' | null =
      sameContext && floating && prevColumn.overlayOpen !== overlayOpen
        ? overlayOpen
          ? 'open'
          : 'close'
        : null
    setPrevColumn({ botId, dockedOpen, overlayOpen, floating, showColumnArea: showProfileArea })
    setDockedGlide(nextDockedGlide)
    setFloatGlide(nextFloatGlide)
  }

  // 在首帧绘制前写入一次性合成器起点偏移，支持连续点击时中途无缝反向折返。
  const interruptedRef = useRef<{ x: number; opacity: string | null } | null>(null)
  useLayoutEffect(() => {
    const one = oneRef.current
    const slot = slotRef.current
    if (!one || !dockedGlide || !showProfileArea || floating) {
      interruptedRef.current = null
      if (one) {
        delete one.dataset.glide
        one.style.removeProperty('--kbp-glide-w')
        one.style.removeProperty('--kbp-glide-open-x')
        one.style.removeProperty('--kbp-glide-from-x')
      }
      return
    }
    const width = slot && slot.offsetWidth > 0 ? slot.offsetWidth : dockedWidth
    const previous = interruptedRef.current
    interruptedRef.current = null
    const clampedTx = previous && Math.min(Math.max(previous.x, 0), width)
    const body = slot?.querySelector<HTMLElement>('.kbp-body') ?? null
    if (previous?.opacity) body?.style.setProperty('--kbp-glide-from-opacity', previous.opacity)
    one.style.setProperty('--kbp-glide-w', `${width}px`)
    if (dockedGlide === 'open') {
      one.style.setProperty('--kbp-glide-open-x', `${clampedTx ?? width}px`)
      one.style.removeProperty('--kbp-glide-from-x')
    } else {
      one.style.setProperty('--kbp-glide-from-x', `${clampedTx ?? 0}px`)
      one.style.removeProperty('--kbp-glide-open-x')
    }
    one.dataset.glide = dockedGlide
    return () => {
      interruptedRef.current =
        one.dataset.glide && slot
          ? {
              x: readTranslateX(getComputedStyle(slot).transform),
              opacity: body && getComputedStyle(body).opacity,
            }
          : null
      body?.style.removeProperty('--kbp-glide-from-opacity')
      delete one.dataset.glide
      one.style.removeProperty('--kbp-glide-w')
      one.style.removeProperty('--kbp-glide-open-x')
      one.style.removeProperty('--kbp-glide-from-x')
    }
  }, [dockedGlide, dockedWidth, floating, showProfileArea])

  useEffect(() => {
    if (!dockedGlide) return
    const timer = window.setTimeout(() => {
      interruptedRef.current = null
      setDockedGlide(null)
    }, BOT_COLUMN_GLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [dockedGlide])

  useEffect(() => {
    if (!floatGlide) return
    const timer = window.setTimeout(() => {
      setFloatGlide(null)
    }, BOT_FLOAT_GLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [floatGlide])

  // Escape closes the floating column when no higher overlay/dialog is open.
  useEffect(() => {
    if (!showProfileArea || !floating || !overlayOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (Object.keys(useOverlayStore.getState().dismissible).length > 0) return
      if (Object.keys(useBackLayersStore.getState().layers).length > 0) return
      event.preventDefault()
      setBotPanelOverlay(botId, false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [botId, floating, overlayOpen, showProfileArea])

  // Fetch pending memory proposals even when the column is collapsed so the top bar waiting count stays accurate.
  useEffect(() => {
    if (!hasBot || offline) return
    void loadMemoryProposals(botId).catch(() => {})
  }, [botId, hasBot, offline, loadMemoryProposals])

  // Refresh session list if the active chat session is not yet cached locally.
  const missingChatKey =
    chatSessionId && !hasChatSummary ? `${homeHostId ?? ''}\0${chatSessionId}` : null
  const waitingInitialLocalSessions = homeHostId === null && !sessionsLoaded
  const needsChatSync =
    missingChatKey !== null &&
    !offline &&
    !waitingInitialLocalSessions &&
    syncedChatKey !== missingChatKey

  useEffect(() => {
    if (!needsChatSync || !missingChatKey) return
    let stale = false
    const sync = refreshHostSessions(homeHostId).then(async () => {
      if (chatSessionId && !useSessionsStore.getState().byId[chatSessionId]) {
        await hydrateSessionSummary(chatSessionId, homeHostId, { includeFamily: true })
      }
    })
    void sync
      .catch(() => {})
      .finally(() => {
        if (!stale) setSyncedChatKey(missingChatKey)
      })
    return () => {
      stale = true
    }
  }, [homeHostId, chatSessionId, missingChatKey, needsChatSync])

  useEffect(() => {
    if (offline) return
    void refreshTargets(homeHostId)
  }, [homeHostId, offline, refreshTargets])

  const panel = chatSessionId ?? bot?.mainSessionId ?? botPanel(botId)
  useEffect(() => {
    setBotPagePanel(botId, panel)
  }, [botId, panel])

  const terminalProjectPath = useTerminalsStore((s) => {
    for (const terminal of Object.values(s.byId)) {
      if (terminalPanel(terminal) === panel && terminal.projectPath) {
        return terminal.projectPath
      }
    }
    return null
  })

  const needsFolder = !!bot && !placeProjectPath && !offline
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
    placeProjectPath ?? (folder?.botId === botId ? folder.path : null) ?? terminalProjectPath

  // Bottom-docked terminal support inside the Bot chat column.
  const terminalAllowed = useTerminalAllowed(projectPath ?? '')
  const bottomTerminalOpen = useViewStore((s) => s.bottomTerminalOpen[panel] === true)
  const showBottomTerminal =
    showColumnArea && bottomTerminalOpen && terminalAllowed && Boolean(projectPath)
  const termPrev = useRef({ panel, open: showBottomTerminal })
  const termOpening = useRef(false)

  useEffect(() => {
    const now = { panel, open: showBottomTerminal }
    const tracked = trackTerminalOpen(termPrev.current, now, termOpening.current)
    termOpening.current = tracked.opening
    termPrev.current = now
    if (!showBottomTerminal || !projectPath) return
    let stale = false
    void loadTerminals(projectPath, panel).then((loaded) => {
      finishTerminalLoad(projectPath, panel, {
        explicitOpen: tracked.explicitOpen,
        stale,
        loaded,
      })
    })
    return () => {
      stale = true
    }
  }, [panel, projectPath, showBottomTerminal])

  useEffect(
    () =>
      onAppEvent((event) => {
        if (!terminalAllowed || !projectPath) return
        if (
          event.kind !== 'new-terminal' &&
          event.kind !== 'run-in-terminal' &&
          event.kind !== 'open-terminal' &&
          event.kind !== 'sign-in-terminal'
        ) {
          return
        }
        if (event.panel && event.panel !== panel) return
        if (event.kind === 'new-terminal') {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel)
        } else if (event.kind === 'run-in-terminal') {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel, undefined, { text: event.command, run: false })
        } else if (event.kind === 'open-terminal') {
          toggleTerminal(panel, true)
          void createTerminal(
            event.projectPath ?? projectPath,
            panel,
            undefined,
            event.folder ? { folder: event.folder } : undefined,
          )
        } else if (event.kind === 'sign-in-terminal') {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel, undefined, {
            text: event.command,
            run: true,
            signInAgent: event.agentId,
          })
        }
      }),
    [panel, projectPath, terminalAllowed],
  )

  const handleCloseColumn = useCallback(() => {
    // Release focus inside the column before hiding so aria-hidden never traps focus.
    const active = document.activeElement
    if (active instanceof HTMLElement && slotRef.current?.contains(active)) {
      active.blur()
    }
    if (floating) setBotPanelOverlay(botId, false)
    else setBotPanelOpen(botId, false)
  }, [botId, floating])

  if (!bot || !chat) {
    return (
      <div
        data-kettu-region="bot"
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

  const showHistoryOnTopBar =
    openChats.length < 2 &&
    botChatCount(bot, 'archived') > 0 &&
    settingsPage === null &&
    memoryDoc === null &&
    !recordShown

  const iconsOnly = liveIconsOnly ?? dockedWidth < ICONS_ONLY_BOT_PANEL_WIDTH

  const handleOpenColumn = () => {
    if (chatSessionId && rightDrawerOpen) {
      closeBotRightDrawer(chatSessionId, { markDismissed: true })
    }
    if (floating) setBotPanelOverlay(bot.id, true)
    else setBotPanelOpen(bot.id, true)
  }
  const handleToggleBrowser = () => {
    if (!chatSessionId) return
    if (browserOpen) closeBotBrowser(chatSessionId)
    else openBotBrowser(chatSessionId, bot.id)
  }
  const handleToggleSwarm = () => {
    if (!chatSessionId) return
    if (swarmOpen) closeBotSwarm(chatSessionId, { markDismissed: true })
    else openBotSwarm(chatSessionId, bot.id)
  }

  const topBar = (
    <BotTopBar
      bot={bot}
      chatSessionId={chatSessionId}
      browserOpen={browserOpen}
      onToggleBrowser={handleToggleBrowser}
      swarmOpen={swarmOpen}
      onToggleSwarm={handleToggleSwarm}
      settingsShown={settingsPage !== null}
      memoryDocShown={memoryDoc !== null}
      recordShown={recordShown}
      columnOpen={!rightDrawerOpen && columnOpen}
      floating={floating}
      onOpenColumn={handleOpenColumn}
      onCloseColumn={handleCloseColumn}
      historyTrigger={
        showHistoryOnTopBar ? (
          <TopBarHistoryMenu bot={bot} openChats={openChats} shown={chat} />
        ) : null
      }
    />
  )
  const strip = <ChatStrip bot={bot} chats={openChats} shown={chat} />
  const banner = <BotStateBanner bot={bot} home={home} hostName={hostName} offline={offline} />
  const awayBar = offline ? (
    <BotLockedComposer placeholder={t('state.offlineComposer', { host: hostName })} />
  ) : undefined
  const lockedBar =
    bot.paused && chatIdle ? (
      <BotLockedComposer placeholder={t('state.pausedComposer', { name: bot.name })} />
    ) : undefined

  let content: ReactNode
  if (memoryDoc) {
    const docKey =
      memoryDoc.mode === 'edit' ? `edit:${memoryDoc.entryId}` : `create:${memoryDoc.from}`
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <BotMemoryDocPage
          key={docKey}
          bot={bot}
          target={memoryDoc}
          offlineHost={offline ? hostName : null}
        />
      </div>
    )
  } else if (settingsPage) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <PartBoundary>
          <BotSettings botId={botId} page={settingsPage} />
        </PartBoundary>
      </div>
    )
  } else if (recordShown) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <BotWorkRecord bot={bot} homeName={hostName} offline={offline} />
      </div>
    )
  } else if (chatSessionId && hasChatSummary) {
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
          soleEmpty={openChats.length <= 1 && chat.sessionId === null}
          offline={offline}
          homeName={hostName}
          hostId={homeHostId}
        />
      </div>
    )
  }

  const memoryDocKey = memoryDoc
    ? memoryDoc.mode === 'edit'
      ? `edit:${memoryDoc.entryId}`
      : 'create'
    : ''
  const bodyResetKey = `${bot.id}:${memoryDocKey}:${settingsPage ?? ''}:${recordShown ? 'record' : ''}:${chat.id}:${chatSessionId ?? ''}`
  const slotOpenNow = dockedOpen
  const slotMountedNow = dockedOpen || (slotHydrated.botId === botId && slotHydrated.ready)
  const floatMountedNow = columnOpen || floatGlide === 'close'

  return (
    <div
      ref={sheetRef}
      data-kettu-region="bot"
      className={cn(
        'kbw-chat-sheet',
        SHEET,
        offline &&
          '[&_.ks-thread]:opacity-60 [&_.ks-thread]:grayscale [&_.ks-thread]:transition-[opacity,filter]',
      )}
    >
      <div ref={oneRef} className={cn('kbp-one', floating && 'kbp-one--float')}>
        <div ref={setChatColNode} className="kbp-chat">
          <OverlayBoundaryContext value={rightDrawerOpen ? chatColEl : null}>
            <RowEndContext value={!columnDocked}>
              <div className="kbp-chat__body">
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
            </RowEndContext>
          </OverlayBoundaryContext>
          {showBottomTerminal && projectPath && (
            <PartBoundary>
              <TerminalBottomDock
                panel={panel}
                projectPath={projectPath}
                containerRef={chatColRef}
                allowMoveToSide={false}
              />
            </PartBoundary>
          )}
        </div>

        {browserOpen && chatSessionId && (
          <BotBrowserDrawer
            sessionId={chatSessionId}
            containerRef={oneRef}
            onClose={() => closeBotBrowser(chatSessionId)}
          />
        )}

        {swarmOpen && chatSessionId && (
          <BotSwarmDrawer
            sessionId={chatSessionId}
            containerRef={oneRef}
            onClose={() => closeBotSwarm(chatSessionId, { markDismissed: true })}
          />
        )}

        {showProfileArea && !floating && (
          <div
            key={bot.id}
            ref={slotRef}
            className={cn(
              'kbp-slot',
              slotOpenNow ? 'kbp-slot--open' : 'kbp-slot--closed',
              resizing && 'kbp-slot--resizing',
            )}
            style={{ '--kbp-w': `${dockedWidth}px` } as CSSProperties}
            aria-hidden={!slotOpenNow}
            inert={!slotOpenNow || undefined}
          >
            {slotMountedNow && (
              <div className="kbp-slot__inner">
                <BotColumnResizer
                  botId={bot.id}
                  containerRef={oneRef}
                  slotRef={slotRef}
                  onResizeStart={() => {
                    setDockedGlide(null)
                    setResizing(true)
                  }}
                  onLiveIconsOnly={setLiveIconsOnly}
                  onResizeEnd={() => setResizing(false)}
                />
                <BotProfileColumn
                  bot={bot}
                  hostName={hostName}
                  offlineHost={offline ? hostName : null}
                  floating={false}
                  iconsOnly={iconsOnly}
                  onClose={handleCloseColumn}
                />
              </div>
            )}
          </div>
        )}

        {showProfileArea && floating && floatMountedNow && (
          <>
            {columnOpen && (
              <div
                className="kbp-float-backdrop app-region-no-drag"
                aria-hidden="true"
                onClick={handleCloseColumn}
              />
            )}
            <div
              className={cn('kbp-float-wrap', columnOpen && 'app-region-no-drag')}
              data-closing={floatGlide === 'close' ? '' : undefined}
              style={{ '--kbp-w': `${floatWidth}px` } as CSSProperties}
              aria-hidden={!columnOpen}
              inert={!columnOpen || undefined}
            >
              <BotProfileColumn
                bot={bot}
                hostName={hostName}
                offlineHost={offline ? hostName : null}
                floating
                iconsOnly={floatWidth < ICONS_ONLY_BOT_PANEL_WIDTH}
                onClose={handleCloseColumn}
              />
            </div>
          </>
        )}
      </div>
      <BotDiffDialog botId={bot.id} />
    </div>
  )
}

/**
 * Bot top bar: clickable identity on the left; on the right, + New chat (and when the Bot column
 * is collapsed, one priority status button, the settings button, and the column toggle in the
 * exact top-right corner).
 */
export function BotTopBar({
  bot,
  chatSessionId = null,
  browserOpen = false,
  onToggleBrowser,
  swarmOpen = false,
  onToggleSwarm,
  settingsShown = false,
  memoryDocShown = false,
  recordShown = false,
  columnOpen = true,
  floating = false,
  onOpenColumn,
  onCloseColumn,
  historyTrigger = null,
}: {
  bot: BotView
  chatSessionId?: string | null
  browserOpen?: boolean
  onToggleBrowser?: () => void
  swarmOpen?: boolean
  onToggleSwarm?: () => void
  settingsShown?: boolean
  memoryDocShown?: boolean
  recordShown?: boolean
  columnOpen?: boolean
  floating?: boolean
  onOpenColumn?: () => void
  onCloseColumn?: () => void
  historyTrigger?: ReactNode
}) {
  const { t } = useTranslation('bots')
  const newChat = useNewChat(bot.id)
  const waitingChats = useBotOpenChatSummaries(bot)
  const avatarStatus: BotStatus = bot.paused
    ? 'paused'
    : Object.keys(waitingChats).length > 0
      ? 'needs_you'
      : bot.status

  const toggleSettings = () => {
    guardMainNavigation(() => {
      closeBotMemoryDoc()
      setBotRecord(bot.id, false)
      if (settingsShown) closeBotManage()
      else openBotManage(bot.id, 'brain')
    })
  }

  const inChat = !settingsShown && !memoryDocShown && !recordShown
  const drawerOpen = browserOpen || swarmOpen
  const showCollapsedControls = inChat && (!columnOpen || floating || drawerOpen)
  const showStatusButton = inChat && !columnOpen && !drawerOpen

  return (
    <TopBar>
      <BarGroup className={cn('kbw-ident-wrap', BAR_TITLE)}>
        <button
          type="button"
          className="kbw-ident"
          aria-label={t('page.settings')}
          data-active={settingsShown ? '' : undefined}
          onClick={toggleSettings}
        >
          <BotAvatar
            avatar={bot.avatar}
            name={bot.name}
            botId={bot.id}
            size={22}
            status={avatarStatus}
          />
          <h1 className="kbw-ident__name">{bot.name}</h1>
          {isBotPrivate(bot) && (
            <span className="kbw-ident__lock" title={t('collab.privateMark')}>
              <Glyph icon={SquareLock01Icon} size={13} />
            </span>
          )}
          <span className="kbw-ident__handle">@{bot.handle}</span>
        </button>
      </BarGroup>
      <BarRoom />
      <BarGroup className="kbw-bar-actions">
        {inChat && (
          <>
            {chatSessionId && onToggleSwarm && (
              <SwarmHeaderChip
                sessionId={chatSessionId}
                open={swarmOpen}
                onToggle={onToggleSwarm}
              />
            )}
            {chatSessionId && <BotTopBarFamilyMenu sessionId={chatSessionId} />}
            {!isWeb && chatSessionId && onToggleBrowser && (
              <BotTopBarBrowserButton
                sessionId={chatSessionId}
                open={browserOpen}
                onToggle={onToggleBrowser}
              />
            )}
            {historyTrigger}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={newChat.busy}
              aria-label={t('newChat')}
              title={t('newChat')}
              className="kbw-bar-btn"
              onClick={newChat.open}
            >
              <Glyph icon={Add01Icon} size={15} />
              <span className="@max-[520px]/top-bar:hidden">{t('newChat')}</span>
            </Button>
          </>
        )}
        {showCollapsedControls && (
          <>
            <span aria-hidden className="kbw-bar-sep" />
            {showStatusButton && <BotTopBarStatusButton bot={bot} />}
            {!columnOpen && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('page.settings')}
                      onClick={toggleSettings}
                    />
                  }
                >
                  <Glyph icon={Settings02Icon} size={15} />
                </TooltipTrigger>
                <TooltipContent>{t('page.settings')}</TooltipContent>
              </Tooltip>
            )}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={columnOpen ? t('panel.close') : t('panel.open')}
                    aria-pressed={columnOpen}
                    className={columnOpen ? 'bg-selected text-foreground' : undefined}
                    onClick={columnOpen ? onCloseColumn : onOpenColumn}
                  />
                }
              >
                <Glyph icon={SidebarRightIcon} size={15} />
              </TooltipTrigger>
              <TooltipContent>{columnOpen ? t('panel.close') : t('panel.open')}</TooltipContent>
            </Tooltip>
          </>
        )}
      </BarGroup>
    </TopBar>
  )
}

/** The shown chat's sub-sessions, as the session header lists them; nothing while it has none. */
function BotTopBarFamilyMenu({ sessionId }: { sessionId: string }) {
  const family = useSessionFamily(sessionId)
  if (!family || family.parent) return null
  return (
    <GlideList
      rows=".ks-chip"
      // A narrow bar keeps the icon and its dot, as its other buttons drop their labels.
      className="ks-glide-zone ks-header-chips @max-[520px]/top-bar:[&_.ks-chip\\_\\_dim]:hidden @max-[520px]/top-bar:[&_.ks-chip\\_\\_text]:hidden"
      glideClassName="rounded-[7px]"
    >
      <SessionFamilyMenu family={family} variant="chip" />
    </GlideList>
  )
}

/** Live top-bar button revealing or hiding the current Bot chat's built-in browser drawer. */
function BotTopBarBrowserButton({
  sessionId,
  open,
  onToggle,
}: {
  sessionId: string
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('bots')
  const browser = useBrowserStore((s) => s.bySession[sessionId])
  const external = useBrowserStore((s) => s.externalBySession[sessionId])
  const unseen = useBrowserStore((s) => s.unseen[sessionId] === true)
  const control = activeBrowserControl(browser)
  const state = resolveBotBrowserButtonState({
    isWeb,
    sessionId,
    open,
    tabCount: browser?.tabs.length ?? 0,
    externalConnected: external !== undefined && external.engine !== 'builtin',
    controlKind: control?.kind ?? null,
    hasOriginRequest: browser?.originRequest != null,
    unseen,
  })
  if (!state.visible) return null

  const label = state.needsUser ? t('browser.needsYou') : t('browser.button')
  const tooltip = state.open ? t('browser.close') : t('browser.open')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-bot-browser-toggle=""
            aria-label={tooltip}
            aria-pressed={state.open}
            data-tone={state.needsUser ? 'fox' : undefined}
            className={cn(
              'kbw-bar-btn kbp-bar-browser',
              state.open && !state.needsUser && 'bg-selected text-foreground',
            )}
            onClick={onToggle}
          />
        }
      >
        {state.needsUser ? (
          <span className="kbp-fdot" aria-hidden />
        ) : state.agentActive ? (
          <TurnDots phase="working" className="text-(--thread-fox)" />
        ) : (
          <Glyph icon={Globe02Icon} size={14} />
        )}
        <span className="@max-[520px]/top-bar:hidden">{label}</span>
        {state.tabCount > 1 && <span className="kbw-bar-count">{state.tabCount}</span>}
        {state.unseen && <span className="kbw-bar-dot" aria-hidden />}
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}

/** 仅在右侧 Bot 独立列收起时挂载的顶栏状态按钮，避免列展开时与 BotProfileColumn 重复计算任务计数。 */
function BotTopBarStatusButton({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const counts = useBotColumnCounts(bot)
  if (counts.totalWaiting > 0) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kbw-bar-btn kbp-bar-status"
        data-tone="fox"
        onClick={() => openBotColumn(bot.id, 'tasks')}
      >
        <span className="kbp-fdot" aria-hidden />
        <span>{t('profile.barWaiting', { count: counts.totalWaiting })}</span>
      </Button>
    )
  }
  if (counts.working > 0) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kbw-bar-btn kbp-bar-status"
        onClick={() => openBotColumn(bot.id, 'tasks')}
      >
        <TurnDots phase="working" className="text-(--thread-fox)" />
        <span>{t('profile.barWorking', { count: counts.working })}</span>
      </Button>
    )
  }
  return null
}

/** 开启 Bot 新对话，并自动退出配置中心与记忆文档视图。 */
function useNewChat(botId: string): { busy: boolean; open: () => void } {
  const newChat = useBotsStore((s) => s.newChat)
  const [busy, setBusy] = useState(false)
  const open = () => {
    if (busy) return
    guardMainNavigation(() => {
      setBusy(true)
      closeBotManage()
      closeBotMemoryDoc()
      setBotRecord(botId, false)
      newChat(botId)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
        .finally(() => setBusy(false))
    })
  }
  return { busy, open }
}

/** 缓存最近一次测得的对话条容器宽度，避免切换对话重挂载时首帧闪回默认数量。 */
let lastMeasuredChatStripWidth: number | null = null

/** 单个对话的实时状态，用于对话条与全部对话菜单中的状态标与说明。 */
interface ChatState {
  /** 对话解析后的真实展示标题，用于按文本宽度规划对话条容量。 */
  title: string
  running: boolean
  waiting: boolean
  /** 该对话存在未读回复（由其对应会话的 unread 注意力标记推导）。 */
  unread: boolean
  /** A request waiting for the user, its title. */
  waitingTitle: string | null
  working: number
  queued: number
  at: number
}

function useChatStates(bot: BotView, chats: readonly BotChat[]): Record<string, ChatState> {
  const { t } = useTranslation('bots')
  const untitled = t('chats.untitled')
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
        title: chatTitleText(chat, summary, untitled),
        running:
          summary?.status === 'running' ||
          summary?.status === 'starting' ||
          summary?.status === 'awaiting_permission',
        waiting: summary?.status === 'awaiting_permission' || (summary?.permissionCount ?? 0) > 0,
        unread: summary?.attention === 'unread',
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
      const sessionId =
        request.status === 'waiting_user'
          ? (request.escalatedSessionId ?? botRequestChatSession(bot, request))
          : botRequestChatSession(bot, request)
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
  }, [bot, chats, summaries, requests, untitled])
}

/** 按对话自身标题或对应会话标题解析展示名称（所有对话平权，不再硬编码「主对话」）。 */
function chatTitleText(
  chat: BotChat,
  summary: { title?: string | null } | undefined,
  untitled: string,
): string {
  return (
    chat.title || (summary ? sessionTitle(summary as Parameters<typeof sessionTitle>[0]) : untitled)
  )
}

/** 响应式读取单个对话的真实展示标题。 */
function useChatTitle(chat: BotChat): string {
  const { t } = useTranslation('bots')
  const summary = useSessionsStore((s) => (chat.sessionId ? s.byId[chat.sessionId] : undefined))
  return chatTitleText(chat, summary, t('chats.untitled'))
}

/** 判断某对话当前是否空闲（无运行、无等待、无进行中或排队任务），可用于批量归档。 */
function isIdleChat(state: ChatState | undefined): boolean {
  if (!state) return true
  return !state.running && !state.waiting && state.working === 0 && state.queued === 0
}

/** 单对话隐藏对话条，仅在存在已归档对话时于顶栏提供低调历史恢复入口。 */
function TopBarHistoryMenu({
  bot,
  openChats,
  shown,
}: {
  bot: BotView
  openChats: readonly BotChat[]
  shown: BotChat
}) {
  const { t } = useTranslation('bots')
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const deleteChat = useBotsStore((s) => s.deleteChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const states = useChatStates(bot, openChats)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)
  const defaultChat = botDefaultChat(bot)
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const titleOf = (target: BotChat): string => {
    const summary = target.sessionId
      ? useSessionsStore.getState().byId[target.sessionId]
      : undefined
    return chatTitleText(target, summary, t('chats.untitled'))
  }
  const handleArchive = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await archiveChat(bot.id, target.id)
      if (target.sessionId === null) return
      toast(
        t('chats.archivedToast', { title }),
        {
          label: t('chats.archivedUndo'),
          icon: Undo02Icon,
          onClick: () => void restoreChat(bot.id, target.id).catch(fail),
        },
        { icon: Archive03Icon },
      )
    } catch (error) {
      fail(error)
    }
  }
  const confirmDelete = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await deleteChat(bot.id, target.id)
      toast(t('chats.deletedToast', { title }))
    } catch (error) {
      fail(error)
    }
  }

  return (
    <>
      <AllChatsMenu
        bot={bot}
        chats={openChats}
        shown={shown}
        states={states}
        defaultChatId={defaultChat?.id ?? null}
        compact
        onArchive={(target) => void handleArchive(target)}
        onRequestDelete={(target) => setDeleteTarget(target)}
      />
      <BotChatDeleteDialog
        botName={bot.name}
        target={deleteTarget}
        title={deleteTarget ? titleOf(deleteTarget) : ''}
        onClose={() => setDeleteTarget(null)}
        onArchive={(target) => void handleArchive(target)}
        onDelete={(target) => void confirmDelete(target)}
      />
    </>
  )
}

/**
 * 极简多对话条：仅当存在 ≥2 个开放对话时显示，单对话时彻底隐藏以消除多余噪音；
 * 且移除重复的第二个「+」按钮，新建统一收口于顶栏。
 */
function ChatStrip(props: { bot: BotView; chats: readonly BotChat[]; shown: BotChat }) {
  if (props.chats.length < 2) {
    return null
  }
  return <ChatStripRow bot={props.bot} chats={props.chats} shown={props.shown} />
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
  const archiveChat = useBotsStore((s) => s.archiveChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const deleteChat = useBotsStore((s) => s.deleteChat)
  const renameChat = useBotsStore((s) => s.renameChat)
  const setDefaultChat = useBotsStore((s) => s.setDefaultChat)
  const states = useChatStates(bot, chats)

  const [renameTarget, setRenameTarget] = useState<BotChat | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotChat | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const [stripWidth, setStripWidth] = useState<number | null>(() => lastMeasuredChatStripWidth)

  // 通过 ResizeObserver 实时感知对话条可用宽度：首次回调立即同步避免首帧闪烁，
  // 后续拖拽窗口或侧栏时通过 rAF 合并并忽略 < 2px 亚像素波动，防止临界宽度频繁抖动。
  useEffect(() => {
    const el = stripRef.current
    if (!el || typeof ResizeObserver === 'undefined') return

    let frameId: number | null = null
    let initialized = false
    const commitWidth = (rawWidth: number) => {
      const nextWidth = Math.floor(rawWidth)
      if (nextWidth <= 0) return
      lastMeasuredChatStripWidth = nextWidth
      setStripWidth((prev) => (prev !== null && Math.abs(prev - nextWidth) < 2 ? prev : nextWidth))
    }

    const observer = new ResizeObserver(([entry]) => {
      const measured = entry?.borderBoxSize?.[0]?.inlineSize ?? el.clientWidth
      if (!initialized) {
        initialized = true
        commitWidth(measured)
        return
      }
      if (frameId !== null) cancelAnimationFrame(frameId)
      frameId = requestAnimationFrame(() => {
        frameId = null
        commitWidth(measured)
      })
    })
    observer.observe(el)
    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId)
      observer.disconnect()
    }
  }, [])

  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const titleOf = (target: BotChat): string => {
    const summary = target.sessionId
      ? useSessionsStore.getState().byId[target.sessionId]
      : undefined
    return chatTitleText(target, summary, t('chats.untitled'))
  }

  const handleArchive = async (target: BotChat) => {
    const wasDefault = isBotDefaultChat(bot, target)
    const isEmpty = target.sessionId === null
    const title = titleOf(target)
    try {
      const updated = await archiveChat(bot.id, target.id)
      // 空对话直接静默关闭，避免多余弹窗干扰。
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
          icon: Undo02Icon,
          onClick: () => void restoreChat(bot.id, target.id).catch(fail),
        },
        { icon: Archive03Icon },
      )
    } catch (error) {
      fail(error)
    }
  }

  const handleSetDefault = async (target: BotChat) => {
    const title = titleOf(target)
    try {
      await setDefaultChat(bot.id, target.id)
      toast(t('chats.setDefaultDone', { title }), undefined, { icon: Home01Icon })
    } catch (error) {
      fail(error)
    }
  }

  const handleArchiveOthers = async (keep: BotChat) => {
    let archivedCount = 0
    try {
      await loadAllBotChats(bot.id, 'open')
      const all = botChats(useBotsStore.getState().byId[bot.id] ?? bot)
      const targets = all.filter(
        (item) => !item.archived && item.id !== keep.id && isIdleChat(states[item.id]),
      )
      for (const item of targets) {
        await archiveChat(bot.id, item.id)
        archivedCount++
      }
      if (archivedCount > 0) {
        toast(t('chats.archivedOthersToast', { count: archivedCount }), undefined, {
          icon: Archive03Icon,
        })
      }
    } catch (error) {
      fail(error)
    }
  }

  const openRename = (target: BotChat) => {
    setRenameTarget(target)
  }

  const submitRename = (target: BotChat, nextTitle: string): Promise<boolean> =>
    saveBotChatRename({
      botId: bot.id,
      chatId: target.id,
      nextTitle,
      renameChat,
      onError: fail,
    })

  const confirmDelete = async (target: BotChat) => {
    const wasDefault = !target.archived && isBotDefaultChat(bot, target)
    const title = titleOf(target)
    try {
      const updated = await deleteChat(bot.id, target.id)
      const nextDefault = wasDefault ? botDefaultChat(updated) : null
      const message =
        wasDefault && nextDefault && nextDefault.sessionId !== null
          ? t('chats.deletedDefaultToast', { title, next: titleOf(nextDefault) })
          : t('chats.deletedToast', { title })
      toast(message)
    } catch (error) {
      fail(error)
    }
  }

  const defaultChat = botDefaultChat(bot)
  const defaultChatId = defaultChat?.id ?? null
  const untitled = t('chats.untitled')
  const stripItems = useMemo(
    () =>
      chats.map((chat) => ({
        id: chat.id,
        chat,
        title: states[chat.id]?.title ?? chat.title ?? untitled,
        activityAt: states[chat.id]?.at ?? chat.updatedAt,
        hasLeadIcon: defaultChatId === chat.id || Boolean(chat.channel),
      })),
    [chats, states, defaultChatId, untitled],
  )
  const chatOrder = useBotChatListStore((s) => s.order[bot.id])
  const stripPlan = useMemo(
    () =>
      planBotChatStrip({
        chats: stripItems,
        defaultChatId,
        shownChatId: shown.id,
        order: chatOrder,
        containerWidth: stripWidth,
      }),
    [stripItems, defaultChatId, shown.id, chatOrder, stripWidth],
  )

  return (
    <>
      <div
        ref={stripRef}
        className="kbw-chats"
        data-compact-end={stripPlan.compactEnd ? '' : undefined}
      >
        <div className="kbw-chats__tabs" role="tablist" aria-label={t('chats.strip')}>
          {stripPlan.visible.map(({ chat }) => {
            // The chats not loaded are idle: a view carries every one that is not.
            const otherIdleCount =
              chats.filter((item) => item.id !== chat.id && isIdleChat(states[item.id])).length +
              (botChatCount(bot, 'open') - chats.length)
            return (
              <ChatChip
                key={chat.id}
                chat={chat}
                bot={bot}
                state={states[chat.id]}
                selected={chat.id === shown.id}
                isDefault={defaultChatId === chat.id}
                canDismiss={chat.sessionId !== null || chats.length > 1}
                otherIdleCount={otherIdleCount}
                onSelect={() => {
                  closeBotManage()
                  showChat(bot.id, chat.id)
                }}
                onArchive={() => void handleArchive(chat)}
                onRename={() => openRename(chat)}
                onSetDefault={() => void handleSetDefault(chat)}
                onRequestDelete={() => setDeleteTarget(chat)}
                onArchiveOthers={() => void handleArchiveOthers(chat)}
              />
            )
          })}
        </div>
        <AllChatsMenu
          bot={bot}
          chats={chats}
          shown={shown}
          states={states}
          defaultChatId={defaultChatId}
          hiddenCount={stripPlan.hiddenCount + botChatCount(bot, 'open') - chats.length}
          onArchive={(target) => void handleArchive(target)}
          onRequestDelete={(target) => setDeleteTarget(target)}
        />
      </div>

      <BotChatRenameDialog
        target={renameTarget}
        initialTitle={renameTarget ? titleOf(renameTarget) : ''}
        onClose={() => setRenameTarget(null)}
        onSave={submitRename}
      />

      <BotChatDeleteDialog
        botName={bot.name}
        target={deleteTarget}
        title={deleteTarget ? titleOf(deleteTarget) : ''}
        onClose={() => setDeleteTarget(null)}
        onArchive={(target) => void handleArchive(target)}
        onDelete={(target) => void confirmDelete(target)}
      />
    </>
  )
}

function ChatChip({
  chat,
  bot,
  state,
  selected,
  isDefault,
  canDismiss,
  otherIdleCount,
  onSelect,
  onArchive,
  onRename,
  onSetDefault,
  onRequestDelete,
  onArchiveOthers,
}: {
  chat: BotChat
  bot: BotView
  state: ChatState | undefined
  selected: boolean
  isDefault: boolean
  canDismiss: boolean
  otherIdleCount: number
  onSelect: () => void
  onArchive: () => void
  onRename: () => void
  onSetDefault: () => void
  onRequestDelete: () => void
  onArchiveOthers: () => void
}) {
  const { t } = useTranslation('bots')
  const title = useChatTitle(chat)
  const isEmpty = chat.sessionId === null
  const canSetDefault = !isDefault && isBotDefaultCandidate(chat)
  const actionLabel = isEmpty ? t('chats.closeEmpty') : t('chats.archiveThis')
  const chipFlex = resolveBotChatChipFlex({
    title,
    hasLeadIcon: isDefault || Boolean(chat.channel),
  })
  const chipStyle =
    chipFlex.tier === 'long'
      ? ({ '--kbw-chat-max': `${chipFlex.maxWidth}px` } as CSSProperties)
      : undefined

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <div
            className="kbw-chat"
            data-selected={selected ? '' : undefined}
            data-default={isDefault ? '' : undefined}
            data-dismissable={canDismiss ? '' : undefined}
            data-flex-tier={chipFlex.tier}
            style={chipStyle}
          />
        }
      >
        <button
          type="button"
          role="tab"
          aria-selected={selected}
          className="kbw-chat__btn"
          title={
            isDefault ? `${title} · ${t('chats.defaultTooltip', { handle: bot.handle })}` : title
          }
          onClick={onSelect}
        >
          <ChatLead
            chat={chat}
            isDefault={isDefault}
            state={state}
            selected={selected}
            mark={
              chat.channel && (
                <ChannelChatMark botId={bot.id} channelKey={chat.channel.channelKey} />
              )
            }
          />
          <span className="kbw-chat__t">{title}</span>
        </button>
        {canDismiss && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kbw-chat__action"
                  aria-label={actionLabel}
                  onClick={(event) => {
                    event.stopPropagation()
                    onArchive()
                  }}
                />
              }
            >
              <Glyph icon={isEmpty ? Cancel01Icon : Archive03Icon} size={12} />
            </TooltipTrigger>
            <TooltipContent>{actionLabel}</TooltipContent>
          </Tooltip>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        className="min-w-[calc(208px*var(--ui-scale))] max-w-[calc(280px*var(--ui-scale))]"
      >
        <ContextMenuGroup>
          <ContextMenuLabel className="flex h-auto flex-col items-start gap-0.5 py-1.5">
            <span className="max-w-full truncate text-small font-medium text-primary">{title}</span>
            {isDefault && (
              <span className="text-caption font-normal text-tertiary">
                {t('chats.defaultSubtitle', { handle: bot.handle })}
              </span>
            )}
          </ContextMenuLabel>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        {isEmpty ? (
          <ContextMenuItem disabled={!canDismiss} onClick={onArchive}>
            <MenuGlyph icon={Cancel01Icon} />
            <span>{t('chats.closeEmpty')}</span>
          </ContextMenuItem>
        ) : (
          <>
            <ContextMenuItem onClick={onRename}>
              <MenuGlyph icon={PencilEdit01Icon} />
              <span>{t('chats.rename')}</span>
            </ContextMenuItem>
            {canSetDefault && (
              <ContextMenuItem onClick={onSetDefault}>
                <MenuGlyph icon={Home01Icon} />
                <span>{t('chats.setDefault')}</span>
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem onClick={onArchive}>
              <MenuGlyph icon={Archive03Icon} />
              <span>{t('chats.archiveThis')}</span>
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={onRequestDelete}>
              <Glyph icon={Delete02Icon} size={15} />
              <span>{t('chats.deleteMenu')}</span>
            </ContextMenuItem>
          </>
        )}
        {otherIdleCount > 0 && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={onArchiveOthers}>
              <MenuGlyph icon={Archive03Icon} />
              <span>{t('chats.archiveOthers', { count: otherIdleCount })}</span>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** The mark of the channel a chat holds a conversation of. */
function ChannelChatMark({ botId, channelKey }: { botId: string; channelKey: string }) {
  return <ChannelMark channel={useChannelView(botId, channelKey)} size={13} />
}

/** 对话前导标记：默认对话展示低调 Home01Icon，外部渠道展示渠道标，同时保留运行九点阵、等待橙点与未读蓝点。 */
function ChatLead({
  isDefault = false,
  selected = false,
  state,
  mark,
}: {
  chat: BotChat
  isDefault?: boolean
  selected?: boolean
  state: ChatState | undefined
  mark?: ReactNode
}) {
  return (
    <>
      {isDefault ? <Glyph icon={Home01Icon} size={13} /> : mark}
      {state?.waiting ? (
        <span aria-hidden className="kbw-chat__dot" />
      ) : state?.running || (state?.working ?? 0) > 0 ? (
        <TurnDots phase="working" />
      ) : !selected && state?.unread ? (
        <span aria-hidden className="kbw-chat__unread" />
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
  defaultChatId,
  compact = false,
  hiddenCount = 0,
  onArchive,
  onRequestDelete,
}: {
  bot: BotView
  chats: readonly BotChat[]
  shown: BotChat
  states: Record<string, ChatState>
  defaultChatId: string | null
  compact?: boolean
  /** 当前因容器宽度限制而收进溢出菜单的开放对话数量。 */
  hiddenCount?: number
  onArchive: (chat: BotChat) => void
  onRequestDelete: (chat: BotChat) => void
}) {
  const { t } = useTranslation('bots')
  const channelHint = useChannelChatHint(bot)
  const showChat = useBotsStore((s) => s.showChat)
  const restoreChat = useBotsStore((s) => s.restoreChat)
  const archived = useMemo(
    () =>
      botChats(bot)
        .filter((chat) => chat.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [bot],
  )
  const loadOpen = useCallback(() => loadOlderBotChats(bot.id, 'open'), [bot.id])
  const loadArchived = useCallback(() => loadOlderBotChats(bot.id, 'archived'), [bot.id])
  const openCount = botChatCount(bot, 'open')
  const now = useNow()
  const lead = chats.find((chat) => chat.id === defaultChatId) ?? chats[0]!
  const chatOrder = useBotChatListStore((s) => s.order[bot.id])
  const ordered = orderBotChats(chats, lead.id, chatOrder, (chat) => states[chat.id]?.at ?? 0)
  const fail = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const describe = (chat: BotChat): string => {
    const state = states[chat.id]
    const busy = state && (state.waiting || state.running || state.working > 0 || state.queued > 0)
    if (chat.id === defaultChatId && !busy) {
      return t('chats.mainHint', { handle: bot.handle })
    }
    if (chat.channel && !busy) {
      return chat.channel.direct ? t('chats.channelDirectHint') : channelHint(chat.channel)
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
  const shownCanDismiss = shown.sessionId !== null || chats.length > 1
  const hasOverflow = hiddenCount > 0
  const allLabel = t('chats.all', { count: openCount })
  const overflowLabel = hasOverflow
    ? t('chats.allOverflowLabel', { hidden: hiddenCount, total: openCount })
    : allLabel

  return (
    <DropdownMenu>
      {compact ? (
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('chats.archived')}
              title={t('chats.archived')}
            />
          }
        >
          <Glyph icon={Clock01Icon} size={15} />
        </DropdownMenuTrigger>
      ) : (
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              className="kbw-chats__end"
              data-overflow={hasOverflow ? '' : undefined}
              aria-label={overflowLabel}
              title={hasOverflow ? overflowLabel : undefined}
            />
          }
        >
          {hasOverflow ? (
            <>
              <span className="kbw-chats__more">+{hiddenCount}</span>
              <span aria-hidden className="kbw-chats__sep">
                ·
              </span>
              <span className="kbw-chats__all">{allLabel}</span>
            </>
          ) : (
            <>
              <Glyph icon={Clock01Icon} size={13} />
              <span className="kbw-chats__all">{allLabel}</span>
            </>
          )}
          <Glyph icon={ArrowDown01Icon} size={12} />
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="min-w-[calc(280px*var(--ui-scale))] max-w-[min(360px*var(--ui-scale),calc(100vw-16px))]"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="flex items-center gap-1.5">
            <span>{t('chats.menuTitle', { name: bot.name })}</span>
            <span className="ml-auto font-normal">{t('chats.sharedMemory')}</span>
          </DropdownMenuLabel>
          <div
            data-chat-list=""
            className="max-h-[min(calc(440px*var(--ui-scale)),60vh)] overflow-y-auto"
          >
            {ordered.map((chat) => {
              const isEmpty = chat.sessionId === null
              const canDismiss = !isEmpty || chats.length > 1
              const rowActionLabel = isEmpty ? t('chats.closeEmpty') : t('chats.archiveThis')
              return (
                <DropdownMenuItem
                  key={chat.id}
                  className={cn('group/chat-row', chat.id === shown.id && 'bg-(--bg-selected)')}
                  onClick={() => {
                    closeBotManage()
                    showChat(bot.id, chat.id)
                  }}
                >
                  <span className="grid w-4 shrink-0 place-items-center text-tertiary">
                    {chat.channel ? (
                      <ChannelChatMark botId={bot.id} channelKey={chat.channel.channelKey} />
                    ) : (
                      <ChatLead
                        chat={chat}
                        isDefault={chat.id === defaultChatId}
                        selected={chat.id === shown.id}
                        state={states[chat.id]}
                      />
                    )}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <ChatMenuTitle chat={chat} />
                    <span className="truncate text-caption text-tertiary">{describe(chat)}</span>
                  </div>
                  <span
                    className={cn(
                      'shrink-0 text-caption text-tertiary tabular-nums',
                      canDismiss &&
                        'group-hover/chat-row:hidden group-focus-within/chat-row:hidden',
                    )}
                    title={fullTime(states[chat.id]?.at ?? chat.updatedAt)}
                  >
                    {mediumAgo(states[chat.id]?.at ?? chat.updatedAt, now)}
                  </span>
                  {canDismiss && (
                    <button
                      type="button"
                      aria-label={rowActionLabel}
                      title={rowActionLabel}
                      className="hidden size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--bg-hover) hover:text-primary group-hover/chat-row:grid group-focus-within/chat-row:grid"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        onArchive(chat)
                      }}
                    >
                      <Glyph icon={isEmpty ? Cancel01Icon : Archive03Icon} size={13} />
                    </button>
                  )}
                </DropdownMenuItem>
              )
            })}
            {botHasMoreChats(bot, 'open') && (
              <LoadOlder load={loadOpen} scroller="[data-chat-list]" />
            )}
          </div>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {shownCanDismiss && (
          <DropdownMenuItem onClick={() => onArchive(shown)}>
            <MenuGlyph icon={shown.sessionId === null ? Cancel01Icon : Archive03Icon} />
            <span className="min-w-0 flex-1 truncate">
              {shown.sessionId === null ? t('chats.closeEmpty') : t('chats.archiveThis')}
            </span>
          </DropdownMenuItem>
        )}
        {shown.sessionId !== null && (
          <DropdownMenuItem variant="destructive" onClick={() => onRequestDelete(shown)}>
            <Glyph icon={Delete02Icon} size={15} />
            <span className="min-w-0 flex-1 truncate">{t('chats.deleteMenu')}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={archived.length === 0}>
            <MenuGlyph icon={Archive03Icon} />
            <span className="min-w-0 flex-1 truncate">{t('chats.archived')}</span>
            <span className="text-caption text-tertiary tabular-nums">
              {botChatCount(bot, 'archived')}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[calc(240px*var(--ui-scale))] max-w-[min(320px*var(--ui-scale),calc(100vw-16px))]">
            {archived.map((chat) => (
              <DropdownMenuItem
                key={chat.id}
                className="group/archived-row"
                onClick={() => {
                  closeBotManage()
                  void restoreChat(bot.id, chat.id).catch(fail)
                }}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <ChatMenuTitle chat={chat} />
                  <span className="truncate text-caption text-tertiary">{t('chats.restore')}</span>
                </div>
                <span
                  className="shrink-0 text-caption text-tertiary tabular-nums group-hover/archived-row:hidden group-focus-within/archived-row:hidden"
                  title={fullTime(chat.updatedAt)}
                >
                  {mediumAgo(chat.updatedAt, now)}
                </span>
                <button
                  type="button"
                  aria-label={t('chats.deleteAction')}
                  title={t('chats.deleteAction')}
                  className="hidden size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--bg-hover) hover:text-destructive group-hover/archived-row:grid group-focus-within/archived-row:grid"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    onRequestDelete(chat)
                  }}
                >
                  <Glyph icon={Delete02Icon} size={13} />
                </button>
              </DropdownMenuItem>
            ))}
            {botHasMoreChats(bot, 'archived') && (
              <LoadOlder load={loadArchived} scroller='[data-slot="dropdown-menu-sub-content"]' />
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <p className="px-2 pt-1.5 pb-1 text-caption leading-4 text-tertiary">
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
 * prompt box, attachments, native permission mode and `+` menu as New session. The agent, model,
 * effort and permission mode it starts on are this chat's own, picked here, the Bot's defaults
 * until changed.
 */
export function BotEmptyComposer({
  bot,
  chat,
  soleEmpty,
  offline = false,
  homeName = '',
  hostId: hostIdProp = null,
}: {
  bot: BotView
  chat?: BotChat
  /** 仅存在单一未启动对话时展示居中的 Bot 欢迎页；多对话场景下展示顶部提示+底部停靠输入框。 */
  soleEmpty?: boolean
  offline?: boolean
  /** The home computer's name, for what the box says while it is offline. */
  homeName?: string
  hostId?: string | null
}) {
  const { t } = useTranslation('bots')
  const { t: tc } = useTranslation('composer')
  const shownChat = chat ?? botChats(bot)[0]!
  const isMain = shownChat.kind === 'main'
  // `pendingMain` is the default chat's, which the first chat need not be any more.
  const sendsToMain = isMain && isBotDefaultChat(bot, shownChat)
  const showHero = soleEmpty ?? isMain
  const openWork = useBotOpenWork(bot.id, offline)
  const workNow = isMain && openWork.length > 0 && <BotWorkNow bot={bot} work={openWork} />
  const pendingKey = botEmptyStartKey(bot.id, shownChat.id)
  const sendChat = useBotsStore((s) => s.sendChat)
  const storePending = useBotsStore((s) =>
    sendsToMain
      ? (s.pendingMain?.[bot.id] ?? s.pendingChat?.[pendingKey] ?? null)
      : (s.pendingChat?.[pendingKey] ?? null),
  )
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  const gutter = useScrollbarGutter()
  const [sending, setSending] = useState(false)
  const [pendingPrompt, setPendingPrompt] = useState<{
    key: string
    content: UserContent[]
    startedAt: number
  } | null>(null)
  const composerTarget = useMemo(
    () =>
      resolveBotEmptyComposerTarget({
        botId: bot.id,
        chatId: shownChat.id,
        isMain,
        hostId: hostIdProp,
      }),
    [bot.id, shownChat.id, isMain, hostIdProp],
  )
  const { hostId, chatKey, draft } = composerTarget
  const savedStart = useBotsStore((s) => s.emptyStart[chatKey] ?? null)
  const setEmptyStart = useBotsStore((s) => s.setEmptyStart)
  const clearEmptyStart = useBotsStore((s) => s.clearEmptyStart)
  const start = useMemo<BotEmptyComposerStart>(
    () => resolveBotEmptyStart(bot, savedStart),
    [bot, savedStart],
  )
  const updateStart = (updater: (current: BotEmptyComposerStart) => BotEmptyComposerStart) => {
    noteBotPreparedActivity()
    const next = updater(start)
    if (isDefaultBotEmptyStart(bot, next)) clearEmptyStart(chatKey)
    else setEmptyStart(chatKey, next)
  }
  const sendingRef = useRef(false)
  const activePending = (pendingPrompt?.key === chatKey ? pendingPrompt : null) ?? storePending
  const disabled = bot.paused || offline || sending || activePending !== null
  const botAgentName = agentName(start.agentId, hostId)

  // 读取当前选中智能体的首启配置，在首条消息发出前即展示原生 Permission Mode 选择器。
  const startEntry = useAgentOptionsStore((s) => optionsOn(s, hostId)[start.agentId])
  const startKnown = !!startEntry && !startEntry.provisional
  useEffect(() => {
    if (!startKnown) void readFirstOptions(hostId, start.agentId)
  }, [hostId, start.agentId, startKnown])
  const startCfg = useStartConfig(start.agentId, EMPTY_START_PICKS, hostId)
  const rawMode = useMemo(
    () => startCfg?.find((o): o is SelectOption => o.category === 'mode' && isSelect(o)),
    [startCfg],
  )
  const chatCeiling = botChatCeiling(bot, shownChat)
  const chatOutside = isBotOutsideChat(shownChat)
  const emptyMode = useMemo<SelectOption | undefined>(() => {
    if (!rawMode) return undefined
    const chosen = resolveBotEmptyPermissionMode({
      agentId: start.agentId,
      bot,
      chat: shownChat,
      choices: rawMode.choices,
      explicitMode: start.mode,
      agentStartMode: startEntry?.startMode ?? null,
      fallbackValue: String(rawMode.value),
    })
    return { ...rawMode, value: chosen }
  }, [rawMode, start.agentId, start.mode, bot, shownChat, startEntry?.startMode])
  const modeControl = useModeControl(
    emptyMode,
    (_optionId, next) => {
      if (typeof next === 'string') updateStart((current) => ({ ...current, mode: next }))
      return Promise.resolve(true)
    },
    {
      ...(chatCeiling !== 'full'
        ? {
            isDisabled: (choice: string) =>
              !botModeAllowedByCeiling(start.agentId, choice, chatCeiling),
          }
        : {}),
      foot:
        chatOutside && chatCeiling !== 'full' ? (
          <span className="mt-1 block border-t border-(--border-subtle) pt-1.5">
            {t('chats.modeNoteHeld')}{' '}
            <button
              type="button"
              className="ui-ccc__menu-link underline decoration-(--border-strong) underline-offset-2"
              onClick={() => openBotManage(bot.id, 'channels')}
            >
              {t('chats.modeNoteHeldLink')}
            </button>
          </span>
        ) : (
          <span className="mt-1 block border-t border-(--border-subtle) pt-1.5">
            {t('chats.modeNote')}{' '}
            <button
              type="button"
              className="ui-ccc__menu-link underline decoration-(--border-strong) underline-offset-2"
              onClick={() => openBotManage(bot.id, 'access')}
            >
              {t('chats.modeNoteLink')}
            </button>
            {t('chats.modeNoteEnd')}
          </span>
        ),
    },
  )

  const drop = useFileDrop(bot.paused || offline ? null : draft, sending || activePending !== null)
  const box = usePromptBox({
    draft,
    sessionId: null,
    projectPath: null,
    noProject: true,
    hostId,
    disabled,
    onActivity: noteBotPreparedActivity,
  })
  const { attachments, artifacts, editor } = box
  const agentsRead = useAgentsStore((s) => hostId !== null || s.loaded)
  const agentStatus = useAgentsStore((s) => agentsOn(s, hostId).byId[start.agentId])
  const hostProviders = useAgentProvidersStore((s) => hostProviderStateOf(s.byHost, hostId))
  const agentSourceStatus = agentStatus
    ? resolveAgentSourceStatus(agentStatus, hostProviders)
    : 'ready'
  const agentUnusable =
    !!agentStatus &&
    (agentStatus.disabled ||
      agentStatus.state === 'not-installed' ||
      agentStatus.state === 'node-missing' ||
      agentStatus.state === 'node-outdated')
  const hasProviderModel =
    typeof start.model === 'string' && decodeProviderModelChoice(start.model) !== null
  const agentNeedsOfficialSignIn =
    agentSourceStatus === 'no_model_source' ||
    (agentSourceStatus === 'needs_sign_in' && !hasProviderModel)
  const chatLevel = botChatLevel(bot, shownChat)
  const canPrepare =
    !offline &&
    !bot.paused &&
    !shownChat.archived &&
    shownChat.sessionId === null &&
    agentsRead &&
    !agentUnusable &&
    !agentNeedsOfficialSignIn
  const prepareTarget = useMemo(
    () =>
      canPrepare
        ? {
            hostId,
            botId: composerTarget.botId,
            chatId: shownChat.id,
            agentId: start.agentId,
            model: start.model,
            effort: start.effort,
            mode: start.mode,
            level: chatLevel,
          }
        : null,
    [
      canPrepare,
      hostId,
      composerTarget.botId,
      shownChat.id,
      start.agentId,
      start.model,
      start.effort,
      start.mode,
      chatLevel,
    ],
  )
  const botCommands = useBotCommands(hostId, composerTarget.botId, start.agentId)
  const preparedOpening = useBotPreparedOpening(hostId, composerTarget.botId, start.agentId)
  const kettuCommands = useKettuCommands(hostId)
  useEffect(() => {
    enterBotEmptyComposer()
    return () => leaveBotEmptyComposer()
  }, [])
  useEffect(() => {
    const botsState = useBotsStore.getState()
    const pendingInStore = sendsToMain
      ? Boolean(botsState.pendingMain?.[bot.id] ?? botsState.pendingChat?.[pendingKey])
      : Boolean(botsState.pendingChat?.[pendingKey])
    if (sendingRef.current || pendingInStore) return
    if (offline) {
      prepareBotChatFor(null)
      return
    }
    void loadKettuCommands(hostId)
    prepareBotChatFor(prepareTarget)
    if (!prepareTarget) {
      void loadBotCommands(hostId, composerTarget.botId, start.agentId, start.model)
    }
  }, [
    offline,
    hostId,
    bot.id,
    pendingKey,
    sendsToMain,
    composerTarget.botId,
    start.agentId,
    start.model,
    prepareTarget,
  ])
  const commands = useMemo(
    () => botDraftSlashCommands({ kettu: kettuCommands, agent: botCommands.commands }),
    [kettuCommands, botCommands.commands],
  )
  const commandsNote: SlashNote | null =
    offline || bot.paused || agentNeedsOfficialSignIn
      ? null
      : (botCommands.loading || preparedOpening) && !botCommands.loaded
        ? 'loading'
        : null
  const stash = usePromptStash({ box, hostId, disabled })
  const toolsTheme = useThemeComponent('composer.tools')
  const add = useAddMenu({
    box,
    agentName: botAgentName,
    commands,
  })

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
    const left = dropUngrantedDraftMentions(
      draft,
      editor.current?.text() ?? box.source.text,
      bot.id,
    )
    if (left !== null) box.update(left)
    const taken = box.take()
    const { text, content } = buildBotFirstPromptContent(taken)
    if (content.length === 0) return
    const claimedPreparedId = claimBotPreparedForSend(hostId, composerTarget.botId)
    sendingRef.current = true
    setSending(true)
    setPendingPrompt({ key: chatKey, content, startedAt: Date.now() })
    // Only send overrides that differ from the Bot's defaults (including explicit native mode).
    const picked =
      start.agentId !== bot.agentId ||
      start.model !== bot.model ||
      start.effort !== bot.effort ||
      start.mode !== null
        ? {
            agentId: start.agentId,
            model: start.model,
            effort: start.effort,
            ...(start.mode !== null ? { mode: start.mode } : {}),
          }
        : undefined
    const made = draftSend(draft, rawBotId(bot.id), taken, [shownChat.id, picked ?? null])
    try {
      const res = await sendChat(bot.id, shownChat.id, text, {
        content,
        ...(picked ? { start: picked } : {}),
        ...(claimedPreparedId ? { preparedId: claimedPreparedId } : {}),
        requestId: made.pending.requestId,
      })
      const createdSessionId = resolveBotChatSessionId(
        { mainSessionId: res.bot.mainSessionId, chats: botChats(res.bot) },
        shownChat,
        res.sessionId,
      )
      if (createdSessionId) {
        botChatSessionStarted(hostId, composerTarget.botId, createdSessionId, claimedPreparedId)
        migrateStashedPromptsScope(draft, createdSessionId)
      }
    } catch (error) {
      setPendingPrompt(null)
      box.restore(taken)(error)
      if (timedOut(error)) box.setError(tc('prompt.sendUnsure'))
      keepDraftSend(draft, hostId, made, error)
      toast(sendErrorMessage(error), undefined, { tone: 'warning' })
      if (prepareTarget) prepareBotChatFor(prepareTarget)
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
    if (
      onCycleKeys(event, (category) =>
        category === 'mode' && !disabled && modeControl.onApprovalCycle
          ? modeControl.onApprovalCycle()
          : false,
      )
    ) {
      event.preventDefault()
      return
    }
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
      : showHero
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
  const starters = showHero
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
      data-kettu-region="composer"
      data-composer=""
      data-composer-session={draft}
      data-variant="new"
      data-locked={bot.paused || offline || undefined}
    >
      <ThemeRegionBackground region="composer" />
      <ChatComposer
        top={
          stash.items.length > 0 ? (
            <PromptStashTray
              scopeKey={draft}
              items={stash.items}
              draft={stash.draft}
              disabled={stash.disabled}
              onRestore={stash.restoreEntry}
              onRemove={stash.removeEntry}
              onClearAll={stash.clearAll}
            />
          ) : undefined
        }
        field={
          <PromptBox
            box={box}
            agentId={start.agentId}
            hostId={hostId}
            botId={composerTarget.botId}
            canAssignModel={!disabled}
            agentName={botAgentName}
            commands={commands}
            commandsNote={commandsNote}
            onSlashTyped={() => {
              if (!offline) {
                void loadBotCommands(hostId, composerTarget.botId, start.agentId, start.model)
              }
            }}
            placeholder={placeholder}
            label={placeholder}
            size={COMPOSER_EDITOR_SIZE}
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
        {...(disabled ? { approvalModes: [] } : modeControl)}
        models={[]}
        extra={
          <PromptStashTrigger
            draft={stash.draft}
            disabled={stash.disabled}
            onStash={stash.stashCurrent}
          />
        }
        modelSlot={
          <AgentModelPicker
            hostId={hostId}
            owner={bot.name}
            value={{ agentId: start.agentId, model: start.model, effort: start.effort }}
            onChange={(next) =>
              updateStart((current) => ({
                ...current,
                ...next,
                mode: next.agentId !== current.agentId ? null : current.mode,
              }))
            }
          />
        }
        voice={false}
        tools={toolsTheme && ((controls) => <ThemedTools of={toolsTheme} controls={controls} />)}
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
          <StartFoot
            hostId={hostId}
            agentId={start.agentId}
            error={shownError}
            place={
              <>
                <HostChip hostId={hostId} />
                <span className="ui-as-tray-link kettu-tray-link--project" data-static="">
                  <ProjectMark open folderSize={17} />
                  <span className="kettu-tray-link__text">{t('workbench.space')}</span>
                </span>
              </>
            }
          />
        }
      />
    </div>
  )

  if (!showHero) {
    // A new chat keeps the composer where a session has it; what the chat shares sits above it.
    return (
      <div
        data-bot-empty-drop-zone=""
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        {...drop.handlers}
      >
        <div className="kbw-chat-empty">
          <div className="kbw-chat-empty__inner">
            {workNow || <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={44} />}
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
        </div>
        <div className="flex max-h-full min-h-0 shrink flex-col" style={{ paddingRight: gutter }}>
          <div className="flex min-h-0 flex-col px-8 pb-6">
            <div
              data-thread-column=""
              className="kbw-chat-dock mx-auto flex min-h-0 w-full max-w-(--thread-column) flex-col"
            >
              {composer}
            </div>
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
          {workNow}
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
                onClick={() => openBotManage(bot.id, 'access')}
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
                        level: t(`grants.access.${botAccessOfLevel(highestGrant)}`),
                      })}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>

          {composer}

          {!offline && !workNow && (
            <div className="kbw-starters">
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
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}
