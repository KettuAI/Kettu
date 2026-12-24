// How the account behind an external Bot does, and what the user can change about it.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BotView } from '@shared/bots'
import { externalTrouble } from '@shared/external-bots'
import { toast } from '@renderer/components/ui/toast'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { retryExternalBot, updateExternalBot } from '@renderer/stores/external-bots'
import { useBotAvatarStatus } from '../bot-avatar-status'

export type Tone = 'on' | 'busy' | 'you' | 'off'

/** What the account does now, the most pressing first. */
export function useExternalStatus(bot: BotView, offline: boolean): { tone: Tone; label: string } {
  const { t } = useTranslation('bots')
  const status = useBotAvatarStatus(bot, [], offline)
  const trouble = externalTrouble(bot)
  if (offline) return { tone: 'off', label: t('profile.offline') }
  if (bot.paused) return { tone: 'off', label: t('profile.paused') }
  if (trouble === 'signed_out') return { tone: 'you', label: t('external.status.signedOut') }
  if (trouble) return { tone: 'off', label: t('external.status.unreachable') }
  if (status === 'needs_you') return { tone: 'you', label: t('external.status.asks') }
  if (status === 'running') return { tone: 'busy', label: t('profile.replying') }
  return { tone: 'on', label: t('external.status.ready') }
}

/** Changes whether what the assistant sends on its own arrives, showing the change at once. */
export function useReceives(bot: BotView): [boolean, (on: boolean) => void] {
  const [wanted, setWanted] = useState<boolean | null>(null)
  const change = (on: boolean): void => {
    setWanted(on)
    void updateExternalBot({ botId: bot.id, receive: on })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setWanted(null))
  }
  return [wanted ?? !bot.external?.receiveOff, change]
}

/** The time alone today, with the date before. */
export function syncTime(at: number): string {
  return daysBefore(at) === 0 ? clockTime(at) : monthDayTime(at)
}

export function useRetry(botId: string): { busy: boolean; retry: () => void } {
  const [busy, setBusy] = useState(false)
  const retry = (): void => {
    if (busy) return
    setBusy(true)
    void retryExternalBot(botId)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
      .finally(() => setBusy(false))
  }
  return { busy, retry }
}
