import { useTranslation } from 'react-i18next'
import type { BotOpenWork } from '@shared/bot-open-work'
import type { BotView } from '@shared/bots'
import { GlideList } from '@renderer/components/glide-list'
import { botWorkStatus } from '@renderer/features/sidebar/row-status'
import { SessionIndicator } from '@renderer/features/sidebar/session-indicator'
import { sessionTitle } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'
import { useBotWorkSender } from './use-bot-work-sender'
import './bot-work-now.css'

/** What the Bot works on now, which its main chat shows first while nothing was said in it. */
export function BotWorkNow({ bot, work }: { bot: BotView; work: readonly BotOpenWork[] }) {
  const { t } = useTranslation('bots')
  return (
    <section className="kbw-now" aria-label={t('work.underWay')}>
      <h3 className="kbw-now__title">{t('work.underWay')}</h3>
      <GlideList rows=".kbw-now__row" glideClassName="rounded-tile" className="kbw-now__list">
        {work.map((item) => (
          <WorkRow key={item.id} bot={bot} item={item} />
        ))}
      </GlideList>
    </section>
  )
}

function WorkRow({ bot, item }: { bot: BotView; item: BotOpenWork }) {
  const { summary } = item
  const sender = useBotWorkSender(bot, item.request)
  return (
    <button
      type="button"
      className="kbw-now__row"
      onClick={() => openSession(summary.id, summary.projectPath)}
    >
      <BotAvatar
        avatar={sender.bot.avatar}
        name={sender.bot.name}
        botId={sender.bot.id}
        size={24}
      />
      <span className="kbw-now__text">
        <span className="kbw-now__name">{sessionTitle(summary)}</span>
        <span className="kbw-now__from">{sender.label}</span>
      </span>
      <SessionIndicator status={botWorkStatus(item)} expiring={null} />
    </button>
  )
}
