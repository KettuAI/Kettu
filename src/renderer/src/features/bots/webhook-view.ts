// What a webhook's list, page and form read of it: its address, when it was called, and a secret
// just made.

import { useTranslation } from 'react-i18next'
import type { BotView, BotWebhook, BotWebhookAuthMode } from '@shared/bots'
import { toast } from '@renderer/components/ui/toast'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'

/** A secret just made, with the address and verification mode it belongs to. */
export interface MadeSecret {
  url: string
  secret: string
  authMode: BotWebhookAuthMode
  authHeader?: string
}

export function warn(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

export function hookUrl(bot: BotView, hook: BotWebhook): string | null {
  return bot.webhookBaseUrl ? `${bot.webhookBaseUrl}${hook.id}` : null
}

export function useCallTime() {
  const { t } = useTranslation('bots')
  return (at: number) => {
    const days = daysBefore(at)
    if (days === 0) return t('manage.webhookAtToday', { time: clockTime(at) })
    if (days === 1) return t('manage.webhookAtYesterday', { time: clockTime(at) })
    return monthDayTime(at)
  }
}
