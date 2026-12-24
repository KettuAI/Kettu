// The Bots of the computer the Marketplace shows, and those an item is on the list of.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Robot01Icon } from '@hugeicons/core-free-icons'
import { botsWithTool, isForChosenBots, type BotToolKind } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { botsHere } from './for-bot'
import type { RemovedRow } from './uninstall-parts'

export function useBotsHere(): BotView[] {
  const { hostId } = useHostScope()
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  return useMemo(() => botsHere({ byId, homes }, hostId), [byId, homes, hostId])
}

export function useBotsOf(kind: BotToolKind, item: MarketServer | MarketSkill): BotView[] {
  const bots = useBotsHere()
  return useMemo(() => botsWithTool(bots, kind, item), [bots, kind, item])
}

/** Who can use an item, in the words of its menu. */
export function useWhoCanUse(kind: BotToolKind, item: MarketServer | MarketSkill): string {
  const { t } = useTranslation('bots')
  const having = useBotsOf(kind, item)
  if (!isForChosenBots(item)) return t('tools.who.all')
  if (having.length === 0) return t('tools.who.none')
  return having.length === 1
    ? t('tools.who.one', { name: having[0]!.name })
    : t('tools.who.many', { count: having.length })
}

/** The Bots that lose the item, on one row; none without one. */
export function useBotRow(kind: BotToolKind, item: MarketServer | MarketSkill): RemovedRow[] {
  const { t } = useTranslation(['marketplace', 'bots'])
  const names = useBotsOf(kind, item).map((bot) => bot.name)
  if (names.length === 0) return []
  const row = { key: 'bots', icon: Robot01Icon }
  if (names.length > 2) {
    const title = t('marketplace:get.uninstall.botsLose', { count: names.length })
    return [{ ...row, title, note: names.join(t('bots:delete.sep')) }]
  }
  const [name, other] = names
  const title =
    other === undefined
      ? t('marketplace:get.uninstall.botLoses', { name })
      : t('marketplace:get.uninstall.twoBotsLose', { name, other })
  return [{ ...row, title }]
}
