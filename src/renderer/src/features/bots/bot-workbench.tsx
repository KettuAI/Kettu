import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  Clock01Icon,
  Folder01Icon,
  Globe02Icon,
  Note01Icon,
  Settings02Icon,
  Shield01Icon,
  SidebarRightIcon,
  SparklesIcon,
  SquareLock01Icon,
  Task01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart, useReadyValue } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import { highestGrantLevel } from '@shared/bot-grants'
import { botChatCount } from '@shared/bot-paging'
import { resolveBotHomeHostId } from '@shared/bot-memory-access'
import { shouldAnchorBotToastToChatColumn } from '@shared/bot-open-targets'
import {
  botAccessOfLevel,
  botChatCeiling,
  botChatLevel,
  botChats,
  isBotDefaultChat,
  isBotOutsideChat,
  isBotPrivate,
  resolveBotEmptyPermissionMode,
  type BotChat,
  type BotStatus,
  type BotView,
} from '@shared/bots'
import { activeBrowserControl } from '@shared/browser'
import { canStartChat, externalTrouble } from '@shared/external-bots'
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
import { ErrorBoundary, ErrorBoundaryFallback } from '@renderer/components/ui/error-boundary'
import { toast, useToastArea } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { DropOverlay } from '@renderer/features/session/attachments/drop-overlay'
import { BotChatRoutinesChip } from '@renderer/features/session/bound-routines-chip'
import { useFileDrop } from '@renderer/features/session/attachments/use-file-drop'
import { useAddMenu } from '@renderer/features/session/composer/add-menu'
import { attachmentsBlock } from '@renderer/features/session/composer/attachments'
import { COMPOSER_EDITOR_SIZE } from '@renderer/features/session/composer/box-height'
import { measureLead } from '@renderer/features/session/composer/measure-lead'
import { hasMessage } from '@renderer/features/session/composer/drafts'
import { HostChip } from '@renderer/features/session/composer/host-chip'
import type { SelectOption } from '@renderer/features/session/composer/levels'
import { useModeControl } from '@renderer/features/session/composer/mode-control'
import { isSelect, onCycleKeys } from '@renderer/features/session/composer/options'
import { PromptBox, type SlashNote } from '@renderer/features/session/composer/prompt-box'
import { PromptStashControl } from '@renderer/features/session/composer/prompt-stash-menu'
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
import { Glyph } from '@renderer/features/shell/glyph'
import { isPhoneWindow } from '@renderer/features/shell/narrow'
import { OverlayBoundaryContext } from '@renderer/features/shell/overlay-boundary'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { SHEET } from '@renderer/features/shell/sheet'
import { readTranslateX } from '@renderer/features/shell/side-panel-glide'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { botHost, hostOfBotKey, rawBotId } from '@renderer/lib/host'
import { sendErrorMessage } from '@renderer/lib/send-once'
import { timedOut } from '@shared/pending-send'
import { draftSend, keepDraftSend } from '@renderer/features/session/composer/draft-send'
import { onHost } from '@renderer/lib/host-paths'
import { isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { resolveAgentSourceStatus } from '@shared/agent-availability'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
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
  botChatStartOverride,
  botEmptyStartKey,
  isDefaultBotEmptyStart,
  resolveBotEmptyStart,
  useBotsStore,
  type BotEmptyComposerStart,
} from '@renderer/stores/bots'
import { useShownBotChatLoaded } from '@renderer/stores/bot-pages'
import {
  isAway,
  useHostsStore,
  useLocalHostLabel,
  useOtherHost,
  useTerminalAllowed,
} from '@renderer/stores/hosts'
import { hydrateSessionSummary, refreshHostSessions } from '@renderer/stores/archived-sessions'
import { useOverlayStore } from '@renderer/stores/overlays'
import { useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { createTerminal, terminalPanel, useTerminalsStore } from '@renderer/stores/terminals'
import { useWebHostStore } from '@renderer/stores/web-host'
import { guardMainNavigation } from '@renderer/stores/unsaved-guard'
import {
  botPanel,
  closeBotManage,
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
import { BotTopBarTerminalButton } from './bot-terminal'
import { useBotTerminalSync } from './use-bot-terminal-sync'
import {
  useBotFirstSendHandoff,
  useNewBotChat,
  type BotFirstPendingPrompt,
} from './use-bot-first-send-handoff'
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
import { BotUnavailable } from './bot-unavailable'
import { useTemplateStarters } from './template-extras'
import { ExternalColumn } from './external/column'
import { ExternalComposer, ExternalNewChat } from './external/composer'
import { ExternalStateBanner } from './external/state-banner'
import { ChatStrip, TopBarHistoryMenu } from './bot-chat-strip'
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
  const botsLoaded = useBotsStore((s) => s.loaded)
  const loadBots = useBotsStore((s) => s.load)
  const hostsLoaded = useHostsStore((s) => s.status !== null)
  const [retryingBot, setRetryingBot] = useState(false)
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
  const hostLoading = useBotsStore((s) => {
    if (homeHostId === null) return false
    if (homeHostId in s.loadingHosts) return true
    if (!hostsLoaded) return true
    return (
      Boolean(home) && !offline && !(homeHostId in s.loadedHosts) && !(homeHostId in s.remoteErrors)
    )
  })
  const handleRetryBot = useCallback(() => {
    setRetryingBot(true)
    void loadBots(homeHostId).finally(() => setRetryingBot(false))
  }, [homeHostId, loadBots])
  const localName = useLocalHostLabel(t('thisComputer'))
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const webHostName = useWebHostStore((s) => s.host?.name?.trim() || null)
  const hostName = home?.name ?? backupBot?.homeHostName ?? selfName ?? webHostName ?? localName
  const settingsPage = useViewStore((s) => (s.botManage?.botId === botId ? s.botManage.page : null))
  const shownSettingsPage = useReadyValue(settingsPage, settingsPage ? BotSettings : null, {
    fallbackAfterMs: 600,
  })
  const memoryDoc = useBotPanelStore((s) => (s.memoryDoc?.botId === botId ? s.memoryDoc : null))
  const recordShown =
    useBotPanelStore((s) => s.record === botId) && shownSettingsPage === null && memoryDoc === null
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
  const external = bot?.external?.provider ?? null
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
  const showColumnArea = shownSettingsPage === null && memoryDoc === null && !recordShown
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
    if (!hasBot || external || offline) return
    void loadMemoryProposals(botId).catch(() => {})
  }, [botId, hasBot, external, offline, loadMemoryProposals])

  // Refresh session list if the active chat session is not yet cached locally.
  const missingChatKey =
    chatSessionId && !hasChatSummary ? `${homeHostId ?? ''}\0${chatSessionId}` : null
  const waitingInitialLocalSessions = homeHostId === null && !sessionsLoaded
  const needsChatSync =
    missingChatKey !== null &&
    !offline &&
    !waitingInitialLocalSessions &&
    syncedChatKey !== missingChatKey
  const firstSendPending = useBotFirstSendHandoff({
    botId,
    chatId: chat?.id ?? null,
    isDefaultMain: Boolean(bot && chat && chat.kind === 'main' && isBotDefaultChat(bot, chat)),
    chatSessionId,
    hasChatSummary,
    waitingSummary: waitingInitialLocalSessions || needsChatSync,
    external: Boolean(external),
  })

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

  const needsFolder = !!bot && !external && !placeProjectPath && !offline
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
  const terminalHostPath = projectPath ?? (homeHostId ? onHost(homeHostId, '/') : '')
  const terminalAllowed = useTerminalAllowed(terminalHostPath)
  const bottomTerminalOpen = useViewStore((s) => s.bottomTerminalOpen[panel] === true)
  const showBottomTerminal =
    showColumnArea && bottomTerminalOpen && terminalAllowed && Boolean(projectPath)
  useBotTerminalSync({
    panel,
    homeHostId,
    projectPath,
    showColumnArea,
    offline,
    terminalAllowed,
    showBottomTerminal,
  })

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
      <BotUnavailable
        hostId={homeHostId}
        hostName={homeHostId !== null ? (home?.name ?? backupBot?.homeHostName ?? null) : hostName}
        offline={offline}
        hostLoading={hostLoading}
        botsLoaded={botsLoaded}
        retrying={retryingBot}
        onRetry={handleRetryBot}
      />
    )
  }

  const showHistoryOnTopBar =
    !external &&
    openChats.length < 2 &&
    botChatCount(bot, 'archived') > 0 &&
    shownSettingsPage === null &&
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
      terminalPanel={panel}
      terminalAllowed={terminalAllowed}
      terminalOpen={showBottomTerminal}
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
  const outOfReach = external && !offline && !bot.paused ? externalTrouble(bot) : null
  const banner =
    external && outOfReach ? (
      <ExternalStateBanner bot={bot} provider={external} state={outOfReach} hostId={homeHostId} />
    ) : (
      <BotStateBanner bot={bot} home={home} hostName={hostName} offline={offline} />
    )
  const awayBar = offline ? (
    <BotLockedComposer placeholder={t('state.offlineComposer', { host: hostName })} />
  ) : undefined
  const lockedBar = outOfReach ? (
    <BotLockedComposer
      placeholder={t(
        outOfReach === 'signed_out'
          ? 'external.composer.signedOut'
          : 'external.composer.unreachable',
      )}
    />
  ) : bot.paused && chatIdle ? (
    <BotLockedComposer
      placeholder={
        external ? t('external.composer.paused') : t('state.pausedComposer', { name: bot.name })
      }
    />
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
  } else if (shownSettingsPage) {
    content = (
      <div className="ks-session relative flex h-full min-h-0 flex-col">
        {topBar}
        <PartBoundary>
          <BotSettings botId={botId} page={shownSettingsPage} />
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
  } else if (
    chatSessionId &&
    !firstSendPending &&
    (hasChatSummary || (!waitingInitialLocalSessions && !needsChatSync))
  ) {
    content = (
      <SessionView
        key={chatSessionId}
        sessionId={chatSessionId}
        awayBar={awayBar}
        lockedBar={lockedBar}
        composer={
          external ? (
            <ExternalComposer
              key={chatSessionId}
              bot={bot}
              provider={external}
              sessionId={chatSessionId}
              hostId={homeHostId}
            />
          ) : undefined
        }
        header={
          <>
            {topBar}
            {strip}
            {banner}
          </>
        }
      />
    )
  } else if (chatSessionId && !firstSendPending) {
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
        {external ? (
          <ExternalNewChat
            key={`${bot.id}:${chat.id}`}
            bot={bot}
            provider={external}
            chat={chat}
            hostId={homeHostId}
            lockedBar={awayBar ?? lockedBar}
          />
        ) : (
          <BotEmptyComposer
            key={`${bot.id}:${chat.id}`}
            bot={bot}
            chat={chat}
            soleEmpty={openChats.length <= 1 && chat.sessionId === null}
            offline={offline}
            homeName={hostName}
            hostId={homeHostId}
            handoffPending={firstSendPending}
          />
        )}
      </div>
    )
  }

  const memoryDocKey = memoryDoc
    ? memoryDoc.mode === 'edit'
      ? `edit:${memoryDoc.entryId}`
      : 'create'
    : ''
  const bodyResetKey = `${bot.id}:${memoryDocKey}:${shownSettingsPage ?? ''}:${recordShown ? 'record' : ''}:${chat.id}:${firstSendPending ? '' : (chatSessionId ?? '')}`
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
                <BotColumn
                  bot={bot}
                  hostName={hostName}
                  offlineHost={offline ? hostName : null}
                  floating={false}
                  iconsOnly={iconsOnly}
                  onClose={handleCloseColumn}
                />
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
              <BotColumn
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

function BotColumn(props: ComponentProps<typeof BotProfileColumn>) {
  const { bot, hostName, offlineHost, floating, onClose } = props
  if (!bot.external) return <BotProfileColumn {...props} />
  return (
    <ExternalColumn
      bot={bot}
      provider={bot.external.provider}
      hostName={hostName}
      offline={offlineHost !== null}
      floating={floating}
      onClose={onClose}
    />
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
  terminalPanel: botTerminalPanel = null,
  terminalAllowed = false,
  terminalOpen = false,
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
  terminalPanel?: string | null
  terminalAllowed?: boolean
  terminalOpen?: boolean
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
  const newChat = useNewBotChat(bot.id)
  const own = !bot.external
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
      else openBotManage(bot.id, own ? 'brain' : 'agent')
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
            {own && chatSessionId && onToggleSwarm && (
              <SwarmHeaderChip
                sessionId={chatSessionId}
                open={swarmOpen}
                onToggle={onToggleSwarm}
              />
            )}
            {own && chatSessionId && <BotTopBarFamilyMenu sessionId={chatSessionId} />}
            {own && chatSessionId && <BotChatRoutinesChip sessionId={chatSessionId} />}
            {own && chatSessionId && botTerminalPanel && (
              <BotTopBarTerminalButton
                panel={botTerminalPanel}
                sessionId={chatSessionId}
                allowed={terminalAllowed}
                open={terminalOpen}
              />
            )}
            {own && !isWeb && chatSessionId && onToggleBrowser && (
              <BotTopBarBrowserButton
                sessionId={chatSessionId}
                open={browserOpen}
                onToggle={onToggleBrowser}
              />
            )}
            {historyTrigger}
            {canStartChat(bot) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={newChat.busy || (!own && (bot.paused || externalTrouble(bot) !== null))}
                aria-label={t('newChat')}
                title={t('newChat')}
                className="kbw-bar-btn"
                onClick={newChat.open}
              >
                <Glyph icon={Add01Icon} size={15} />
                <span className="@max-[520px]/top-bar:hidden">{t('newChat')}</span>
              </Button>
            )}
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
  if (counts.scheduled > 0) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kbw-bar-btn kbp-bar-status"
        onClick={() => openBotColumn(bot.id, 'tasks')}
      >
        <Glyph icon={Clock01Icon} size={13} className="text-secondary" />
        <span>{t('profile.barScheduled', { count: counts.scheduled })}</span>
      </Button>
    )
  }
  return null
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
  handoffPending = null,
}: {
  bot: BotView
  chat?: BotChat
  /** 仅存在单一未启动对话时展示居中的 Bot 欢迎页；多对话场景下展示顶部提示+底部停靠输入框。 */
  soleEmpty?: boolean
  offline?: boolean
  /** The home computer's name, for what the box says while it is offline. */
  homeName?: string
  hostId?: string | null
  handoffPending?: BotFirstPendingPrompt | null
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
  const ownStarters = useTemplateStarters(bot.fromTemplate, hostId)
  const savedStart = useBotsStore((s) => s.emptyStart[chatKey] ?? null)
  const setEmptyStart = useBotsStore((s) => s.setEmptyStart)
  const clearEmptyStart = useBotsStore((s) => s.clearEmptyStart)
  const start = useMemo<BotEmptyComposerStart>(
    () => resolveBotEmptyStart(bot, savedStart),
    [bot, savedStart],
  )
  const updateStart = (updater: (current: BotEmptyComposerStart) => BotEmptyComposerStart) => {
    noteBotPreparedActivity(true)
    const next = updater(start)
    if (isDefaultBotEmptyStart(bot, next)) clearEmptyStart(chatKey)
    else setEmptyStart(chatKey, next)
  }
  const sendingRef = useRef(false)
  const activePending =
    handoffPending ?? (pendingPrompt?.key === chatKey ? pendingPrompt : null) ?? storePending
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
            serviceTier: start.serviceTier,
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
      start.serviceTier,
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
    // Only send overrides that differ from the Bot's defaults (including explicit native mode or speed tier).
    const picked = botChatStartOverride(bot, start)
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
    ? (ownStarters?.map((text) => ({ text, icon: SparklesIcon })) ?? [
        { text: t('workbench.starter1'), icon: SparklesIcon },
        { text: t('workbench.starter2'), icon: Task01Icon },
      ])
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
          <PromptStashControl
            scopeKey={stash.scopeKey}
            items={stash.items}
            draft={stash.draft}
            disabled={stash.disabled}
            onStash={stash.stashCurrent}
            onRestore={stash.restoreEntry}
            onRemove={stash.removeEntry}
            onClearAll={stash.clearAll}
          />
        }
        modelSlot={
          <AgentModelPicker
            hostId={hostId}
            owner={bot.name}
            allowServiceTier
            value={start}
            onChange={(next) =>
              updateStart((cur) => ({
                ...cur,
                ...next,
                serviceTier: next.serviceTier ?? null,
                mode: next.agentId !== cur.agentId ? null : cur.mode,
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
      <div className="kbw-empty kettu-mid-page">
        <div className="kbw-empty__inner kettu-mid">
          <div className="kettu-mid__lead">
            {workNow}
            <div ref={measureLead} className="kettu-mid__heading">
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
            </div>
          </div>
          {composer}
          <div className="kettu-mid__below">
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
      </div>

      <DropOverlay shown={drop.over} starting={sending} agentName={bot.name} />
    </div>
  )
}
