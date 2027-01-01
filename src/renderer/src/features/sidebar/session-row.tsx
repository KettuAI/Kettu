import { RowClock } from '@renderer/features/reminders/row-clock'
import { usePendingReminder } from '@renderer/stores/reminders'
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  PinIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence, motion, useIsPresent, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { TaskSummary } from '@shared/workflow'
import { botSessionTitle, isActiveBotRequest } from '@shared/bots'
import { canArchiveSession } from '@shared/session-archive'
import { subagentRunning } from '@shared/session-groups'
import { sessionPinScope, supportsProjectPin } from '@shared/session-pin'
import { planPinMenu } from '@shared/sidebar-pin-model'
import { shouldShowSessionRowTime } from '@shared/sidebar-activity-time'
import { resolveParentRowExpansion } from '@shared/sidebar-collapsed'
import {
  INDENT_PAD,
  NESTED_STEP,
  nestedChildTreeLeft,
  ROW_PAD,
  sidebarRowHasBadges,
  sidebarRowLayout,
  sidebarRowToolCount,
  TREE_TICK_END,
  usesInlineChildToggle,
  type SidebarTreeBranch,
} from '@shared/sidebar-tree'
import { modelWaitKind } from '@shared/turn-phase'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { DropdownMenu, DropdownMenuContent } from '@renderer/components/ui/dropdown-menu'
import { HoverCard, HoverCardContent } from '@renderer/components/ui/hover-card'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SwarmSidebarMemberRows } from '@renderer/features/swarm/swarm-sidebar-rows'
import { useSwarmSidebarMembers } from '@renderer/features/swarm/use-swarm-sidebar-members'
import { findBotWorkRequest } from '@renderer/lib/bot-ui-state'
import { compactAgo } from '@renderer/lib/format'
import { isMac, isMod } from '@renderer/lib/platform'
import { useClock, useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { sessionDirectoryTag } from '@renderer/stores/project-repos'
import {
  findProjectForSession,
  hostSupportsSidebarPins,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  clearSelection,
  selectionFor,
  selectRange,
  toggleSelected,
  useSessionSelection,
} from '@renderer/stores/session-selection'
import { useInOwnWindow } from '@renderer/stores/session-windows'
import {
  hostOfSession,
  sessionTitle,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { opens } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { MenuPress, ThemedControl } from '@renderer/features/theme-components/themed-control'
import { agentName } from '@renderer/stores/agents'
import { useSessionDragSource } from '@renderer/features/split/session-drag-model'
import {
  SIDEBAR_SORT_LAYOUT_TRANSITION,
  SIDEBAR_SORT_LAYOUT_TRANSITION_INSTANT,
  useSidebarRowSortState,
} from '@renderer/features/split/sidebar-reorder'
import { allPanes, paneWithSession } from '@renderer/features/split/layout'
import { useBotsStore } from '@renderer/stores/bots'
import { useThreadsStore } from '@renderer/stores/threads'
import { useSettingsStore } from '@renderer/stores/settings'
import { openNewSubSession, openSession, useViewStore } from '@renderer/stores/view'
import { newSessionDraftId, useDraftedSelector } from '@renderer/features/session/composer/drafts'
import { firstWaiting } from '@renderer/features/session/waiting-card'
import { shownBotChatSessionId } from './activity-sessions'
import { useArchivePending } from './archive-confirm-model'
import { quickArchiveSession } from './archive-with-undo'
import { CompletedPickMark } from './completed-pick'
import {
  ActivityOrderContext,
  useCompletedPick,
  type CompletedPickKey,
} from './completed-pick-model'
import { RemoteHostPill } from './host-pill'
import { resolveRemoteHostPill } from './host-pill-model'
import { useHostLabel } from './host-label'
import { HoverPinButton } from './hover-pin-button'
import { runPinSession, useHasHostLayer } from './pin-actions'
import { RenameHints } from './rename-hints'
import { useRenameHints } from './rename-scope'
import { isReturning, rowVariants } from './row-exit'
import { badgeInUse } from './row-badges'
import { RowToolTooltip } from './row-tool-tooltip'
import { hasSessionIndicator, rowStatus, useQuotaBack, type RowStatus } from './row-status'
import { SidebarFold } from './sidebar-fold'
import { statusFields } from './themed-rows'
import { cacheGone, useGoneLabel, useSessionCache } from './session-cache'
import { SessionCard } from './session-card'
import { RowBody, RowEnd, SessionIndicator } from './session-indicator'
import { PartBoundary } from '@renderer/components/part-boundary'
import { DeleteSessionDialog, MultiSessionMenuItems, SessionMenuItems } from './session-menu-lazy'
import { SessionTitleField } from './session-title-field'
import { runSessionMenuAccelerator } from './session-menu-model'
import { sessionPullRequests } from './session-prs'
import { WorktreeRowMark } from '@renderer/features/session/worktree/worktree-tag'
import { StepTitleDisplay } from '@renderer/features/tasks/step-title'
import { useStepTitleParts } from '@renderer/features/tasks/use-step-title'
import { StoppedWorkflowRow } from './task-row'
import { PrBadge } from './pr-badge'
import { SubagentBadge } from './subagent-badge'
import { shownSessionOrder } from './shown-rows'
import { useIsSessionTabStop } from './tab-stop-store'
import { TreeLine } from './tree-line'
import { useHoverOutputsPrefetch, useSessionPrefetch } from './use-hover-prefetch'
import { useRenaming } from './use-renaming'
import { RowHostName } from './row-host-name'
import { useStatusPreviewGate } from './status/preview-intent'

export { INDENT_PAD, NESTED_STEP, ROW_PAD, TreeLine }

// Window to swallow the synthesized click WebKit/mobile browsers emit after touch long-press opens
// the row context menu.
const TOUCH_LONG_PRESS_CLICK_SUPPRESS_MS = 800
const HOVER_CARD_OPEN_DELAY_MS = 600
const HOVER_CARD_CLOSE_DELAY_MS = 150
const LONG_PRESS_DELAY_MS = 500
const LONG_PRESS_MOVE_THRESHOLD_PX = 10

type VirtualAnchor = { getBoundingClientRect: () => DOMRect }

function pointAnchor(x: number, y: number, size = 0): VirtualAnchor {
  return {
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: size, height: size }),
  }
}

// Bitmask slots tracking which badge popups on a row are currently open so switching between badges
// never drops `data-badge-open`.
const BADGE_WORKTREE = 1
const BADGE_PR = 2
const BADGE_SUBAGENT = 4
const BADGE_REMINDER = 8

// Isolated leaf component so the shared 30 s clock tick never re-renders the whole session row.
export const SessionRowTime = memo(function SessionRowTime({ updatedAt }: { updatedAt: number }) {
  useTranslation('common')
  const now = useNow()
  return (
    <span data-session-row-time="" className="kettu-row-time">
      {compactAgo(updatedAt, now)}
    </span>
  )
})

/** The session shows in a window of its own, which a click on its row brings forward. */
function OwnWindowMark() {
  const { t } = useTranslation('sidebar')
  return (
    <span
      data-own-window-mark=""
      role="img"
      aria-label={t('row.inOwnWindow')}
      title={t('row.inOwnWindow')}
      className="kettu-project-pin-mark grid size-3.5 shrink-0 place-items-center"
    >
      <Glyph icon={LinkSquare02Icon} size={12} />
    </span>
  )
}

export const SessionRow = memo(function SessionRow({
  node,
  tabStopDisabled = false,
  showHost = false,
  context,
  contextIcon,
  statusOverride,
  footer,
  onOpen,
  indent = false,
  branch,
  depth = 0,
  asBot = false,
  sortGroupKey,
  pastLimit = false,
  pickKey,
  stoppedTasks,
  organizeTool,
}: {
  node: SessionNode
  /** Prevents this duplicate row (e.g. Needs you) from claiming the list's single Tab stop. */
  tabStopDisabled?: boolean
  /** The row ends with its host's name, as in a list across the hosts. */
  showHost?: boolean
  /** 标题下方的次要上下文行（如活动视图中的项目、Bot 来源与主机信息）。 */
  context?: string
  /** 次要上下文行前置的小图标或 12px 迷你 Bot 头像。 */
  contextIcon?: ReactNode
  /** 活动视图中用于覆盖默认行尾状态（如 bot_work 内部审批展示为运行中）。 */
  statusOverride?: RowStatus
  /** Optional sibling controls rendered below the row button inside the list item (never nested inside the button). */
  footer?: ReactNode
  /** Optional hook run after opening a session from this row or one of its nested sub-sessions. */
  /** `rolledUp` while the row is folded and its status stands for its sub-sessions as well. */
  onOpen?: (summary: SessionSummary, rolledUp?: boolean) => void
  /** In a project's folder, so the row lines up with the folder's name. */
  indent?: boolean
  /** A sub-session's place under its parent, which the tree line follows. */
  branch?: SidebarTreeBranch
  /** Nesting depth (1 for direct sub-sessions, 2 for children under Started here or sub-sessions). */
  depth?: number
  /** A Bot's session shows as the Bot's, its avatar and "Dev · title", in a list across Bots. */
  asBot?: boolean
  /** Sortable sidebar group key when this top-level row can be reordered by dragging. */
  sortGroupKey?: string
  /** True when rendered past a collapsed group's 5-row limit (excluded from drag shifts). */
  pastLimit?: boolean
  /** The row's key in Completed's selection, where a click picks it while selecting. */
  pickKey?: CompletedPickKey
  /** Stopped workflows that started from this conversation, folded underneath it. */
  stoppedTasks?: readonly TaskSummary[]
  /** Takes the Archive tool's place on hover: the status list's Settle or Move to active. */
  organizeTool?: ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const { summary, children } = node
  const hostId = hostOfSession(summary)
  const otherHost = useOtherHost(hostId)
  // What an offline host's session last said is not known to hold, so it shows no state.
  const away = isAway(otherHost?.connection ?? null)
  // 多机视图采用方案 A：本机免标零噪音，仅远端会话行尾展示 OS 图标轻胶囊。
  const remoteHostPill = resolveRemoteHostPill({
    showHost,
    hostId,
    remoteHost: otherHost,
    away,
  })
  const swarmSnapshot = useThreadsStore((s) => s.replicas[summary.id]?.state?.session.swarm ?? null)
  const hasSwarm = !away && Boolean(summary.swarm || swarmSnapshot)
  const swarmMembers = useSwarmSidebarMembers(hasSwarm, swarmSnapshot, node.subagents)
  const hasSwarmRows = swarmMembers.length > 0
  const swarmSessionIds = useMemo(() => {
    if (!hasSwarmRows) return null
    const set = new Set<string>()
    for (const member of swarmMembers) {
      if (member.sessionId) set.add(member.sessionId)
    }
    return set
  }, [hasSwarmRows, swarmMembers])
  const nonSwarmSubagents = useMemo(
    () =>
      swarmSessionIds
        ? node.subagents.filter((agent) => !swarmSessionIds.has(agent.id))
        : node.subagents,
    [swarmSessionIds, node.subagents],
  )
  const userExpanded = useViewStore((s) => s.expandedParents[summary.id])
  const hasChildren = children.length > 0 || hasSwarmRows
  const swarmActive = swarmMembers.some((member) => member.working || member.needsYou)
  const childActive = children.some((c) => c.running || c.permissionCount > 0)
  const {
    selecting,
    pickable,
    picked: completedPicked,
    pick: pickCompleted,
  } = useCompletedPick(pickKey)
  const activityOrder = useContext(ActivityOrderContext)
  const { expanded: unfolded, shouldLatch } = resolveParentRowExpansion({
    hasChildren,
    userExpanded,
    childActive,
    swarmActive,
  })
  // Sub-sessions archive with their parent, so one row stands for them all.
  const expanded = unfolded && !selecting
  const nestedCount = children.length + swarmMembers.length
  // A sub-agent has no row, so its parent's stands for it while it shows; expanded Swarm member
  // rows highlight themselves instead of their coordinator.
  const botMainId = summary.origin === 'bot_main' ? (summary.bot?.botId ?? null) : null
  const viewingBot = useViewStore((s) => {
    if (s.settings.open) return false
    if (botMainId) return s.main.kind === 'bot' && s.main.botId === botMainId
    return false
  })
  const shownBotSession = useBotsStore((s) =>
    viewingBot && botMainId ? shownBotChatSessionId(s.byId[botMainId], s.chatShown) : null,
  )
  const currentSession = useViewStore((s) => {
    if (s.settings.open || botMainId || s.main.kind !== 'session') return false
    const shownId = s.main.sessionId
    if (shownId === summary.id) return true
    if (expanded && swarmSessionIds?.has(shownId)) return false
    return node.subagents.some((agent) => agent.id === shownId)
  })
  const current = botMainId
    ? viewingBot && (shownBotSession === null || shownBotSession === summary.id)
    : currentSession
  // The rows of the other panes in view take the current row's fill as well.
  const inSplit = useViewStore(
    (s) =>
      !s.settings.open &&
      s.main.kind === 'session' &&
      s.main.sessionId !== summary.id &&
      !!paneWithSession(s.layout, summary.id) &&
      allPanes(s.layout).some(
        (pane) =>
          s.visiblePanes.includes(pane.id) &&
          pane.view.kind === 'session' &&
          pane.view.sessionId === summary.id,
      ),
  )
  const inWindow = useInOwnWindow(summary.id)
  const tabStop = useIsSessionTabStop(summary.id, !tabStopDisabled)
  const picked = useSessionSelection((s) => selectionFor(summary.id, s.ids))
  // A row picked alone shows it, though its menu still acts on it alone.
  const marked = useSessionSelection((s) => s.ids.includes(summary.id)) || completedPicked

  // A parent expands by itself the first time a sub-session or Swarm member becomes active,
  // then stays as left instead of flickering as members alternate between working and idle.
  useEffect(() => {
    if (shouldLatch) {
      useViewStore.setState((s) =>
        s.expandedParents[summary.id] === undefined
          ? { expandedParents: { ...s.expandedParents, [summary.id]: true } }
          : s,
      )
    }
  }, [shouldLatch, summary.id])

  const setExpanded = (value: boolean) =>
    useViewStore.setState((s) => ({
      expandedParents: { ...s.expandedParents, [summary.id]: value },
    }))

  const [deleting, setDeleting] = useState(false)
  const variants = useMemo(() => rowVariants(summary.id), [summary.id])
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [contextAnchor, setContextAnchor] = useState<VirtualAnchor | null>(null)
  if (menuOpen && !menuMounted) setMenuMounted(true)
  const [pinPopOpen, setPinPopOpen] = useState(false)
  const [cardOpen, setCardOpen] = useState(false)
  const [cardMounted, setCardMounted] = useState(false)
  if (cardOpen && !cardMounted) setCardMounted(true)
  const [badgeMask, setBadgeMask] = useState(0)
  const setBadgeOpen = useCallback((bit: number, open: boolean) => {
    setBadgeMask((prev) => (open ? prev | bit : prev & ~bit))
  }, [])
  const outputsPrefetch = useHoverOutputsPrefetch(summary)
  const sessionPrefetch = useSessionPrefetch(summary.id, !selecting && !away && !current)
  const touchingRef = useRef(false)
  const suppressClickUntilRef = useRef(0)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const moreButtonRef = useRef<HTMLButtonElement | null>(null)
  const moreOpenOnDownRef = useRef(false)
  const cardOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cardCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cardOpenRafRef = useRef<number | null>(null)
  const cardShouldOpenRef = useRef(false)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStartPointRef = useRef<{ x: number; y: number } | null>(null)

  const row = useRef<HTMLDivElement>(null)
  const themed = useThemeComponent('sidebar.session')
  // A theme's own row may say how long ago the session last worked, which each minute changes.
  useClock((now) => (themed ? Math.floor(now / 60_000) : 0))
  const rename = useRenaming(() => row.current?.querySelector<HTMLElement>('[data-sidebar-row]'))
  const reorderGroup = branch ? undefined : sortGroupKey
  const drag = useSessionDragSource(summary.id, rename.renaming, reorderGroup)
  const { ref: dragRef, isDragging: dragActive } = drag
  const setButtonRef = useCallback(
    (element: HTMLButtonElement | null) => {
      buttonRef.current = element
      dragRef(element)
    },
    [dragRef],
  )
  const sortState = useSidebarRowSortState(reorderGroup, summary.id, drag.draggableId)
  const reduceMotion = useReducedMotionConfig()
  if (sortState.dragging && cardOpen) setCardOpen(false)
  if (sortState.dragging && !cardOpen && cardMounted) setCardMounted(false)

  const sortDraggingRef = useRef(sortState.dragging)
  const menuOpenRef = useRef(menuOpen)
  const moreOpenRef = useRef(moreOpen)
  const pinPopOpenRef = useRef(pinPopOpen)
  const cardOpenRef = useRef(cardOpen)
  const cardMountedRef = useRef(cardMounted)
  useLayoutEffect(() => {
    sortDraggingRef.current = sortState.dragging
    menuOpenRef.current = menuOpen
    moreOpenRef.current = moreOpen
    pinPopOpenRef.current = pinPopOpen
    cardOpenRef.current = cardOpen
    cardMountedRef.current = cardMounted
  }, [sortState.dragging, menuOpen, moreOpen, pinPopOpen, cardOpen, cardMounted])

  const cancelCardOpen = useCallback(() => {
    if (cardOpenTimerRef.current !== null) {
      clearTimeout(cardOpenTimerRef.current)
      cardOpenTimerRef.current = null
    }
    if (cardOpenRafRef.current !== null) {
      cancelAnimationFrame(cardOpenRafRef.current)
      cardOpenRafRef.current = null
    }
  }, [])

  const cancelCardClose = useCallback(() => {
    if (cardCloseTimerRef.current !== null) {
      clearTimeout(cardCloseTimerRef.current)
      cardCloseTimerRef.current = null
    }
  }, [])

  const cancelCardTimers = useCallback(() => {
    cardShouldOpenRef.current = false
    cancelCardOpen()
    cancelCardClose()
  }, [cancelCardOpen, cancelCardClose])

  // Only the status list gives a gate, and only its rows have the Settle tool.
  const previewGate = useStatusPreviewGate()
  const onOrganizeRef = useRef(false)
  const closeCardNow = useCallback(() => {
    cancelCardTimers()
    setCardOpen(false)
  }, [cancelCardTimers])
  const cardHeld = useCallback(
    () => onOrganizeRef.current || previewGate?.quiet() === true,
    [previewGate],
  )
  useEffect(() => {
    if (previewGate && cardMounted) return previewGate.onQuiet(closeCardNow)
  }, [previewGate, cardMounted, closeCardNow])

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    touchStartPointRef.current = null
  }, [])

  useEffect(() => {
    return () => {
      cancelCardTimers()
      cancelLongPress()
    }
  }, [cancelCardTimers, cancelLongPress])

  useEffect(() => {
    if (sortState.dragging) cancelCardTimers()
  }, [sortState.dragging, cancelCardTimers])

  // Mount HoverCard lazily with open=false first, then flip open=true on the next animation frame
  // so Base UI preserves its starting-style enter transition.
  useLayoutEffect(() => {
    if (!cardMounted || !cardShouldOpenRef.current) return
    cardOpenRafRef.current = requestAnimationFrame(() => {
      cardOpenRafRef.current = null
      if (
        cardShouldOpenRef.current &&
        !sortDraggingRef.current &&
        !menuOpenRef.current &&
        !moreOpenRef.current &&
        !pinPopOpenRef.current &&
        !badgeInUse(row.current) &&
        !cardHeld()
      ) {
        outputsPrefetch.cancel()
        setCardOpen(true)
      } else {
        setCardMounted(false)
      }
    })
    return () => {
      if (cardOpenRafRef.current !== null) {
        cancelAnimationFrame(cardOpenRafRef.current)
        cardOpenRafRef.current = null
      }
    }
  }, [cardMounted, outputsPrefetch, cardHeld])

  const scheduleCardOpen = useCallback(() => {
    cancelCardClose()
    if (
      cardOpenRef.current ||
      sortDraggingRef.current ||
      menuOpenRef.current ||
      moreOpenRef.current ||
      pinPopOpenRef.current ||
      cardHeld()
    ) {
      return
    }
    cardShouldOpenRef.current = true
    cancelCardOpen()
    cardOpenTimerRef.current = setTimeout(() => {
      cardOpenTimerRef.current = null
      if (
        !cardShouldOpenRef.current ||
        sortDraggingRef.current ||
        menuOpenRef.current ||
        moreOpenRef.current ||
        pinPopOpenRef.current ||
        badgeInUse(row.current) ||
        cardHeld()
      ) {
        return
      }
      outputsPrefetch.cancel()
      if (cardMountedRef.current) setCardOpen(true)
      else setCardMounted(true)
    }, HOVER_CARD_OPEN_DELAY_MS)
  }, [cancelCardClose, cancelCardOpen, outputsPrefetch, cardHeld])

  const scheduleCardClose = useCallback(() => {
    cardShouldOpenRef.current = false
    cancelCardOpen()
    if (!cardOpenRef.current) {
      if (cardMountedRef.current) setCardMounted(false)
      return
    }
    cancelCardClose()
    cardCloseTimerRef.current = setTimeout(() => {
      cardCloseTimerRef.current = null
      setCardOpen(false)
    }, HOVER_CARD_CLOSE_DELAY_MS)
  }, [cancelCardOpen, cancelCardClose])

  // Dismiss any open row menu portal when the narrow sidebar drawer closes or main navigation
  // changes so stale menus never linger over the active session.
  useEffect(() => {
    if (!menuOpen && !moreOpen) return
    return useViewStore.subscribe((state, previous) => {
      if ((!state.sidebarDrawer && previous.sidebarDrawer) || state.main !== previous.main) {
        cancelCardTimers()
        setMenuOpen(false)
        setMoreOpen(false)
        setCardOpen(false)
      }
    })
  }, [menuOpen, moreOpen, cancelCardTimers])

  const handleContextOpenChange = (open: boolean, details?: { event?: Event }) => {
    if (open) {
      outputsPrefetch.cancel()
      cancelCardTimers()
      setCardOpen(false)
    }
    if (open && (details?.event?.type?.startsWith('touch') || touchingRef.current)) {
      suppressClickUntilRef.current = performance.now() + TOUCH_LONG_PRESS_CLICK_SUPPRESS_MS
    }
    setMenuOpen(open)
  }

  const openContextMenuAt = (x: number, y: number, isTouch: boolean, nativeEvent?: Event) => {
    setContextAnchor(pointAnchor(x, y, isTouch ? 10 : 0))
    handleContextOpenChange(true, nativeEvent ? { event: nativeEvent } : undefined)
  }

  const menuFinalFocus = () => (rename.menu.finalFocus() ? (buttonRef.current ?? true) : false)
  const ownHints = useRenameHints(rename.renaming)
  const { level, pad, treeBase, treeLeft } = sidebarRowLayout({ indent, branch, depth })
  const cache = useSessionCache(summary)
  const gone = useGoneLabel(cache)
  const expiring = cache?.state === 'ending' ? cache.cache : null
  // Collapsed, a parent speaks for its sub-sessions and Swarm members: their count and loudest status.
  const rawStatus = rowStatus(node, children.length > 0 && !expanded)
  useQuotaBack(node)
  const swarmWaitingShown =
    expanded && hasSwarmRows
      ? swarmMembers.reduce((sum, member) => sum + (member.summary?.permissionCount ?? 0), 0)
      : 0
  const swarmRunningCollapsed =
    !expanded && hasSwarmRows && swarmMembers.some((member) => member.working)
  const computedStatus =
    swarmWaitingShown > 0 || swarmRunningCollapsed
      ? {
          ...rawStatus,
          waiting: Math.max(0, rawStatus.waiting - swarmWaitingShown),
          running: rawStatus.running || swarmRunningCollapsed,
        }
      : rawStatus
  const childWaiting =
    children.length > 0 && !expanded
      ? Math.max(0, node.permissionCount - node.own.permissionCount)
      : 0
  // Bot work sessions are read-only in the project sidebar; Bot-handled permissions show as running instead of a yellow user-approval dot.
  const baseStatus =
    summary.origin === 'bot_work' &&
    (node.own.permissionCount > 0 || summary.status === 'awaiting_permission')
      ? {
          ...computedStatus,
          waiting: childWaiting,
          running: true,
        }
      : computedStatus
  const status =
    statusOverride && (!hasChildren || !expanded)
      ? statusOverride
      : summary.origin === 'bot_work' && statusOverride && statusOverride.waiting === 0
        ? {
            ...baseStatus,
            waiting: 0,
            running: baseStatus.running || baseStatus.waiting > 0,
          }
        : baseStatus
  // A Bot's work session that stands alone in a project, not under its Bot's folded row, leads with
  // the Bot's avatar, as it does in Needs you; under that row the agent's mark does.
  const soloBotWork = !context && !asBot && !branch && summary.origin === 'bot_work'
  const owner = useBotsStore((s) =>
    summary.bot && (asBot || soloBotWork) ? s.byId[summary.bot.botId] : undefined,
  )
  const regeneratingTitle = useSessionsStore((s) => Boolean(s.regeneratingTitles?.[summary.id]))
  const stepTitleParts = useStepTitleParts({
    density: 'flat',
    summary: summary.task ? summary : null,
  })
  const title = asBot
    ? botSessionTitle(summary.bot, sessionTitle(summary), owner?.name)
    : summary.task
      ? stepTitleParts.full
      : sessionTitle(summary)
  const ownerProject = useProjectsStore((s) =>
    summary.scratch ? undefined : findProjectForSession(s.projects, summary),
  )
  const dirTag = useMemo(
    () => (context ? null : sessionDirectoryTag(summary, ownerProject)),
    [context, summary, ownerProject],
  )
  const hasWorktreeBadge = Boolean(summary.worktree)
  const hasPrBadge = useMemo(() => sessionPullRequests(summary).length > 0, [summary])
  const hasSubagentBadge = useViewStore(
    (s) =>
      !away &&
      nonSwarmSubagents.length > 0 &&
      (s.showFinishedSubagents || nonSwarmSubagents.some(subagentRunning)),
  )
  const activeBadgeBits =
    (hasWorktreeBadge ? BADGE_WORKTREE : 0) |
    (hasPrBadge ? BADGE_PR : 0) |
    (hasSubagentBadge ? BADGE_SUBAGENT : 0) |
    BADGE_REMINDER
  const badgeOpen = (badgeMask & activeBadgeBits) !== 0
  const pinScope = sessionPinScope(summary)
  const projectPinned = pinScope === 'project'
  const showProjectPinMark = Boolean(indent) && !context && !branch && projectPinned
  const subDraftKey = newSessionDraftId({ parentId: summary.id })
  const hasSubDraft = useDraftedSelector(
    (ids) => summary.archivedAt == null && ids.has(subDraftKey),
    false,
  )
  const hasSessionDraft = useDraftedSelector(
    (ids) =>
      summary.archivedAt == null &&
      (ids.has(summary.id) ||
        (hasChildren &&
          !expanded &&
          children.some((child) => child.summary.archivedAt == null && ids.has(child.summary.id)))),
    false,
  )
  const hasDraft = hasSessionDraft || hasSubDraft
  const showSidebarActivityTime = useSettingsStore((s) => s.settings.appearance.sidebarActivityTime)
  const archivePending = useArchivePending(summary.id)
  // The Archive tool shows where the menu's Archive acts: not on a Bot's running work, which it greys.
  const botWorkActive = useBotsStore((s) =>
    summary.origin === 'bot_work'
      ? isActiveBotRequest(findBotWorkRequest(s.requestsById, summary))
      : false,
  )
  const canQuickArchive = canArchiveSession(
    botWorkActive ? { ...summary, activeBotRequest: true } : summary,
  )
  const hasIndicator = !away && hasSessionIndicator(status, expiring)
  const reminder = usePendingReminder(summary.id)
  const showActivityTime = shouldShowSessionRowTime({
    enabled: showSidebarActivityTime && !reminder,
    away,
    hasIndicator: hasIndicator || archivePending,
    updatedAt: summary.updatedAt,
  })
  const hasEndContent =
    hasDraft ||
    Boolean(dirTag) ||
    Boolean(remoteHostPill) ||
    showProjectPinMark ||
    inWindow ||
    archivePending ||
    hasIndicator ||
    showActivityTime

  // Mod-click and Shift-click pick rows for a menu that acts on all of them; a plain click opens
  // the session and lets go of the picked ones.
  const pick = (event: React.MouseEvent): boolean => {
    if (pickCompleted(event)) return true
    const currentId = useViewStore.getState().main
    const current = currentId.kind === 'session' ? currentId.sessionId : null
    if (isMod(event) && !event.shiftKey && !event.altKey) {
      toggleSelected(summary.id)
      return true
    }
    if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (activityOrder) {
        selectRange(summary.id, current, activityOrder())
        return true
      }
      selectRange(summary.id, current, shownSessionOrder(event.currentTarget))
      return true
    }
    clearSelection()
    return false
  }

  // 无项目文件夹缩进的顶层行（paddingLeft 仅 6px）左伸的折角箭头会被侧栏裁切，带树线的子会话行左伸的折角箭头会与
  // 父级树线重叠；两者均改为标题右侧的「N ⌄」计数展开/收起开关，避免裁切与重叠。
  const inlineChildToggle = usesInlineChildToggle({ indent, branch, hasChildren })
  const caret = hasChildren && !inlineChildToggle && (
    <span
      role="button"
      tabIndex={-1}
      aria-label={expanded ? t('row.collapse') : t('row.expand')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        setExpanded(!expanded)
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className="kettu-row-fold-toggle -mr-1.5 -ml-4 grid size-3.5 shrink-0 place-items-center rounded-sm text-(--faint) outline-none hover:text-(--ink)"
    >
      <Glyph icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
    </span>
  )
  const mark = owner ? (
    <span className="ui-as-chat-row__logo ui-as-chat-row__logo--bot relative">
      <BotAvatar
        avatar={owner.avatar}
        name={owner.name}
        botId={owner.id}
        size={18}
        surface="sidebar"
      />
    </span>
  ) : (
    <span className="ui-as-chat-row__logo relative">
      <AgentMark
        agent={summary.agentId}
        size={14}
        hostId={hostId}
        className={cn(
          'transition-[filter,opacity] duration-(--duration-base)',
          cacheGone(cache) && 'opacity-40 grayscale',
        )}
      />
    </span>
  )

  const titleText = regeneratingTitle ? (
    <span
      data-regenerating-title=""
      aria-live="polite"
      className="flex min-w-0 flex-1 items-center gap-1.5 text-tertiary"
    >
      <TurnDots phase="working" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{t('row.regeneratingTitle')}</span>
    </span>
  ) : summary.task && !asBot ? (
    <span className="ui-as-side__text min-w-0 flex-1 overflow-hidden">
      <StepTitleDisplay
        parts={stepTitleParts}
        badgeClassName={current ? 'bg-surface text-primary' : undefined}
      />
    </span>
  ) : (
    <span className="ui-as-side__text" dir="auto">
      {title}
    </span>
  )
  const worktreeMark = summary.worktree && (
    <WorktreeRowMark
      worktree={summary.worktree}
      onOpen={() => {
        cancelCardTimers()
        setCardOpen(false)
      }}
      onPopupOpenChange={(open) => setBadgeOpen(BADGE_WORKTREE, open)}
    />
  )
  const pullsMark = hasPrBadge && (
    <PrBadge
      summary={summary}
      onOpen={() => {
        cancelCardTimers()
        setCardOpen(false)
      }}
      onPopupOpenChange={(open) => setBadgeOpen(BADGE_PR, open)}
    />
  )
  const subagentsMark = hasSubagentBadge && (
    <SubagentBadge
      subagents={nonSwarmSubagents}
      onOpen={() => {
        cancelCardTimers()
        setCardOpen(false)
      }}
      onPopupOpenChange={(open) => setBadgeOpen(BADGE_SUBAGENT, open)}
    />
  )
  const clock = reminder && (
    <RowClock
      reminder={reminder}
      onOpen={() => {
        cancelCardTimers()
        setCardOpen(false)
      }}
      onPopupOpenChange={(open) => setBadgeOpen(BADGE_REMINDER, open)}
    />
  )
  const indicatorLabel =
    !status.sideOrigin && status.running && node.summary.phase === 'waiting_model'
      ? node.summary.modelWait?.attempt !== undefined
        ? t('indicator.retryingModel', { attempt: node.summary.modelWait.attempt })
        : t(
            modelWaitKind(node.summary.modelWait) === 'preparing'
              ? 'indicator.preparingNext'
              : 'indicator.waitingModel',
          )
      : undefined
  const indicator = (
    <SessionIndicator status={status} expiring={expiring} label={indicatorLabel} collapseEmpty />
  )

  const rowBody = (
    <RowBody botLogo={Boolean(owner)}>
      {mark}
      {titleText}
      <RowHostName hostId={hostId} />
      {worktreeMark}
      {pullsMark}
      {inlineChildToggle ? (
        <span
          role="button"
          tabIndex={-1}
          aria-label={expanded ? t('row.collapse') : t('row.expand')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            // While selecting, a click anywhere on the row picks it.
            if (selecting) return
            event.stopPropagation()
            setExpanded(!expanded)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          className="kettu-row-fold-toggle inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[calc(11.5px*var(--ui-scale))] font-normal text-(--faint) tabular-nums outline-none hover:bg-(--hover) hover:text-(--ink)"
        >
          <span>{nestedCount}</span>
          <Glyph icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={11} />
        </span>
      ) : (
        hasChildren &&
        !expanded && (
          <span
            aria-label={t('row.subSessions', { count: nestedCount })}
            className="shrink-0 text-[calc(12px*var(--ui-scale))] font-normal text-(--faint) tabular-nums"
          >
            {nestedCount}
          </span>
        )
      )}
      {gone && <span className="sr-only">{gone}</span>}
      {subagentsMark}
      {clock}
      <RowEnd empty={!hasEndContent}>
        {dirTag && (
          <span
            data-kettu-slot="row-badge"
            data-session-dir-tag=""
            title={dirTag.fullPath}
            className={cn(
              'inline-flex h-4.25 max-w-18 shrink-0 items-center truncate rounded px-1.25 text-caption leading-none text-tertiary',
              current ? 'bg-surface' : 'bg-subtle',
            )}
          >
            <span className="truncate">{dirTag.label}</span>
          </span>
        )}
        {hasDraft &&
          (hasSubDraft && !away ? (
            <span
              role="button"
              tabIndex={-1}
              data-kettu-slot="row-badge"
              data-session-draft-tag=""
              data-sub-session-draft-cue=""
              data-surface={current ? '' : undefined}
              aria-label={`${t('row.newSubSession')} — ${t('row.draftTooltip')}`}
              title={t('row.draftTooltip')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation()
                outputsPrefetch.cancel()
                cancelCardTimers()
                setCardOpen(false)
                openNewSubSession(summary, summary.agentId)
              }}
              onDoubleClick={(event) => event.stopPropagation()}
              className="kettu-draft-tag kettu-draft-tag--interactive"
            >
              {t('row.draft')}
            </span>
          ) : (
            <span
              data-kettu-slot="row-badge"
              data-session-draft-tag=""
              data-sub-session-draft-cue={hasSubDraft ? '' : undefined}
              data-surface={current ? '' : undefined}
              title={t('row.draftTooltip')}
              className="kettu-draft-tag"
            >
              {t('row.draft')}
            </span>
          ))}
        {remoteHostPill && <RemoteHostPill host={remoteHostPill} />}
        {showProjectPinMark && (
          <span
            data-project-pin-mark=""
            role="img"
            aria-label={t('row.pinnedInProject')}
            title={t('row.pinnedInProject')}
            className="kettu-project-pin-mark grid size-3.5 shrink-0 place-items-center"
          >
            <Glyph icon={PinIcon} size={11.5} />
          </span>
        )}
        {inWindow && <OwnWindowMark />}
        {archivePending ? (
          <span
            data-archive-pending=""
            className="ml-auto grid size-4 shrink-0 place-items-center"
            title={t('row.archive')}
          >
            <RingSpinner />
          </span>
        ) : hasIndicator ? (
          indicator
        ) : showActivityTime ? (
          <SessionRowTime updatedAt={summary.updatedAt} />
        ) : null}
      </RowEnd>
    </RowBody>
  )

  // The second line of an activity row.
  const contextLine = context ? (
    <span
      className={cn(
        'kettu-activity-row__context pl-6 text-[calc(11.5px*var(--ui-scale))] leading-4 text-(--faint)',
        contextIcon ? 'kettu-activity-row__context--rich' : 'truncate',
      )}
      title={context}
    >
      {contextIcon ? (
        <>
          <span className="kettu-activity-row__context-icon" aria-hidden>
            {contextIcon}
          </span>
          <span className="truncate">{context}</span>
        </>
      ) : (
        context
      )}
    </span>
  ) : null

  const renameLine = rename.renaming ? (
    <>
      {caret}
      {mark}
      <SessionTitleField
        summary={summary}
        onDone={rename.finish}
        className="min-w-0 flex-1 bg-transparent outline-none selection:bg-edit-selection aria-invalid:text-danger"
      />
    </>
  ) : null

  const button = (
    <button
      ref={setButtonRef}
      type="button"
      aria-description={inSplit ? t('row.inSplitView') : undefined}
      // The other panes' rows take the current row's fill.
      className={cn(
        'ui-as-side__item ui-as-chat-row__link select-none data-multi-selected:bg-(--row-picked)!',
        context && 'kettu-activity-row__link',
        inSplit && 'kettu-row-in-view',
        away && 'text-(--faint)!',
      )}
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-session-id={summary.id}
      data-opens={summary.origin === 'bot_main' ? 'bot' : undefined}
      data-row-stop={tabStopDisabled ? undefined : summary.id}
      data-popup-open={menuOpen || cardOpen ? '' : undefined}
      tabIndex={tabStop ? 0 : -1}
      role={selecting ? 'treeitem' : undefined}
      aria-selected={pickable ? completedPicked : undefined}
      aria-disabled={selecting && !pickable ? true : undefined}
      data-completed-picked={completedPicked ? '' : undefined}
      aria-current={current ? 'page' : undefined}
      aria-expanded={hasChildren && !selecting ? expanded : undefined}
      data-multi-selected={marked ? '' : undefined}
      onPointerEnter={(event) => {
        outputsPrefetch.onPointerEnter(event)
        sessionPrefetch.onPointerEnter(event)
        if (event.pointerType !== 'touch') scheduleCardOpen()
      }}
      onPointerLeave={() => {
        outputsPrefetch.onPointerLeave()
        sessionPrefetch.onPointerLeave()
        scheduleCardClose()
      }}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) scheduleCardOpen()
      }}
      onBlur={scheduleCardClose}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        cancelLongPress()
        openContextMenuAt(event.clientX, event.clientY, false, event.nativeEvent)
      }}
      onTouchStart={(event) => {
        touchingRef.current = true
        suppressClickUntilRef.current = 0
        if (event.touches.length !== 1) {
          cancelLongPress()
          return
        }
        cancelLongPress()
        const touch = event.touches[0]!
        touchStartPointRef.current = { x: touch.clientX, y: touch.clientY }
        const nativeEvent = event.nativeEvent
        longPressTimerRef.current = setTimeout(() => {
          longPressTimerRef.current = null
          const point = touchStartPointRef.current
          touchStartPointRef.current = null
          if (point) openContextMenuAt(point.x, point.y, true, nativeEvent)
        }, LONG_PRESS_DELAY_MS)
      }}
      onTouchMove={(event) => {
        if (event.touches.length !== 1) {
          cancelLongPress()
          return
        }
        const point = touchStartPointRef.current
        if (!point || longPressTimerRef.current === null) return
        const touch = event.touches[0]!
        if (
          Math.abs(touch.clientX - point.x) > LONG_PRESS_MOVE_THRESHOLD_PX ||
          Math.abs(touch.clientY - point.y) > LONG_PRESS_MOVE_THRESHOLD_PX
        ) {
          cancelLongPress()
        }
      }}
      onTouchEnd={() => {
        touchingRef.current = false
        cancelLongPress()
      }}
      onTouchCancel={() => {
        touchingRef.current = false
        cancelLongPress()
      }}
      onPointerDown={(event) => {
        outputsPrefetch.cancel()
        sessionPrefetch.onPointerDown(event)
        cancelCardTimers()
        setCardOpen(false)
        if (event.pointerType === 'mouse') suppressClickUntilRef.current = 0
      }}
      onClick={(event) => {
        outputsPrefetch.cancel()
        sessionPrefetch.cancel()
        cancelCardTimers()
        if (
          suppressClickUntilRef.current > 0 &&
          performance.now() <= suppressClickUntilRef.current
        ) {
          suppressClickUntilRef.current = 0
          event.preventDefault()
          event.stopPropagation()
          return
        }
        suppressClickUntilRef.current = 0
        if (pick(event)) return
        setMenuOpen(false)
        setMoreOpen(false)
        setCardOpen(false)
        if (summary.origin === 'bot_main' && summary.bot?.botId) {
          openBotChat(summary.bot.botId, summary.id, firstWaiting(summary.id) ?? null)
        } else {
          openSession(summary.id, summary.projectPath)
        }
        onOpen?.(summary, hasChildren && !expanded)
      }}
      onDoubleClick={
        selecting || summary.origin === 'bot_work' || summary.origin === 'bot_main'
          ? undefined
          : rename.start
      }
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          // Esc that lets go of picked rows stops here, before it reaches the session.
          if (useSessionSelection.getState().ids.length > 0) event.preventDefault()
          clearSelection()
        }
        // The context menu key opens the More menu, the row's menu for the keyboard.
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          outputsPrefetch.cancel()
          cancelCardTimers()
          setCardOpen(false)
          setMoreOpen(true)
          return
        }
        if (event.key === 'F2') {
          if (selecting || summary.origin === 'bot_work' || summary.origin === 'bot_main') return
          event.preventDefault()
          rename.start()
          return
        }
        if (!hasChildren || selecting) return
        if (event.key === 'ArrowRight' && !expanded) {
          event.preventDefault()
          setExpanded(true)
        } else if (event.key === 'ArrowLeft' && expanded) {
          event.preventDefault()
          setExpanded(false)
        }
      }}
      style={{ paddingLeft: pad, WebkitTouchCallout: 'none' }}
    >
      {context ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            {caret}
            {rowBody}
          </span>
          {contextLine}
        </span>
      ) : (
        <>
          {caret}
          {rowBody}
        </>
      )}
      {completedPicked && <CompletedPickMark />}
    </button>
  )

  const menuItems =
    menuMounted || moreMounted ? (
      <PartBoundary>
        {picked ? (
          <MultiSessionMenuItems
            ids={picked}
            onClose={() => {
              setMenuOpen(false)
              setMoreOpen(false)
            }}
            onDelete={() => setDeleting(true)}
          />
        ) : (
          <SessionMenuItems
            summary={summary}
            what
            onClose={() => {
              setMenuOpen(false)
              setMoreOpen(false)
            }}
            onRename={rename.menu.onRename}
            onNewSubSession={rename.menu.onLeave}
            onDelete={() => setDeleting(true)}
            subagents={away ? undefined : node.subagents}
          />
        )}
      </PartBoundary>
    ) : null

  // A row on a computer that is away keeps only More.
  const archiveTool = canQuickArchive && !away && !selecting
  const organizeShown = organizeTool != null && !away && !selecting && !themed
  const quickArchive = archiveTool && !organizeShown
  const canQuickPin =
    !away && !selecting && !branch && summary.parentId === null && summary.origin === 'user'
  const hasHostLayer = useHasHostLayer()
  const hostLabel = useHostLabel(hostId)
  const supportsSidebarPins = useProjectsStore((s) => hostSupportsSidebarPins(s.noProjects, hostId))
  const hoverPinPlan = canQuickPin
    ? planPinMenu({
        kind: 'session',
        scope: pinScope,
        hasHostLayer,
        hostSupportsSidebarPins: supportsSidebarPins,
        canProjectPin: supportsProjectPin(
          { parentId: summary.parentId, origin: summary.origin, scratch: summary.scratch },
          { allowScratch: supportsSidebarPins },
        ),
        away,
      })
    : null
  const moreMenu = moreMounted && (
    <DropdownMenu
      open={moreOpen}
      onOpenChange={(open) => {
        if (open) outputsPrefetch.cancel()
        setMoreOpen(open)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setMoreMounted(false)
        rename.menu.onOpenChangeComplete(open)
      }}
    >
      <DropdownMenuContent
        anchor={themed ? () => moreButtonRef.current ?? buttonRef.current : moreButtonRef}
        align="start"
        finalFocus={menuFinalFocus}
        onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
      >
        {menuItems}
      </DropdownMenuContent>
    </DropdownMenu>
  )
  const toggleMore = (open: boolean) => {
    if (open) {
      outputsPrefetch.cancel()
      cancelCardTimers()
      setCardOpen(false)
    }
    setMoreOpen(open)
  }
  const drawn = themed && (
    <ThemedControl
      of={themed}
      control={button}
      holds
      roving
      data={{
        id: summary.id,
        title,
        agent: summary.agentId,
        agentName: agentName(summary.agentId, hostId),
        model: summary.model ?? undefined,
        branch: summary.branch ?? undefined,
        ...statusFields(t, away ? null : status, expiring, indicatorLabel),
        current,
        away,
        host: remoteHostPill?.name,
        selected: marked,
        selecting,
        split: inSplit,
        unread: status.unread,
        pinned: pinScope !== null,
        draft: hasDraft,
        archiving: archivePending,
        canArchive: archiveTool,
        depth,
        children: nestedCount,
        expanded,
        gutter: !usesInlineChildToggle({ indent, branch, hasChildren: true }),
        worktree: hasWorktreeBadge,
        context,
        folder: dirTag?.label,
        updatedAt: summary.updatedAt,
        showsTime: showActivityTime,
        labels: {
          more: t('row.moreFor', { title }),
          archive: t('row.archive'),
          toggle: expanded ? t('row.collapse') : t('row.expand'),
          draft: t('row.draft'),
        },
      }}
      actions={{
        more: selecting
          ? null
          : opens((trigger) => (
              <MenuPress
                trigger={trigger}
                open={moreOpen}
                onPress={toggleMore}
                ref={moreButtonRef}
              />
            )),
        archive: archiveTool
          ? () => {
              outputsPrefetch.cancel()
              cancelCardTimers()
              setCardOpen(false)
              quickArchiveSession(summary)
            }
          : null,
        toggle: hasChildren && !selecting ? () => setExpanded(!expanded) : null,
        draft:
          hasSubDraft && !away
            ? () => {
                outputsPrefetch.cancel()
                cancelCardTimers()
                setCardOpen(false)
                openNewSubSession(summary, summary.agentId)
              }
            : null,
      }}
      parts={{
        agent: mark,
        title: titleText,
        worktree: worktreeMark,
        pulls: pullsMark,
        subagents: subagentsMark,
        time: <SessionRowTime updatedAt={summary.updatedAt} />,
        status: archivePending ? (
          <span className="grid size-4 place-items-center" title={t('row.archive')}>
            <RingSpinner />
          </span>
        ) : (
          (clock || hasIndicator) && (
            <>
              {clock}
              {hasIndicator && indicator}
            </>
          )
        ),
      }}
    />
  )

  const isPresent = useIsPresent()
  const returning = isReturning(summary.id)
  const layoutActive =
    Boolean(reorderGroup) &&
    (sortState.groupSorting || sortState.groupSettling) &&
    !sortState.settlingSelf
  const hasStoppedTasks = Boolean(stoppedTasks && stoppedTasks.length > 0 && !selecting)
  const deferPaint =
    !branch &&
    !expanded &&
    !hasStoppedTasks &&
    !footer &&
    !menuOpen &&
    !menuMounted &&
    !moreOpen &&
    !moreMounted &&
    !pinPopOpen &&
    !cardOpen &&
    !cardMounted &&
    !badgeOpen &&
    !deleting &&
    !archivePending &&
    !rename.renaming &&
    !sortState.dragging &&
    !sortState.slotHidden &&
    !sortState.groupSorting &&
    !sortState.groupSettling &&
    !dragActive &&
    !current &&
    !tabStop &&
    !marked &&
    isPresent &&
    !returning

  return (
    <motion.li
      role={selecting ? 'presentation' : undefined}
      className={cn(
        'relative flex shrink-0 flex-col',
        reorderGroup && 'kettu-sort-row',
        deferPaint && [
          // Contained under the pointer as well, or each row it passes is laid out twice. The
          // margin is for what a theme draws around a row.
          '[overflow-clip-margin:16px] [content-visibility:auto] focus-within:[content-visibility:visible]',
          context
            ? '[contain-intrinsic-size:auto_44px]'
            : '[contain-intrinsic-size:auto_var(--sidebar-row-height)]',
        ],
      )}
      data-sort-row-id={reorderGroup ? summary.id : undefined}
      data-sort-section={reorderGroup && projectPinned ? 'project-pinned' : undefined}
      data-sort-past-limit={reorderGroup && pastLimit ? '' : undefined}
      data-sort-active={sortState.groupSorting ? '' : undefined}
      data-sort-slot={sortState.slotHidden ? '' : undefined}
      data-shift={sortState.shift !== 0 ? (sortState.shift < 0 ? 'up' : 'down') : undefined}
      style={
        sortState.shift !== 0
          ? ({ '--kettu-sort-shift': `${sortState.shift}px` } as CSSProperties)
          : undefined
      }
      layout={layoutActive ? 'position' : false}
      transition={
        layoutActive
          ? reduceMotion
            ? SIDEBAR_SORT_LAYOUT_TRANSITION_INSTANT
            : SIDEBAR_SORT_LAYOUT_TRANSITION
          : undefined
      }
      variants={variants}
      initial={returning ? 'hidden' : false}
      animate="shown"
      exit="exit"
    >
      <div
        ref={row}
        data-kettu-slot="session-row"
        data-pick-id={summary.id}
        className="ui-as-chat-row"
        data-activity-row={context ? '' : undefined}
        data-has-archive={(quickArchive || organizeShown) && !drawn ? '' : undefined}
        data-has-pin={hoverPinPlan && !drawn ? '' : undefined}
        data-indent={indent || undefined}
        data-menu={menuOpen || moreOpen || pinPopOpen || undefined}
        data-selecting={selecting ? (pickable ? '' : 'off') : undefined}
        data-has-tools={sidebarRowToolCount({
          renaming: rename.renaming || selecting,
          canArchive: archiveTool || organizeShown,
          canPin: canQuickPin,
        })}
        data-has-badges={
          sidebarRowHasBadges({
            hasWorktreeBadge,
            hasPrBadge,
            hasSubagentBadge,
            inlineChildToggle,
          }) || reminder
            ? ''
            : undefined
        }
        data-badge-open={badgeOpen ? '' : undefined}
      >
        {rename.renaming ? (
          <>
            {/* A field cannot sit inside the row's button, so the row is a plain box while renaming. */}
            <div
              className={cn(
                'ui-as-chat-row__rename flex',
                context ? 'kettu-activity-row__rename' : 'items-center gap-2',
              )}
              style={
                treeBase !== null
                  ? {
                      // A sub-session's field starts where its tree line's tick ends, so the
                      // line and the parent's indent stay uncovered; the title does not move.
                      marginLeft: treeBase + TREE_TICK_END,
                      width: `calc(100% - ${treeBase + TREE_TICK_END}px)`,
                      paddingLeft: NESTED_STEP - TREE_TICK_END,
                    }
                  : { paddingLeft: pad }
              }
            >
              {context ? (
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-h-[1lh] min-w-0 items-center gap-2">{renameLine}</span>
                  {contextLine}
                </span>
              ) : (
                renameLine
              )}
            </div>
            {ownHints && <RenameHints />}
          </>
        ) : (
          <>
            {drawn ?? button}
            {cardMounted && (
              <HoverCard
                open={cardOpen && !sortState.dragging}
                // A badge's own card stands in for the row's, so only one shows at a time.
                onOpenChange={(open) => {
                  if (open) outputsPrefetch.cancel()
                  else cancelCardTimers()
                  setCardOpen(open && !sortState.dragging && !badgeInUse(row.current))
                }}
                onOpenChangeComplete={(open) => {
                  if (!open) setCardMounted(false)
                }}
              >
                <HoverCardContent
                  anchor={buttonRef}
                  side="right"
                  align="start"
                  sideOffset={10}
                  alignOffset={-4}
                  onPointerEnter={cancelCardClose}
                  onPointerLeave={scheduleCardClose}
                  className="w-[calc(340px*var(--ui-scale))] p-0"
                >
                  <SessionCard
                    summary={summary}
                    cache={cache}
                    status={status}
                    onOpen={() => {
                      cancelCardTimers()
                      setCardOpen(false)
                    }}
                  />
                </HoverCardContent>
              </HoverCard>
            )}
            {menuMounted && contextAnchor && (
              <DropdownMenu
                open={menuOpen}
                onOpenChange={handleContextOpenChange}
                onOpenChangeComplete={(open) => {
                  if (!open) {
                    setMenuMounted(false)
                    setContextAnchor(null)
                  }
                  rename.menu.onOpenChangeComplete(open)
                }}
              >
                <DropdownMenuContent
                  anchor={contextAnchor}
                  side="right"
                  sideOffset={0}
                  align="start"
                  alignOffset={4}
                  finalFocus={menuFinalFocus}
                  onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
                >
                  {menuItems}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {/* The row's hover tools: More, which is the right-click menu, then Archive. */}
            {drawn ? (
              moreMenu
            ) : (
              <span className="ui-as-chat-row__tools">
                <RowToolTooltip label={t('row.more')}>
                  <button
                    ref={moreButtonRef}
                    type="button"
                    tabIndex={-1}
                    aria-label={t('row.moreFor', { title })}
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                    data-popup-open={moreOpen ? '' : undefined}
                    className="ui-as-chat-row__tool"
                    onPointerDown={() => {
                      moreOpenOnDownRef.current = moreOpen
                    }}
                    onClick={() => {
                      if (moreOpenOnDownRef.current) {
                        moreOpenOnDownRef.current = false
                        return
                      }
                      outputsPrefetch.cancel()
                      cancelCardTimers()
                      setCardOpen(false)
                      setMoreOpen(true)
                    }}
                  >
                    {archivePending && !quickArchive ? (
                      <RingSpinner aria-hidden />
                    ) : (
                      <Glyph icon={MoreHorizontalIcon} size={15} />
                    )}
                  </button>
                </RowToolTooltip>
                {moreMenu}
                {hoverPinPlan && (
                  <HoverPinButton
                    plan={hoverPinPlan}
                    hostName={hostLabel}
                    onChoose={(nextPlace) => void runPinSession(summary, nextPlace, hasHostLayer)}
                    onOpenChange={(nextOpen) => {
                      if (nextOpen) {
                        outputsPrefetch.cancel()
                        cancelCardTimers()
                        setCardOpen(false)
                      }
                      setPinPopOpen(nextOpen)
                    }}
                  />
                )}
                {organizeShown && (
                  // Pointing at Settle closes the row's card at once, so it never covers the tool.
                  <span
                    className="contents"
                    onPointerEnter={() => {
                      onOrganizeRef.current = true
                      closeCardNow()
                    }}
                    onPointerLeave={() => {
                      onOrganizeRef.current = false
                    }}
                    onPointerDown={closeCardNow}
                    onFocusCapture={closeCardNow}
                  >
                    {organizeTool}
                  </span>
                )}
                {quickArchive && (
                  <RowToolTooltip label={t('row.archive')}>
                    <button
                      type="button"
                      // One stop per row for the keyboard: archiving is also in the More menu.
                      tabIndex={-1}
                      aria-label={t('row.archive')}
                      onClick={() => {
                        outputsPrefetch.cancel()
                        cancelCardTimers()
                        setCardOpen(false)
                        quickArchiveSession(summary)
                      }}
                      className="ui-as-chat-row__tool ui-as-chat-row__archive"
                    >
                      {archivePending ? (
                        <RingSpinner aria-hidden />
                      ) : (
                        <Glyph icon={Archive03Icon} size={14} />
                      )}
                    </button>
                  </RowToolTooltip>
                )}
              </span>
            )}
          </>
        )}
      </div>
      {footer}
      {hasChildren && (
        <SidebarFold open={expanded}>
          <ul className="flex flex-col">
            {hasSwarmRows && (
              <SwarmSidebarMemberRows
                coordinator={summary}
                swarmId={swarmSnapshot?.swarmId ?? summary.id}
                members={swarmMembers}
                pad={pad + NESTED_STEP}
                treeLeft={nestedChildTreeLeft(pad)}
                hasFollowingSiblings={children.length > 0 || hasStoppedTasks}
                onOpen={onOpen}
              />
            )}
            <AnimatePresence initial={false}>
              {children.map((child, i) => (
                <SessionRow
                  key={child.summary.id}
                  node={child}
                  tabStopDisabled={tabStopDisabled}
                  onOpen={onOpen}
                  indent={indent}
                  depth={level + 1}
                  branch={i === children.length - 1 && !hasStoppedTasks ? 'last' : 'middle'}
                />
              ))}
            </AnimatePresence>
          </ul>
        </SidebarFold>
      )}
      {hasStoppedTasks && stoppedTasks && (
        <ul className="flex flex-col">
          <AnimatePresence initial={false}>
            {stoppedTasks.map((stoppedTask, i) => (
              <StoppedWorkflowRow
                key={stoppedTask.id}
                task={stoppedTask}
                parentPad={pad}
                indent={indent}
                last={i === stoppedTasks.length - 1}
                tabStopDisabled={tabStopDisabled}
                selecting={selecting}
              />
            ))}
          </AnimatePresence>
        </ul>
      )}
      {treeLeft !== null && <TreeLine last={branch === 'last'} left={treeLeft} />}
      {deleting && (
        <PartBoundary>
          <DeleteSessionDialog
            sessionId={summary.id}
            title={title}
            ids={picked ?? undefined}
            open={deleting}
            onOpenChange={setDeleting}
          />
        </PartBoundary>
      )}
    </motion.li>
  )
})
