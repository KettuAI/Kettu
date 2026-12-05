// The last sync with a Bot's home computer while it is offline: on the Tasks head, and as Kettu's
// muted line at the end of the Bot's chat.

import { Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useBotLastSync } from './bot-last-sync'
import '../session/entries/bot-cards.css'

/** "Last synced 23:58" for the Tasks head. */
export function BotLastSyncShort({ botId }: { botId: string }) {
  const { t } = useTranslation('bots')
  const { at } = useBotLastSync(botId)
  if (at === null) return null
  return <span className="kbp-sub">{t('tasks.lastSync', { time: clockTime(at) })}</span>
}

/** The line at the end of a Bot's chat. */
export function BotLastSyncLine({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('bots')
  const botId = useSessionsStore((s) => {
    const bot = s.byId[sessionId]?.bot
    return bot?.role === 'main' ? bot.botId : undefined
  })
  const { at } = useBotLastSync(botId)
  if (at === null) return null
  const text =
    daysBefore(at) === 0
      ? t('event.lastSyncToday', { time: clockTime(at) })
      : t('event.lastSync', { time: monthDayTime(at) })
  return (
    <div className="ks-botevent mt-4">
      <Icon icon={Clock01Icon} size={14} />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  )
}
