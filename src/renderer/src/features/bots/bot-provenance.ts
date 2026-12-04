// Human-readable provenance and date labels for Bots, shared by Bot settings and the idle review dialog.

import type { TFunction } from 'i18next'
import { botLastWorkAt, type BotView } from '@shared/bots'

/** Short localized month and day date (e.g. "Dec 3"), adding the year when it differs from `now`. */
export function formatBotShortDate(timestamp: number, locale: string, now = Date.now()): string {
  const date = new Date(timestamp)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(date)
}

/**
 * Formats who created a Bot, optionally with its creation date:
 * - "Created by Dev on Dec 3" / "Created by Dev"
 * - "Created by you on Oct 20" / "Created by you"
 * - "Created in Relay docs on Dec 3" / "Created in Relay docs"
 */
export function formatBotCreator(
  bot: Pick<BotView, 'createdBy' | 'createdAt'>,
  botsById: Readonly<Record<string, Pick<BotView, 'name'>>>,
  t: TFunction<'bots'>,
  locale: string,
  options: { includeDate?: boolean; now?: number } = {},
): string | null {
  const { includeDate = true, now = Date.now() } = options
  const origin = bot.createdBy
  const at = origin && origin.at > 0 ? origin.at : bot.createdAt > 0 ? bot.createdAt : 0
  const date = includeDate && at > 0 ? formatBotShortDate(at, locale, now) : null

  if (origin?.kind === 'bot') {
    const name = (origin.botId ? botsById[origin.botId]?.name : undefined) ?? origin.botName
    if (name) {
      return date
        ? t('provenance.createdByOn', { name, date })
        : t('provenance.createdBy', { name })
    }
  }

  if (origin?.kind === 'session') {
    if (origin.sessionTitle) {
      return date
        ? t('provenance.createdInSessionOn', { title: origin.sessionTitle, date })
        : t('provenance.createdInSession', { title: origin.sessionTitle })
    }
    return date
      ? t('provenance.createdInUnnamedSessionOn', { date })
      : t('provenance.createdInUnnamedSession')
  }

  if (includeDate && !date) return null
  return date ? t('provenance.createdByYouOn', { date }) : t('provenance.createdByYou')
}

/** Subline shown for each Bot inside the 30-day idle review dialog. */
export function formatIdleBotSubline(
  bot: Pick<BotView, 'createdBy' | 'createdAt' | 'lastWorkAt' | 'lastActivityAt'>,
  botsById: Readonly<Record<string, Pick<BotView, 'name'>>>,
  t: TFunction<'bots'>,
  locale: string,
  now = Date.now(),
): string {
  const lastWork = botLastWorkAt(bot)
  if (lastWork !== null) {
    const lastDate = formatBotShortDate(lastWork, locale, now)
    const creator = formatBotCreator(bot, botsById, t, locale, { includeDate: false, now })
    const workPart = t('idle.lastWork', { date: lastDate })
    return creator ? `${workPart} · ${creator}` : workPart
  }
  const creator = formatBotCreator(bot, botsById, t, locale, { includeDate: true, now })
  const neverPart = t('idle.neverWorked')
  return creator ? `${neverPart} · ${creator}` : neverPart
}
