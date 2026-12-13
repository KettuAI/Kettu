// Unified Home page: merges Overview and Inbox into the 3-column affectUI Agent / Inbox
// workbench with docked Running Now, combining blocking requests (`Needs you`) and non-blocking
// `#5400` `agentInbox` messages (`Messages`) across local and connected remote hosts.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Layers01Icon,
  SidebarRightIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  defaultAgentInboxAnswerLabel,
  type AgentInboxAnswer,
  type AgentInboxArtifact,
  type AgentInboxItem,
} from '@shared/agent-inbox'
import { decisionOptionHeading } from '@shared/decision'
import { eventOriginTarget } from '@renderer/lib/affect-popover'
import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'
import {
  blockingTagToneOf,
  buildRunningNowTasks,
  countUnreadOpenMessages,
  messageTagToneOf,
  orderBlockingItems,
  resolveHomeKeyAction,
  selectDoneAgentInboxItems,
  selectOpenAgentInboxItems,
  type HomeTab,
  type HomeTagTone,
  type RunningNowTaskItem,
} from '@shared/home-inbox'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { answeredBy, respondToPermission } from '@renderer/features/session/entries/helpers'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { longAgo, shortAgo } from '@renderer/lib/format'
import { errorMessage, host, routineHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  runningNowSessionSummaries,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  openRoutine,
  openSession,
  openTask,
  toggleSidebarActivity,
  useViewStore,
} from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  HomeAgentMessageBody,
  HomeDoneBlockingView,
  HomeDoneMessageView,
  HomeEnlargedPick,
  HomeSentView,
} from './home-agent-message'
import {
  HomeBatchDetail,
  HomeBlockingEntryBody,
  HomeBlockingSuggestionBody,
  HomeBlockingTaskBody,
  type AnsweredHold,
} from './home-blocking-detail'
import { blockingFactsOf, initialDraftForMessage, type MessageDraft } from './home-helpers'
import {
  HomeTaskPanel,
  type DecidedTaskItem,
  type HomeTaskSubject,
  type OpenArtifactTab,
} from './home-task-panel'
import {
  isBatchEligible,
  liveActivityOf,
  settledOutcomeOf,
  type InboxEntryItem,
  type InboxRequestItem,
  type InboxSuggestionItem,
  type SettledOutcome,
} from './inbox-model'
import { RunningNow } from './running-now'
import { openRequestSession, refreshSessionRequests, useInboxRequests } from './use-inbox-requests'
import {
  useOverviewRows,
  useOverviewUiStore,
  useTaskViews,
  type DoneBlockingItem,
} from './use-overview'
import './overview.css'

const ANSWERED_HOLD_MS = 1200
const MESSAGE_SENT_MS = 1100
const ACTION_WINDOW_MS = 8_000
const AUTO_FOLD_VIEWPORT_PX = 1400
const NARROW_WIDTH_PX = 680

type UnifiedOpenItem =
  | { kind: 'blocking'; key: string; item: InboxRequestItem }
  | { kind: 'message'; key: string; item: AgentInboxItem; hostId: string | null }

type UnifiedDoneItem =
  | { kind: 'message'; key: string; item: AgentInboxItem; hostId: string | null; at: number }
  | { kind: 'blocking-done'; key: string; item: DoneBlockingItem; at: number }

interface MessageSentHold {
  key: string
  item: AgentInboxItem
  title: string
  detail: string
  nextKey: string | null
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.closest('[role="textbox"], [role="combobox"]') !== null
}

const BLOCKING_POPUP_SELECTOR =
  '[role="dialog"]:not(.ui-prc__card):not(.k-rn__panel), [role="alertdialog"], [role="menu"], [data-slot="command-dialog"]'

function hasBlockingPopup(): boolean {
  return (
    document.querySelector(BLOCKING_POPUP_SELECTOR) !== null ||
    queryProtectedOverlayLayers(BLOCKING_POPUP_SELECTOR).length > 0
  )
}

function messageKey(id: string): string {
  return `msg:${id}`
}

export default function OverviewPage() {
  const { t, i18n } = useTranslation('overview')
  const { t: tr } = useTranslation('routines')
  const now = useNow()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()

  const sessionsLoaded = useSessionsStore((s) => s.loaded)
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const routinesById = useRoutinesStore((s) => s.byId)
  const botsById = useBotsStore((s) => s.byId)
  const botRequestsById = useBotsStore((s) => s.requestsById)

  const agentInboxById = useAgentInboxStore((s) => s.byId)
  const agentInboxHosts = useAgentInboxStore((s) => s.hosts)
  const agentInboxLoaded = useAgentInboxStore((s) => s.loaded)

  const tab = useOverviewUiStore((s) => s.tab)
  const setTab = useOverviewUiStore((s) => s.setTab)
  const pickedOpen = useOverviewUiStore((s) => s.pickedOpen)
  const pickedDone = useOverviewUiStore((s) => s.pickedDone)
  const setPicked = useOverviewUiStore((s) => s.setPicked)
  const enlargedKey = useOverviewUiStore((s) => s.enlargedKey)
  const setEnlargedKey = useOverviewUiStore((s) => s.setEnlargedKey)
  const deferredBlocking = useOverviewUiStore((s) => s.deferredBlocking)
  const deferBlocking = useOverviewUiStore((s) => s.deferBlocking)
  const recentDoneBlocking = useOverviewUiStore((s) => s.recentDoneBlocking)
  const recordDoneBlocking = useOverviewUiStore((s) => s.recordDoneBlocking)
  const taskPanelManual = useOverviewUiStore((s) => s.taskPanelManual)
  const setTaskPanelManual = useOverviewUiStore((s) => s.setTaskPanelManual)
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.overview)

  const activeRows = useOverviewRows()
  useTaskViews(activeRows)

  const liveBlocking = useInboxRequests(activeRows, i18n.language)

  // Local UI state for drafts, batch selection, confirmation holds, responsive layout, and Task panel tabs.
  const [drafts, setDrafts] = useState<Record<string, MessageDraft>>({})
  const [msgBusyId, setMsgBusyId] = useState<string | null>(null)
  const [batchKeys, setBatchKeys] = useState<string[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [answeredHold, setAnsweredHold] = useState<AnsweredHold | null>(null)
  const [messageSentHold, setMessageSentHold] = useState<MessageSentHold | null>(null)
  const [undoing, setUndoing] = useState(false)
  const [rnOpen, setRnOpen] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const [narrowView, setNarrowView] = useState<'list' | 'detail'>('list')
  const [viewportWide, setViewportWide] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= AUTO_FOLD_VIEWPORT_PX : true,
  )
  const [taskTabOpen, setTaskTabOpen] = useState(true)
  const [openArtifactTabs, setOpenArtifactTabs] = useState<OpenArtifactTab[]>([])
  const [activePanelTabId, setActivePanelTabId] = useState<string>('task')

  const rootRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLElement>(null)
  const replyRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const headRef = useRef<HTMLHeadingElement>(null)
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const msgSentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevResetSeqRef = useRef(resetSeq)
  const lastActedRef = useRef<{
    item: InboxEntryItem | InboxSuggestionItem
    index: number
    at: number
    hint?: 'allowed' | 'denied'
  } | null>(null)

  const taskPanelVisible = taskPanelManual ?? viewportWide

  // Reset Home view when sidebar Home row is clicked again.
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    useOverviewUiStore.getState().resetSessionView()
    setNarrowView('list')
  }, [resetSeq])

  // Track viewport width for automatic Task Panel folding (< 1400px) and narrow workbench layout.
  // Reset any manual override whenever the window crosses the 1400px breakpoint.
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    let lastWide = typeof window !== 'undefined' ? window.innerWidth >= AUTO_FOLD_VIEWPORT_PX : true
    const measure = () => {
      const isNarrow = el.offsetWidth < NARROW_WIDTH_PX
      setNarrow((prev) => {
        if (prev !== isNarrow) setNarrowView('list')
        return isNarrow
      })
      if (typeof window !== 'undefined') {
        const wide = window.innerWidth >= AUTO_FOLD_VIEWPORT_PX
        if (wide !== lastWide) {
          lastWide = wide
          setViewportWide(wide)
          setTaskPanelManual(null)
        } else {
          setViewportWide(wide)
        }
      }
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [setTaskPanelManual])

  const clearBlockingHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    setAnsweredHold(null)
  }, [])

  const clearMessageSentHold = useCallback(() => {
    if (msgSentTimerRef.current !== null) {
      clearTimeout(msgSentTimerRef.current)
      msgSentTimerRef.current = null
    }
    setMessageSentHold(null)
  }, [])

  useEffect(
    () => () => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
      if (msgSentTimerRef.current !== null) clearTimeout(msgSentTimerRef.current)
    },
    [],
  )

  // Blocking list with in-place 1.2s Undo hold item preserved so the list doesn't jump.
  const orderedLiveBlocking = useMemo(
    () => orderBlockingItems(liveBlocking, deferredBlocking),
    [liveBlocking, deferredBlocking],
  )

  const blockingList = useMemo(() => {
    if (!answeredHold?.item) return orderedLiveBlocking
    if (orderedLiveBlocking.some((item) => item.key === answeredHold.item!.key)) {
      return orderedLiveBlocking
    }
    const next = [...orderedLiveBlocking]
    const at = Math.max(0, Math.min(answeredHold.index, next.length))
    next.splice(at, 0, answeredHold.item)
    return next
  }, [orderedLiveBlocking, answeredHold])

  // Non-blocking open & done messages from multi-host `agentInbox`.
  const openMessagesRaw = useMemo(
    () => selectOpenAgentInboxItems(agentInboxById, now),
    [agentInboxById, now],
  )

  const openMessages = useMemo(() => {
    if (!messageSentHold) return openMessagesRaw
    if (openMessagesRaw.some((m) => m.id === messageSentHold.item.id)) return openMessagesRaw
    return [messageSentHold.item, ...openMessagesRaw]
  }, [openMessagesRaw, messageSentHold])

  const unreadMessageCount = useMemo(
    () => countUnreadOpenMessages(agentInboxById),
    [agentInboxById],
  )

  const openItems = useMemo<UnifiedOpenItem[]>(() => {
    const out: UnifiedOpenItem[] = []
    for (const item of blockingList) {
      out.push({ kind: 'blocking', key: item.key, item })
    }
    for (const item of openMessages) {
      out.push({
        kind: 'message',
        key: messageKey(item.id),
        item,
        hostId: agentInboxHosts[item.id] ?? null,
      })
    }
    return out
  }, [blockingList, openMessages, agentInboxHosts])

  const doneMessages = useMemo(() => selectDoneAgentInboxItems(agentInboxById), [agentInboxById])

  const doneItems = useMemo<UnifiedDoneItem[]>(() => {
    const out: UnifiedDoneItem[] = []
    for (const item of doneMessages) {
      out.push({
        kind: 'message',
        key: messageKey(item.id),
        item,
        hostId: agentInboxHosts[item.id] ?? null,
        at: item.done?.at ?? item.updatedAt,
      })
    }
    for (const item of recentDoneBlocking) {
      out.push({
        kind: 'blocking-done',
        key: item.key,
        item,
        at: item.answeredAt,
      })
    }
    return out.sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
  }, [doneMessages, agentInboxHosts, recentDoneBlocking])

  // Running Now docked task list (`Needs you` first, then `Running`, then `Paused`).
  const runningNowTasks = useMemo(
    () =>
      buildRunningNowTasks({
        tasks: tasksById,
        sessionsById,
        candidateSessions: runningNowSessionSummaries(sessionsById),
        routines: routinesById,
        bots: botsById,
        requestsById: botRequestsById,
        hostOfPath,
        routineHostOf: routineHost,
        sessionTitleOf: sessionTitle,
        labels: {
          waitingNeedsYou: t('home.runningNow.waitingOnYou'),
          runningStep: t('now.working'),
          startingStep: tr('state.starting'),
          pausedStep: t('home.runningNow.paused'),
          waitingBgStep: t('now.waitingBackground'),
          untitledRoutine: tr('routine.untitled'),
        },
      }),
    [tasksById, sessionsById, routinesById, botsById, botRequestsById, t, tr],
  )

  const backgroundRunningCount = useMemo(
    () => runningNowTasks.filter((task) => task.state === 'running').length,
    [runningNowTasks],
  )

  // Batch selection strictly restricted to safe blocking permissions.
  const safePermissions = useMemo(
    () =>
      blockingList.filter(
        (item): item is InboxEntryItem => item.source === 'entry' && isBatchEligible(item),
      ),
    [blockingList],
  )
  const safeByKey = useMemo(
    () => new Map(safePermissions.map((item) => [item.key, item])),
    [safePermissions],
  )
  const pickedBatchItems = useMemo(
    () => batchKeys.flatMap((key) => (safeByKey.has(key) ? [safeByKey.get(key)!] : [])),
    [batchKeys, safeByKey],
  )
  const batchSet = useMemo(
    () => new Set(pickedBatchItems.map((item) => item.key)),
    [pickedBatchItems],
  )
  const picking = pickedBatchItems.length > 0

  // Active selection resolution for Open and Done tabs.
  const visibleKeys = useMemo(
    () => (tab === 'open' ? openItems.map((i) => i.key) : doneItems.map((i) => i.key)),
    [tab, openItems, doneItems],
  )

  const activeKey = useMemo(() => {
    if (tab === 'open') {
      if (answeredHold) return answeredHold.key
      if (messageSentHold) return messageSentHold.key
      if (pickedOpen && visibleKeys.includes(pickedOpen)) return pickedOpen
      return visibleKeys[0] ?? null
    }
    if (pickedDone && visibleKeys.includes(pickedDone)) return pickedDone
    return visibleKeys[0] ?? null
  }, [tab, answeredHold, messageSentHold, pickedOpen, pickedDone, visibleKeys])

  const selectedOpen = useMemo(
    () => (tab === 'open' ? (openItems.find((i) => i.key === activeKey) ?? null) : null),
    [tab, openItems, activeKey],
  )
  const selectedDone = useMemo(
    () => (tab === 'done' ? (doneItems.find((i) => i.key === activeKey) ?? null) : null),
    [tab, doneItems, activeKey],
  )

  // Auto-mark a viewed non-blocking unread message as read after 600ms.
  const viewedUnreadMessageId =
    selectedOpen?.kind === 'message' && selectedOpen.item.unread && !messageSentHold
      ? selectedOpen.item.id
      : null
  useEffect(() => {
    if (!viewedUnreadMessageId) return
    const timer = window.setTimeout(() => {
      void useAgentInboxStore.getState().markRead(viewedUnreadMessageId, false)
    }, 600)
    return () => window.clearTimeout(timer)
  }, [viewedUnreadMessageId])

  // Resolve enlarged visual comparison (either blocking `decision` or non-blocking visual `pick`).
  const enlargedBlockingMatch = useMemo(() => {
    if (!enlargedKey) return null
    return (
      liveBlocking.find(
        (item): item is InboxEntryItem =>
          item.source === 'entry' && item.key === enlargedKey && item.entry.kind === 'decision',
      ) ?? null
    )
  }, [enlargedKey, liveBlocking])

  const enlargedLiveEntry = useThreadsStore((s) =>
    enlargedBlockingMatch
      ? s.replicas[enlargedBlockingMatch.sessionId]?.state?.byId[enlargedBlockingMatch.entryId]
      : undefined,
  )

  const enlargedBlockingDecision = useMemo(() => {
    if (!enlargedBlockingMatch) return null
    const entry =
      enlargedLiveEntry?.kind === 'decision'
        ? enlargedLiveEntry
        : enlargedBlockingMatch.entry.kind === 'decision'
          ? enlargedBlockingMatch.entry
          : null
    if (!entry || entry.status !== 'waiting') return null
    return {
      item: enlargedBlockingMatch,
      entry,
      agentDisplay: agentName(enlargedBlockingMatch.agentId, enlargedBlockingMatch.agentHostId),
    }
  }, [enlargedBlockingMatch, enlargedLiveEntry])

  const enlargedMessagePick = useMemo(() => {
    if (!enlargedKey || enlargedBlockingDecision) return null
    const match = openItems.find(
      (entry): entry is Extract<UnifiedOpenItem, { kind: 'message' }> =>
        entry.kind === 'message' &&
        entry.key === enlargedKey &&
        Boolean(entry.item.options?.some((o) => Boolean(o.preview))),
    )
    return match?.item ?? null
  }, [enlargedKey, enlargedBlockingDecision, openItems])

  // Helper to resolve tag label + tone for any item.
  const blockingTagOf = useCallback(
    (item: InboxRequestItem): { label: string; tone: HomeTagTone } => {
      const tone = blockingTagToneOf(item.requestKind, item.risk)
      const label =
        item.requestKind === 'permission' && item.risk === 'destructive'
          ? t('inbox.rowKind.permissionDestructive')
          : item.requestKind === 'permission' && item.risk === 'risky'
            ? t('inbox.rowKind.permissionRisky')
            : item.requestKind === 'plan'
              ? t('home.tags.confirmPlan')
              : t(`inbox.rowKind.${item.requestKind}`)
      return { label, tone }
    },
    [t],
  )

  const messageTagOf = useCallback(
    (item: AgentInboxItem): { label: string; tone: HomeTagTone } => ({
      label: t(`home.tags.${item.kind}`),
      tone: messageTagToneOf(item),
    }),
    [t],
  )

  const startBlockingHold = useCallback(
    (hold: AnsweredHold) => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
      setAnsweredHold(hold)
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null
        setAnsweredHold(null)
        if (hold.nextKey) setPicked('open', hold.nextKey)
      }, ANSWERED_HOLD_MS)
    },
    [setPicked],
  )

  const markActed = useCallback(
    (item: InboxEntryItem | InboxSuggestionItem, hint?: 'allowed' | 'denied') => {
      const index = Math.max(
        0,
        orderedLiveBlocking.findIndex((candidate) => candidate.key === item.key),
      )
      lastActedRef.current = { item, index, at: Date.now(), hint }
    },
    [orderedLiveBlocking],
  )

  // Detect when a locally answered blocking item settles and hold confirmation for 1.2s with Undo.
  useEffect(() => {
    const acted = lastActedRef.current
    if (!acted) return
    if (Date.now() - acted.at > ACTION_WINDOW_MS) {
      lastActedRef.current = null
      return
    }
    if (liveBlocking.some((candidate) => candidate.key === acted.item.key)) return

    lastActedRef.current = null
    if (enlargedKey === acted.item.key) setEnlargedKey(null)
    refreshSessionRequests(acted.item.sessionId)

    let outcome: SettledOutcome | null = null
    let decisionAnswerText: string | null = null
    if (acted.item.source === 'entry') {
      const liveEntry =
        useThreadsStore.getState().replicas[acted.item.sessionId]?.state?.byId[acted.item.entryId]
      outcome = liveEntry ? settledOutcomeOf(liveEntry) : null
      if (liveEntry?.kind === 'decision' && liveEntry.answer) {
        if (liveEntry.answer.kind === 'pick') {
          const picked = liveEntry.options.find((o) => o.id === liveEntry.answer?.optionId)
          decisionAnswerText = picked
            ? decisionOptionHeading(picked, liveEntry.options)
            : (liveEntry.answer.optionLabel ?? liveEntry.answer.optionId ?? null)
        } else if (liveEntry.answer.kind === 'revise') {
          decisionAnswerText = liveEntry.answer.note || t('inbox.answered.answered')
        }
      }
    } else {
      const liveSuggestion = useSuggestionsStore.getState().byId[acted.item.suggestion.id]
      if (liveSuggestion && liveSuggestion.answer.kind !== 'waiting') {
        const kind =
          liveSuggestion.answer.kind === 'declined' || liveSuggestion.answer.kind === 'not_saved'
            ? 'denied'
            : 'allowed'
        outcome = { kind, deviceName: null }
      }
    }

    if (outcome?.deviceName) return
    const resolved: SettledOutcome = outcome ?? {
      kind: acted.hint ?? 'answered',
      deviceName: null,
    }

    const answerLabel =
      decisionAnswerText ??
      (resolved.kind === 'denied'
        ? t('inbox.answered.denied')
        : resolved.kind === 'allowed'
          ? t('inbox.answered.allowed')
          : t('inbox.answered.answered'))

    const tag = blockingTagOf(acted.item)
    const remoteHost = acted.item.hostId !== null ? hostName(acted.item.hostId) : null
    const facts =
      acted.item.source === 'entry' && acted.item.requestKind === 'permission'
        ? blockingFactsOf(acted.item, remoteHost, {
            command: t('home.facts.command'),
            directory: t('home.facts.directory'),
            target: t('home.facts.target'),
            host: t('home.facts.host'),
          })
        : undefined
    const botId = acted.item.summary.bot?.botId ?? null
    recordDoneBlocking({
      key: `done-blocking:${acted.item.key}:${Date.now()}`,
      sessionId: acted.item.sessionId,
      taskId: acted.item.summary.task?.taskId ?? null,
      projectPath: acted.item.projectPath,
      hostId: acted.item.hostId,
      agentId: acted.item.agentId,
      agentHostId: acted.item.agentHostId,
      botId,
      title: acted.item.title,
      taskTitle: acted.item.subtitleSession,
      tagLabel: tag.label,
      tagTone: tag.tone,
      askedAt: acted.item.askedAt,
      answeredAt: Date.now(),
      answerLabel,
      declined: resolved.kind === 'denied',
      facts: facts && facts.length > 0 ? facts : undefined,
    })

    const nextBlocking = orderedLiveBlocking[acted.index]?.key ?? orderedLiveBlocking[0]?.key
    const nextMessage = openMessagesRaw[0] ? messageKey(openMessagesRaw[0].id) : null
    const nextKey = nextBlocking ?? nextMessage ?? null

    startBlockingHold({
      key: acted.item.key,
      item: acted.item,
      index: acted.index,
      sessionIds: [acted.item.sessionId],
      outcome: resolved,
      nextKey,
      startedAt: Date.now(),
    })
  }, [
    liveBlocking,
    orderedLiveBlocking,
    openMessagesRaw,
    enlargedKey,
    setEnlargedKey,
    startBlockingHold,
    blockingTagOf,
    hostName,
    recordDoneBlocking,
    t,
  ])

  const selectRow = useCallback(
    (key: string, forTab: HomeTab = tab) => {
      clearBlockingHold()
      clearMessageSentHold()
      setBatchKeys([])
      setBatchError(null)
      setPicked(forTab, key)
      if (narrow) setNarrowView('detail')
    },
    [clearBlockingHold, clearMessageSentHold, setPicked, tab, narrow],
  )

  const scrollRowIntoView = useCallback((key: string) => {
    const container = listRef.current
    if (!container) return
    const rowsEls = container.querySelectorAll<HTMLElement>('[data-home-row-key]')
    for (const el of rowsEls) {
      if (el.dataset.homeRowKey === key) {
        el.scrollIntoView({ block: 'nearest' })
        break
      }
    }
  }, [])

  const openMessageSession = useCallback(
    (item: Pick<AgentInboxItem, 'sessionId' | 'taskId' | 'projectPath' | 'botId'>) => {
      const summary = sessionsById[item.sessionId]
      if (summary?.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
        openBotChat(summary.bot.botId, summary.id, null)
        return
      }
      if (item.botId && summary && !summary.archivedAt) {
        openBotChat(item.botId, item.sessionId, null)
        return
      }
      if (item.sessionId) {
        openSession(item.sessionId, summary?.projectPath ?? item.projectPath ?? '')
        return
      }
      if (item.taskId) openTask(item.taskId)
    },
    [sessionsById],
  )

  const openSelectedOrigin = useCallback(() => {
    if (selectedOpen) {
      if (selectedOpen.kind === 'blocking') {
        if (selectedOpen.item.source === 'task') openTask(selectedOpen.item.task.id)
        else openRequestSession(selectedOpen.item)
      } else {
        openMessageSession(selectedOpen.item)
      }
      return
    }
    if (selectedDone) {
      if (selectedDone.kind === 'message') {
        openMessageSession(selectedDone.item)
      } else if (selectedDone.item.sessionId) {
        openSession(selectedDone.item.sessionId, selectedDone.item.projectPath)
      } else if (selectedDone.item.taskId) {
        openTask(selectedDone.item.taskId)
      }
    }
  }, [selectedOpen, selectedDone, openMessageSession])

  // Draft management for non-blocking messages.
  const draftFor = useCallback(
    (item: AgentInboxItem): MessageDraft => drafts[item.id] ?? initialDraftForMessage(item),
    [drafts],
  )
  const updateDraft = useCallback((item: AgentInboxItem, patch: Partial<MessageDraft>) => {
    setDrafts((prev) => {
      const base = prev[item.id] ?? initialDraftForMessage(item)
      return { ...prev, [item.id]: { ...base, ...patch } }
    })
  }, [])

  const nextOpenKeyAfter = useCallback(
    (excludeKey: string): string | null => {
      const idx = openItems.findIndex((i) => i.key === excludeKey)
      const after = openItems[idx + 1]
      if (after && after.key !== excludeKey) return after.key
      const before = openItems[idx - 1]
      if (before && before.key !== excludeKey) return before.key
      return openItems.find((i) => i.key !== excludeKey)?.key ?? null
    },
    [openItems],
  )

  const finishMessageAction = useCallback(
    async (item: AgentInboxItem, answer: AgentInboxAnswer, customTitle?: string) => {
      if (msgBusyId) return
      const key = messageKey(item.id)
      const nextKey = nextOpenKeyAfter(key)
      setMsgBusyId(item.id)
      try {
        const updated =
          answer === 'archive'
            ? await useAgentInboxStore.getState().archive(item.id)
            : await useAgentInboxStore.getState().answer(item.id, answer)
        const label = updated.done?.label || defaultAgentInboxAnswerLabel(item, answer)
        const sentTitle =
          customTitle ?? (answer === 'archive' ? t('home.sentArchived') : t('home.sentTitle'))
        setMessageSentHold({
          key,
          item,
          title: sentTitle,
          detail: label,
          nextKey,
        })
        if (msgSentTimerRef.current !== null) clearTimeout(msgSentTimerRef.current)
        msgSentTimerRef.current = setTimeout(() => {
          msgSentTimerRef.current = null
          setMessageSentHold(null)
          setPicked('open', nextKey)
        }, MESSAGE_SENT_MS)
      } catch (caught) {
        toast(errorMessage(caught))
      } finally {
        setMsgBusyId(null)
      }
    },
    [msgBusyId, nextOpenKeyAfter, setPicked, t],
  )

  const sendMessageAnswer = useCallback(
    (item: AgentInboxItem, overrideOption?: string) => {
      const d = draftFor(item)
      const option = overrideOption ?? d.option
      const text = d.text.trim()
      const isQuestion =
        item.renderKind === 'question' || (item.kind === 'hand_off' && !item.options?.length)
      const isApproval = item.renderKind === 'approval' && !item.options?.length

      if (isApproval) {
        void finishMessageAction(item, text ? { text } : 'approve')
        return
      }
      if (isQuestion) {
        if (!text) {
          toast(t('home.nudgeWriteAnswer'))
          replyRef.current?.focus()
          return
        }
        void finishMessageAction(item, { text })
        return
      }
      if (!option && !text) {
        toast(t('home.nudgePickOption'))
        return
      }
      const recommendedOpt = item.options?.find((o) => o.recommended)
      const silentDefault =
        item.kind === 'default_chosen' &&
        Boolean(recommendedOpt) &&
        option === recommendedOpt?.id &&
        !text
      void finishMessageAction(
        item,
        { ...(option ? { option } : {}), ...(text ? { text } : {}) },
        silentDefault ? t('home.sentKeptDefault') : undefined,
      )
    },
    [draftFor, finishMessageAction, t],
  )

  const handleLaterSelected = useCallback(async () => {
    if (!selectedOpen || answeredHold || messageSentHold) return
    const nextKey = nextOpenKeyAfter(selectedOpen.key)
    if (selectedOpen.kind === 'blocking') {
      if (blockingList.length < 2 && openMessages.length === 0) {
        toast(t('home.nudgeOnlyOne'))
        return
      }
      deferBlocking(selectedOpen.key)
      if (nextKey) setPicked('open', nextKey)
      toast(t('home.movedToEnd'))
      return
    }
    if (openItems.length < 2) {
      toast(t('home.nudgeOnlyOne'))
      return
    }
    try {
      await useAgentInboxStore.getState().later(selectedOpen.item.id)
      if (nextKey) setPicked('open', nextKey)
      toast(t('home.movedToEnd'))
    } catch (caught) {
      toast(errorMessage(caught))
    }
  }, [
    selectedOpen,
    answeredHold,
    messageSentHold,
    nextOpenKeyAfter,
    blockingList.length,
    openMessages.length,
    openItems.length,
    deferBlocking,
    setPicked,
    t,
  ])

  const handleReopenMessage = useCallback(
    async (item: AgentInboxItem) => {
      if (msgBusyId) return
      setMsgBusyId(item.id)
      try {
        await useAgentInboxStore.getState().reopen(item.id)
        setDrafts((prev) => ({ ...prev, [item.id]: initialDraftForMessage(item) }))
        setTab('open')
        setPicked('open', messageKey(item.id))
      } catch (caught) {
        toast(errorMessage(caught))
      } finally {
        setMsgBusyId(null)
      }
    },
    [msgBusyId, setTab, setPicked],
  )

  // Batch safe permissions handlers.
  const toggleBatchKey = useCallback(
    (key: string) => {
      if (!safeByKey.has(key)) return
      clearBlockingHold()
      setBatchError(null)
      setBatchKeys((prev) =>
        prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key],
      )
    },
    [safeByKey, clearBlockingHold],
  )

  const selectAllSafe = useCallback(() => {
    clearBlockingHold()
    setBatchError(null)
    if (pickedBatchItems.length === safePermissions.length && safePermissions.length > 0) {
      setBatchKeys([])
      return
    }
    setBatchKeys(safePermissions.map((item) => item.key))
  }, [clearBlockingHold, pickedBatchItems.length, safePermissions])

  const clearBatch = useCallback(() => {
    setBatchKeys([])
    setBatchError(null)
  }, [])

  const handleBatchRespond = useCallback(
    async (decision: 'allow' | 'deny') => {
      if (batchBusy || pickedBatchItems.length === 0) return
      setBatchBusy(true)
      setBatchError(null)
      const targets = [...pickedBatchItems]
      const results = await Promise.allSettled(
        targets.map((item) => {
          const opt = item.batchOptions!
          const optionId = decision === 'allow' ? opt.allowOnceId : opt.denyId
          return respondToPermission(item.sessionId, opt.requestId, optionId)
        }),
      )
      let failed = 0
      const answeredSessions = new Set<string>()
      const answeredKeys = new Set<string>()
      results.forEach((res, i) => {
        const item = targets[i]!
        if (res.status === 'fulfilled' || answeredBy(res.reason) !== undefined) {
          answeredSessions.add(item.sessionId)
          answeredKeys.add(item.key)
        } else {
          failed++
        }
      })
      for (const sessionId of answeredSessions) refreshSessionRequests(sessionId)
      setBatchBusy(false)
      if (failed > 0) {
        setBatchError(t('inbox.batch.partialError', { count: failed }))
        setBatchKeys((prev) => prev.filter((k) => !answeredKeys.has(k)))
        return
      }
      setBatchKeys([])
      const nextKey = openItems.find((i) => !answeredKeys.has(i.key))?.key ?? null
      startBlockingHold({
        key: 'batch',
        item: null,
        index: 0,
        sessionIds: [...answeredSessions],
        outcome: { kind: decision === 'allow' ? 'allowed' : 'denied', deviceName: null },
        batchCount: targets.length,
        nextKey,
        startedAt: Date.now(),
      })
    },
    [batchBusy, pickedBatchItems, openItems, startBlockingHold, t],
  )

  const handleUndo = useCallback(async () => {
    if (!answeredHold || undoing) return
    setUndoing(true)
    const hold = answeredHold
    clearBlockingHold()
    try {
      if (hold.item?.source === 'entry' && hold.item.entry.kind === 'decision') {
        try {
          await host('decisions.undo', {
            sessionId: hold.item.sessionId,
            entryId: hold.item.entryId,
          })
          refreshSessionRequests(hold.item.sessionId)
          setPicked('open', hold.item.key)
        } catch {
          toast(t('inbox.answered.undoFailed'))
        }
        return
      }
      const uniqueSessions = [...new Set(hold.sessionIds)]
      const prompt = t('inbox.answered.undoPrompt')
      const results = await Promise.allSettled(
        uniqueSessions.map((sessionId) =>
          host('sessions.prompt', {
            sessionId,
            content: [{ type: 'text', text: prompt }],
          }),
        ),
      )
      const anyOk = results.some((r) => r.status === 'fulfilled')
      toast(t(anyOk ? 'inbox.answered.undoneToast' : 'inbox.answered.undoFailed'))
      if (hold.nextKey) setPicked('open', hold.nextKey)
    } finally {
      setUndoing(false)
    }
  }, [answeredHold, undoing, clearBlockingHold, setPicked, t])

  // Task panel artifact tab helpers.
  const handleOpenArtifactTab = useCallback(
    (artifact: AgentInboxArtifact, projectPath: string | null) => {
      setOpenArtifactTabs((prev) =>
        prev.some((tab) => tab.id === artifact.id)
          ? prev
          : [...prev, { id: artifact.id, title: artifact.title, projectPath }],
      )
      setActivePanelTabId(artifact.id)
      setTaskPanelManual(true)
    },
    [setTaskPanelManual],
  )

  const handleClosePanelTab = useCallback(
    (tabId: string) => {
      if (tabId === 'task') {
        if (openArtifactTabs.length === 0) {
          setTaskPanelManual(false)
          setTaskTabOpen(true)
          setActivePanelTabId('task')
        } else {
          setTaskTabOpen(false)
          if (activePanelTabId === 'task') {
            setActivePanelTabId(openArtifactTabs[0]!.id)
          }
        }
        return
      }
      const remaining = openArtifactTabs.filter((tab) => tab.id !== tabId)
      setOpenArtifactTabs(remaining)
      if (activePanelTabId === tabId) {
        if (remaining.length > 0) {
          setActivePanelTabId(remaining[remaining.length - 1]!.id)
        } else if (taskTabOpen) {
          setActivePanelTabId('task')
        } else {
          setTaskPanelManual(false)
          setTaskTabOpen(true)
          setActivePanelTabId('task')
        }
      }
    },
    [openArtifactTabs, activePanelTabId, taskTabOpen, setTaskPanelManual],
  )

  const handleToggleTaskPanel = useCallback(() => {
    const next = !taskPanelVisible
    setTaskPanelManual(next)
    if (next && !taskTabOpen && openArtifactTabs.length === 0) {
      setTaskTabOpen(true)
      setActivePanelTabId('task')
    }
  }, [taskPanelVisible, taskTabOpen, openArtifactTabs.length, setTaskPanelManual])

  // Running Now action handlers.
  const handleOpenRunningTask = useCallback(
    (task: RunningNowTaskItem) => {
      if (task.state === 'needs-you') {
        const match = blockingList.find((item) => {
          if (task.kind === 'task' && item.source === 'task') return item.task.id === task.targetId
          if (task.sessionId && item.source !== 'task') return item.sessionId === task.sessionId
          return false
        })
        if (match) {
          setTab('open')
          selectRow(match.key, 'open')
          scrollRowIntoView(match.key)
          return
        }
      }
      if (task.kind === 'task') {
        openTask(task.targetId)
        return
      }
      if (task.kind === 'routine') {
        if (task.sessionId) openSession(task.sessionId, task.projectPath)
        else openRoutine(task.targetId)
        return
      }
      const summary = sessionsById[task.targetId]
      if (summary?.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
        openBotChat(summary.bot.botId, summary.id, null)
        return
      }
      openSession(task.targetId, task.projectPath)
    },
    [blockingList, setTab, selectRow, scrollRowIntoView, sessionsById],
  )

  const handlePauseRunningTask = useCallback(async (task: RunningNowTaskItem) => {
    try {
      if (task.kind === 'task') {
        await host('tasks.cancel', { taskId: task.targetId })
      } else if (task.kind === 'routine' && task.runId) {
        await host('routines.cancelRun', { runId: task.runId })
      } else if (task.kind === 'session') {
        await host('sessions.cancel', { sessionId: task.targetId })
      }
    } catch (caught) {
      toast(errorMessage(caught))
    }
  }, [])

  const handleResumeRunningTask = useCallback(async (task: RunningNowTaskItem) => {
    if (task.kind !== 'session') return
    try {
      await host('sessions.resumeInterrupted', { sessionId: task.targetId })
    } catch (caught) {
      toast(errorMessage(caught))
    }
  }, [])

  // Keyboard shortcuts across the Home workbench.
  const canEnlargeSelected = Boolean(
    (selectedOpen?.kind === 'blocking' &&
      selectedOpen.item.source === 'entry' &&
      selectedOpen.item.entry.kind === 'decision') ||
    (selectedOpen?.kind === 'message' &&
      Boolean(selectedOpen.item.options?.some((o) => Boolean(o.preview)))),
  )

  const selectedHasOptions = Boolean(
    (selectedOpen?.kind === 'message' && (selectedOpen.item.options?.length ?? 0) > 0) ||
    (selectedOpen?.kind === 'blocking' &&
      selectedOpen.item.source === 'entry' &&
      (selectedOpen.item.requestKind === 'question' ||
        selectedOpen.item.requestKind === 'decision')),
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const view = useViewStore.getState()
      if (
        view.main.kind !== 'overview' ||
        view.settings.open ||
        view.searchOpen ||
        view.shortcutsOpen
      ) {
        return
      }
      if (hasBlockingPopup()) return

      const target = eventOriginTarget(event) as HTMLElement | null
      const typing = isTypingTarget(target)
      const inReplyInput = Boolean(replyRef.current && target === replyRef.current)
      const onInteractiveControl = Boolean(
        target && target !== document.body && target.closest('button, a, [role="tab"]'),
      )

      const action = resolveHomeKeyAction({
        key: event.key,
        mod: isMod(event),
        shift: event.shiftKey,
        alt: event.altKey,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        isComposing: event.isComposing,
        typing,
        inReplyInput,
        onInteractiveControl,
        tab,
        hasSelected: Boolean(selectedOpen || selectedDone),
        hasUndoHold: answeredHold !== null,
        isEnlarged: Boolean(enlargedBlockingDecision || enlargedMessagePick),
        canEnlarge: canEnlargeSelected,
        isBatching: picking,
        hasOptions: selectedHasOptions,
        isSentAnimation: messageSentHold !== null,
      })
      if (!action) return

      switch (action.type) {
        case 'undo':
          event.preventDefault()
          void handleUndo()
          return
        case 'blur-reply':
          event.preventDefault()
          ;(target as HTMLElement | null)?.blur()
          headRef.current?.focus({ preventScroll: true })
          return
        case 'toggle-enlarge':
          event.preventDefault()
          if (enlargedBlockingDecision || enlargedMessagePick) {
            setEnlargedKey(null)
          } else if (selectedOpen) {
            setEnlargedKey(selectedOpen.key)
          }
          return
        case 'close-enlarge':
          event.preventDefault()
          setEnlargedKey(null)
          return
        case 'move': {
          if (visibleKeys.length === 0) return
          event.preventDefault()
          const idx = activeKey ? visibleKeys.indexOf(activeKey) : -1
          const nextIdx =
            idx < 0 ? 0 : Math.max(0, Math.min(visibleKeys.length - 1, idx + action.delta))
          const nextKey = visibleKeys[nextIdx]!
          selectRow(nextKey)
          scrollRowIntoView(nextKey)
          return
        }
        case 'clear-batch':
          event.preventDefault()
          clearBatch()
          return
        case 'open-session':
          event.preventDefault()
          openSelectedOrigin()
          return
        case 'focus-reply':
          event.preventDefault()
          if (narrow && narrowView === 'list') setNarrowView('detail')
          requestAnimationFrame(() => replyRef.current?.focus())
          return
        case 'later':
          event.preventDefault()
          void handleLaterSelected()
          return
        case 'pick-option': {
          if (selectedOpen?.kind === 'message' && selectedOpen.item.options) {
            const opt = selectedOpen.item.options[action.index]
            if (opt) {
              event.preventDefault()
              updateDraft(selectedOpen.item, { option: opt.id })
            }
            return
          }
          const optionBtns = detailRef.current?.querySelectorAll<HTMLButtonElement>(
            'button.ui-xcc__row:not(:disabled), button.ks-dec__opt:not(:disabled)',
          )
          const btn = optionBtns?.[action.index]
          if (btn) {
            event.preventDefault()
            btn.click()
          }
          return
        }
        case 'decline': {
          if (selectedOpen?.kind === 'message') {
            const isApproval =
              selectedOpen.item.renderKind === 'approval' && !selectedOpen.item.options?.length
            if (isApproval) {
              event.preventDefault()
              void finishMessageAction(selectedOpen.item, 'decline')
            }
            return
          }
          const deny = detailRef.current?.querySelector<HTMLButtonElement>(
            '.ui-prc__btn--deny:not(:disabled), .ui-apc__btn--deny:not(:disabled)',
          )
          if (deny) {
            event.preventDefault()
            if (
              selectedOpen?.kind === 'blocking' &&
              (selectedOpen.item.source === 'entry' || selectedOpen.item.source === 'suggestion')
            ) {
              markActed(selectedOpen.item, 'denied')
            }
            deny.click()
          }
          return
        }
        case 'primary': {
          if (picking) {
            event.preventDefault()
            void handleBatchRespond('allow')
            return
          }
          if (selectedOpen?.kind === 'message') {
            event.preventDefault()
            sendMessageAnswer(selectedOpen.item)
            return
          }
          if (selectedOpen?.kind === 'blocking') {
            if (selectedOpen.item.source === 'task') {
              event.preventDefault()
              openTask(selectedOpen.item.task.id)
              return
            }
            const primary = detailRef.current?.querySelector<HTMLButtonElement>(
              '.ui-prc__btn--primary:not(:disabled), .ui-apc__btn--primary:not(:disabled), .ui-xcc__action:not(:disabled), .ks-dec__btn--primary:not(:disabled)',
            )
            if (primary) {
              event.preventDefault()
              if (
                selectedOpen.item.source === 'entry' ||
                selectedOpen.item.source === 'suggestion'
              ) {
                markActed(selectedOpen.item, 'allowed')
              }
              primary.click()
            }
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    tab,
    selectedOpen,
    selectedDone,
    answeredHold,
    enlargedBlockingDecision,
    enlargedMessagePick,
    canEnlargeSelected,
    picking,
    selectedHasOptions,
    messageSentHold,
    handleUndo,
    setEnlargedKey,
    visibleKeys,
    activeKey,
    selectRow,
    scrollRowIntoView,
    clearBatch,
    openSelectedOrigin,
    narrow,
    narrowView,
    handleLaterSelected,
    updateDraft,
    finishMessageAction,
    markActed,
    handleBatchRespond,
    sendMessageAnswer,
  ])

  // Build Task Panel subject & prior decided items for the selected item.
  const taskSubject = useMemo<HomeTaskSubject | null>(() => {
    if (picking) return null
    if (selectedOpen) {
      if (selectedOpen.kind === 'blocking') {
        const req = selectedOpen.item
        if (req.source === 'task') {
          return {
            sessionId: null,
            taskId: req.task.id,
            taskTitle: req.task.title,
            projectPath: req.task.projectPath,
            hostId: req.hostId,
            selectedBlocking: true,
            startedAt: req.task.createdAt,
          }
        }
        return {
          sessionId: req.sessionId,
          taskId: req.summary.task?.taskId ?? null,
          taskTitle: req.subtitleSession,
          projectPath: req.projectPath,
          hostId: req.hostId,
          selectedBlocking: true,
          startedAt: req.summary.createdAt,
        }
      }
      const msg = selectedOpen.item
      return {
        sessionId: msg.sessionId,
        taskId: msg.taskId ?? null,
        taskTitle: msg.taskTitle,
        projectPath: msg.projectPath ?? '',
        hostId: selectedOpen.hostId,
        selectedBlocking: false,
        itemDone: false,
        extraArtifacts: msg.artifacts,
        startedAt: msg.createdAt,
      }
    }
    if (selectedDone) {
      if (selectedDone.kind === 'message') {
        const msg = selectedDone.item
        return {
          sessionId: msg.sessionId,
          taskId: msg.taskId ?? null,
          taskTitle: msg.taskTitle,
          projectPath: msg.projectPath ?? '',
          hostId: selectedDone.hostId,
          selectedBlocking: false,
          itemDone: true,
          extraArtifacts: msg.done?.artifacts ?? msg.artifacts,
          startedAt: msg.createdAt,
        }
      }
      const rec = selectedDone.item
      return {
        sessionId: rec.sessionId,
        taskId: rec.taskId,
        taskTitle: rec.taskTitle,
        projectPath: rec.projectPath,
        hostId: rec.hostId,
        selectedBlocking: false,
        itemDone: true,
        startedAt: rec.askedAt,
      }
    }
    return null
  }, [picking, selectedOpen, selectedDone])

  const decidedForSubject = useMemo<DecidedTaskItem[]>(() => {
    if (!taskSubject) return []
    const out: DecidedTaskItem[] = []
    for (const d of doneItems) {
      if (d.key === activeKey) continue
      const sameSession =
        taskSubject.sessionId !== null &&
        (d.kind === 'message'
          ? d.item.sessionId === taskSubject.sessionId
          : d.item.sessionId === taskSubject.sessionId)
      const sameTask =
        taskSubject.taskId !== null &&
        (d.kind === 'message'
          ? d.item.taskId === taskSubject.taskId
          : d.item.taskId === taskSubject.taskId)
      if (!sameSession && !sameTask) continue
      if (d.kind === 'message') {
        out.push({
          key: d.key,
          question: d.item.title,
          label:
            d.item.done?.label ??
            defaultAgentInboxAnswerLabel(d.item, d.item.done?.answer ?? 'archive'),
          at: d.at,
        })
      } else {
        out.push({
          key: d.key,
          question: d.item.title,
          label: d.item.answerLabel,
          at: d.at,
        })
      }
    }
    return out
  }, [taskSubject, doneItems, activeKey])

  // Render Agent mark / Bot avatar / Task ring for a row or header.
  const renderMark = useCallback(
    (opts: {
      size: number
      agentId?: InboxEntryItem['agentId'] | null
      agentHostId?: string | null
      botId?: string | null
      task?: Extract<InboxRequestItem, { source: 'task' }>['task']
    }): ReactNode => {
      if (opts.task) {
        return <TaskRing task={opts.task} size={opts.size} />
      }
      if (opts.botId) {
        const bot = botsById[opts.botId]
        if (bot) {
          return (
            <BotAvatar
              avatar={bot.avatar}
              name={bot.name}
              botId={bot.id}
              size={opts.size >= 18 ? 20 : 16}
              surface="sidebar"
            />
          )
        }
      }
      if (opts.agentId) {
        return <AgentMark agent={opts.agentId} size={opts.size} hostId={opts.agentHostId ?? null} />
      }
      return <Icon icon={Layers01Icon} size={opts.size} />
    },
    [botsById],
  )

  const loading = !sessionsLoaded && !agentInboxLoaded
  const showList = !narrow || narrowView === 'list'
  const showDetail = !narrow || narrowView === 'detail'
  const totalOpenCount = openItems.length

  // Live session activity for blocking 1.2s Undo hold.
  const holdFirstSessionId = answeredHold?.sessionIds[0] ?? null
  const holdReplica = useThreadsStore((s) =>
    holdFirstSessionId ? s.replicas[holdFirstSessionId] : undefined,
  )
  const holdSummary = useSessionsStore((s) =>
    holdFirstSessionId ? s.byId[holdFirstSessionId] : undefined,
  )
  const holdActivity =
    answeredHold?.item && holdReplica?.state
      ? liveActivityOf(holdReplica.state, answeredHold.item.projectPath)
      : holdSummary?.status === 'running'
        ? t('now.working')
        : null
  const holdNextItem = useMemo(() => {
    if (!answeredHold?.nextKey) return null
    const found = openItems.find((i) => i.key === answeredHold.nextKey)
    if (!found) return null
    return {
      title: found.kind === 'blocking' ? found.item.title : found.item.title,
    }
  }, [answeredHold, openItems])

  return (
    <div
      ref={rootRef}
      className="k-home"
      data-narrow={narrow || undefined}
      data-panel-open={(taskPanelVisible && !narrow) || undefined}
    >
      {/* ---------- Left Column: Open / Done List + Docked Running Now ---------- */}
      {showList && (
        <aside className="k-home-list" aria-label={t('title')}>
          <header className="k-home-list__head app-region-drag">
            <h1 className="k-home-list__title">
              <span>{t('title')}</span>
              {!loading && totalOpenCount > 0 && (
                <span className="k-home-num k-home-list__count">{totalOpenCount}</span>
              )}
            </h1>
            <div
              className="k-home-seg app-region-no-drag"
              role="tablist"
              aria-label={t('home.tabsLabel')}
            >
              {(['open', 'done'] as const).map((nextTab) => (
                <button
                  key={nextTab}
                  type="button"
                  role="tab"
                  aria-selected={tab === nextTab}
                  onClick={() => {
                    clearBlockingHold()
                    clearMessageSentHold()
                    setTab(nextTab)
                  }}
                >
                  {t(`home.tabs.${nextTab}`)}
                </button>
              ))}
            </div>
          </header>

          {loading ? (
            <div className="k-home-rows k-home-rows--loading" aria-busy="true">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="k-home-row k-home-row--skel">
                  <Skeleton className="size-5 rounded-full" />
                  <div className="flex flex-1 flex-col gap-1.5">
                    <Skeleton className="h-3.5 w-4/5" />
                    <Skeleton className="h-3 w-3/5" />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div ref={listRef} className="k-home-rows" role="listbox" aria-label={t('title')}>
              {tab === 'open' ? (
                <>
                  {blockingList.length > 0 && (
                    <section aria-label={t('home.groups.blocking')}>
                      <div className="k-home-group" data-blocking="">
                        <span className="k-home-group__label">
                          {t('home.groups.blocking')}
                          <span className="k-home-num">{blockingList.length}</span>
                        </span>
                        {safePermissions.length >= 2 && (
                          <button
                            type="button"
                            className="k-home-group__action"
                            onClick={selectAllSafe}
                          >
                            {pickedBatchItems.length === safePermissions.length
                              ? t('inbox.batch.clearSelection')
                              : t('home.batchSelectSafe')}
                          </button>
                        )}
                      </div>
                      {blockingList.map((item) => {
                        const selected = !picking && item.key === activeKey
                        const batchable = item.source === 'entry' && isBatchEligible(item)
                        const checked = batchSet.has(item.key)
                        const tag = blockingTagOf(item)
                        const remoteHost =
                          namesHosts || item.hostId !== null ? hostName(item.hostId) : null
                        const botId =
                          item.source !== 'task' ? (item.summary.bot?.botId ?? null) : null
                        const sending = answeredHold?.key === item.key
                        return (
                          <div
                            key={item.key}
                            data-home-row-key={item.key}
                            role="option"
                            aria-selected={selected || checked}
                            data-batchable={batchable || undefined}
                            data-checked={checked || undefined}
                            data-sending={sending || undefined}
                            className="k-home-row"
                            title={item.title}
                            onClick={() => selectRow(item.key, 'open')}
                          >
                            {batchable ? (
                              <span
                                className="k-home-row__lead"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleBatchKey(item.key)
                                }}
                              >
                                <span className="k-home-row__glyph" data-agent="">
                                  {sending ? (
                                    <Icon icon={Tick02Icon} size={13} />
                                  ) : (
                                    renderMark({
                                      size: 12,
                                      agentId: item.agentId,
                                      agentHostId: item.agentHostId,
                                      botId,
                                    })
                                  )}
                                </span>
                                <span
                                  role="checkbox"
                                  aria-checked={checked}
                                  aria-label={item.title}
                                  className="k-home-row__check"
                                  data-checked={checked || undefined}
                                >
                                  {checked && <Icon icon={Tick02Icon} size={11} stroke={2.6} />}
                                </span>
                              </span>
                            ) : (
                              <span
                                className="k-home-row__glyph"
                                data-agent={item.source !== 'task' && !sending ? '' : undefined}
                                data-done={sending || undefined}
                              >
                                {sending ? (
                                  <Icon icon={Tick02Icon} size={13} />
                                ) : item.source === 'task' ? (
                                  renderMark({ size: 16, task: item.task })
                                ) : (
                                  renderMark({
                                    size: 12,
                                    agentId: item.agentId,
                                    agentHostId: item.agentHostId,
                                    botId,
                                  })
                                )}
                              </span>
                            )}
                            <span className="k-home-row__text">
                              <span
                                className="k-home-row__q"
                                data-mono={item.monoTitle || undefined}
                                dir="auto"
                              >
                                {item.title}
                              </span>
                              <span className="k-home-row__meta">
                                <span className="k-home-row__tag" data-tone={tag.tone}>
                                  {tag.label}
                                </span>
                                <i aria-hidden="true">·</i>
                                <span className="k-home-row__task" dir="auto">
                                  {item.subtitleSession}
                                </span>
                                {remoteHost && (
                                  <>
                                    <i aria-hidden="true">·</i>
                                    <span className="k-home-row__host">{remoteHost}</span>
                                  </>
                                )}
                                <i aria-hidden="true">·</i>
                                <span className="k-home-num">{shortAgo(item.askedAt, now)}</span>
                              </span>
                            </span>
                            <span
                              className="k-home-dot"
                              data-on={!sending || undefined}
                              aria-hidden="true"
                            />
                          </div>
                        )
                      })}
                    </section>
                  )}

                  {openMessages.length > 0 && (
                    <section aria-label={t('home.groups.messages')}>
                      <div className="k-home-group">
                        <span className="k-home-group__label">
                          {t('home.groups.messages')}
                          <span className="k-home-num">{openMessages.length}</span>
                        </span>
                        {unreadMessageCount > 0 && (
                          <button
                            type="button"
                            className="k-home-group__action"
                            onClick={() => void useAgentInboxStore.getState().markAllRead()}
                          >
                            {t('home.markAllRead')}
                          </button>
                        )}
                      </div>
                      {openMessages.map((msg) => {
                        const key = messageKey(msg.id)
                        const selected = !picking && key === activeKey
                        const tag = messageTagOf(msg)
                        const msgHostId = agentInboxHosts[msg.id] ?? null
                        const remoteHost =
                          namesHosts || msgHostId !== null ? hostName(msgHostId) : null
                        const sending = messageSentHold?.key === key
                        const summary = sessionsById[msg.sessionId]
                        const agentId = msg.agentId ?? summary?.agentId ?? null
                        const botId = msg.botId ?? summary?.bot?.botId ?? null
                        return (
                          <div
                            key={key}
                            data-home-row-key={key}
                            role="option"
                            aria-selected={selected}
                            data-sending={sending || undefined}
                            className="k-home-row"
                            title={msg.title}
                            onClick={() => selectRow(key, 'open')}
                          >
                            <span
                              className="k-home-row__glyph"
                              data-agent={!sending ? '' : undefined}
                              data-done={sending || undefined}
                            >
                              {sending ? (
                                <Icon icon={Tick02Icon} size={13} />
                              ) : (
                                renderMark({
                                  size: 12,
                                  agentId,
                                  agentHostId: msgHostId,
                                  botId,
                                })
                              )}
                            </span>
                            <span className="k-home-row__text">
                              <span className="k-home-row__q" dir="auto">
                                {msg.title}
                              </span>
                              <span className="k-home-row__meta">
                                <span className="k-home-row__tag" data-tone={tag.tone}>
                                  {tag.label}
                                </span>
                                <i aria-hidden="true">·</i>
                                <span className="k-home-row__task" dir="auto">
                                  {msg.taskTitle}
                                </span>
                                {remoteHost && (
                                  <>
                                    <i aria-hidden="true">·</i>
                                    <span className="k-home-row__host">{remoteHost}</span>
                                  </>
                                )}
                                <i aria-hidden="true">·</i>
                                <span className="k-home-num">{shortAgo(msg.createdAt, now)}</span>
                              </span>
                            </span>
                            <span
                              className="k-home-dot"
                              data-on={(msg.unread && !sending) || undefined}
                              aria-hidden="true"
                            />
                          </div>
                        )
                      })}
                    </section>
                  )}

                  {openItems.length === 0 && (
                    <p className="k-home-rows__empty">{t('home.listEmptyOpen')}</p>
                  )}
                </>
              ) : doneItems.length > 0 ? (
                doneItems.map((entry) => {
                  const selected = entry.key === activeKey
                  const title = entry.item.title
                  const taskLabel = entry.item.taskTitle
                  const chosenSummary =
                    entry.kind === 'message'
                      ? (entry.item.done?.label ??
                        defaultAgentInboxAnswerLabel(
                          entry.item,
                          entry.item.done?.answer ?? 'archive',
                        ))
                      : entry.item.answerLabel
                  return (
                    <div
                      key={entry.key}
                      data-home-row-key={entry.key}
                      role="option"
                      aria-selected={selected}
                      className="k-home-row"
                      title={title}
                      onClick={() => selectRow(entry.key, 'done')}
                    >
                      <span className="k-home-row__glyph" data-done="">
                        <Icon icon={Tick02Icon} size={14} />
                      </span>
                      <span className="k-home-row__text">
                        <span className="k-home-row__q" dir="auto">
                          {title}
                        </span>
                        <span className="k-home-row__meta">
                          <span className="k-home-row__task" dir="auto">
                            {chosenSummary || taskLabel}
                          </span>
                          <i aria-hidden="true">·</i>
                          <span className="k-home-num">{shortAgo(entry.at, now)}</span>
                        </span>
                      </span>
                      <span className="k-home-dot" aria-hidden="true" />
                    </div>
                  )
                })
              ) : (
                <p className="k-home-rows__empty">{t('home.listEmptyDone')}</p>
              )}
            </div>
          )}

          <div className="k-home-list__dock">
            <RunningNow
              tasks={runningNowTasks}
              open={rnOpen}
              onOpenChange={setRnOpen}
              onOpen={handleOpenRunningTask}
              onPause={(task) => void handlePauseRunningTask(task)}
              onResume={(task) => void handleResumeRunningTask(task)}
              onOpenAll={() => toggleSidebarActivity()}
              labels={{
                title: t('home.runningNow.title'),
                running: t('home.runningNow.running'),
                needsYou: t('home.runningNow.needsYou'),
                needsYouOne: t('home.runningNow.needsYouOne'),
                needsYouBadge: t('home.runningNow.needsYouBadge'),
                paused: t('home.runningNow.paused'),
                pausedCount: t('home.runningNow.pausedCount'),
                done: t('home.runningNow.done'),
                pause: t('home.runningNow.pause'),
                resume: t('home.runningNow.resume'),
                open: t('home.runningNow.open'),
                openAll: t('home.runningNow.openAll'),
                empty: t('home.runningNow.empty'),
                idle: t('home.runningNow.idle'),
              }}
            />
          </div>
        </aside>
      )}

      {/* ---------- Middle Column: Centered Reading & Response ---------- */}
      {showDetail && (
        <section ref={detailRef} className="k-home-detail" aria-label={t('title')}>
          <div className="k-home-detail__bar app-region-drag">
            {narrow && (
              <button
                type="button"
                className="k-home-btn k-home-btn--quiet app-region-no-drag"
                onClick={() => setNarrowView('list')}
              >
                <Icon icon={ArrowLeft01Icon} size={15} />
                <span>{t('title')}</span>
              </button>
            )}
            <span className="k-home-detail__bar-gap" />
            {!narrow && !taskPanelVisible && (
              <button
                type="button"
                className="k-home-panel__fold app-region-no-drag"
                title={t('home.task.showPanel')}
                aria-label={t('home.task.showPanel')}
                onClick={handleToggleTaskPanel}
              >
                <Icon icon={SidebarRightIcon} size={15} />
              </button>
            )}
          </div>

          {enlargedBlockingDecision ? (
            <div
              className="k-home-enlarged-wrap"
              onClickCapture={(event) => {
                const btn = (event.target as HTMLElement | null)?.closest('button')
                if (btn?.closest('.ks-dec__actions')) {
                  markActed(enlargedBlockingDecision.item)
                }
              }}
              onKeyDownCapture={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  markActed(enlargedBlockingDecision.item)
                }
              }}
            >
              <DecisionFullCard
                sessionId={enlargedBlockingDecision.item.sessionId}
                entry={enlargedBlockingDecision.entry}
                agentName={enlargedBlockingDecision.agentDisplay}
                enlarged
                onCloseEnlarge={() => setEnlargedKey(null)}
                backLabel={t('title')}
              />
            </div>
          ) : enlargedMessagePick ? (
            <div className="k-home-enlarged-wrap">
              <HomeEnlargedPick
                item={enlargedMessagePick}
                value={draftFor(enlargedMessagePick).option}
                busy={msgBusyId === enlargedMessagePick.id}
                onPick={(id) => updateDraft(enlargedMessagePick, { option: id })}
                onSend={() => sendMessageAnswer(enlargedMessagePick)}
                onClose={() => setEnlargedKey(null)}
              />
            </div>
          ) : loading ? (
            <div className="k-home-col" aria-busy="true">
              <Skeleton className="h-3.5 w-48" />
              <Skeleton className="mt-3 h-7 w-3/4" />
              <Skeleton className="mt-3 h-12 w-full" />
              <Skeleton className="mt-6 h-36 w-full" />
            </div>
          ) : picking ? (
            <HomeBatchDetail
              picked={pickedBatchItems}
              allBlocking={blockingList}
              busy={batchBusy}
              error={batchError}
              onRemove={toggleBatchKey}
              onClear={clearBatch}
              onRespond={(decision) => void handleBatchRespond(decision)}
            />
          ) : answeredHold ? (
            <article className="k-home-col">
              {answeredHold.item && (
                <>
                  <DetailHeader
                    mark={renderMark({
                      size: 12,
                      agentId: answeredHold.item.agentId,
                      agentHostId: answeredHold.item.agentHostId,
                      botId: answeredHold.item.summary.bot?.botId ?? null,
                    })}
                    agentLabel={agentName(answeredHold.item.agentId, answeredHold.item.agentHostId)}
                    tag={blockingTagOf(answeredHold.item)}
                    taskTitle={answeredHold.item.subtitleSession}
                    hostLabel={
                      namesHosts || answeredHold.item.hostId !== null
                        ? hostName(answeredHold.item.hostId)
                        : null
                    }
                    timeText={longAgo(answeredHold.item.askedAt, now)}
                    onOpenSession={() => openRequestSession(answeredHold.item!)}
                  />
                  <h2 ref={headRef} className="k-home-q" tabIndex={-1} dir="auto">
                    {answeredHold.item.title}
                  </h2>
                </>
              )}
              <HomeSentView
                title={t('home.sentTitle')}
                detail={
                  answeredHold.batchCount !== undefined
                    ? answeredHold.outcome.kind === 'denied'
                      ? t('inbox.answered.batchDenied', { count: answeredHold.batchCount })
                      : t('inbox.answered.batchAllowed', { count: answeredHold.batchCount })
                    : answeredHold.outcome.kind === 'denied'
                      ? t('inbox.answered.denied')
                      : answeredHold.outcome.kind === 'allowed'
                        ? t('inbox.answered.allowed')
                        : t('inbox.answered.answered')
                }
                activity={holdActivity}
                onUndo={() => void handleUndo()}
                undoing={undoing}
                nextPreview={holdNextItem}
                onSkipWait={() => {
                  const next = answeredHold.nextKey
                  clearBlockingHold()
                  if (next) setPicked('open', next)
                }}
              />
            </article>
          ) : messageSentHold ? (
            <article className="k-home-col">
              <DetailHeader
                mark={renderMark({
                  size: 12,
                  agentId:
                    messageSentHold.item.agentId ??
                    sessionsById[messageSentHold.item.sessionId]?.agentId ??
                    null,
                  agentHostId: agentInboxHosts[messageSentHold.item.id] ?? null,
                  botId: messageSentHold.item.botId ?? null,
                })}
                agentLabel={
                  messageSentHold.item.agentName ||
                  (messageSentHold.item.agentId
                    ? agentName(
                        messageSentHold.item.agentId,
                        agentInboxHosts[messageSentHold.item.id] ?? null,
                      )
                    : '')
                }
                tag={messageTagOf(messageSentHold.item)}
                taskTitle={messageSentHold.item.taskTitle}
                hostLabel={
                  namesHosts || (agentInboxHosts[messageSentHold.item.id] ?? null) !== null
                    ? hostName(agentInboxHosts[messageSentHold.item.id] ?? null)
                    : null
                }
                timeText={longAgo(messageSentHold.item.createdAt, now)}
                onOpenSession={() => openMessageSession(messageSentHold.item)}
              />
              <h2 ref={headRef} className="k-home-q" tabIndex={-1} dir="auto">
                {messageSentHold.item.title}
              </h2>
              <HomeSentView title={messageSentHold.title} detail={messageSentHold.detail} />
            </article>
          ) : selectedOpen ? (
            selectedOpen.kind === 'blocking' ? (
              <article key={selectedOpen.key} className="k-home-col">
                <DetailHeader
                  mark={
                    selectedOpen.item.source === 'task'
                      ? renderMark({ size: 16, task: selectedOpen.item.task })
                      : renderMark({
                          size: 12,
                          agentId: selectedOpen.item.agentId,
                          agentHostId: selectedOpen.item.agentHostId,
                          botId: selectedOpen.item.summary.bot?.botId ?? null,
                        })
                  }
                  agentLabel={
                    selectedOpen.item.source === 'task'
                      ? selectedOpen.item.task.workflowName
                      : agentName(selectedOpen.item.agentId, selectedOpen.item.agentHostId)
                  }
                  tag={blockingTagOf(selectedOpen.item)}
                  taskTitle={selectedOpen.item.subtitleSession}
                  hostLabel={
                    namesHosts || selectedOpen.item.hostId !== null
                      ? hostName(selectedOpen.item.hostId)
                      : null
                  }
                  timeText={longAgo(selectedOpen.item.askedAt, now)}
                  openLabel={
                    selectedOpen.item.source === 'task'
                      ? t('detail.openTask')
                      : t('detail.openSession')
                  }
                  onOpenSession={openSelectedOrigin}
                />
                <h2
                  ref={headRef}
                  className="k-home-q"
                  data-mono={selectedOpen.item.monoTitle || undefined}
                  tabIndex={-1}
                  dir="auto"
                >
                  {selectedOpen.item.title}
                </h2>
                {selectedOpen.item.source === 'entry' ? (
                  <HomeBlockingEntryBody
                    item={selectedOpen.item}
                    replyRef={replyRef}
                    onMarkActed={(hint) => markActed(selectedOpen.item as InboxEntryItem, hint)}
                    onLater={() => void handleLaterSelected()}
                    onEnlarge={
                      selectedOpen.item.entry.kind === 'decision'
                        ? () => setEnlargedKey(selectedOpen.key)
                        : undefined
                    }
                  />
                ) : selectedOpen.item.source === 'suggestion' ? (
                  <HomeBlockingSuggestionBody
                    item={selectedOpen.item}
                    onMarkActed={(hint) =>
                      markActed(selectedOpen.item as InboxSuggestionItem, hint)
                    }
                    onLater={() => void handleLaterSelected()}
                  />
                ) : selectedOpen.item.source === 'task' ? (
                  <HomeBlockingTaskBody
                    item={selectedOpen.item}
                    onLater={() => void handleLaterSelected()}
                  />
                ) : (
                  <div className="k-home-card-skeleton" aria-busy="true">
                    <Skeleton className="h-4 w-48" />
                    <Skeleton className="h-24 w-full" />
                  </div>
                )}
              </article>
            ) : (
              <article key={selectedOpen.key} className="k-home-col">
                <DetailHeader
                  mark={renderMark({
                    size: 12,
                    agentId:
                      selectedOpen.item.agentId ??
                      sessionsById[selectedOpen.item.sessionId]?.agentId ??
                      null,
                    agentHostId: selectedOpen.hostId,
                    botId:
                      selectedOpen.item.botId ??
                      sessionsById[selectedOpen.item.sessionId]?.bot?.botId ??
                      null,
                  })}
                  agentLabel={
                    selectedOpen.item.agentName ||
                    (selectedOpen.item.agentId
                      ? agentName(selectedOpen.item.agentId, selectedOpen.hostId)
                      : sessionsById[selectedOpen.item.sessionId]?.agentId
                        ? agentName(
                            sessionsById[selectedOpen.item.sessionId]!.agentId,
                            selectedOpen.hostId,
                          )
                        : '')
                  }
                  tag={messageTagOf(selectedOpen.item)}
                  taskTitle={selectedOpen.item.taskTitle}
                  hostLabel={
                    namesHosts || selectedOpen.hostId !== null
                      ? hostName(selectedOpen.hostId)
                      : null
                  }
                  timeText={longAgo(selectedOpen.item.createdAt, now)}
                  onOpenSession={openSelectedOrigin}
                />
                <h2 ref={headRef} className="k-home-q" tabIndex={-1} dir="auto">
                  {selectedOpen.item.title}
                </h2>
                <HomeAgentMessageBody
                  item={selectedOpen.item}
                  draft={draftFor(selectedOpen.item)}
                  busy={msgBusyId === selectedOpen.item.id}
                  replyRef={replyRef}
                  onDraftChange={(patch) => updateDraft(selectedOpen.item, patch)}
                  onSend={() => sendMessageAnswer(selectedOpen.item)}
                  onDecline={() => void finishMessageAction(selectedOpen.item, 'decline')}
                  onArchive={() => void finishMessageAction(selectedOpen.item, 'archive')}
                  onLater={() => void handleLaterSelected()}
                  onOpenArtifact={(art) =>
                    handleOpenArtifactTab(art, selectedOpen.item.projectPath ?? null)
                  }
                  onEnlarge={
                    selectedOpen.item.options?.some((o) => Boolean(o.preview))
                      ? () => setEnlargedKey(selectedOpen.key)
                      : undefined
                  }
                />
              </article>
            )
          ) : selectedDone ? (
            <article key={selectedDone.key} className="k-home-col">
              {selectedDone.kind === 'message' ? (
                <>
                  <DetailHeader
                    mark={renderMark({
                      size: 12,
                      agentId:
                        selectedDone.item.agentId ??
                        sessionsById[selectedDone.item.sessionId]?.agentId ??
                        null,
                      agentHostId: selectedDone.hostId,
                      botId: selectedDone.item.botId ?? null,
                    })}
                    agentLabel={
                      selectedDone.item.agentName ||
                      (selectedDone.item.agentId
                        ? agentName(selectedDone.item.agentId, selectedDone.hostId)
                        : '')
                    }
                    taskTitle={selectedDone.item.taskTitle}
                    hostLabel={
                      namesHosts || selectedDone.hostId !== null
                        ? hostName(selectedDone.hostId)
                        : null
                    }
                    timeText={t('home.tabs.done')}
                    done
                    onOpenSession={openSelectedOrigin}
                  />
                  <h2 ref={headRef} className="k-home-q" tabIndex={-1} dir="auto">
                    {selectedDone.item.title}
                  </h2>
                  <HomeDoneMessageView
                    item={selectedDone.item}
                    busy={msgBusyId === selectedDone.item.id}
                    onReopen={() => void handleReopenMessage(selectedDone.item)}
                    onOpenArtifact={(art) =>
                      handleOpenArtifactTab(art, selectedDone.item.projectPath ?? null)
                    }
                  />
                </>
              ) : (
                <>
                  <DetailHeader
                    mark={renderMark({
                      size: 12,
                      agentId: selectedDone.item.agentId,
                      agentHostId: selectedDone.item.agentHostId,
                      botId: selectedDone.item.botId,
                    })}
                    agentLabel={
                      selectedDone.item.agentId
                        ? agentName(selectedDone.item.agentId, selectedDone.item.agentHostId)
                        : ''
                    }
                    taskTitle={selectedDone.item.taskTitle}
                    hostLabel={
                      namesHosts || selectedDone.item.hostId !== null
                        ? hostName(selectedDone.item.hostId)
                        : null
                    }
                    timeText={t('home.tabs.done')}
                    done
                    onOpenSession={openSelectedOrigin}
                  />
                  <h2 ref={headRef} className="k-home-q" tabIndex={-1} dir="auto">
                    {selectedDone.item.title}
                  </h2>
                  <HomeDoneBlockingView item={selectedDone.item} />
                </>
              )}
            </article>
          ) : tab === 'open' ? (
            <div className="k-home-center">
              <div className="k-home-caught">
                <svg
                  className="k-home-sent__mark k-home-caught__mark"
                  viewBox="0 0 24 24"
                  width="36"
                  height="36"
                  aria-hidden="true"
                >
                  <circle className="k-home-sent__ring" cx="12" cy="12" r="10.25" />
                  <path className="k-home-sent__tick" d="m7.6 12.3 3 3 5.8-6.2" pathLength={1} />
                </svg>
                <h2 ref={headRef} className="k-home-caught__title" tabIndex={-1}>
                  {t('home.caughtUp')}
                </h2>
                <p className="k-home-caught__text">
                  {backgroundRunningCount > 0
                    ? t('home.caughtUpRunning', { count: backgroundRunningCount })
                    : t('home.caughtUpQuiet')}
                </p>
                {runningNowTasks.length > 0 && (
                  <button type="button" className="k-home-btn" onClick={() => setRnOpen(true)}>
                    <Icon icon={CheckmarkCircle02Icon} size={15} />
                    <span>{t('home.viewRunningNow')}</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="k-home-center">
              <EmptyState bare title={t('home.emptyDoneTitle')} text={t('home.emptyDoneText')} />
            </div>
          )}
        </section>
      )}

      {/* ---------- Right Column: Task Panel (auto-folds < 1400px) ---------- */}
      {!narrow && taskPanelVisible && (
        <HomeTaskPanel
          subject={taskSubject}
          loading={loading}
          taskTabOpen={taskTabOpen}
          openArtifactTabs={openArtifactTabs}
          activeTabId={activePanelTabId}
          decidedItems={decidedForSubject}
          onSelectTab={setActivePanelTabId}
          onCloseTab={handleClosePanelTab}
          onFoldPanel={handleToggleTaskPanel}
          onOpenArtifactTab={handleOpenArtifactTab}
          onOpenDone={(key) => {
            setTab('done')
            setPicked('done', key)
          }}
        />
      )}
    </div>
  )
}

function DetailHeader({
  mark,
  agentLabel,
  tag,
  taskTitle,
  hostLabel,
  timeText,
  done,
  openLabel,
  onOpenSession,
}: {
  mark: ReactNode
  agentLabel: string
  tag?: { label: string; tone: HomeTagTone }
  taskTitle: string
  hostLabel: string | null
  timeText: string
  done?: boolean
  openLabel?: string
  onOpenSession: () => void
}) {
  const { t } = useTranslation('overview')
  return (
    <div className="k-home-meta">
      <span
        className="k-home-meta__glyph"
        data-agent={!done ? '' : undefined}
        data-done={done || undefined}
      >
        {done ? <Icon icon={Tick02Icon} size={13} /> : mark}
      </span>
      {agentLabel && <span className="k-home-meta__agent">{agentLabel}</span>}
      {tag && !done && (
        <span className="k-home-badge" data-tone={tag.tone}>
          {tag.label}
        </span>
      )}
      <span className="k-home-meta__text">
        <span className="k-home-meta__task" dir="auto" title={taskTitle}>
          {taskTitle}
        </span>
        {hostLabel && (
          <Fragment>
            <i aria-hidden="true">·</i>
            <span className="k-home-meta__host" title={hostLabel}>
              <Icon icon={ComputerIcon} size={11} />
              <span>{hostLabel}</span>
            </span>
          </Fragment>
        )}
        <i aria-hidden="true">·</i>
        <span>{timeText}</span>
      </span>
      <button
        type="button"
        className="k-home-open-btn"
        aria-keyshortcuts="E"
        onClick={onOpenSession}
      >
        <span>{openLabel ?? t('detail.openSession')}</span>
        <Icon icon={ArrowUpRight01Icon} size={12} />
      </button>
    </div>
  )
}
