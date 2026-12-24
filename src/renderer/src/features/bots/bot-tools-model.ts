// What the skills and MCP page shows of a Bot: its list against the computer's library.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  carriesTool,
  findBotTool,
  isForChosenBots,
  uninstalledWith,
  type BotToolItem,
  type BotToolKind,
} from '@shared/bot-tools'
import type { BotView } from '@shared/bots'
import { displayTitle, type MarketServer, type MarketSkill } from '@shared/marketplace'
import { summarizeListDescription } from '@shared/marketplace-discover'
import type { TileSubject } from '@renderer/features/marketplace/tile-art'
import { serverSubject, skillSubject } from '@renderer/features/marketplace/tile-art'
import { useInstalledText } from '@renderer/features/marketplace/use-item-text'
import { catalogEntry, fromKept } from '@renderer/features/marketplace/model'
import { useBotsStore } from '@renderer/stores/bots'
import { scopeOfHost, useHostScope, type HostScope } from '@renderer/stores/host-scope'

/** The Marketplace of the computer a Bot lives on, with every install made for the Bot alone. */
export function useBotMarket(bot: Pick<BotView, 'id' | 'name'>, home: string | null): HostScope {
  const { id, name } = bot
  return useMemo(() => ({ ...scopeOfHost(home), forBot: { id, name } }), [home, id, name])
}

/** Reads what the page needs of the Marketplace, as opening the Marketplace does. */
export function useMarketVisit(scope: HostScope): void {
  const { useMarketplaceStore } = scope
  useEffect(() => {
    const store = useMarketplaceStore.getState()
    store.visit()
    store.visitAuxiliary({ installed: true })
  }, [useMarketplaceStore])
}

export type KeptTool = { kind: 'skill'; kept: MarketSkill } | { kind: 'mcp'; kept: MarketServer }

export interface ToolText {
  title: string
  line: string
  subject: TileSubject
}

/** The name, line and tile of an item of the library. */
export function useKeptToolText(): (tool: KeptTool) => ToolText {
  const { t } = useTranslation('bots')
  const scope = useHostScope()
  const texts = useInstalledText()
  // Read again as the catalog arrives.
  scope.useMarketplaceStore((s) => s.catalog)
  return (tool) => {
    if (tool.kind === 'skill') {
      const text = texts.skill(tool.kept)
      return {
        title: text.name,
        line: summarizeListDescription(text.description) ?? t('tools.skillOnly'),
        subject: skillSubject(tool.kept.name),
      }
    }
    const listing = catalogEntry(scope, tool.kept.id) ?? fromKept(tool.kept)
    const text = texts.server(tool.kept)
    const line = summarizeListDescription(text.description || listing.description)
    return {
      title: text.name,
      line: line ? t('tools.mcpLine', { text: line }) : t('tools.mcpOnly'),
      subject: serverSubject({
        id: tool.kept.id,
        name: tool.kept.title,
        brand: listing.brand,
        spec: tool.kept.spec,
        official: listing.official,
      }),
    }
  }
}

/** The name and tile of a listed item the computer does not have. */
export function missingToolText(item: BotToolItem): Omit<ToolText, 'line'> {
  const title = item.title ?? displayTitle(item.name)
  return {
    title,
    subject:
      item.kind === 'skill'
        ? skillSubject(item.name)
        : serverSubject({ id: item.id, name: title, brand: null }),
  }
}

/** The library of the computer shown. */
export function useToolLibrary(): { mcp: MarketServer[]; skills: MarketSkill[]; loaded: boolean } {
  const { useSettingsStore } = useHostScope()
  const mcp = useSettingsStore((s) => s.settings.marketplace.mcp)
  const skills = useSettingsStore((s) => s.settings.marketplace.skills)
  const loaded = useSettingsStore((s) => s.loaded)
  return useMemo(() => ({ mcp, skills, loaded }), [mcp, skills, loaded])
}

export function keptTool(
  item: BotToolItem,
  library: { mcp: readonly MarketServer[]; skills: readonly MarketSkill[] },
): KeptTool | null {
  if (item.kind === 'skill') {
    const kept = findBotTool(item, library.skills)
    return kept && { kind: 'skill', kept }
  }
  const kept = findBotTool(item, library.mcp)
  return kept && { kind: 'mcp', kept }
}

export function allTools(library: {
  mcp: readonly MarketServer[]
  skills: readonly MarketSkill[]
}): KeptTool[] {
  return [
    ...library.skills.map((kept) => ({ kind: 'skill' as const, kept })),
    ...library.mcp.map((kept) => ({ kind: 'mcp' as const, kept })),
  ]
}

export const toolKey = (kind: BotToolKind, id: string): string => `${kind}:${id}`

/** Whether an ordinary session of the Bot's agent has the item. */
export function isForEveryone(tool: KeptTool, bot: Pick<BotView, 'agentId'>): boolean {
  return !isForChosenBots(tool.kept) && carriesTool(tool.kind, tool.kept, null, bot.agentId)
}

export type ToolOrigin = 'market' | 'computer' | 'folder' | 'manual' | 'self' | 'plugin'

/** Where an item of the list came from, as its row's end says. */
export function toolOrigin(item: BotToolItem): ToolOrigin {
  if (item.via) return item.via
  if (item.source === 'local') return 'folder'
  if (item.source === 'manual' || item.source === 'plugin') return item.source
  return 'market'
}

/** How many of its items leave the computer with a Bot that is deleted. */
export function useUninstalledWith(bot: BotView, home: string | null): number {
  const { useSettingsStore } = scopeOfHost(home)
  const library = useSettingsStore((s) => s.settings.marketplace)
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  return useMemo(() => {
    const others = Object.values(byId).filter(
      (other) => other.id !== bot.id && (homes[other.id] ?? null) === home,
    )
    return uninstalledWith(bot.ownTools ?? [], library, others).length
  }, [bot, byId, homes, home, library])
}
