// What a Bot's list does to the library of this computer: an item given while it is off comes on for
// the Bots that have it alone, and one let go of leaves once nobody else has it.

import {
  resolveBotTools,
  turnedOnForBots,
  uninstalledWith,
  type BotToolFields,
  type BotToolItem,
  type BotToolLibrary,
} from '@shared/bot-tools'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { ListEdit } from '@shared/settings'

export interface BotLibraryDeps {
  library(): BotToolLibrary
  change(patch: {
    skillsEdit?: ListEdit<MarketSkill>
    mcpEdit?: ListEdit<MarketServer>
  }): Promise<unknown>
}

export class BotLibrary {
  constructor(private readonly deps: BotLibraryDeps) {}

  async given(items: readonly BotToolItem[]): Promise<void> {
    const library = this.deps.library()
    const of = (kind: BotToolItem['kind']) => items.filter((item) => item.kind === kind)
    const skills = turnedOnForBots(of('skill'), library.skills)
    const mcp = turnedOnForBots(of('mcp'), library.mcp)
    if (skills.length + mcp.length === 0) return
    await this.deps.change({
      ...(skills.length > 0 ? { skillsEdit: { put: skills } } : {}),
      ...(mcp.length > 0 ? { mcpEdit: { put: mcp } } : {}),
    })
  }

  async released(
    items: readonly BotToolItem[],
    others: readonly BotToolFields[],
    /** Also one whose files may be nowhere else, as Undo of its install does. */
    files = false,
  ): Promise<void> {
    const library = this.deps.library()
    const gone = uninstalledWith(items, library, others, files)
    const { skills, mcp } = resolveBotTools({ items: gone, installed: false }, library)
    if (skills.size + mcp.size === 0) return
    await this.deps.change({
      ...(skills.size > 0 ? { skillsEdit: { remove: [...skills] } } : {}),
      ...(mcp.size > 0 ? { mcpEdit: { remove: [...mcp] } } : {}),
    })
  }
}
