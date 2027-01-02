// Grouped Inbox sender list rendered inside the sidebar (Activity Bar panel or Classic sidebar)
// and in the full-sheet narrow-window Inbox view. Uses four groups (To do, New, Later, Seen),
// one shared gliding hover fill, and the bottom-left 6-second Undo bar.

import './inbox.css'
import '@renderer/features/overview/overview.css'
import { useCallback, useMemo } from 'react'
import {
  ArrowDown01Icon,
  ArrowLeft01Icon,
  Clock01Icon,
  NotificationOff01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { partitionInboxSenders, type InboxGroupId } from '@shared/inbox-groups'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { Glyph } from '@renderer/features/shell/glyph'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { useNow } from '@renderer/lib/use-now'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { markSessionsRead } from '@renderer/stores/sessions'
import { InboxRowMark } from './inbox-mark'
import { useInboxUiStore } from './inbox-store'
import { ignoreRepeatClick } from './repeat-click'
import { useInboxSenders, type InboxSenderRow } from './senders-model'
import { formatInboxTime, formatLaterTime } from './time-format'

const INBOX_ROWS_GLIDE = rowGlide(
  '.k-ib-row',
  '[aria-current="true"]',
  (target, list) => target !== list && target.matches('.k-ib-g'),
)

/** Bottom-left 6-second Undo banner shared by wide sidebar list and narrow Inbox page. */
export function InboxUndoBannerBar({ floating = false }: { floating?: boolean }) {
  const { t } = useTranslation('overview')
  const undoBanner = useInboxUiStore((s) => s.undoBanner)
  const undoPendingCommit = useInboxUiStore((s) => s.undoPendingCommit)

  if (!undoBanner) return null

  return (
    <div
      className={cn('k-ib-undo', floating && 'k-ib-undo--floating')}
      role="status"
      data-kind={undoBanner.kind}
      data-kettu-region="inbox-undo"
      onClickCapture={ignoreRepeatClick}
    >
      <span className="k-ib-undo__icon" aria-hidden="true">
        <Icon
          icon={undoBanner.kind === 'later' ? Clock01Icon : Tick02Icon}
          size={15}
          stroke={2.1}
        />
      </span>
      <span className="k-ib-undo__label" dir="auto">
        {undoBanner.label}
      </span>
      <button type="button" className="k-ib-undo__btn" onClick={() => undoPendingCommit()}>
        {t('inbox.actions.undo')}
      </button>
    </div>
  )
}

export function InboxSenderList({
  variant,
  onBackToSessions,
}: {
  variant: 'activity' | 'classic' | 'narrow' | 'embedded'
  onBackToSessions?: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const { senders } = useInboxSenders()
  const selectedSenderKey = useInboxUiStore((s) => s.selectedSenderKey)
  const allClearShown = useInboxUiStore((s) => s.allClearShown)
  const heldNewsSenderKey = useInboxUiStore((s) => s.heldNewsSenderKey)
  const seenCollapsed = useInboxUiStore((s) => s.seenCollapsed)
  const selectSender = useInboxUiStore((s) => s.selectSender)
  const toggleSeenCollapsed = useInboxUiStore((s) => s.toggleSeenCollapsed)
  const now = useNow()

  const grouped = useMemo(
    () =>
      partitionInboxSenders(senders, {
        heldNewsKey: heldNewsSenderKey,
        seenCollapsed,
      }),
    [senders, heldNewsSenderKey, seenCollapsed],
  )

  const effectiveSelectedKey = useMemo(() => {
    if (variant === 'narrow') return null
    if (allClearShown && selectedSenderKey === null) return null
    if (selectedSenderKey && senders.some((s) => s.key === selectedSenderKey)) {
      return selectedSenderKey
    }
    return grouped.ordered[0]?.key ?? senders[0]?.key ?? null
  }, [variant, allClearShown, selectedSenderKey, senders, grouped.ordered])

  const handleOpenSender = useCallback(
    (sender: InboxSenderRow, group: InboxGroupId) => {
      selectSender(sender.key, {
        narrowOpen: true,
        holdInNews: group === 'news',
        showAllClear: false,
      })
    },
    [selectSender],
  )

  const handleMarkAllRead = useCallback(() => {
    useInboxUiStore.getState().holdSenderUnread(null)
    useInboxUiStore.getState().clearHeldNews()
    void useAgentInboxStore.getState().markAllRead()
    const unreadSessionIds = senders
      .filter((s) => (s.isUnread || s.session?.attention === 'unread') && s.sessionId)
      .map((s) => s.sessionId!)
    if (unreadSessionIds.length > 0) {
      void markSessionsRead(unreadSessionIds).catch(() => {})
    }
  }, [senders])

  const hasUnreadNews = grouped.news.some((s) => s.isUnread)

  const renderRow = (sender: InboxSenderRow, group: InboxGroupId) => {
    const isSelected = sender.key === effectiveSelectedKey
    const inTodo = group === 'todo'
    const inLater = group === 'later'
    const isUnreadNews = group === 'news' && sender.isUnread && !sender.isMuted
    const timeLabel =
      inLater && sender.laterAt
        ? formatLaterTime(sender.laterAt, i18n.language, now)
        : formatInboxTime(sender.latestAt, i18n.language, now)
    const timesSuffix =
      sender.latest?.times && sender.latest.times > 1
        ? t('inbox.list.times', { count: sender.latest.times })
        : ''

    return (
      <button
        key={sender.key}
        type="button"
        className="k-ib-row"
        aria-current={isSelected ? 'true' : undefined}
        data-inbox-sender={sender.key}
        data-kind={sender.visualKind}
        data-wait={inTodo ? '' : undefined}
        data-new={isUnreadNews ? '' : undefined}
        onClick={() => handleOpenSender(sender, group)}
      >
        <span className="k-ib-row__i" aria-hidden="true">
          <InboxRowMark sender={sender} inLater={inLater} />
        </span>
        <span className="k-ib-row__m">
          <b className="k-ib-row__title" dir="auto">
            {sender.headline}
          </b>
          <small className="k-ib-row__meta">
            {!sender.bot && sender.agentId && (
              <AgentMark agent={sender.agentId} size={12} hostId={sender.hostId} />
            )}
            <span className="k-ib-row__sender" dir="auto">
              {sender.name}
              {timesSuffix}
            </span>
            {timeLabel && <time className="k-ib-row__time">{timeLabel}</time>}
          </small>
        </span>
        {sender.isMuted ? (
          <span className="k-ib-mute" aria-label={t('inbox.status.muted')}>
            <Glyph icon={NotificationOff01Icon} size={13} />
          </span>
        ) : isUnreadNews ? (
          <i className="k-ib-dot" aria-label={t('inbox.status.unread')} />
        ) : null}
      </button>
    )
  }

  const renderGroup = (
    group: InboxGroupId,
    title: string,
    rows: readonly InboxSenderRow[],
    options?: { tone?: 'wait'; foldable?: boolean; action?: React.ReactNode },
  ) => {
    if (rows.length === 0) return null
    const folded = Boolean(options?.foldable && seenCollapsed)
    return (
      <section
        key={group}
        className="k-ib-g"
        data-group={group}
        data-tone={options?.tone}
        aria-label={title}
      >
        <h2 className="k-ib-g__head">
          {options?.foldable ? (
            <button
              type="button"
              className="k-ib-g__fold"
              aria-expanded={!folded}
              onClick={toggleSeenCollapsed}
            >
              <span>{title}</span>
              <em className="k-ib-g__count">{rows.length}</em>
              <Icon icon={ArrowDown01Icon} size={12} stroke={2} />
            </button>
          ) : (
            <span className="k-ib-g__label">
              <span>{title}</span>
              <em className="k-ib-g__count">{rows.length}</em>
            </span>
          )}
          {options?.action}
        </h2>
        {!folded && rows.map((sender) => renderRow(sender, group))}
      </section>
    )
  }

  return (
    <div
      className={cn('k-ib-panel', variant === 'embedded' && 'k-ib-panel--embedded')}
      data-kettu-region="inbox-list"
    >
      {variant !== 'narrow' && variant !== 'embedded' && (
        <div className={cn('k-ib-head', variant === 'classic' && 'k-ib-head--classic')}>
          {variant === 'classic' ? (
            <>
              <button type="button" className="k-ib-back" onClick={onBackToSessions}>
                <Glyph icon={ArrowLeft01Icon} size={14} />
                <span>{t('inbox.list.sessions')}</span>
              </button>
              <span className="flex-1" />
            </>
          ) : (
            <span className="k-ib-head__title">{t('inbox.title')}</span>
          )}
        </div>
      )}

      <div
        ref={INBOX_ROWS_GLIDE}
        className={cn(
          'k-ib-list',
          variant === 'classic' && 'k-ib-list--classic',
          variant === 'narrow' && 'k-ib-list--narrow',
          variant === 'embedded' && 'k-ib-list--embedded',
        )}
        role="region"
        aria-label={t('inbox.title')}
      >
        {renderGroup('todo', t('inbox.groups.todo'), grouped.todo, { tone: 'wait' })}
        {renderGroup('news', t('inbox.groups.news'), grouped.news, {
          action: hasUnreadNews ? (
            <button type="button" className="k-ib-g__action" onClick={handleMarkAllRead}>
              {t('inbox.list.markAllRead')}
            </button>
          ) : undefined,
        })}
        {renderGroup('later', t('inbox.groups.later'), grouped.later)}
        {renderGroup('seen', t('inbox.groups.seen'), grouped.seen, { foldable: true })}
      </div>

      {variant !== 'narrow' && <InboxUndoBannerBar />}
    </div>
  )
}

export default InboxSenderList
