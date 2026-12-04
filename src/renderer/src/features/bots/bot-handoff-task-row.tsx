import { useTranslation } from 'react-i18next'
import type { BotHandoffView, BotView } from '@shared/bots'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useNow } from '@renderer/lib/use-now'
import { useBotsStore } from '@renderer/stores/bots'
import { openBot } from '@renderer/stores/view'
import { BotAvatar } from './bot-avatar'

/** A running job handed to another Bot, in the Tasks of a Bot on its chain; opens the Bot doing it. */
export function HandoffTaskRow({ bot, handoff }: { bot: BotView; handoff: BotHandoffView }) {
  const { t } = useTranslation('bots')
  const now = useNow()
  const to = useBotsStore((s) => s.byId[handoff.toBotId])
  const from = useBotsStore((s) => (handoff.fromBotId ? s.byId[handoff.fromBotId] : undefined))
  const toName = to?.name ?? t('collab.goneBot')
  const minutes = Math.max(1, Math.round((now - handoff.createdAt) / 60_000))
  const open = () => openBot(handoff.toBotId)
  return (
    <div
      role="button"
      tabIndex={0}
      className="kbp-row"
      onClick={open}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          open()
        }
      }}
    >
      <span className="kbp-row__mk">
        <BotAvatar
          avatar={to?.avatar ?? { kind: 'monogram', text: '?', palette: 'slate' }}
          name={toName}
          botId={handoff.toBotId}
          size={16}
        />
      </span>
      <span className="kbp-row__main">
        <span className="kbp-row__top">
          <span className="kbp-row__title" title={handoff.title}>
            {handoff.title}
          </span>
          <span className="kbp-row__end">
            <TurnDots phase="working" className="text-(--thread-fox)" />
            <span>
              {minutes < 60
                ? t('tasks.minutes', { count: minutes })
                : t('tasks.hours', { count: Math.floor(minutes / 60) })}
            </span>
          </span>
        </span>
        <span className="kbp-row__meta">
          <span className="kbp-shrink">
            {handoff.fromBotId === bot.id
              ? t('collab.handedTo', { name: toName })
              : t('collab.passedOn', {
                  from: from?.name ?? t('collab.goneBot'),
                  to: toName,
                })}
          </span>
        </span>
      </span>
    </div>
  )
}
