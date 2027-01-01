// Main-area 3-group Inbox (`Waiting / New / Seen`) rendered inside the Overview/Inbox switcher:
// - 344px left list with shared gliding hover fill, orange Waiting group, New group with
//   "Mark all read", and foldable Seen group (including snoozed items marked with wake time).
// - Single-item reading pane on the right: opens directly on the first Waiting item, auto-advances
//   after answering, and surfaces a centered floating Undo pill for both blocking requests (4s)
//   and non-blocking Inbox / reminder commits (6s).
// - Preserves every existing Inbox capability (Mute, Remove + Undo, Later presets + custom time,
//   Mark unread, Mark all read, Project filter, Option preview media + Enlarge compare, 1-9 keys
//   with repeat guard, persistent drafts & picks, archived session notices, and ProtectedSurface
//   permission security rules).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUp01Icon,
  ArrowUp02Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  FlowIcon,
  GitPullRequestIcon,
  InboxIcon,
  Note01Icon,
  NotificationOff01Icon,
  RefreshIcon,
  StopCircleIcon,
  Tick02Icon,
  TickDouble02Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import { formatCjkBoundaries } from '@shared/overview-flow'
import type { RoutineRun } from '@shared/routines'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import {
  InboxMessageView,
  InboxSenderTopBar,
  type InboxWaitingPager,
} from '@renderer/features/inbox/inbox-message-view'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { EntryRequestBody, type RequestUndoRecord } from '@renderer/features/inbox/request-card'
import { buildRoutineFailureRunSpecs } from '@renderer/features/inbox/routine-runs-model'
import { sendInboxNote } from '@renderer/features/inbox/send-note'
import {
  formatInboxDetailTime,
  formatInboxTime,
  formatLaterTime,
} from '@renderer/features/inbox/time-format'
import {
  clearOptimisticRequest,
  openRequestSession,
  refreshSessionRequests,
} from '@renderer/features/inbox/use-requests'
import { WorkflowSuggestionCard } from '@renderer/features/session/entries/suggestion-card'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { SessionView } from '@renderer/features/session/session-view'
import { Glyph } from '@renderer/features/shell/glyph'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { NeedCards } from '@renderer/features/tasks/needs'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { hostOfPath } from '@renderer/lib/host-paths'
import { errorMessage, host } from '@renderer/lib/host'
import { rowGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { agentName } from '@renderer/stores/agents'
import { resolveShownBotChatSession, useBotsStore } from '@renderer/stores/bots'
import { useOtherHosts } from '@renderer/stores/hosts'
import { markSessionsRead, markSessionUnread } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  openArtifact,
  openBot,
  openRoutine,
  openSession,
  setInboxShownBot,
} from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useInboxAutoRead } from '@renderer/features/inbox/use-inbox-auto-read'
import type { OverviewInboxItem, OverviewInboxModel } from './overview-inbox-model'
import './overview-inbox.css'

const BotWorkbench = lazyPart(() => import('@renderer/features/bots/bot-workbench'))

const INBOX_LIST_GLIDE = rowGlide(
  '.k-ib-row',
  '[aria-current="true"]',
  (target, list) => target !== list && target.matches('.k-oi-g'),
)
const THIS_WORK_GLIDE = rowGlide('.k-ib-att')
const REQUEST_UNDO_MS = 4_000

function isWindowInForeground(): boolean {
  if (typeof document === 'undefined') return true
  if (document.visibilityState === 'hidden') return false
  if (typeof document.hasFocus === 'function') return document.hasFocus()
  return true
}

function useWindowForeground(): boolean {
  const [foreground, setForeground] = useState(isWindowInForeground)
  useEffect(() => {
    const sync = () => setForeground(isWindowInForeground())
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('focus', sync)
    window.addEventListener('blur', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('focus', sync)
      window.removeEventListener('blur', sync)
    }
  }, [])
  return foreground
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable ||
    Boolean(target.closest('.cm-editor'))
  )
}

function InboxItemMark({
  item,
  size = 19,
  botSize = 28,
}: {
  item: OverviewInboxItem
  size?: number
  botSize?: 22 | 24 | 26 | 28 | 32
}) {
  if (item.bot) {
    return (
      <BotAvatar
        avatar={item.bot.avatar}
        name={item.bot.name}
        botId={item.bot.id}
        size={botSize === 28 ? 26 : botSize}
      />
    )
  }
  if (item.isSnoozed) {
    return <Icon icon={Clock01Icon} size={size} stroke={1.7} />
  }
  if (item.readerKind === 'task' || item.task) {
    return <Icon icon={FlowIcon} size={size} stroke={1.7} />
  }
  if (item.agentId) {
    return <AgentMark agent={item.agentId} size={size} hostId={item.hostId} />
  }
  if (item.routine) {
    return <Icon icon={TimeScheduleIcon} size={size} stroke={1.7} />
  }
  return <Icon icon={InboxIcon} size={size} stroke={1.7} />
}

export function OverviewInboxView({
  model,
  narrow,
}: {
  model: OverviewInboxModel
  narrow: boolean
}) {
  const { t, i18n } = useTranslation('overview')
  const now = useNow()
  const inForeground = useWindowForeground()

  const selectedInboxItemKey = useInboxUiStore((s) => s.selectedInboxItemKey)
  const selectedSenderKey = useInboxUiStore((s) => s.selectedSenderKey)
  const allClearShown = useInboxUiStore((s) => s.allClearShown)
  const narrowOpened = useInboxUiStore((s) => s.narrowOpened)
  const heldUnreadSenderKey = useInboxUiStore((s) => s.heldUnreadSenderKey)
  const seenCollapsed = useInboxUiStore((s) => s.seenCollapsed)
  const undoBanner = useInboxUiStore((s) => s.undoBanner)
  const selectInboxItem = useInboxUiStore((s) => s.selectInboxItem)
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)
  const toggleSeenCollapsed = useInboxUiStore((s) => s.toggleSeenCollapsed)
  const undoPendingCommit = useInboxUiStore((s) => s.undoPendingCommit)
  const setReadingPaneState = useInboxUiStore((s) => s.setReadingPaneState)
  const openDecisionCompare = useInboxUiStore((s) => s.openDecisionCompare)
  const botChatShown = useBotsStore((s) => s.chatShown)

  const replyInputRef = useRef<HTMLInputElement>(null)
  const readPaneRef = useRef<HTMLDivElement>(null)
  const emptyWrapRef = useRef<HTMLDivElement>(null)
  const narrowWrapRef = useRef<HTMLDivElement>(null)
  const autoReadTriedRef = useRef<{ selectionKey: string | null; ids: Set<string> }>({
    selectionKey: null,
    ids: new Set(),
  })
  const [requestUndo, setRequestUndo] = useState<RequestUndoRecord | null>(null)
  const requestUndoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearRequestUndo = useCallback(() => {
    if (requestUndoTimerRef.current !== null) {
      clearTimeout(requestUndoTimerRef.current)
      requestUndoTimerRef.current = null
    }
    setRequestUndo(null)
  }, [])

  useEffect(() => () => clearRequestUndo(), [clearRequestUndo])

  // Clear temporary manual-unread and news-hold state when leaving the Inbox tab.
  useEffect(
    () => () => {
      const ui = useInboxUiStore.getState()
      ui.holdSenderUnread(null)
      ui.clearHeldNews()
    },
    [],
  )

  // Resolve the currently selected item across both unified keys and legacy sender keys.
  const selectedItem = useMemo(() => {
    if (model.ordered.length === 0 && model.seen.length === 0) return null
    if (allClearShown && selectedInboxItemKey === null && selectedSenderKey === null) return null
    if (selectedInboxItemKey) {
      const byUnified = model.byKey.get(selectedInboxItemKey)
      if (byUnified) return byUnified
    }
    if (selectedSenderKey) {
      const bySender = model.bySenderKey.get(selectedSenderKey)
      if (bySender) return bySender
    }
    if (narrow) return null
    return model.waiting[0] ?? model.news[0] ?? model.seen[0] ?? null
  }, [
    model.ordered.length,
    model.seen,
    model.waiting,
    model.news,
    model.byKey,
    model.bySenderKey,
    allClearShown,
    selectedInboxItemKey,
    selectedSenderKey,
    narrow,
  ])

  // Clear stale narrow drill-in whenever the opened item disappears so later arrivals never
  // auto-open or mark themselves read without a user click (#12860).
  useEffect(() => {
    if (!narrow || !narrowOpened) return
    const stillPresent =
      (selectedInboxItemKey && model.byKey.has(selectedInboxItemKey)) ||
      (selectedSenderKey && model.bySenderKey.has(selectedSenderKey))
    if (stillPresent) return
    selectInboxItem(null, { senderKey: null, narrowOpen: false, showAllClear: false })
  }, [
    narrow,
    narrowOpened,
    selectedInboxItemKey,
    selectedSenderKey,
    model.byKey,
    model.bySenderKey,
    selectInboxItem,
  ])

  // Sync default selection on wide windows so the first Waiting item opens immediately.
  useEffect(() => {
    if (narrow) return
    if (model.waiting.length === 0 && model.news.length === 0 && model.seen.length === 0) {
      if (selectedInboxItemKey !== null || selectedSenderKey !== null) {
        selectInboxItem(null, { senderKey: null, narrowOpen: false, showAllClear: false })
      }
      return
    }
    if (allClearShown && selectedInboxItemKey === null && selectedSenderKey === null) return
    const validKey =
      (selectedInboxItemKey && model.byKey.has(selectedInboxItemKey)) ||
      (selectedSenderKey && model.bySenderKey.has(selectedSenderKey))
    if (!validKey) {
      const first = model.waiting[0] ?? model.news[0] ?? model.seen[0]
      if (first) {
        selectInboxItem(first.key, {
          senderKey: first.senderKey,
          narrowOpen: false,
          holdInNews: first.group === 'news',
          showAllClear: false,
        })
      }
    }
  }, [
    narrow,
    model.waiting,
    model.news,
    model.seen,
    model.byKey,
    model.bySenderKey,
    allClearShown,
    selectedInboxItemKey,
    selectedSenderKey,
    selectInboxItem,
  ])

  // Report visible reading-pane sender key accurately so Back on narrow windows stops suppressing
  // toasts for that sender (#12868), and report visible Bot id to `view` store.
  const readingVisible = (!narrow || narrowOpened) && selectedItem !== null
  const autoRead = useInboxAutoRead(readingVisible ? selectedItem?.sender : null)
  const visibleSenderKey = readingVisible ? (selectedItem?.senderKey ?? null) : null
  const visibleBotId =
    autoRead &&
    selectedItem?.readerKind === 'inbox' &&
    selectedItem.sender?.sender.kind === 'bot' &&
    selectedItem.sender.bot
      ? selectedItem.sender.bot.id
      : null

  useLayoutEffect(() => {
    setReadingPaneState(true, visibleSenderKey)
    return () => setReadingPaneState(false, null)
  }, [visibleSenderKey, setReadingPaneState])

  useLayoutEffect(() => {
    setInboxShownBot(visibleBotId)
    return () => setInboxShownBot(null)
  }, [visibleBotId])

  // Foreground-only auto-mark-read for the opened Inbox sender (respects manual Mark as unread
  // and guards against infinite retry loops if `agentInbox.markRead` fails on a remote host).
  useEffect(() => {
    const selectionKey = readingVisible ? autoRead || autoReadTriedRef.current.selectionKey : null
    if (autoReadTriedRef.current.selectionKey !== selectionKey) {
      autoReadTriedRef.current = { selectionKey, ids: new Set() }
    }
    if (!inForeground || !autoRead || !readingVisible || !selectedItem?.sender) return
    const sender = selectedItem.sender
    if (heldUnreadSenderKey === sender.key) return

    const tried = autoReadTriedRef.current.ids
    const unreadIds = [
      ...(sender.latest?.unread ? [sender.latest.id] : []),
      ...sender.earlier.filter((m) => m.unread).map((m) => m.id),
    ].filter((id) => !tried.has(id))
    const sessionReadKey = sender.sessionId ? `session:${sender.sessionId}` : null
    const sessionNeedsRead =
      Boolean(sender.sessionId) &&
      sessionReadKey !== null &&
      !tried.has(sessionReadKey) &&
      (unreadIds.length > 0 ||
        (sender.session?.attention === 'unread' && !sender.session.manualUnread))

    for (const id of unreadIds) {
      tried.add(id)
      void useAgentInboxStore.getState().markRead(id, false)
    }
    if (sessionNeedsRead && sender.sessionId && sessionReadKey) {
      tried.add(sessionReadKey)
      void markSessionUnread(sender.sessionId, false).catch(() => {})
    }
  }, [inForeground, autoRead, readingVisible, selectedItem, heldUnreadSenderKey])

  // Keyboard navigation: ArrowUp / ArrowDown step across visual list order, R focuses reply.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (useInboxUiStore.getState().requestCardOpen) return

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (model.ordered.length === 0) return
        const idx = selectedItem ? model.ordered.findIndex((i) => i.key === selectedItem.key) : -1
        const nextIdx =
          idx < 0
            ? 0
            : event.key === 'ArrowDown'
              ? Math.min(model.ordered.length - 1, idx + 1)
              : Math.max(0, idx - 1)
        const next = model.ordered[nextIdx]
        if (next && next.key !== selectedItem?.key) {
          event.preventDefault()
          selectInboxItem(next.key, {
            senderKey: next.senderKey,
            narrowOpen: narrowOpened,
            holdInNews: next.group === 'news',
            showAllClear: false,
          })
        }
        return
      }

      if (event.key === 'r' || event.key === 'R') {
        if (replyInputRef.current) {
          event.preventDefault()
          replyInputRef.current.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [model.ordered, selectedItem, narrowOpened, selectInboxItem])

  const advanceWaitingFrom = useCallback(
    (currentKey: string) => {
      const idx = model.waiting.findIndex((item) => item.key === currentKey)
      const next =
        idx >= 0
          ? (model.waiting[idx + 1] ?? model.waiting[idx - 1] ?? null)
          : (model.waiting.find((item) => item.key !== currentKey) ?? null)
      if (next && next.key !== currentKey) {
        selectInboxItem(next.key, {
          senderKey: next.senderKey,
          narrowOpen: narrow ? true : false,
          showAllClear: false,
        })
        return
      }
      if (narrow) {
        closeNarrowMessage()
        selectInboxItem(null, { senderKey: null, narrowOpen: false, showAllClear: false })
      } else {
        selectInboxItem(null, { senderKey: null, narrowOpen: false, showAllClear: true })
      }
    },
    [model.waiting, narrow, selectInboxItem, closeNarrowMessage],
  )

  const handleRequestAnswered = useCallback(
    (record: RequestUndoRecord, item: OverviewInboxItem) => {
      if (requestUndoTimerRef.current !== null) clearTimeout(requestUndoTimerRef.current)
      setRequestUndo(record)
      requestUndoTimerRef.current = setTimeout(() => {
        requestUndoTimerRef.current = null
        setRequestUndo(null)
      }, REQUEST_UNDO_MS)

      // Stay on the same target if it still has another blocking request or open hand-off;
      // otherwise advance to the next waiting item automatically.
      const remainingReqs = item.allRequests.filter((r) => r.key !== record.key)
      const hasOpenSenderTodo = Boolean(item.sender?.hasHandOff && !item.sender.isMuted)
      if (remainingReqs.length === 0 && !hasOpenSenderTodo) {
        advanceWaitingFrom(item.key)
      }
    },
    [advanceWaitingFrom],
  )

  const handleRequestAnswerFailed = useCallback((requestKey: string) => {
    setRequestUndo((prev) => {
      if (prev?.key !== requestKey) return prev
      if (requestUndoTimerRef.current !== null) {
        clearTimeout(requestUndoTimerRef.current)
        requestUndoTimerRef.current = null
      }
      return null
    })
  }, [])

  const handleUndoRequest = useCallback(async () => {
    if (!requestUndo) return
    const rec = requestUndo
    clearRequestUndo()
    if (rec.settlePromise) {
      try {
        await rec.settlePromise
      } catch {
        // Original answer failed; EntryRequestBody already surfaced the error and restored Waiting.
        return
      }
    }
    try {
      if (rec.isDecision && rec.entryId) {
        clearOptimisticRequest(rec.key)
        await host('decisions.undo', { sessionId: rec.sessionId, entryId: rec.entryId })
        refreshSessionRequests(rec.sessionId)
        return
      }
      await sendInboxNote(rec.sessionId, t('inbox.requests.undoPrompt'))
      toast(t('inbox.requests.undoneToast'))
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }, [requestUndo, clearRequestUndo, t])

  const handleAfterRemoveSender = useCallback(() => {
    if (narrow) {
      closeNarrowMessage()
      selectInboxItem(null, { senderKey: null, narrowOpen: false, showAllClear: false })
      return
    }
    const idx = selectedItem ? model.ordered.findIndex((i) => i.key === selectedItem.key) : -1
    const fallback = model.ordered[idx + 1] ?? model.ordered[idx - 1] ?? null
    selectInboxItem(fallback?.key ?? null, {
      senderKey: fallback?.senderKey ?? null,
      narrowOpen: false,
      holdInNews: fallback?.group === 'news',
      showAllClear: false,
    })
  }, [narrow, closeNarrowMessage, selectInboxItem, selectedItem, model.ordered])

  const handleMarkAllRead = useCallback(() => {
    useInboxUiStore.getState().holdSenderUnread(null)
    useInboxUiStore.getState().clearHeldNews()
    if (!model.isFiltered) {
      void useAgentInboxStore.getState().markAllRead()
    } else {
      const store = useAgentInboxStore.getState()
      const seenItemIds = new Set<string>()
      for (const item of model.news) {
        const sender = item.sender
        if (!sender) continue
        if (sender.latest?.unread && !seenItemIds.has(sender.latest.id)) {
          seenItemIds.add(sender.latest.id)
          void store.markRead(sender.latest.id, false)
        }
        for (const old of sender.earlier) {
          if (old.unread && !seenItemIds.has(old.id)) {
            seenItemIds.add(old.id)
            void store.markRead(old.id, false)
          }
        }
      }
    }
    const unreadSessionIds = model.news
      .filter(
        (item) =>
          item.sender &&
          (item.isUnread || item.session?.attention === 'unread') &&
          item.sender.sessionId,
      )
      .map((item) => item.sender!.sessionId!)
    if (unreadSessionIds.length > 0) {
      void markSessionsRead(unreadSessionIds).catch(() => {})
    }
  }, [model.isFiltered, model.news])

  // Build Waiting pager (`1 / 4 ∧ ∨`) for whichever Waiting item is currently open.
  const waitingPager = useMemo<InboxWaitingPager | null>(() => {
    if (!selectedItem || selectedItem.group !== 'waiting' || model.waiting.length <= 1) {
      return null
    }
    const idx = model.waiting.findIndex((item) => item.key === selectedItem.key)
    if (idx < 0) return null
    const step = (delta: number) => {
      const next = model.waiting[(idx + delta + model.waiting.length) % model.waiting.length]!
      selectInboxItem(next.key, {
        senderKey: next.senderKey,
        narrowOpen: narrowOpened,
        showAllClear: false,
      })
    }
    return {
      current: idx + 1,
      total: model.waiting.length,
      onPrev: () => step(-1),
      onNext: () => step(1),
    }
  }, [selectedItem, model.waiting, narrowOpened, selectInboxItem])

  // Completely empty Inbox state (`in-empty`).
  if (
    model.totalCount === 0 &&
    model.waiting.length === 0 &&
    model.news.length === 0 &&
    model.seen.length === 0
  ) {
    return (
      <div ref={emptyWrapRef} className="k-oi-empty-wrap">
        <div className="k-ib-none" data-kettu-region="inbox-empty">
          <span className="k-ib-none__icon" aria-hidden="true">
            <Icon icon={InboxIcon} size={18} stroke={1.9} />
          </span>
          <b className="k-ib-none__title">{t('inbox.empty.title')}</b>
          <p className="k-ib-none__body">{t('inbox.empty.body')}</p>
        </div>
        <FloatingUndoPill
          containerRef={emptyWrapRef}
          requestUndo={requestUndo}
          undoBanner={undoBanner}
          onUndoRequest={() => void handleUndoRequest()}
          onUndoInbox={() => undoPendingCommit()}
          narrow={narrow}
        />
      </div>
    )
  }

  const renderRow = (item: OverviewInboxItem) => {
    const isSelected = !narrow && selectedItem?.key === item.key
    const isWaiting = item.group === 'waiting'
    const isUnreadNews = item.group === 'news' && item.isUnread && !item.isMuted
    const timeText =
      item.isSnoozed && item.laterAt
        ? t('inbox.later.badge', { when: formatLaterTime(item.laterAt, i18n.language, now) })
        : formatInboxTime(item.timestamp, i18n.language, now)

    return (
      <button
        key={item.key}
        type="button"
        className="k-ib-row k-oi-row"
        aria-current={isSelected ? 'true' : undefined}
        data-inbox-item={item.key}
        data-inbox-sender={item.senderKey ?? undefined}
        data-kind={item.visualKind}
        data-wait={isWaiting ? '' : undefined}
        data-new={isUnreadNews ? '' : undefined}
        onClick={() =>
          selectInboxItem(item.key, {
            senderKey: item.senderKey,
            narrowOpen: true,
            holdInNews: item.group === 'news',
            showAllClear: false,
          })
        }
      >
        <span className="k-oi-row__who" aria-hidden="true">
          <InboxItemMark item={item} size={19} botSize={26} />
        </span>
        <span className="k-oi-row__m">
          <span className="k-oi-row__top">
            <b className="k-oi-row__title" dir="auto">
              {item.headline}
            </b>
            {timeText && <time className="k-oi-row__time">{timeText}</time>}
          </span>
          <span className="k-oi-row__bot">
            <small className="k-oi-row__sub" dir="auto">
              {item.subtitle}
            </small>
            {item.isMuted ? (
              <span className="k-oi-mute" aria-label={t('inbox.status.muted')}>
                <Glyph icon={NotificationOff01Icon} size={13} />
              </span>
            ) : isWaiting ? (
              <i className="k-oi-dot" data-tone="wait" aria-label={t('inbox.status.handOff')} />
            ) : isUnreadNews ? (
              <i className="k-oi-dot" data-tone="new" aria-label={t('inbox.status.unread')} />
            ) : null}
          </span>
        </span>
      </button>
    )
  }

  const listPane = (
    <div className="k-oi-box" data-narrow={narrow ? '' : undefined} data-kettu-region="inbox-list">
      <div
        ref={INBOX_LIST_GLIDE}
        className="k-oi-box__in"
        role="region"
        aria-label={t('inbox.title')}
      >
        {model.waiting.length > 0 && (
          <section
            className="k-oi-g"
            data-group="waiting"
            data-tone="wait"
            aria-label={t('inbox.groups.waiting')}
          >
            <h2 className="k-oi-g__head">
              <span className="k-oi-g__label">
                <span>{t('inbox.groups.waiting')}</span>
                <em className="k-oi-g__count">{model.waiting.length}</em>
              </span>
            </h2>
            {model.waiting.map(renderRow)}
          </section>
        )}

        {model.news.length > 0 && (
          <section className="k-oi-g" data-group="news" aria-label={t('inbox.groups.news')}>
            <h2 className="k-oi-g__head">
              <span className="k-oi-g__label">
                <span>{t('inbox.groups.news')}</span>
                <em className="k-oi-g__count">{model.news.length}</em>
              </span>
              {model.news.some((item) => item.isUnread) && (
                <button type="button" className="k-oi-g__action" onClick={handleMarkAllRead}>
                  {t('inbox.list.markAllRead')}
                </button>
              )}
            </h2>
            {model.news.map(renderRow)}
          </section>
        )}

        {model.seen.length > 0 && (
          <section className="k-oi-g" data-group="seen" aria-label={t('inbox.groups.seen')}>
            <h2 className="k-oi-g__head">
              <button
                type="button"
                className="k-oi-g__fold"
                aria-expanded={!seenCollapsed}
                onClick={toggleSeenCollapsed}
              >
                <span>{t('inbox.groups.seen')}</span>
                <em className="k-oi-g__count">{model.seen.length}</em>
                <Icon icon={ArrowDown01Icon} size={12} stroke={2} />
              </button>
            </h2>
            {!seenCollapsed && model.seen.map(renderRow)}
          </section>
        )}
      </div>
    </div>
  )

  const renderReader = () => {
    if (!selectedItem) {
      if (allClearShown && (model.news.length > 0 || model.seen.length > 0)) {
        const unreadNews = model.news.filter((i) => i.isUnread)
        const firstNews = unreadNews[0] ?? model.news[0] ?? null
        return (
          <div className="k-ib-none" data-kettu-region="inbox-clear">
            <span className="k-ib-none__glyph" aria-hidden="true">
              <Icon icon={TickDouble02Icon} size={20} stroke={1.8} />
            </span>
            <b className="k-ib-none__title">{t('inbox.clear.title')}</b>
            <p className="k-ib-none__body">
              {unreadNews.length > 0
                ? t('inbox.clear.moreNews', { count: unreadNews.length })
                : t('inbox.clear.noneLeft')}
            </p>
            {firstNews && (
              <button
                type="button"
                className="k-ib-btn k-ib-none__btn"
                onClick={() =>
                  selectInboxItem(firstNews.key, {
                    senderKey: firstNews.senderKey,
                    narrowOpen: true,
                    holdInNews: true,
                    showAllClear: false,
                  })
                }
              >
                {t('inbox.clear.readNews')}
              </button>
            )}
          </div>
        )
      }
      return (
        <div className="k-ib-none" data-kettu-region="inbox-empty">
          <span className="k-ib-none__icon" aria-hidden="true">
            <Icon icon={InboxIcon} size={18} stroke={1.9} />
          </span>
          <b className="k-ib-none__title">{t('inbox.empty.title')}</b>
          <p className="k-ib-none__body">{t('inbox.empty.body')}</p>
        </div>
      )
    }

    // Case 1: Blocking request (permission / question / decision / plan / access / workflow suggestion)
    if (selectedItem.readerKind === 'request' && selectedItem.primaryRequest) {
      return (
        <WaitingRequestReader
          key={selectedItem.primaryRequest.key}
          item={selectedItem}
          narrow={narrow}
          pager={waitingPager}
          replyInputRef={replyInputRef}
          onBack={closeNarrowMessage}
          onAnswered={(rec) => handleRequestAnswered(rec, selectedItem)}
          onAnswerFailed={handleRequestAnswerFailed}
          onEnlargeDecision={openDecisionCompare}
        />
      )
    }

    // Case 2: Workflow task waiting on review / person / stuck / merge
    if (selectedItem.readerKind === 'task' && selectedItem.task) {
      return (
        <WaitingTaskReader
          key={selectedItem.task.id}
          item={selectedItem}
          narrow={narrow}
          pager={waitingPager}
          onBack={closeNarrowMessage}
        />
      )
    }

    // Case 3: Non-blocking Inbox sender (hand_off, failed, multi-item, default_chosen, report,
    // due reminder, Bot chat, or pending Bot worktree delivery)
    if (selectedItem.sender) {
      const sender = selectedItem.sender
      if (sender.sender.kind === 'bot' && sender.bot) {
        const bot = sender.bot
        const shownSessionId = resolveShownBotChatSession(bot, botChatShown) ?? bot.mainSessionId
        if (shownSessionId) {
          const botHeader = (
            <InboxSenderTopBar
              sender={sender}
              narrow={narrow}
              embedded
              pager={waitingPager}
              extraEnd={
                sender.pendingDeliveries.length > 0 ? (
                  <button
                    type="button"
                    className="k-ib-btn app-region-no-drag"
                    data-kind="main"
                    onClick={() => openBot(bot.id)}
                  >
                    {t('inbox.bot.reviewWork', { count: sender.pendingDeliveries.length })}
                  </button>
                ) : undefined
              }
              onAfterRemove={handleAfterRemoveSender}
            />
          )
          return (
            <div className="k-ib-sheet">
              <SessionView key={shownSessionId} sessionId={shownSessionId} header={botHeader} />
            </div>
          )
        }
        return (
          <div className="k-ib-sheet">
            <PartBoundary>
              <BotWorkbench key={bot.id} botId={bot.id} />
            </PartBoundary>
          </div>
        )
      }

      return (
        <InboxMessageView
          key={sender.key}
          sender={sender}
          narrow={narrow}
          embedded
          pager={waitingPager}
          replyInputRef={replyInputRef}
          onAfterRemove={handleAfterRemoveSender}
          onAfterTodoAdvance={(_kind, sameSenderHasMore) => {
            if (sameSenderHasMore) return
            advanceWaitingFrom(selectedItem.key)
          }}
        />
      )
    }

    // Case 4: Routine failure/waiting without an agentInbox sender
    if (selectedItem.routine) {
      return (
        <WaitingRoutineReader
          key={selectedItem.routine.id}
          item={selectedItem}
          narrow={narrow}
          pager={waitingPager}
          onBack={closeNarrowMessage}
        />
      )
    }

    // Case 5: Fallback waiting session without fetched request
    return (
      <WaitingSessionFallbackReader
        item={selectedItem}
        narrow={narrow}
        pager={waitingPager}
        onBack={closeNarrowMessage}
      />
    )
  }

  // Narrow layout (< 760px): full-width list first, then drill into single reading pane.
  if (narrow) {
    return (
      <div ref={narrowWrapRef} className="k-oi-two" data-narrow="">
        {narrowOpened && selectedItem ? (
          <div className="k-oi-read">{renderReader()}</div>
        ) : (
          listPane
        )}
        <FloatingUndoPill
          containerRef={narrowWrapRef}
          requestUndo={requestUndo}
          undoBanner={undoBanner}
          onUndoRequest={() => void handleUndoRequest()}
          onUndoInbox={() => undoPendingCommit()}
          narrow
        />
      </div>
    )
  }

  return (
    <div className="k-oi-two">
      {listPane}
      <div ref={readPaneRef} className="k-oi-read">
        {renderReader()}
        <FloatingUndoPill
          containerRef={readPaneRef}
          requestUndo={requestUndo}
          undoBanner={undoBanner}
          onUndoRequest={() => void handleUndoRequest()}
          onUndoInbox={() => undoPendingCommit()}
          narrow={false}
        />
      </div>
    </div>
  )
}

function WaitingReaderHeader({
  item,
  narrow,
  pager,
  subtitle,
  onBack,
}: {
  item: OverviewInboxItem
  narrow: boolean
  pager: InboxWaitingPager | null
  subtitle: string
  onBack: () => void
}) {
  const { t } = useTranslation('overview')
  return (
    <header className="k-oi-from">
      {narrow && (
        <button
          type="button"
          className="ui-as-icon-btn app-region-no-drag"
          aria-label={t('inbox.actions.back')}
          title={t('inbox.actions.back')}
          onClick={onBack}
        >
          <Glyph icon={ArrowLeft01Icon} size={16} />
        </button>
      )}
      <span className="k-ib-top__mark">
        <InboxItemMark item={item} size={17} botSize={22} />
      </span>
      <b className="k-ib-top__name" dir="auto">
        {item.sourceName}
      </b>
      {subtitle && (
        <span className="k-ib-top__sub" dir="auto">
          {subtitle}
        </span>
      )}
      <span className="flex-1" />
      {pager && pager.total > 1 && (
        <span className="k-oi-turn" data-kettu-region="inbox-waiting-pager">
          <span>{t('inbox.requests.pager', { current: pager.current, total: pager.total })}</span>
          <button
            type="button"
            className="ui-as-icon-btn app-region-no-drag"
            aria-label={t('inbox.requests.previous')}
            title={t('inbox.requests.previous')}
            onClick={pager.onPrev}
          >
            <Icon icon={ArrowUp01Icon} size={15} stroke={2} />
          </button>
          <button
            type="button"
            className="ui-as-icon-btn app-region-no-drag"
            aria-label={t('inbox.requests.next')}
            title={t('inbox.requests.next')}
            onClick={pager.onNext}
          >
            <Icon icon={ArrowDown01Icon} size={15} stroke={2} />
          </button>
        </span>
      )}
    </header>
  )
}

function WaitingRequestReader({
  item,
  narrow,
  pager,
  replyInputRef,
  onBack,
  onAnswered,
  onAnswerFailed,
  onEnlargeDecision,
}: {
  item: OverviewInboxItem
  narrow: boolean
  pager: InboxWaitingPager | null
  replyInputRef: React.RefObject<HTMLInputElement | null>
  onBack: () => void
  onAnswered: (record: RequestUndoRecord) => void
  onAnswerFailed: (requestKey: string) => void
  onEnlargeDecision: (sessionId: string, entryId: string) => void
}) {
  const { t, i18n } = useTranslation('overview')
  const { t: ts } = useTranslation('session')
  const now = useNow()
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const req = item.primaryRequest!
  const outputs = useOutputs(item.session)
  const draftKey = `req:${req.key}`
  const draft = useInboxUiStore((s) => s.drafts[draftKey] ?? '')
  const setDraft = useInboxUiStore((s) => s.setDraft)
  const [sendingNote, setSendingNote] = useState(false)
  const [ime] = useState(createImeCompositionGuard)

  const subtitle = useMemo(() => {
    const parts: string[] = []
    if (item.botName) {
      parts.push(
        formatCjkBoundaries((slot) => t('inbox.meta.botWork', { name: slot(item.botName!) })),
      )
    } else if (item.projectName) parts.push(item.projectName)
    if (otherHosts.length > 0 || item.hostId !== null) {
      const hName = hostName(item.hostId)
      if (hName) parts.push(hName)
    }
    return parts.join(t('inbox.meta.sep'))
  }, [item.botName, item.projectName, item.hostId, otherHosts.length, hostName, t])

  const timeLabel = formatInboxDetailTime(req.askedAt || item.timestamp, i18n.language, now)
  const isPlainPermission =
    req.source === 'entry' &&
    req.requestKind === 'permission' &&
    (req.entry.kind === 'tool' || req.entry.kind === 'bot_work_request') &&
    req.entry.permission !== null &&
    !req.entry.permission.plan &&
    !req.entry.permission.questions &&
    !req.entry.permission.elicitation

  const handleSendNote = async () => {
    if (req.source === 'task') return
    const text = draft.trim()
    if (!text || sendingNote) return
    setSendingNote(true)
    try {
      await sendInboxNote(req.sessionId, text)
      setDraft(draftKey, '')
      toast(t('overview.toast.sent'))
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setSendingNote(false)
    }
  }

  const plan = item.session?.plan
  const pausedStepDetail =
    plan && plan.total > 0
      ? t('inbox.thisWork.stoppedAt', {
          done: Math.min(plan.total, plan.done + 1),
          total: plan.total,
        })
      : undefined

  const requestLeadText = useMemo(() => {
    if (req.source !== 'entry') return null
    if (req.entry.kind === 'tool' && req.entry.permission?.questions?.length === 1) {
      const desc = req.entry.description?.trim()
      if (desc && desc !== item.headline.trim()) return desc
    }
    return null
  }, [req, item.headline])

  return (
    <div className="k-ib-sheet" data-kettu-region="inbox-waiting-request">
      <WaitingReaderHeader
        item={item}
        narrow={narrow}
        pager={pager}
        subtitle={subtitle}
        onBack={onBack}
      />

      <div className="k-ib-talk">
        <article className="k-ib-read k-oi-read-body">
          {timeLabel && (
            <div className="k-oi-read-meta">
              <time>{timeLabel}</time>
            </div>
          )}

          <h1 className="k-ib-read__title" dir="auto" data-selectable="">
            {item.headline}
          </h1>

          {requestLeadText && (
            <p className="k-oi-prompt" dir="auto" data-selectable="">
              {requestLeadText}
            </p>
          )}

          <div className="k-oi-big">
            {req.source === 'loading' ? (
              req.error ? (
                <div className="k-ib-err" data-kettu-region="inbox-request-error">
                  <span className="k-ib-err__icon" aria-hidden="true">
                    <Icon icon={Alert02Icon} size={17} stroke={1.8} />
                  </span>
                  <div className="k-ib-err__body">
                    <b className="k-ib-err__title">{t('inbox.requests.loadFailed')}</b>
                    <p className="text-[13px] text-secondary">{req.error}</p>
                    <button
                      type="button"
                      className="k-ib-btn k-ib-err__btn"
                      onClick={() => refreshSessionRequests(req.sessionId)}
                    >
                      <Icon icon={RefreshIcon} size={13} stroke={2} />
                      <span>{t('inbox.requests.retryLoad')}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-2 py-2">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-14 w-full rounded-xl" />
                </div>
              )
            ) : req.source === 'suggestion' ? (
              <div className="ks-thread">
                <WorkflowSuggestionCard
                  card={useSuggestionsStore.getState().byId[req.suggestion.id] ?? req.suggestion}
                  hostId={req.hostId}
                  agent={agentName(req.agentId, req.agentHostId)}
                />
              </div>
            ) : req.source === 'entry' ? (
              <EntryRequestBody
                item={req}
                ts={ts}
                omitQuestionHeading
                preferToolNameHeading
                onAnswered={onAnswered}
                onAnswerFailed={onAnswerFailed}
                onEnlargeDecision={onEnlargeDecision}
                onClose={() => {}}
              />
            ) : null}
          </div>

          {isPlainPermission && (
            <div className="k-oi-say-line">
              <label className="k-ib-reply">
                <input
                  ref={replyInputRef}
                  type="text"
                  className="k-ib-reply__input"
                  value={draft}
                  disabled={sendingNote}
                  placeholder={t('inbox.requests.tellOtherWay')}
                  aria-label={t('inbox.requests.tellOtherWay')}
                  dir="auto"
                  onChange={(e) => setDraft(draftKey, e.target.value)}
                  onBlur={() => ime.reset()}
                  onCompositionStart={() => ime.onCompositionStart()}
                  onCompositionEnd={() => ime.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && draft.trim()) {
                      e.preventDefault()
                      void handleSendNote()
                    }
                  }}
                />
                <button
                  type="button"
                  className="k-ib-reply__send"
                  data-ready={draft.trim().length > 0 ? '' : undefined}
                  disabled={sendingNote}
                  aria-label={t('inbox.reply.send')}
                  onClick={() => {
                    if (draft.trim()) void handleSendNote()
                    else replyInputRef.current?.focus()
                  }}
                >
                  <Icon icon={ArrowUp02Icon} size={15} stroke={2.1} />
                </button>
              </label>
            </div>
          )}

          <section className="k-oi-more" aria-label={t('inbox.thisWork.heading')}>
            <h2>{t('inbox.thisWork.heading')}</h2>
            <div ref={THIS_WORK_GLIDE} className="k-ib-rows">
              {outputs?.artifacts.map((art) => (
                <button
                  key={`art:${art.id}`}
                  type="button"
                  className="k-ib-att"
                  onClick={() => openArtifact(art.id)}
                >
                  <span className="k-ib-att__icon" aria-hidden="true">
                    <Icon icon={Note01Icon} size={17} stroke={1.6} />
                  </span>
                  <span className="k-ib-att__name" dir="auto">
                    {art.title}
                  </span>
                  <span className="k-ib-att__detail">{t('inbox.attachments.artifact')}</span>
                  <span className="k-ib-att__end" aria-hidden="true">
                    <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                  </span>
                </button>
              ))}
              {outputs?.references.map((refUrl) => (
                <a
                  key={`ref:${refUrl}`}
                  className="k-ib-att"
                  {...sessionLinkProps(refUrl, req.source === 'task' ? '' : req.sessionId)}
                >
                  <span className="k-ib-att__icon" aria-hidden="true">
                    <Icon icon={GitPullRequestIcon} size={17} stroke={1.6} />
                  </span>
                  <span className="k-ib-att__name" dir="auto">
                    {refUrl.replace(/^https?:\/\/github\.com\//, '')}
                  </span>
                  <span className="k-ib-att__end" aria-hidden="true">
                    <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                  </span>
                </a>
              ))}
              <button type="button" className="k-ib-att" onClick={() => openRequestSession(req)}>
                <span className="k-ib-att__icon" aria-hidden="true">
                  <Icon icon={BubbleChatIcon} size={17} stroke={1.6} />
                </span>
                <span className="k-ib-att__name">{t('inbox.requests.openSession')}</span>
                {pausedStepDetail && <span className="k-ib-att__detail">{pausedStepDetail}</span>}
                <span className="k-ib-att__end" aria-hidden="true">
                  <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                </span>
              </button>
            </div>
          </section>
        </article>
      </div>
    </div>
  )
}

function WaitingTaskReader({
  item,
  narrow,
  pager,
  onBack,
}: {
  item: OverviewInboxItem
  narrow: boolean
  pager: InboxWaitingPager | null
  onBack: () => void
}) {
  const { t, i18n } = useTranslation(['overview', 'tasks'])
  const now = useNow()
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const task = item.task!
  const taskView = useTasksStore((s) => s.views[task.id])
  const [settled, setSettled] = useState(false)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (taskView) return
    let live = true
    void useTasksStore
      .getState()
      .read(task.id)
      .catch(() => {})
      .finally(() => {
        if (live) setSettled(true)
      })
    return () => {
      live = false
    }
  }, [task.id, taskView])

  const subtitle = useMemo(() => {
    const parts = [task.workflowShortName || task.workflowName]
    if (item.projectName) parts.push(item.projectName)
    if (otherHosts.length > 0 || item.hostId !== null) {
      const hName = hostName(item.hostId)
      if (hName) parts.push(hName)
    }
    return parts.filter(Boolean).join(t('inbox.meta.sep'))
  }, [
    task.workflowShortName,
    task.workflowName,
    item.projectName,
    item.hostId,
    otherHosts.length,
    hostName,
    t,
  ])

  const timeLabel = formatInboxDetailTime(item.timestamp, i18n.language, now)
  const reviewRoundMeta = useMemo(() => {
    if (!taskView) return null
    const reviewNeed = taskView.needs.find((n) => n.kind === 'review')
    if (!reviewNeed || reviewNeed.kind !== 'review') return null
    const round = taskView.rounds.find((r) => r.id === reviewNeed.roundId)
    if (!round) return null
    const roundLabel = t('overview.flow.round', { n: round.n })
    const who = round.by ? agentName(round.by.agentId, hostOfPath(taskView.projectPath)) : null
    return [roundLabel, who].filter(Boolean).join(t('inbox.meta.sep'))
  }, [taskView, t])

  return (
    <div className="k-ib-sheet" data-kettu-region="inbox-waiting-task">
      <WaitingReaderHeader
        item={item}
        narrow={narrow}
        pager={pager}
        subtitle={subtitle}
        onBack={onBack}
      />

      <div className="k-ib-talk">
        <article className="k-ib-read k-oi-read-body">
          {(timeLabel || reviewRoundMeta) && (
            <div className="k-oi-read-meta">
              {timeLabel && <time>{timeLabel}</time>}
              {reviewRoundMeta && <span>{reviewRoundMeta}</span>}
            </div>
          )}

          <h1 className="k-ib-read__title" dir="auto" data-selectable="">
            {item.headline}
          </h1>

          {taskView?.text && (
            <p className="k-oi-prompt" dir="auto" data-selectable="">
              {taskView.text}
            </p>
          )}

          <div className="k-oi-big">
            {taskView ? (
              <NeedCards
                view={taskView}
                inlineDocumentPreview
                compactReviewHeader
                onOpenArtifact={openArtifact}
              />
            ) : !settled ? (
              <div className="flex flex-col gap-2 py-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-20 w-full rounded-xl" />
              </div>
            ) : null}
          </div>

          <section className="k-oi-more" aria-label={t('inbox.thisWork.heading')}>
            <h2>{t('inbox.thisWork.heading')}</h2>
            <div ref={THIS_WORK_GLIDE} className="k-ib-rows">
              <button
                type="button"
                className="k-ib-att"
                onClick={() => openTaskOn(task.id, item.hostId)}
              >
                <span className="k-ib-att__icon" aria-hidden="true">
                  <Icon icon={FlowIcon} size={17} stroke={1.6} />
                </span>
                <span className="k-ib-att__name">{t('inbox.requests.openTask')}</span>
                <span className="k-ib-att__detail" dir="auto">
                  {task.workflowShortName || task.workflowName}
                </span>
                <span className="k-ib-att__end" aria-hidden="true">
                  <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                </span>
              </button>
              {task.status === 'running' && (
                <button type="button" className="k-ib-att" onClick={() => setStopping(true)}>
                  <span className="k-ib-att__icon" aria-hidden="true">
                    <Icon icon={StopCircleIcon} size={17} stroke={1.6} />
                  </span>
                  <span className="k-ib-att__name">{t('tasks:stepTray.stopWorkflow')}</span>
                </button>
              )}
            </div>
          </section>
          <CancelTaskDialog task={task} open={stopping} onOpenChange={setStopping} />
        </article>
      </div>
    </div>
  )
}

function WaitingRoutineReader({
  item,
  narrow,
  pager,
  onBack,
}: {
  item: OverviewInboxItem
  narrow: boolean
  pager: InboxWaitingPager | null
  onBack: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const now = useNow()
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const routine = item.routine!
  const [runs, setRuns] = useState<RoutineRun[] | null>(null)

  useEffect(() => {
    let live = true
    void host('routines.runs', { routineId: routine.id })
      .then((res) => {
        if (live) setRuns(res.runs)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [routine.id])

  const subtitle = useMemo(() => {
    const parts = [t('inbox.meta.routine')]
    if (otherHosts.length > 0 || item.hostId !== null) {
      const hName = hostName(item.hostId)
      if (hName) parts.push(hName)
    }
    return parts.filter(Boolean).join(t('inbox.meta.sep'))
  }, [item.hostId, otherHosts.length, hostName, t])

  const timeLabel = formatInboxDetailTime(item.timestamp, i18n.language, now)
  const runRows = useMemo(
    () => buildRoutineFailureRunSpecs(routine, runs, i18n.language, now, t),
    [routine, runs, i18n.language, now, t],
  )

  return (
    <div className="k-ib-sheet" data-kettu-region="inbox-waiting-routine">
      <WaitingReaderHeader
        item={item}
        narrow={narrow}
        pager={pager}
        subtitle={subtitle}
        onBack={onBack}
      />

      <div className="k-ib-talk">
        <article className="k-ib-read k-oi-read-body">
          {timeLabel && (
            <div className="k-oi-read-meta">
              <time>{timeLabel}</time>
            </div>
          )}

          <h1 className="k-ib-read__title" dir="auto" data-selectable="">
            {item.headline}
          </h1>

          {routine.lastRun?.error?.message && (
            <p className="k-oi-prompt" dir="auto" data-selectable="">
              {routine.lastRun.error.message}
            </p>
          )}

          <div ref={THIS_WORK_GLIDE} className="k-ib-rows">
            {runRows.map((spec) => (
              <button
                key={spec.id}
                type="button"
                className="k-ib-att"
                data-tone={spec.tone}
                onClick={() =>
                  spec.sessionId
                    ? openSession(spec.sessionId, routine.projectPath ?? '')
                    : openRoutine(routine.id)
                }
              >
                <span className="k-ib-att__icon" aria-hidden="true">
                  <Icon
                    icon={spec.tone === 'bad' ? Clock01Icon : CheckmarkCircle02Icon}
                    size={17}
                    stroke={1.6}
                  />
                </span>
                <span className="k-ib-att__name" dir="auto">
                  {spec.label}
                </span>
                {spec.detail && (
                  <span className="k-ib-att__detail" dir="auto">
                    {spec.detail}
                  </span>
                )}
                <span className="k-ib-att__end" aria-hidden="true">
                  <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                </span>
              </button>
            ))}
            {runRows.length === 0 && (
              <button type="button" className="k-ib-att" onClick={() => openRoutine(routine.id)}>
                <span className="k-ib-att__icon" aria-hidden="true">
                  <Icon icon={TimeScheduleIcon} size={17} stroke={1.6} />
                </span>
                <span className="k-ib-att__name">{t('inbox.requests.openRoutine')}</span>
                <span className="k-ib-att__end" aria-hidden="true">
                  <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                </span>
              </button>
            )}
          </div>
        </article>
      </div>
    </div>
  )
}

function WaitingSessionFallbackReader({
  item,
  narrow,
  pager,
  onBack,
}: {
  item: OverviewInboxItem
  narrow: boolean
  pager: InboxWaitingPager | null
  onBack: () => void
}) {
  const { t } = useTranslation('overview')
  return (
    <div className="k-ib-sheet">
      <WaitingReaderHeader
        item={item}
        narrow={narrow}
        pager={pager}
        subtitle={item.projectName ?? ''}
        onBack={onBack}
      />
      <div className="k-ib-talk">
        <article className="k-ib-read k-oi-read-body">
          <h1 className="k-ib-read__title" dir="auto">
            {item.headline}
          </h1>
          {item.session && (
            <section className="k-oi-more">
              <h2>{t('inbox.thisWork.heading')}</h2>
              <div className="k-ib-rows">
                <button
                  type="button"
                  className="k-ib-att"
                  onClick={() => openSession(item.session!.id, item.session!.projectPath)}
                >
                  <span className="k-ib-att__icon" aria-hidden="true">
                    <Icon icon={BubbleChatIcon} size={17} stroke={1.6} />
                  </span>
                  <span className="k-ib-att__name">{t('inbox.requests.openSession')}</span>
                  <span className="k-ib-att__end" aria-hidden="true">
                    <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
                  </span>
                </button>
              </div>
            </section>
          )}
        </article>
      </div>
    </div>
  )
}

function FloatingUndoPill({
  containerRef,
  requestUndo,
  undoBanner,
  onUndoRequest,
  onUndoInbox,
  narrow,
}: {
  containerRef: React.RefObject<HTMLDivElement | null>
  requestUndo: RequestUndoRecord | null
  undoBanner: { label: string; title?: string; detail?: string; kind: 'done' | 'later' } | null
  onUndoRequest: () => void
  onUndoInbox: () => void
  narrow: boolean
}) {
  const { t } = useTranslation('overview')
  const visible = Boolean(requestUndo || undoBanner)
  const [bottomPx, setBottomPx] = useState(20)

  // Dynamically lift the pill above any reply dock / suggestion chips so it never overlaps them,
  // regardless of dock height, chip wrap count, or scroll position.
  useLayoutEffect(() => {
    if (!visible) return
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const dock = container.querySelector<HTMLElement>('[data-kettu-region="inbox-dock"]')
      if (!dock) {
        setBottomPx(20)
        return
      }
      const cRect = container.getBoundingClientRect()
      const dRect = dock.getBoundingClientRect()
      if (dRect.height <= 0 || cRect.height <= 0) {
        setBottomPx(20)
        return
      }
      const pillZoneTop = cRect.bottom - 72
      const intersectsBottomZone = dRect.bottom > pillZoneTop && dRect.top < cRect.bottom
      if (!intersectsBottomZone) {
        setBottomPx(20)
        return
      }
      const needed = Math.ceil(cRect.bottom - dRect.top) + 12
      const maxBottom = Math.max(20, Math.floor(cRect.height - 64))
      setBottomPx(Math.min(Math.max(20, needed), maxBottom))
    }
    measure()
    const scrollTarget = container.querySelector('.k-ib-talk')
    scrollTarget?.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure)
      ro.observe(container)
      const dock = container.querySelector('[data-kettu-region="inbox-dock"]')
      if (dock) ro.observe(dock)
    }
    return () => {
      scrollTarget?.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
      ro?.disconnect()
    }
  }, [visible, containerRef, requestUndo, undoBanner])

  if (!visible) return null

  const isRequest = Boolean(requestUndo)
  const titleText = requestUndo ? requestUndo.title : undoBanner?.title
  const detailText = requestUndo ? requestUndo.label : undoBanner?.detail
  const fallbackLabel = undoBanner?.label ?? ''
  const icon = !isRequest && undoBanner?.kind === 'later' ? Clock01Icon : Tick02Icon

  return (
    <div
      className="k-oi-undo"
      style={{ bottom: `${bottomPx}px` }}
      data-narrow={narrow ? '' : undefined}
      role="status"
      data-kettu-region="inbox-undo"
    >
      <span className="k-oi-undo__icon" aria-hidden="true">
        <Icon icon={icon} size={15} stroke={2.2} />
      </span>
      <span className="k-oi-undo__label" dir="auto">
        {titleText && detailText ? (
          <>
            <span className="k-oi-undo__title">{titleText}</span>
            <span className="k-oi-undo__action">{detailText}</span>
          </>
        ) : (
          <span className="k-oi-undo__title">{fallbackLabel}</span>
        )}
      </span>
      <button
        type="button"
        className="k-oi-undo__btn"
        onClick={isRequest ? onUndoRequest : onUndoInbox}
      >
        {t('inbox.actions.undo')}
      </button>
    </div>
  )
}
