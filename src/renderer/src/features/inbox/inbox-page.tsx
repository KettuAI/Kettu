// Main Inbox page (`main.kind === 'overview'`):
// - Wide windows: shows the selected sender's message (or the Bot's own chat, or empty state).
// - Narrow windows (< 760px): shows the sender list + Request Bar first, then drills into a message.
// - Keyboard shortcuts: ArrowUp/ArrowDown switch sender, R focuses reply input.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { InboxIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { SessionView } from '@renderer/features/session/session-view'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { TopBar } from '@renderer/features/shell/top-bar'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { resolveShownBotChatSession, useBotsStore } from '@renderer/stores/bots'
import { markSessionUnread } from '@renderer/stores/sessions'
import { openBot, setInboxShownBot } from '@renderer/stores/view'
import { InboxMessageView, InboxSenderTopBar } from './inbox-message-view'
import { InboxListMoreMenu, InboxSenderList } from './inbox-sidebar-list'
import { useInboxUiStore } from './inbox-store'
import { RequestBar } from './request-bar'
import { useInboxSenders } from './senders-model'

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

export default function InboxPage() {
  const { t } = useTranslation('overview')
  const narrow = useNarrowWindow()
  const inForeground = useWindowForeground()
  const { senders } = useInboxSenders()
  const selectedSenderKey = useInboxUiStore((s) => s.selectedSenderKey)
  const narrowOpened = useInboxUiStore((s) => s.narrowOpened)
  const heldUnreadSenderKey = useInboxUiStore((s) => s.heldUnreadSenderKey)
  const selectSender = useInboxUiStore((s) => s.selectSender)
  const closeNarrowMessage = useInboxUiStore((s) => s.closeNarrowMessage)
  const botChatShown = useBotsStore((s) => s.chatShown)
  const replyInputRef = useRef<HTMLInputElement>(null)

  const selectedSender = useMemo(() => {
    if (senders.length === 0) return null
    if (selectedSenderKey) {
      const found = senders.find((s) => s.key === selectedSenderKey)
      if (found) return found
    }
    return narrow && !narrowOpened ? null : senders[0]!
  }, [senders, selectedSenderKey, narrow, narrowOpened])

  // Clear manual-unread hold when leaving Inbox so returning opens normally.
  useEffect(
    () => () => {
      useInboxUiStore.getState().holdSenderUnread(null)
    },
    [],
  )

  // Tell `view` (and thus `showFront`, `noteOpened`, `attention-notices`) whenever a Bot is
  // visibly open inside Inbox; in a narrow window, only after drilling into the Bot.
  const visibleInboxBotId =
    (!narrow || narrowOpened) && selectedSender?.sender.kind === 'bot' && selectedSender.bot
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
      if (selectedSenderKey !== null) selectSender(null)
      return
    }
    if (!selectedSenderKey || !senders.some((s) => s.key === selectedSenderKey)) {
      selectSender(senders[0]!.key, { narrowOpen: false })
    }
  }, [narrow, senders, selectedSenderKey, selectSender])

  // Auto-mark-read ONLY while the window is in the foreground (visible & focused) and the user
  // hasn't manually marked this sender unread while staying on it. Marks both Inbox items and
  // the underlying session read even for hand-offs (the orange hand-off state is independent).
  useEffect(() => {
    if (!inForeground) return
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
  }, [inForeground, selectedSender, narrow, narrowOpened, heldUnreadSenderKey])

  // Keyboard navigation: Up/Down change sender, R focuses Reply.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (useInboxUiStore.getState().requestCardOpen) return

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (senders.length === 0) return
        const idx = selectedSender ? senders.findIndex((s) => s.key === selectedSender.key) : -1
        const nextIdx =
          idx < 0
            ? 0
            : event.key === 'ArrowDown'
              ? Math.min(senders.length - 1, idx + 1)
              : Math.max(0, idx - 1)
        const next = senders[nextIdx]
        if (next && next.key !== selectedSender?.key) {
          event.preventDefault()
          selectSender(next.key, { narrowOpen: narrowOpened })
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
  }, [senders, selectedSender, narrowOpened, selectSender])

  const handleAfterRemove = useCallback(() => {
    if (narrow) {
      closeNarrowMessage()
      return
    }
    const idx = selectedSender ? senders.findIndex((s) => s.key === selectedSender.key) : -1
    const fallback = senders[idx + 1] ?? senders[idx - 1] ?? null
    selectSender(fallback?.key ?? null, { narrowOpen: false })
  }, [narrow, closeNarrowMessage, selectedSender, senders, selectSender])

  // Narrow window list view: full-width senders list + Request Bar at bottom.
  if (narrow && (!narrowOpened || !selectedSender)) {
    return (
      <div className="k-ib-sheet" data-kettu-region="overview">
        <TopBar className="k-ib-top">
          <span className="k-ib-top__mark">
            <Icon icon={InboxIcon} size={17} stroke={1.7} />
          </span>
          <span className="k-ib-top__name">{t('inbox.title')}</span>
          <span className="flex-1" />
          {senders.length > 0 && <InboxListMoreMenu />}
        </TopBar>
        {senders.length > 0 ? (
          <>
            <InboxSenderList variant="narrow" />
            <RequestBar variant="narrow" />
          </>
        ) : (
          <>
            <InboxEmptyState />
            <RequestBar variant="narrow" />
          </>
        )}
      </div>
    )
  }

  // Empty Inbox state.
  if (!selectedSender) {
    return (
      <div className="k-ib-sheet" data-kettu-region="overview">
        <TopBar className="k-ib-top">{null}</TopBar>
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
        <div className="k-ib-sheet" data-kettu-region="overview">
          <SessionView key={shownSessionId} sessionId={shownSessionId} header={botHeader} />
        </div>
      )
    }
    return (
      <div className="k-ib-sheet" data-kettu-region="overview">
        <PartBoundary>
          <BotWorkbench key={bot.id} botId={bot.id} />
        </PartBoundary>
      </div>
    )
  }

  // Standard message reading view (session, routine, or workflow task).
  return (
    <div className="k-ib-sheet" data-kettu-region="overview">
      <InboxMessageView
        sender={selectedSender}
        narrow={narrow}
        replyInputRef={replyInputRef}
        onAfterRemove={handleAfterRemove}
      />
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
