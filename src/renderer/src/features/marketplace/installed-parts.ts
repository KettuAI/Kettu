// Small things several parts of Installed ask for.

import type { InstalledAvatarPack } from '@shared/avatar-packs'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import { chooseTheme } from '@renderer/stores/themes'
import type { ThingRead } from './computer-things'
import { isLinked } from './service-site'
import type { MarketDeed } from './market-ui'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useHostScope } from '@renderer/stores/host-scope'
import { useAgentName } from './hooks'
import { buildAgentImportSummary, type AgentImportSummary } from './import-model'

/** Puts a theme on the whole app; a failure says why. */
export function wearTheme(id: string): void {
  chooseTheme(id).catch((error: unknown) =>
    toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

/** How many Bots wear one of a pack's characters. */
export function usePackUsers(pack: InstalledAvatarPack): number {
  return useBotsStore(
    (s) =>
      Object.values(s.byId).filter(
        (bot) => bot.avatar.kind === 'pack' && bot.avatar.packId === pack.id,
      ).length,
  )
}

/** Names one after another, with the comma of the language alone. */
export const nameList = (names: readonly string[]): string =>
  new Intl.ListFormat(currentLocale(), { style: 'narrow' }).format(names)

/** What putting a thing on a computer is called: a server elsewhere is connected to, not installed. */
export function deedOf(read: ThingRead | null): Extract<MarketDeed, 'get' | 'link'> {
  return read?.source.kind === 'mcp' && isLinked(read.source.server.spec) ? 'link' : 'get'
}

/** What could be imported on the computer shown; empty until its folders were read. */
export function useFoundElsewhere(): AgentImportSummary {
  const { t } = useTranslation('marketplace')
  const { useMarketplaceStore, useSettingsStore } = useHostScope()
  const agentName = useAgentName()
  const discovery = useMarketplaceStore((s) => s.discovery)
  const own = useMarketplaceStore((s) => s.skills?.own)
  const kept = useSettingsStore((s) => s.settings.marketplace.skills)
  const locale = currentLocale()
  return useMemo(
    () => buildAgentImportSummary(discovery, own, kept, agentName, t('mcp.project'), locale),
    [discovery, own, kept, agentName, t, locale],
  )
}
