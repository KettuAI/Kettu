import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { BotOpenWork } from '@shared/bot-open-work'
import type { BotView } from '@shared/bots'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotWorkSender } from '@renderer/features/bots/use-bot-work-sender'
import { sessionTitle } from '@renderer/stores/sessions'
import { openSession, useViewStore } from '@renderer/stores/view'
import { botWorkStatus } from './row-status'
import { SessionIndicator } from './session-indicator'
import { TreeLine } from './tree-line'
import { useSessionPrefetch } from './use-hover-prefetch'

/** The work sessions a Bot has under way or that wait for the user, below its chats. */
export function BotWorkRows({
  bot,
  work,
  treeLeft,
  hasFollowingRow = false,
}: {
  bot: BotView
  work: readonly BotOpenWork[]
  treeLeft: string
  /** Whether a row (such as "N more" / "Show less") follows the work rows on the same tree line. */
  hasFollowingRow?: boolean
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="kettu-bot-subchats__work" role="group" aria-label={t('work.underWay')}>
      {work.map((item, index) => (
        <BotWorkRow
          key={item.id}
          bot={bot}
          summary={item.summary}
          request={item.request}
          state={item.state}
          last={!hasFollowingRow && index === work.length - 1}
          treeLeft={treeLeft}
        />
      ))}
    </div>
  )
}

const BotWorkRow = memo(function BotWorkRow({
  bot,
  summary,
  request,
  state,
  last,
  treeLeft,
}: Omit<BotOpenWork, 'id'> & { bot: BotView; last: boolean; treeLeft: string }) {
  const sender = useBotWorkSender(bot, request)
  const current = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'session' && s.main.sessionId === summary.id,
  )
  const sessionPrefetch = useSessionPrefetch(summary.id, !current)
  const title = sessionTitle(summary)
  return (
    <div className="kettu-bot-subchat-row">
      <TreeLine last={last} left={treeLeft} />
      <button
        type="button"
        data-sidebar-row=""
        data-row-title={title}
        tabIndex={-1}
        title={`${title}\n${sender.label}`}
        aria-current={current ? 'page' : undefined}
        onPointerEnter={sessionPrefetch.onPointerEnter}
        onPointerLeave={sessionPrefetch.onPointerLeave}
        onPointerDown={sessionPrefetch.onPointerDown}
        onClick={() => {
          sessionPrefetch.cancel()
          openSession(summary.id, summary.projectPath)
        }}
        className="kettu-bot-subchat"
      >
        <span className="kettu-bot-subchat__icon">
          <BotAvatar
            avatar={sender.bot.avatar}
            name={sender.bot.name}
            botId={sender.bot.id}
            size={14}
          />
        </span>
        <span className="kettu-bot-subchat__title">{title}</span>
        {sender.handedOver ? (
          <span className="kettu-bot-subchat__from">{sender.label}</span>
        ) : (
          <span className="sr-only">{sender.label}</span>
        )}
        <span className="kettu-bot-subchat__end">
          <SessionIndicator
            status={botWorkStatus({ id: summary.id, summary, request, state })}
            expiring={null}
          />
        </span>
      </button>
    </div>
  )
})
