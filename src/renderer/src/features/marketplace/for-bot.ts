// Installs made for one Bot alone: what they put in the library goes to no session by itself, and
// the Bot's own list names it. Also what a Marketplace uninstall takes off the Bots' lists.

import type { BotToolItem, BotToolKind } from '@shared/bot-tools'
import { botsWithTool } from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useBotsStore } from '@renderer/stores/bots'
import type { HostScope } from '@renderer/stores/host-scope'

const t = i18n.getFixedT(null, 'bots')

/** The Bots that live on a computer, where its Kettu knows Bots have tools of their own. */
export function botsHere(
  state: Pick<ReturnType<typeof useBotsStore.getState>, 'byId' | 'homes'>,
  hostId: string | null,
): BotView[] {
  return Object.values(state.byId).filter(
    (bot) => (state.homes[bot.id] ?? null) === hostId && bot.ownTools !== undefined,
  )
}

/** Puts items on the list of the Bot this scope installs for. */
export async function giveToBot(scope: HostScope, put: BotToolItem[]): Promise<void> {
  if (!scope.forBot || put.length === 0) return
  await useBotsStore.getState().update(scope.forBot.id, { toolsEdit: { put } })
}

/** The line every install for one Bot ends with. */
export function readyForBot(scope: HostScope, item: BotToolItem, undo?: () => Promise<void>): void {
  const bot = scope.forBot
  if (!bot) return
  const takeBack = async () => {
    try {
      const remove = [{ kind: item.kind, id: item.id }]
      await useBotsStore.getState().update(bot.id, { toolsEdit: { remove } })
      await undo?.()
    } catch (e) {
      toast(errorMessage(e), undefined, { tone: 'warning' })
    }
  }
  toast(
    t('tools.added', { name: item.title ?? item.name }),
    { label: t('tools.undo'), onClick: () => void takeBack() },
    { tone: 'success', description: t('tools.onlyFor', { name: bot.name }) },
  )
}

/** Takes an uninstalled item off every Bot's list; the answer puts it back on them. */
export async function takeFromBots(
  scope: HostScope,
  kind: BotToolKind,
  kept: MarketServer | MarketSkill,
): Promise<() => Promise<void>> {
  const { update } = useBotsStore.getState()
  const had = botsWithTool(botsHere(useBotsStore.getState(), scope.hostId), kind, kept).map(
    (bot) => ({
      id: bot.id,
      items: (bot.ownTools ?? []).filter(
        (item) =>
          item.kind === kind &&
          (item.id === kept.id || (item.name === kept.name && item.source === kept.source)),
      ),
    }),
  )
  await Promise.all(had.map(({ id, items }) => update(id, { toolsEdit: { remove: items } })))
  return async () => {
    await Promise.all(had.map(({ id, items }) => update(id, { toolsEdit: { put: items } })))
  }
}
