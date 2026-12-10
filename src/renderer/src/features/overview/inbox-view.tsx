// Overview Inbox view: every waiting request across all connected hosts as its own row,
// filter chips, batch Allow once / Deny for unflagged permissions, keyboard navigation,
// and in-place rendering of the real thread cards with 1.2 s Undo.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  ComputerIcon,
  Globe02Icon,
  HelpCircleIcon,
  Key01Icon,
  Layers01Icon,
  NoteEditIcon,
  SquareLock02Icon,
  TaskDaily01Icon,
  Tick02Icon,
  WorkflowSquare03Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { countOverviewStatusFilters, OVERVIEW_STATUS_FILTERS } from '@shared/overview-sessions'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { answeredBy, respondToPermission } from '@renderer/features/session/entries/helpers'
import { DecisionFullCard } from '@renderer/features/session/decision/decision-card'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { shortAgo } from '@renderer/lib/format'
import { host } from '@renderer/lib/host'
import { isMac, isMod } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useThreadsStore } from '@renderer/stores/threads'
import { openTask, useViewStore } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  InboxAnsweredDetail,
  InboxBatchDetail,
  InboxEntryDetail,
  InboxLoadingDetail,
  InboxSuggestionDetail,
  OverviewRowDetail,
  type AnsweredHold,
} from './inbox-detail'
import {
  countInboxByFilter,
  isBatchEligible,
  settledOutcomeOf,
  type InboxEntryItem,
  type InboxFilterKind,
  type InboxRequestItem,
  type InboxRequestKind,
  type InboxSuggestionItem,
  type SettledOutcome,
} from './inbox-model'
import { doneOf, frontStep, type OverviewActiveState, type OverviewRow } from './model'
import { RowMark, RowSourceBadge, RowTime } from './parts'
import { openRequestSession, refreshSessionRequests, useInboxRequests } from './use-inbox-requests'
import { isInboxRestSectionOpen, useOverviewUiStore } from './use-overview'
import { openOverviewRow, useRowFacts } from './use-row-facts'

const REST: readonly OverviewActiveState[] = ['running', 'waiting', 'stopped']
const EMPTY_WAITING: InboxRequestItem[] = []
const EMPTY_ROWS: OverviewRow[] = []
const FILTER_ORDER: readonly Exclude<InboxFilterKind, 'all'>[] = [
  'permission',
  'decision',
  'question',
  'plan',
  'form',
  'workflow',
  'task',
]
const ANSWERED_HOLD_MS = 1200
const ACTION_WINDOW_MS = 8_000

const KIND_ICON: Record<InboxRequestKind, typeof SquareLock02Icon> = {
  permission: SquareLock02Icon,
  decision: Layers01Icon,
  question: HelpCircleIcon,
  plan: TaskDaily01Icon,
  form: NoteEditIcon,
  workflow: WorkflowSquare03Icon,
  access: Globe02Icon,
  step: Key01Icon,
  task: TaskDaily01Icon,
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.closest('[role="textbox"], [role="combobox"]') !== null
}

function hasBlockingPopup(): boolean {
  return (
    document.querySelector(
      '[role="dialog"]:not(.ui-prc__card), [role="alertdialog"], [role="menu"], [data-slot="command-dialog"]',
    ) !== null
  )
}

/**
 * Unified Overview inbox layout: pins pending requests and running work at the top, followed by
 * recent sessions with lightweight status filtering (All / Pending / Running / Recent).
 */
export function InboxView({
  rows,
  recentRows,
  recentTotal,
  recentHasMore,
  onShowMoreRecent,
}: {
  rows: OverviewRow[]
  recentRows: OverviewRow[]
  recentTotal: number
  recentHasMore: boolean
  onShowMoreRecent: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const picked = useOverviewUiStore((s) => s.inboxPicked)
  const setPicked = useOverviewUiStore((s) => s.setInboxPicked)
  const enlargedKey = useOverviewUiStore((s) => s.inboxEnlargedKey)
  const setEnlargedKey = useOverviewUiStore((s) => s.setInboxEnlargedKey)
  const statusFilter = useOverviewUiStore((s) => s.inboxStatusFilter)
  const setStatusFilter = useOverviewUiStore((s) => s.setInboxStatusFilter)
  const kindFilter = useOverviewUiStore((s) => s.inboxKindFilter)
  const setKindFilter = useOverviewUiStore((s) => s.setInboxKindFilter)
  const unfolded = useOverviewUiStore((s) => s.inboxUnfolded)
  const setUnfolded = useOverviewUiStore((s) => s.setInboxUnfolded)

  const liveWaiting = useInboxRequests(rows, i18n.language)
  const [batchKeys, setBatchKeys] = useState<string[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [answeredHold, setAnsweredHold] = useState<AnsweredHold | null>(null)
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastActedRef = useRef<{
    item: InboxEntryItem | InboxSuggestionItem
    index: number
    at: number
    hint?: 'allowed' | 'denied'
  } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)

  const clearHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    setAnsweredHold(null)
  }, [])

  useEffect(
    () => () => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
    },
    [],
  )

  // Keep the just-answered item in place during the 1.2 s Undo window so the list does not jump.
  const waitingItems = useMemo(() => {
    if (!answeredHold?.item) return liveWaiting
    if (liveWaiting.some((item) => item.key === answeredHold.item!.key)) return liveWaiting
    const next = [...liveWaiting]
    const at = Math.max(0, Math.min(answeredHold.index, next.length))
    next.splice(at, 0, answeredHold.item)
    return next
  }, [liveWaiting, answeredHold])

  const filterCounts = useMemo(() => countInboxByFilter(liveWaiting), [liveWaiting])

  const filteredWaiting = useMemo(
    () =>
      kindFilter === 'all'
        ? waitingItems
        : waitingItems.filter((item) => item.filterKind === kindFilter),
    [waitingItems, kindFilter],
  )

  // Reset the kind filter if its category becomes empty and no hold keeps it populated.
  useEffect(() => {
    if (kindFilter !== 'all' && filteredWaiting.length === 0 && liveWaiting.length > 0) {
      setKindFilter('all')
    }
  }, [kindFilter, filteredWaiting.length, liveWaiting.length, setKindFilter])

  const readyRowsAll = useMemo(() => rows.filter((row) => row.state === 'ready'), [rows])
  const runningRows = useMemo(() => rows.filter((row) => row.state === 'running'), [rows])
  const waitingBgRows = useMemo(() => rows.filter((row) => row.state === 'waiting'), [rows])
  const stoppedRows = useMemo(() => rows.filter((row) => row.state === 'stopped'), [rows])

  const statusCounts = useMemo(
    () =>
      countOverviewStatusFilters({
        waitingRequests: liveWaiting.length,
        ready: readyRowsAll.length,
        running: runningRows.length,
        waitingBackground: waitingBgRows.length,
        stopped: stoppedRows.length,
        recentTotal,
      }),
    [
      liveWaiting.length,
      readyRowsAll.length,
      runningRows.length,
      waitingBgRows.length,
      stoppedRows.length,
      recentTotal,
    ],
  )

  const showPending = statusFilter === 'all' || statusFilter === 'pending'
  const showRunning = (statusFilter === 'all' || statusFilter === 'running') && kindFilter === 'all'
  const showRecent = (statusFilter === 'all' || statusFilter === 'recent') && kindFilter === 'all'

  const visibleWaiting = showPending ? filteredWaiting : EMPTY_WAITING
  const readyRows = showPending && kindFilter === 'all' ? readyRowsAll : EMPTY_ROWS

  const restByState = useMemo(() => {
    const map = new Map<OverviewActiveState, OverviewRow[]>()
    map.set('running', runningRows)
    map.set('waiting', waitingBgRows)
    map.set('stopped', stoppedRows)
    return map
  }, [runningRows, waitingBgRows, stoppedRows])

  // Keep batch selection restricted to currently visible, live, batch-eligible permissions.
  const safePermissions = useMemo(
    () =>
      visibleWaiting.filter(
        (item): item is InboxEntryItem => item.source === 'entry' && isBatchEligible(item),
      ),
    [visibleWaiting],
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

  // Every visible row key in navigation order, for J/K movement.
  const visibleKeys = useMemo(() => {
    const keys: string[] = visibleWaiting.map((item) => item.key)
    for (const row of readyRows) keys.push(row.key)
    if (statusFilter === 'pending') {
      if (kindFilter === 'all') {
        for (const row of stoppedRows) keys.push(row.key)
      }
    } else if (statusFilter === 'running') {
      for (const row of runningRows) keys.push(row.key)
      for (const row of waitingBgRows) keys.push(row.key)
    } else if (statusFilter === 'all' && kindFilter === 'all') {
      for (const state of REST) {
        if (!isInboxRestSectionOpen(state, unfolded, kindFilter)) continue
        for (const row of restByState.get(state) ?? []) keys.push(row.key)
      }
    }
    if (showRecent) {
      for (const row of recentRows) keys.push(row.key)
    }
    return keys
  }, [
    visibleWaiting,
    readyRows,
    statusFilter,
    kindFilter,
    stoppedRows,
    runningRows,
    waitingBgRows,
    unfolded,
    restByState,
    showRecent,
    recentRows,
  ])

  const activeKey = useMemo(() => {
    if (answeredHold) return answeredHold.key
    if (picked && visibleKeys.includes(picked)) return picked
    return visibleKeys[0] ?? null
  }, [answeredHold, picked, visibleKeys])

  const enlargedMatch = useMemo(() => {
    if (!enlargedKey) return null
    return (
      liveWaiting.find(
        (item): item is InboxEntryItem =>
          item.source === 'entry' && item.key === enlargedKey && item.entry.kind === 'decision',
      ) ?? null
    )
  }, [enlargedKey, liveWaiting])

  // 仅在放大查看具体决策卡片时按目标 sessionId/entryId 细粒度订阅，避免订阅整张 replicas。
  const enlargedLiveEntry = useThreadsStore((s) =>
    enlargedMatch
      ? s.replicas[enlargedMatch.sessionId]?.state?.byId[enlargedMatch.entryId]
      : undefined,
  )

  const enlargedDecision = useMemo(() => {
    if (!enlargedMatch) return null
    const entry =
      enlargedLiveEntry?.kind === 'decision'
        ? enlargedLiveEntry
        : enlargedMatch.entry.kind === 'decision'
          ? enlargedMatch.entry
          : null
    if (!entry || entry.status !== 'waiting') return null
    return {
      item: enlargedMatch,
      entry,
      agentDisplay: agentName(enlargedMatch.agentId, enlargedMatch.agentHostId),
    }
  }, [enlargedMatch, enlargedLiveEntry])

  const selectedRequest = useMemo(
    () => visibleWaiting.find((item) => item.key === activeKey) ?? null,
    [visibleWaiting, activeKey],
  )
  const selectedOverviewRow = useMemo(() => {
    if (selectedRequest) return null
    return (
      rows.find((row) => row.key === activeKey) ??
      recentRows.find((row) => row.key === activeKey) ??
      null
    )
  }, [selectedRequest, rows, recentRows, activeKey])

  const fallbackAfterWaiting = useCallback(
    (): string | null =>
      readyRows[0]?.key ??
      (statusFilter === 'pending' && kindFilter === 'all' ? stoppedRows[0]?.key : undefined) ??
      (showRunning ? (runningRows[0]?.key ?? waitingBgRows[0]?.key) : undefined) ??
      (showRecent ? recentRows[0]?.key : undefined) ??
      null,
    [
      readyRows,
      statusFilter,
      kindFilter,
      stoppedRows,
      showRunning,
      runningRows,
      waitingBgRows,
      showRecent,
      recentRows,
    ],
  )

  const nextWaitingFor = useCallback(
    (excludeKeys: ReadonlySet<string>): string | null => {
      const remaining = visibleWaiting.filter((item) => !excludeKeys.has(item.key))
      if (remaining.length === 0) return fallbackAfterWaiting()
      const currentIdx = visibleWaiting.findIndex((item) => excludeKeys.has(item.key))
      if (currentIdx >= 0) {
        for (let i = currentIdx + 1; i < visibleWaiting.length; i++) {
          const candidate = visibleWaiting[i]!
          if (!excludeKeys.has(candidate.key)) return candidate.key
        }
      }
      return remaining[0]!.key
    },
    [visibleWaiting, fallbackAfterWaiting],
  )

  const startHold = useCallback(
    (hold: AnsweredHold) => {
      if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current)
      setAnsweredHold(hold)
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null
        setAnsweredHold(null)
        if (hold.nextKey) setPicked(hold.nextKey)
      }, ANSWERED_HOLD_MS)
    },
    [setPicked],
  )

  const markActed = useCallback(
    (item: InboxEntryItem | InboxSuggestionItem, hint?: 'allowed' | 'denied') => {
      const index = Math.max(
        0,
        liveWaiting.findIndex((candidate) => candidate.key === item.key),
      )
      lastActedRef.current = { item, index, at: Date.now(), hint }
    },
    [liveWaiting],
  )

  // Detect when a locally answered request leaves the live queue and keep its row + Undo banner
  // visible for 1.2 s before advancing selection. Tracked here (not inside the detail card) so
  // unmounting the card on the same tick does not drop the transition.
  useEffect(() => {
    const acted = lastActedRef.current
    if (!acted) return
    if (Date.now() - acted.at > ACTION_WINDOW_MS) {
      lastActedRef.current = null
      return
    }
    if (liveWaiting.some((candidate) => candidate.key === acted.item.key)) return

    lastActedRef.current = null
    if (enlargedKey === acted.item.key) setEnlargedKey(null)
    refreshSessionRequests(acted.item.sessionId)

    let outcome: SettledOutcome | null = null
    if (acted.item.source === 'entry') {
      const liveEntry =
        useThreadsStore.getState().replicas[acted.item.sessionId]?.state?.byId[acted.item.entryId]
      outcome = liveEntry ? settledOutcomeOf(liveEntry) : null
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
    const remainingFiltered =
      kindFilter === 'all'
        ? liveWaiting
        : liveWaiting.filter((candidate) => candidate.filterKind === kindFilter)
    const nextKey =
      remainingFiltered[acted.index]?.key ?? remainingFiltered[0]?.key ?? fallbackAfterWaiting()
    startHold({
      key: acted.item.key,
      item: acted.item,
      index: acted.index,
      sessionIds: [acted.item.sessionId],
      outcome: resolved,
      nextKey,
      startedAt: Date.now(),
    })
  }, [liveWaiting, kindFilter, fallbackAfterWaiting, startHold, enlargedKey, setEnlargedKey])

  const toggleBatchKey = useCallback(
    (key: string) => {
      if (!safeByKey.has(key)) return
      clearHold()
      setBatchError(null)
      setBatchKeys((prev) =>
        prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key],
      )
    },
    [safeByKey, clearHold],
  )

  const selectAllSafe = useCallback(() => {
    clearHold()
    setBatchError(null)
    if (pickedBatchItems.length === safePermissions.length && safePermissions.length > 0) {
      setBatchKeys([])
      return
    }
    setBatchKeys(safePermissions.map((item) => item.key))
  }, [clearHold, pickedBatchItems.length, safePermissions])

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
      const nextKey = nextWaitingFor(answeredKeys)
      startHold({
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
    [batchBusy, pickedBatchItems, nextWaitingFor, startHold, t],
  )

  const handleUndo = useCallback(async () => {
    if (!answeredHold) return
    const hold = answeredHold
    clearHold()
    if (hold.item?.source === 'entry' && hold.item.entry.kind === 'decision') {
      try {
        await host('decisions.undo', {
          sessionId: hold.item.sessionId,
          entryId: hold.item.entryId,
        })
        refreshSessionRequests(hold.item.sessionId)
        setPicked(hold.item.key)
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
    if (hold.nextKey) setPicked(hold.nextKey)
  }, [answeredHold, clearHold, setPicked, t])

  const selectRow = useCallback(
    (key: string) => {
      clearHold()
      setBatchKeys([])
      setBatchError(null)
      setPicked(key)
    },
    [clearHold, setPicked],
  )

  const scrollRowIntoView = useCallback((key: string) => {
    const container = listRef.current
    if (!container) return
    const rowsEls = container.querySelectorAll<HTMLElement>('[data-inbox-row-key]')
    for (const el of rowsEls) {
      if (el.dataset.inboxRowKey === key) {
        el.scrollIntoView({ block: 'nearest' })
        break
      }
    }
  }, [])

  // Keyboard shortcuts while Overview Inbox is focused and the user is not typing in an input.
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

      const typing = isTypingTarget(event.target)
      const lower = event.key.toLowerCase()

      // Cmd/Ctrl+Z: Undo within the 1.2 s post-answer window.
      if (
        answeredHold &&
        !typing &&
        isMod(event) &&
        !event.shiftKey &&
        !event.altKey &&
        lower === 'z'
      ) {
        event.preventDefault()
        void handleUndo()
        return
      }

      // F: Enlarge or collapse the active decision card inside Overview.
      if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && lower === 'f') {
        if (enlargedDecision) {
          event.preventDefault()
          setEnlargedKey(null)
          return
        }
        if (
          !picking &&
          !answeredHold &&
          selectedRequest?.source === 'entry' &&
          selectedRequest.entry.kind === 'decision'
        ) {
          event.preventDefault()
          setEnlargedKey(selectedRequest.key)
          return
        }
      }

      // While enlarged, let DecisionFullCard handle its own shortcuts (1-4, Cmd+Enter, Esc, Space).
      if (enlargedDecision) return

      // Cmd/Ctrl+Enter: Primary action (Allow all once in batch mode, or the active card's primary).
      if (event.key === 'Enter' && isMod(event) && !event.altKey) {
        if (picking) {
          event.preventDefault()
          void handleBatchRespond('allow')
          return
        }
        const primary = detailRef.current?.querySelector<HTMLButtonElement>(
          '.ui-prc__btn--primary:not(:disabled), .ui-apc__btn--primary:not(:disabled), .ui-xcc__action:not(:disabled), .ks-dec__btn--primary:not(:disabled)',
        )
        if (primary) {
          event.preventDefault()
          if (
            selectedRequest &&
            (selectedRequest.source === 'entry' || selectedRequest.source === 'suggestion')
          ) {
            markActed(selectedRequest, 'allowed')
          }
          primary.click()
        }
        return
      }

      if (typing || event.metaKey || event.ctrlKey || event.altKey) return

      // J / K: Move selection down / up and scroll the active row into view.
      if (lower === 'j' || lower === 'k') {
        if (visibleKeys.length === 0) return
        event.preventDefault()
        const idx = activeKey ? visibleKeys.indexOf(activeKey) : -1
        const delta = lower === 'j' ? 1 : -1
        const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(visibleKeys.length - 1, idx + delta))
        const nextKey = visibleKeys[nextIdx]!
        selectRow(nextKey)
        scrollRowIntoView(nextKey)
        return
      }

      // Escape: Clear batch selection or trigger the active card's deny action.
      if (event.key === 'Escape') {
        if (picking) {
          event.preventDefault()
          clearBatch()
          return
        }
        const deny = detailRef.current?.querySelector<HTMLButtonElement>(
          '.ui-prc__btn--deny:not(:disabled), .ui-apc__btn--deny:not(:disabled)',
        )
        if (deny) {
          event.preventDefault()
          if (
            selectedRequest &&
            (selectedRequest.source === 'entry' || selectedRequest.source === 'suggestion')
          ) {
            markActed(selectedRequest, 'denied')
          }
          deny.click()
        }
        return
      }

      // 1-4: Pick an option in the active question or decision card.
      if (/^[1-4]$/.test(event.key)) {
        const optionIndex = Number(event.key) - 1
        const options = detailRef.current?.querySelectorAll<HTMLButtonElement>(
          'button.ui-xcc__row:not(:disabled), button.ks-dec__opt:not(:disabled)',
        )
        const targetBtn = options?.[optionIndex]
        if (targetBtn) {
          event.preventDefault()
          targetBtn.click()
        }
        return
      }

      // E: Open the selected item's session or task.
      if (lower === 'e') {
        if (selectedRequest) {
          event.preventDefault()
          if (selectedRequest.source === 'task') openTask(selectedRequest.task.id)
          else openRequestSession(selectedRequest)
          return
        }
        if (selectedOverviewRow) {
          event.preventDefault()
          openOverviewRow(selectedOverviewRow)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    answeredHold,
    handleUndo,
    picking,
    handleBatchRespond,
    visibleKeys,
    activeKey,
    selectRow,
    scrollRowIntoView,
    clearBatch,
    markActed,
    selectedRequest,
    selectedOverviewRow,
    enlargedDecision,
    setEnlargedKey,
  ])

  const nextPreview = useMemo(() => {
    if (!answeredHold?.nextKey) return null
    return liveWaiting.find((item) => item.key === answeredHold.nextKey) ?? null
  }, [answeredHold, liveWaiting])

  const visibleFilters = useMemo(
    () => FILTER_ORDER.filter((kind) => filterCounts[kind] > 0 || kindFilter === kind),
    [filterCounts, kindFilter],
  )

  const modKey = isMac ? '⌘' : 'Ctrl'
  const showKindFilters =
    showPending && liveWaiting.length > 0 && (visibleFilters.length > 1 || kindFilter !== 'all')
  const isDecisionSelected =
    selectedRequest?.source === 'entry' && selectedRequest.entry.kind === 'decision'
  const hasAnyActive =
    liveWaiting.length > 0 ||
    readyRowsAll.length > 0 ||
    runningRows.length > 0 ||
    waitingBgRows.length > 0 ||
    stoppedRows.length > 0
  const showActiveClear =
    statusFilter === 'all' && kindFilter === 'all' && !hasAnyActive && recentRows.length > 0
  const hasDetail =
    picking || answeredHold !== null || selectedRequest !== null || selectedOverviewRow !== null
  const isListEmpty = visibleKeys.length === 0 && !picking && !answeredHold && !showActiveClear
  const emptyFilterMessage =
    kindFilter !== 'all'
      ? t('inbox.filterNone')
      : statusFilter === 'pending'
        ? t('statusFilters.emptyPending')
        : statusFilter === 'running'
          ? t('statusFilters.emptyRunning')
          : statusFilter === 'recent'
            ? t('statusFilters.emptyRecent')
            : t('inbox.clear')

  if (enlargedDecision) {
    return (
      <div
        className="k-ov-dec-enlarged"
        onClickCapture={(event) => {
          const btn = (event.target as HTMLElement | null)?.closest('button')
          if (btn?.closest('.ks-dec__actions')) {
            markActed(enlargedDecision.item)
          }
        }}
        onKeyDownCapture={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            markActed(enlargedDecision.item)
          }
        }}
      >
        <DecisionFullCard
          sessionId={enlargedDecision.item.sessionId}
          entry={enlargedDecision.entry}
          agentName={enlargedDecision.agentDisplay}
          enlarged
          backLabel={t('views.inbox')}
          onCloseEnlarge={() => setEnlargedKey(null)}
        />
      </div>
    )
  }

  return (
    <div className="k-ov-inbox-wrap">
      <div className="k-ov-filters" role="tablist" aria-label={t('statusFilters.label')}>
        {OVERVIEW_STATUS_FILTERS.map((bucket) => {
          const count = statusCounts[bucket]
          const dotState =
            bucket === 'pending' && count > 0
              ? liveWaiting.length > 0
                ? 'you'
                : readyRowsAll.length > 0
                  ? 'ready'
                  : 'stopped'
              : bucket === 'running' && count > 0
                ? runningRows.length > 0
                  ? 'running'
                  : 'waiting'
                : undefined
          return (
            <button
              key={bucket}
              type="button"
              role="tab"
              aria-selected={statusFilter === bucket}
              data-state={dotState}
              onClick={() => {
                setBatchKeys([])
                setBatchError(null)
                setStatusFilter(bucket)
              }}
            >
              {dotState && <i aria-hidden />}
              {t(`statusFilters.${bucket}`)}
              <span>{count}</span>
            </button>
          )
        })}
        <span className="k-ov-filters__gap" />
        <span className="k-ov-keys" aria-hidden>
          <kbd>J</kbd>
          <kbd>K</kbd> {t('inbox.keys.move')}
          {showPending && liveWaiting.length > 0 && (
            <>
              {' '}
              · <kbd>{modKey}</kbd>
              <kbd>↵</kbd> {t('inbox.keys.primary')}
            </>
          )}
          {isDecisionSelected && (
            <>
              {' '}
              · <kbd>F</kbd> {t('inbox.keys.enlarge')}
            </>
          )}{' '}
          · <kbd>E</kbd> {t('inbox.keys.open')}
        </span>
      </div>

      {showKindFilters && (
        <div className="k-ov-subfilters" role="tablist" aria-label={t('inbox.kindFilterLabel')}>
          <button
            type="button"
            role="tab"
            aria-selected={kindFilter === 'all'}
            onClick={() => setKindFilter('all')}
          >
            {t('inbox.kinds.all')}
            <span>{filterCounts.all}</span>
          </button>
          {visibleFilters.map((kind) => (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={kindFilter === kind}
              onClick={() => setKindFilter(kindFilter === kind ? 'all' : kind)}
            >
              {t(`inbox.kinds.${kind}`)}
              <span>{filterCounts[kind]}</span>
            </button>
          ))}
        </div>
      )}

      <div
        className="k-ov-inbox"
        data-picking={picking ? '' : undefined}
        data-empty-list={!hasDetail ? '' : undefined}
      >
        <div ref={listRef} className="k-ov-inbox__list">
          {visibleWaiting.length > 0 && (
            <section aria-label={t('states.you')}>
              <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="you">
                <i />
                <b>{t('states.you')}</b>
                <span>{liveWaiting.length}</span>
                {safePermissions.length > 0 && pickedBatchItems.length < safePermissions.length && (
                  <button type="button" className="k-ov-link k-ov-gh__tool" onClick={selectAllSafe}>
                    {t('inbox.batch.selectAllSafe')}
                  </button>
                )}
              </h2>
              {visibleWaiting.map((item) => {
                const isHeldAnswered = answeredHold?.item?.key === item.key
                return (
                  <InboxRequestRow
                    key={item.key}
                    item={item}
                    active={!picking && item.key === activeKey}
                    picking={picking}
                    picked={batchSet.has(item.key)}
                    answeredOutcome={isHeldAnswered ? answeredHold.outcome : null}
                    onSelect={() => {
                      if (picking && item.batchEligible) toggleBatchKey(item.key)
                      else selectRow(item.key)
                    }}
                    onTogglePick={() => toggleBatchKey(item.key)}
                  />
                )
              })}
            </section>
          )}

          {readyRows.length > 0 && (
            <section aria-label={t('states.ready')}>
              <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="ready">
                <i />
                <b>{t('states.ready')}</b>
                <span>{readyRows.length}</span>
              </h2>
              {readyRows.map((row) => (
                <OverviewListRow
                  key={row.key}
                  row={row}
                  active={!picking && row.key === activeKey}
                  onPick={selectRow}
                />
              ))}
            </section>
          )}

          {statusFilter === 'pending' && kindFilter === 'all' && stoppedRows.length > 0 && (
            <section aria-label={t('states.stopped')}>
              <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="stopped">
                <i />
                <b>{t('states.stopped')}</b>
                <span>{stoppedRows.length}</span>
              </h2>
              {stoppedRows.map((row) => (
                <OverviewListRow
                  key={row.key}
                  row={row}
                  active={!picking && row.key === activeKey}
                  onPick={selectRow}
                />
              ))}
            </section>
          )}

          {statusFilter === 'running' && (
            <>
              {runningRows.length > 0 && (
                <section aria-label={t('states.running')}>
                  <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="running">
                    <i />
                    <b>{t('states.running')}</b>
                    <span>{runningRows.length}</span>
                  </h2>
                  {runningRows.map((row) => (
                    <OverviewListRow
                      key={row.key}
                      row={row}
                      active={!picking && row.key === activeKey}
                      onPick={selectRow}
                    />
                  ))}
                </section>
              )}
              {waitingBgRows.length > 0 && (
                <section aria-label={t('states.waiting')}>
                  <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="waiting">
                    <i />
                    <b>{t('states.waiting')}</b>
                    <span>{waitingBgRows.length}</span>
                  </h2>
                  {waitingBgRows.map((row) => (
                    <OverviewListRow
                      key={row.key}
                      row={row}
                      active={!picking && row.key === activeKey}
                      onPick={selectRow}
                    />
                  ))}
                </section>
              )}
            </>
          )}

          {statusFilter === 'all' &&
            kindFilter === 'all' &&
            (runningRows.length > 0 || waitingBgRows.length > 0 || stoppedRows.length > 0) && (
              <div className="k-ov-rest">
                {REST.map((state) => {
                  const list = restByState.get(state) ?? []
                  if (list.length === 0) return null
                  const open = isInboxRestSectionOpen(state, unfolded, kindFilter)
                  return (
                    <section key={state} aria-label={t(`states.${state}`)}>
                      <button
                        type="button"
                        className="k-ov-fold"
                        data-state={state}
                        aria-expanded={open}
                        onClick={() => setUnfolded(state, !open)}
                      >
                        <i />
                        <b>{t(`states.${state}`)}</b>
                        <span>{list.length}</span>
                        <Icon icon={open ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
                      </button>
                      {open &&
                        list.map((row) => (
                          <OverviewListRow
                            key={row.key}
                            row={row}
                            active={!picking && row.key === activeKey}
                            onPick={selectRow}
                          />
                        ))}
                    </section>
                  )
                })}
              </div>
            )}

          {showActiveClear && (
            <div className="k-ov-active-clear" role="status">
              <Icon icon={CheckmarkCircle02Icon} size={15} />
              <span>{t('inbox.activeClear')}</span>
            </div>
          )}

          {showRecent && recentRows.length > 0 && (
            <section className="k-ov-recent" aria-label={t('states.recent')}>
              <h2 className="k-ov-gh k-ov-gh--bare k-ov-gh--inbox" data-state="recent">
                <i />
                <b>{t('states.recent')}</b>
                <span>{recentTotal}</span>
              </h2>
              {recentRows.map((row) => (
                <OverviewListRow
                  key={row.key}
                  row={row}
                  active={!picking && row.key === activeKey}
                  onPick={selectRow}
                />
              ))}
              {recentHasMore && (
                <button type="button" className="k-ov-load-more" onClick={onShowMoreRecent}>
                  {t('recent.showMore', { count: recentTotal - recentRows.length })}
                </button>
              )}
            </section>
          )}

          {isListEmpty && (
            <div className="k-ov-filter-empty">
              <p className="k-ov-clear">{emptyFilterMessage}</p>
              {(statusFilter !== 'all' || kindFilter !== 'all') && (
                <button
                  type="button"
                  className="k-ov-link"
                  onClick={() => {
                    setStatusFilter('all')
                    setKindFilter('all')
                  }}
                >
                  {t('statusFilters.showAll')}
                </button>
              )}
            </div>
          )}
        </div>

        {hasDetail && (
          <div ref={detailRef} className="k-ov-inbox__detail">
            {picking ? (
              <InboxBatchDetail
                picked={pickedBatchItems}
                allWaiting={visibleWaiting}
                busy={batchBusy}
                error={batchError}
                onRemove={(key) => toggleBatchKey(key)}
                onClear={clearBatch}
                onRespond={(decision) => void handleBatchRespond(decision)}
              />
            ) : answeredHold ? (
              <InboxAnsweredDetail
                hold={answeredHold}
                nextItem={nextPreview}
                onUndo={handleUndo}
                onSkipWait={() => {
                  const target = answeredHold.nextKey
                  clearHold()
                  if (target) setPicked(target)
                }}
              />
            ) : selectedRequest?.source === 'entry' ? (
              <InboxEntryDetail
                key={selectedRequest.key}
                item={selectedRequest}
                onMarkActed={(hint) => markActed(selectedRequest, hint)}
                onEnlarge={
                  selectedRequest.entry.kind === 'decision'
                    ? () => setEnlargedKey(selectedRequest.key)
                    : undefined
                }
              />
            ) : selectedRequest?.source === 'suggestion' ? (
              <InboxSuggestionDetail
                key={selectedRequest.key}
                item={selectedRequest}
                onMarkActed={(hint) => markActed(selectedRequest, hint)}
              />
            ) : selectedRequest?.source === 'task' ? (
              <OverviewRowDetail key={selectedRequest.key} row={selectedRequest.row} />
            ) : selectedRequest?.source === 'loading' ? (
              <InboxLoadingDetail />
            ) : selectedOverviewRow ? (
              <OverviewRowDetail key={selectedOverviewRow.key} row={selectedOverviewRow} />
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}

function InboxRequestRow({
  item,
  active,
  picking,
  picked,
  answeredOutcome,
  onSelect,
  onTogglePick,
}: {
  item: InboxRequestItem
  active: boolean
  picking: boolean
  picked: boolean
  answeredOutcome: SettledOutcome | null
  onSelect: () => void
  onTogglePick: () => void
}) {
  const { t } = useTranslation('overview')
  const hostName = useHostName()
  const now = useNow()
  const remoteHost = item.hostId !== null ? hostName(item.hostId) : null
  const waited = shortAgo(item.askedAt, now) || t('inbox.justNow')
  const kindIcon = KIND_ICON[item.requestKind]
  const kindText = answeredOutcome
    ? answeredOutcome.kind === 'denied'
      ? t('inbox.answered.denied')
      : answeredOutcome.kind === 'allowed'
        ? t('inbox.answered.allowed')
        : t('inbox.answered.answered')
    : item.requestKind === 'permission' && item.risk === 'destructive'
      ? t('inbox.rowKind.permissionDestructive')
      : item.requestKind === 'permission' && item.risk === 'risky'
        ? t('inbox.rowKind.permissionRisky')
        : t(`inbox.rowKind.${item.requestKind}`)

  const mark =
    item.source === 'task' ? (
      <TaskRing task={item.task} size={16} />
    ) : (
      <AgentMark agent={item.agentId} size={16} hostId={item.agentHostId} />
    )

  return (
    <div
      data-inbox-row-key={item.key}
      className="k-ov-ir k-ov-ir--req"
      data-active={active || undefined}
      data-picked={picked || undefined}
      data-picking={picking || undefined}
      data-eligible={item.batchEligible || undefined}
      data-answered={answeredOutcome ? '' : undefined}
      onClick={(event) => {
        if ((event.metaKey || event.ctrlKey) && item.batchEligible) {
          event.preventDefault()
          onTogglePick()
          return
        }
        onSelect()
      }}
    >
      {picking && (
        <button
          type="button"
          className="k-ov-check"
          role="checkbox"
          aria-checked={picked}
          aria-label={item.title}
          disabled={!item.batchEligible}
          title={!item.batchEligible ? t('inbox.batch.notEligible') : undefined}
          data-on={picked ? 'true' : 'false'}
          data-off={!item.batchEligible ? 'true' : undefined}
          onClick={(event) => {
            event.stopPropagation()
            onTogglePick()
          }}
        >
          {picked && <Icon icon={Tick02Icon} size={11} stroke={2.6} />}
        </button>
      )}
      <span className="k-ov-mark k-ov-mark--req">
        {mark}
        {!picking && item.batchEligible && (
          <button
            type="button"
            className="k-ov-mark__check"
            aria-label={t('inbox.batch.selectAllSafe')}
            onClick={(event) => {
              event.stopPropagation()
              onTogglePick()
            }}
          />
        )}
      </span>
      <button
        type="button"
        className="k-ov-name k-ov-name--req"
        aria-current={active || undefined}
        title={`${item.title}\n${item.subtitleSession}`}
        onClick={(event) => {
          event.stopPropagation()
          if ((event.metaKey || event.ctrlKey) && item.batchEligible) {
            onTogglePick()
            return
          }
          onSelect()
        }}
      >
        <b className={item.monoTitle ? 'k-ov-mono' : undefined}>{item.title}</b>
        <small>
          <em className="k-ov-kind" data-kind={item.requestKind} data-risk={item.risk ?? undefined}>
            <Icon icon={kindIcon} size={11} />
            {kindText}
          </em>
          <span>{item.subtitleSession}</span>
        </small>
      </button>
      <span className="k-ov-req-end">
        {remoteHost && (
          <span className="k-ov-inbox-host" title={remoteHost}>
            <Icon icon={ComputerIcon} size={11} />
            <span>{remoteHost}</span>
          </span>
        )}
        <small className="k-ov-time">{waited}</small>
      </span>
    </div>
  )
}

function OverviewListRow({
  row,
  active,
  onPick,
}: {
  row: OverviewRow
  active: boolean
  onPick: (key: string) => void
}) {
  const { t } = useTranslation('overview')
  const hostName = useHostName()
  const facts = useRowFacts(row)
  const front = frontStep(facts.steps)
  const remoteHost = row.hostId !== null ? hostName(row.hostId) : null
  const statusLine = facts.steps
    ? doneOf(facts.steps) + t('separator') + (front?.name ?? t('allDone'))
    : facts.now
  const subLine =
    row.state === 'recent' && facts.project
      ? `${facts.project}${t('separator')}${statusLine}`
      : statusLine
  const openLabel = t(row.kind === 'task' ? 'detail.openTask' : 'detail.openSession')
  return (
    <div
      data-inbox-row-key={row.key}
      className="k-ov-ir k-ov-ir--row"
      data-active={active || undefined}
      onClick={() => onPick(row.key)}
      onDoubleClick={facts.open}
    >
      <span className="k-ov-mark">
        <RowMark row={row} />
      </span>
      <button
        type="button"
        className="k-ov-name k-ov-name--list"
        aria-current={active || undefined}
        title={[facts.title, facts.sourceText, subLine].filter(Boolean).join('\n')}
        onClick={(event) => {
          event.stopPropagation()
          onPick(row.key)
        }}
      >
        <b>{facts.title}</b>
        <small className="k-ov-ir__sub">
          {facts.source && facts.sourceText && (
            <RowSourceBadge source={facts.source} text={facts.sourceText} />
          )}
          <span className="k-ov-ir__status">{subLine}</span>
        </small>
      </button>
      <span className="k-ov-req-end">
        {remoteHost && (
          <span className="k-ov-inbox-host" title={remoteHost}>
            <Icon icon={ComputerIcon} size={11} />
            <span>{remoteHost}</span>
          </span>
        )}
        <span className="k-ov-ir__tail">
          <RowTime row={row} facts={facts} />
          <button
            type="button"
            className="k-ov-ir__open"
            aria-label={`${openLabel}: ${facts.title}`}
            title={openLabel}
            onClick={(event) => {
              event.stopPropagation()
              facts.open()
            }}
          >
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </button>
        </span>
      </span>
    </div>
  )
}
