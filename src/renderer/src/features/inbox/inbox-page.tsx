// Main Inbox page (`main.kind === 'overview'`):
// - Wide windows: shows the selected sender's message (or the Bot's own chat, or All-Clear / empty state).
// - Narrow windows (< 760px): shows the grouped sender list + Request Bar first, then drills into a message.
// - Leaving Inbox or removing the last message while Inbox is open returns the sidebar to Sessions.
// - Keyboard shortcuts: ArrowUp/ArrowDown switch sender in visual group order, R focuses reply input.

import './inbox.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { InboxIcon, TickDouble02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { partitionInboxSenders } from '@shared/inbox-groups'
import { resolveLastViewedSessionTarget } from '@shared/sidebar-activity-signals'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { SessionView } from '@renderer/features/session/session-view'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { TopBar } from '@renderer/features/shell/top-bar'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { resolveShownBotChatSession, useBotsStore } from '@renderer/stores/bots'
import { isSessionInArchivedProject, useProjectsStore } from '@renderer/stores/projects'
import { markSessionUnread, useSessionsStore } from '@renderer/stores/sessions'
import {
  openBot,
  openNewSession,
  openSession,
  setInboxShownBot,
  useViewStore,
} from '@renderer/stores/view'
import { InboxMessageView, InboxSenderTopBar } from './inbox-message-view'
import { InboxSenderList, InboxUndoBannerBar } from './inbox-sidebar-list'
import { useInboxUiStore } from './inbox-store'
import { RequestBar } from './request-bar'
import { useInboxSenders } from './senders-model'
import { useInboxAutoRead } from './use-inbox-auto-read'

const BotWorkbench = lazyPart(() => import('@renderer/features/bots/bot-workbench'))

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

function returnToSessionsView(): void {
  const view = useViewStore.getState()
  const resolved = resolveLastViewedSessionTarget({
    target: view.lastViewedSession,
    sessionsById: useSessionsStore.getState().byId,
    botsById: useBotsStore.getState().byId,
    isSessionProjectArchived: (session) =>
      isSessionInArchivedProject(session, useProjectsStore.getState().projects),
    sessionTitleOf: (s) => s.title?.trim() || s.task?.taskTitle?.trim() || '',
  })
  if (resolved) {
    if (resolved.target.kind === 'bot') openBot(resolved.target.botId)
    else openSession(resolved.target.sessionId, resolved.target.projectPath)
  } else {
    openNewSession(null, null)
  }
}

export default function InboxPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { t } = useTranslation('overview')
  const narrow = useNarrowWindow()
  const inForeground = useWindowForeground()
  const { senders, loaded } = useInboxSenders()
  const selectedSenderKey = useInboxUiStore((s) => s.selectedSenderKey)
  const allClearShown = useInboxUiStore((s) => s.allClearShown)
  const narrowOpened = useInboxUiStore((s) => s.narrowOpened)
  const heldUnreadSenderKey = useInboxUiStore((s) => s.heldUnreadSenderKey)
  const heldNewsSenderKey = useInboxUiStore((s) => s.heldNewsSenderKey)
  const seenCollapsed = useInboxUiStore((s) => s.seenCollapsed)
  const undoBanner = useInboxUiStore((s) => s.undoBanner)
  const optimisticCommitsCount = useInboxUiStore((s) => s.optimisticCommits.length)
  const selectSender = useInboxUiStore((s) => s.selectSender)
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)
  const setReadingPaneState = useInboxUiStore((s) => s.setReadingPaneState)
  const botChatShown = useBotsStore((s) => s.chatShown)
  const replyInputRef = useRef<HTMLInputElement>(null)
  const hadSendersRef = useRef(false)

  const grouped = useMemo(
    () =>
      partitionInboxSenders(senders, {
        heldNewsKey: heldNewsSenderKey,
        seenCollapsed,
      }),
    [senders, heldNewsSenderKey, seenCollapsed],
  )
  const visualOrder = grouped.ordered

  // When standalone Inbox had messages and the last one is removed, return to Sessions once any
  // active 6-second Undo commit has settled so users never lose the Undo button.
  // Inside the Overview/Inbox switcher (`embedded`), stay on the Inbox empty state.
  useEffect(() => {
    if (senders.length > 0) {
      hadSendersRef.current = true
      return
    }
    if (undoBanner !== null || optimisticCommitsCount > 0) return
    if (!embedded && hadSendersRef.current && loaded) {
      hadSendersRef.current = false
      selectSender(null, { narrowOpen: false, showAllClear: false })
      returnToSessionsView()
    }
  }, [embedded, senders.length, loaded, undoBanner, optimisticCommitsCount, selectSender])

  const selectedSender = useMemo(() => {
    if (senders.length === 0) return null
    if (allClearShown && selectedSenderKey === null) return null
    if (selectedSenderKey) {
      const found = senders.find((s) => s.key === selectedSenderKey)
      if (found) return found
    }
    if (narrow) return null
    return visualOrder[0] ?? senders[0]!
  }, [senders, allClearShown, selectedSenderKey, narrow, visualOrder])

  // Clear stale narrow drill-in state whenever the opened sender disappears so later arrivals
  // stay on the list instead of auto-opening and marking themselves read without a click.
  useEffect(() => {
    if (!narrow || !narrowOpened) return
    if (selectedSenderKey && senders.some((s) => s.key === selectedSenderKey)) return
    selectSender(null, { narrowOpen: false, showAllClear: false })
  }, [narrow, narrowOpened, selectedSenderKey, senders, selectSender])

  // Report the currently visible reading-pane sender so Back on narrow windows stops suppressing
  // toasts for that sender.
  const visibleReadingSenderKey =
    (!narrow || narrowOpened) && selectedSender ? selectedSender.key : null
  useLayoutEffect(() => {
    setReadingPaneState(true, visibleReadingSenderKey)
    return () => setReadingPaneState(false, null)
  }, [visibleReadingSenderKey, setReadingPaneState])

  // Clear manual-unread and news-hold state when leaving Inbox so returning opens cleanly.
  useEffect(
    () => () => {
      const ui = useInboxUiStore.getState()
      ui.holdSenderUnread(null)
      ui.clearHeldNews()
    },
    [],
  )

  // Tell `view` whenever a Bot is visibly open inside Inbox; in a narrow window, only after drilling in.
  const canAutoRead = useInboxAutoRead(!narrow || narrowOpened ? selectedSender : null)
  const visibleInboxBotId =
    canAutoRead && selectedSender?.sender.kind === 'bot' && selectedSender.bot
      ? selectedSender.bot.id
      : null
  useLayoutEffect(() => {
    setInboxShownBot(visibleInboxBotId)
    return () => setInboxShownBot(null)
  }, [visibleInboxBotId])

  // Sync default selection on wide windows so the sidebar row highlights the displayed sender.
  useEffect(() => {
    if (narrow) return
    if (senders.length === 0) {
      if (selectedSenderKey !== null) selectSender(null, { showAllClear: false })
      return
    }
    if (allClearShown && selectedSenderKey === null) return
    if (!selectedSenderKey || !senders.some((s) => s.key === selectedSenderKey)) {
      const first = visualOrder[0] ?? senders[0]!
      selectSender(first.key, {
        narrowOpen: false,
        holdInNews: first.baseGroup === 'news',
        showAllClear: false,
      })
    }
  }, [narrow, senders, allClearShown, selectedSenderKey, visualOrder, selectSender])

  // Auto-mark-read ONLY while the window is in the foreground and the user hasn't manually
  // marked this sender unread while staying on it. Marks both Inbox items and the session read.
  useEffect(() => {
    if (!inForeground || !canAutoRead) return
    if (!selectedSender) return
    if (narrow && !narrowOpened) return
    if (heldUnreadSenderKey === selectedSender.key) return

    const unreadIds = [
      ...(selectedSender.latest?.unread ? [selectedSender.latest.id] : []),
      ...selectedSender.earlier.filter((m) => m.unread).map((m) => m.id),
    ]
    const sessionNeedsRead =
      Boolean(selectedSender.sessionId) &&
      (unreadIds.length > 0 ||
        (selectedSender.session?.attention === 'unread' && !selectedSender.session.manualUnread))

    for (const id of unreadIds) {
      void useAgentInboxStore.getState().markRead(id, false)
    }
    if (sessionNeedsRead && selectedSender.sessionId) {
      void markSessionUnread(selectedSender.sessionId, false).catch(() => {})
    }
  }, [inForeground, canAutoRead, selectedSender, narrow, narrowOpened, heldUnreadSenderKey])

  // Keyboard navigation: Up/Down change sender in visual group order, R focuses Reply.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (useInboxUiStore.getState().requestCardOpen) return

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (visualOrder.length === 0) return
        const idx = selectedSender ? visualOrder.findIndex((s) => s.key === selectedSender.key) : -1
        const nextIdx =
          idx < 0
            ? 0
            : event.key === 'ArrowDown'
              ? Math.min(visualOrder.length - 1, idx + 1)
              : Math.max(0, idx - 1)
        const next = visualOrder[nextIdx]
        if (next && next.key !== selectedSender?.key) {
          event.preventDefault()
          selectSender(next.key, {
            narrowOpen: narrowOpened,
            holdInNews: next.baseGroup === 'news',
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
  }, [visualOrder, selectedSender, narrowOpened, selectSender])

  const handleAfterRemove = useCallback(() => {
    if (senders.length <= 1) {
      hadSendersRef.current = false
      selectSender(null, { narrowOpen: false, showAllClear: false })
      if (!embedded) returnToSessionsView()
      return
    }
    if (narrow) {
      closeNarrowMessage()
      return
    }
    const idx = selectedSender ? visualOrder.findIndex((s) => s.key === selectedSender.key) : -1
    const fallback = visualOrder[idx + 1] ?? visualOrder[idx - 1] ?? null
    selectSender(fallback?.key ?? null, {
      narrowOpen: false,
      holdInNews: fallback?.baseGroup === 'news',
      showAllClear: false,
    })
  }, [
    embedded,
    senders.length,
    narrow,
    closeNarrowMessage,
    selectedSender,
    visualOrder,
    selectSender,
  ])

  const regionAttr = embedded ? undefined : 'overview'

  // Narrow window list view: full-width grouped senders list + Request Bar + floating Undo bar.
  if (narrow && (!narrowOpened || !selectedSender)) {
    return (
      <div className="k-ib-sheet" data-kettu-region={regionAttr}>
        {!embedded && (
          <TopBar className="k-ib-top">
            <span className="k-ib-top__name">{t('inbox.title')}</span>
          </TopBar>
        )}
        {senders.length > 0 ? (
          <>
            <InboxSenderList variant="narrow" />
            {!embedded && <RequestBar variant="narrow" />}
          </>
        ) : (
          <>
            <InboxEmptyState />
            {!embedded && <RequestBar variant="narrow" />}
          </>
        )}
        <InboxUndoBannerBar floating />
      </div>
    )
  }

  // All-Clear state right after finishing the last Todo.
  if (!selectedSender && allClearShown && senders.length > 0) {
    const unreadNews = grouped.news.filter((s) => s.isUnread)
    const firstNews = unreadNews[0] ?? grouped.news[0] ?? null
    return (
      <div className="k-ib-sheet" data-kettu-region={regionAttr}>
        {!embedded && <TopBar className="k-ib-top">{null}</TopBar>}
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
                selectSender(firstNews.key, {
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
        {narrow && <InboxUndoBannerBar floating />}
      </div>
    )
  }

  // Empty Inbox state.
  if (!selectedSender) {
    return (
      <div className="k-ib-sheet" data-kettu-region={regionAttr}>
        {!embedded && <TopBar className="k-ib-top">{null}</TopBar>}
        <InboxEmptyState />
      </div>
    )
  }

  // Bot sender: opens the Bot's own chat directly inside the main sheet.
  if (selectedSender.sender.kind === 'bot' && selectedSender.bot) {
    const bot = selectedSender.bot
    const shownSessionId = resolveShownBotChatSession(bot, botChatShown) ?? bot.mainSessionId
    if (shownSessionId) {
      const botHeader = (
        <InboxSenderTopBar
          sender={selectedSender}
          narrow={narrow}
          extraEnd={
            selectedSender.pendingDeliveries.length > 0 ? (
              <button
                type="button"
                className="k-ib-btn app-region-no-drag"
                data-kind="main"
                onClick={() => openBot(bot.id)}
              >
                {t('inbox.bot.reviewWork', { count: selectedSender.pendingDeliveries.length })}
              </button>
            ) : undefined
          }
          onAfterRemove={handleAfterRemove}
        />
      )
      return (
        <div className="k-ib-sheet" data-kettu-region={regionAttr}>
          <SessionView key={shownSessionId} sessionId={shownSessionId} header={botHeader} />
          {narrow && <InboxUndoBannerBar floating />}
        </div>
      )
    }
    return (
      <div className="k-ib-sheet" data-kettu-region={regionAttr}>
        <PartBoundary>
          <BotWorkbench key={bot.id} botId={bot.id} />
        </PartBoundary>
        {narrow && <InboxUndoBannerBar floating />}
      </div>
    )
  }

  // Standard message reading view (session, routine, or workflow task).
  return (
    <div className="k-ib-sheet" data-kettu-region={regionAttr}>
      <InboxMessageView
        sender={selectedSender}
        narrow={narrow}
        replyInputRef={replyInputRef}
        onAfterRemove={handleAfterRemove}
      />
      {narrow && <InboxUndoBannerBar floating />}
    </div>
  )
}

function InboxEmptyState() {
  const { t } = useTranslation('overview')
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
