import { useTranslation } from 'react-i18next'
import type { BotOpenWork } from '@shared/bot-open-work'
import type { BotRequest, BotView } from '@shared/bots'
import { useBotRequestSource } from './use-bot-request-source'

const OWN: Pick<BotRequest, 'source'> = { source: { kind: 'main' } }

/** Which Bot sent a work session off: the Bot itself, or the one that handed the work to it. */
export function useBotWorkSender(
  bot: BotView,
  request: BotOpenWork['request'],
): { bot: BotView; label: string; handedOver: boolean } {
  const { t } = useTranslation('bots')
  const source = useBotRequestSource(bot, request ?? (OWN as BotRequest))
  const handedOver = source.kind === 'handoff' && source.fromBot?.id !== bot.id
  return {
    bot: (handedOver && source.fromBot) || bot,
    label: handedOver ? source.label : t('work.sentBy', { name: bot.name }),
    handedOver,
  }
}
