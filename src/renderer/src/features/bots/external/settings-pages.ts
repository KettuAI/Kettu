// Which pages the settings of an external Bot have, and what they are called.

import { useTranslation } from 'react-i18next'
import type { BotSettingsPageId } from '@shared/bot-settings-sections'
import type { BotView } from '@shared/bots'
import { EXTERNAL_NAMES } from '@shared/external-bots'

export const EXTERNAL_SETTINGS_GROUPS = [
  ['role', 'agent'],
  ['bots'],
  ['notifications', 'computer', 'lifecycle'],
] as const satisfies readonly (readonly BotSettingsPageId[])[]

export type ExternalSettingsPageId = (typeof EXTERNAL_SETTINGS_GROUPS)[number][number]

/** The page to show for one asked for, which an external Bot may not have. */
export function externalSettingsPage(page: BotSettingsPageId): ExternalSettingsPageId {
  return EXTERNAL_SETTINGS_GROUPS.flat().find((one) => one === page) ?? 'role'
}

/** A page's head: what the left list calls it and the line under its title. */
export function useExternalSettingsText(
  bot: BotView | undefined,
): (page: ExternalSettingsPageId) => { title: string; sub: string } {
  const { t } = useTranslation('bots')
  return (page) => ({
    title: t(
      page === 'agent' || page === 'lifecycle'
        ? `external.settings.pages.${page}`
        : `manage.pages.${page}`,
    ),
    sub: t(`external.settings.subs.${page}`, {
      name: bot?.name,
      service: bot?.external && EXTERNAL_NAMES[bot.external.provider],
    }),
  })
}
