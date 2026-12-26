// Sender list rendered inside the sidebar (Activity Bar panel or Classic sidebar) and in the
// full-sheet narrow-window Inbox view. Virtualized via VirtualRows with one shared gliding hover.

import { useCallback, useMemo, useState } from 'react'
import {
  ArrowLeft01Icon,
  InboxIcon,
  MoreHorizontalIcon,
  NotificationOff01Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { rowGlide, virtualGaps } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { markSessionsRead } from '@renderer/stores/sessions'
import { useNow } from '@renderer/lib/use-now'
import { useInboxUiStore } from './inbox-store'
import { useInboxSenders, type InboxSenderRow } from './senders-model'
import { formatInboxTime } from './time-format'

const INBOX_ROWS_GLIDE = rowGlide('.k-ib-row', '[aria-current="true"]', virtualGaps)

/** Renders a sender's Bot avatar or borderless Agent mark (no extra tile box). */
export function InboxSenderMark({
  sender,
  size = 19,
  botSize = 32,
}: {
  sender: Pick<InboxSenderRow, 'bot' | 'botKeyId' | 'name' | 'agentId' | 'hostId'>
  size?: number
  botSize?: 22 | 32
}) {
  if (sender.bot) {
    return (
      <BotAvatar
        avatar={sender.bot.avatar}
        name={sender.bot.name}
        botId={sender.bot.id}
        size={botSize}
      />
    )
  }
  if (sender.agentId) {
    return <AgentMark agent={sender.agentId} size={size} hostId={sender.hostId} />
  }
  return <Icon icon={InboxIcon} size={size} />
}

/** Standalone mark for toasts or request bar badges. */
export function InboxIdentityMark({
  agentId,
  bot,
  size = 18,
  botSize = 22,
  hostId = null,
}: {
  agentId?: AgentId | null
  bot?: InboxSenderRow['bot']
  size?: number
  botSize?: 22 | 24 | 32
  hostId?: string | null
}) {
  if (bot) {
    return <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={botSize} />
  }
  if (agentId) {
    return <AgentMark agent={agentId} size={size} hostId={hostId} />
  }
  return <Icon icon={InboxIcon} size={size} />
}

/** ⋯ dropdown menu for the Inbox list header ("Mark all as read"). */
export function InboxListMoreMenu({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation('overview')
  const [open, setOpen] = useState(false)
  const { senders } = useInboxSenders()

  const handleMarkAllRead = useCallback(() => {
    void useAgentInboxStore.getState().markAllRead()
    const unreadSessionIds = senders
      .filter((s) => s.isUnread && s.sessionId)
      .map((s) => s.sessionId!)
    if (unreadSessionIds.length > 0) {
      void markSessionsRead(unreadSessionIds).catch(() => {})
    }
  }, [senders])

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t('inbox.list.more')}
            title={t('inbox.list.more')}
            className="ui-as-icon-btn app-region-no-drag"
          />
        }
      >
        <Glyph icon={MoreHorizontalIcon} size={17} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={handleMarkAllRead}>
          <MenuGlyph icon={TickDouble02Icon} />
          {t('inbox.list.markAllRead')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function InboxSenderList({
  variant,
  onBackToSessions,
}: {
  variant: 'activity' | 'classic' | 'narrow'
  onBackToSessions?: () => void
}) {
  const { t, i18n } = useTranslation('overview')
  const { senders } = useInboxSenders()
  const selectedSenderKey = useInboxUiStore((s) => s.selectedSenderKey)
  const selectSender = useInboxUiStore((s) => s.selectSender)
  const sentReplies = useInboxUiStore((s) => s.sentReplies)
  const now = useNow()

  const effectiveSelectedKey = useMemo(() => {
    if (variant === 'narrow') return null
    if (selectedSenderKey && senders.some((s) => s.key === selectedSenderKey)) {
      return selectedSenderKey
    }
    return senders[0]?.key ?? null
  }, [variant, selectedSenderKey, senders])

  const selectedIndex = useMemo(() => {
    if (!effectiveSelectedKey) return null
    const idx = senders.findIndex((s) => s.key === effectiveSelectedKey)
    return idx >= 0 ? idx : null
  }, [effectiveSelectedKey, senders])

  const handleOpenSender = useCallback(
    (sender: InboxSenderRow) => {
      selectSender(sender.key, { narrowOpen: true })
    },
    [selectSender],
  )

  const rowHeight = variant === 'narrow' ? 62 : 58

  return (
    <div className="k-ib-panel" data-kettu-region="inbox-list">
      {variant !== 'narrow' && (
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
          {senders.length > 0 && <InboxListMoreMenu />}
        </div>
      )}

      {senders.length > 0 ? (
        <VirtualRows
          count={senders.length}
          rowHeight={rowHeight}
          scrollTo={selectedIndex}
          scrollKey={effectiveSelectedKey}
          roving
          glide={INBOX_ROWS_GLIDE}
          label={t('inbox.title')}
          className={cn(
            'k-ib-list',
            variant === 'classic' && 'k-ib-list--classic',
            variant === 'narrow' && 'k-ib-list--narrow',
          )}
          onRowKey={(index, event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              const target = senders[index]
              if (target) {
                event.preventDefault()
                handleOpenSender(target)
              }
            }
            return null
          }}
        >
          {(index, tabIndex) => {
            const sender = senders[index]!
            const isSelected = sender.key === effectiveSelectedKey
            const localReply = sentReplies[sender.key]
            const replyText =
              localReply && localReply.itemId === (sender.latest?.id ?? sender.key)
                ? localReply.texts[localReply.texts.length - 1]
                : sender.latest?.done &&
                    typeof sender.latest.done.answer === 'object' &&
                    sender.latest.done.answer.text
                  ? sender.latest.done.answer.text
                  : null
            const preview = replyText
              ? t('inbox.list.youPrefix', { text: replyText })
              : sender.headline
            const isFresh = sender.isUnread || sender.hasHandOff
            const timeLabel = formatInboxTime(sender.latestAt, i18n.language, now)

            return (
              <button
                key={sender.key}
                type="button"
                className="k-ib-row"
                tabIndex={tabIndex}
                aria-current={isSelected ? 'true' : undefined}
                data-inbox-sender={sender.key}
                onClick={() => handleOpenSender(sender)}
              >
                <span className="k-ib-who">
                  <InboxSenderMark sender={sender} size={19} botSize={32} />
                </span>
                <span className="k-ib-row__m">
                  <span className="k-ib-row__line">
                    <span className="k-ib-row__name" data-new={isFresh ? '' : undefined} dir="auto">
                      {sender.name}
                    </span>
                    {timeLabel && <time className="k-ib-row__time">{timeLabel}</time>}
                  </span>
                  <span className="k-ib-row__line">
                    <span
                      className="k-ib-row__sub"
                      data-bad={sender.isUnreadFailure && !replyText ? '' : undefined}
                      dir="auto"
                    >
                      {preview}
                    </span>
                    {sender.hasHandOff ? (
                      <i
                        className="k-ib-dot"
                        data-tone="fox"
                        aria-label={t('inbox.status.handOff')}
                      />
                    ) : sender.isUnread ? (
                      <i className="k-ib-dot" aria-label={t('inbox.status.unread')} />
                    ) : sender.isMuted ? (
                      <span className="k-ib-mute" aria-label={t('inbox.status.muted')}>
                        <Glyph icon={NotificationOff01Icon} size={13} />
                      </span>
                    ) : null}
                  </span>
                </span>
              </button>
            )
          }}
        </VirtualRows>
      ) : (
        <div className="k-ib-list" />
      )}
    </div>
  )
}
