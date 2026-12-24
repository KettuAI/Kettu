// What an agent installs in a Bot's session goes to that Bot alone, unless the user asked for every
// session: the item is kept in the library for no agent, and the Bot's list names it.

import {
  botToolTitle,
  findBotTool,
  type BotToolFields,
  type BotToolItem,
  type BotToolReceipt,
  type BotToolRef,
  type BotToolsEdit,
} from '@shared/bot-tools'
import type { SessionRecord } from '../storage'

export type BotAddTarget = Pick<BotToolReceipt, 'id' | 'name'>

/** The argument `install_extension` and `add_mcp_server` take in a Bot's session. */
export const EVERYONE_ARG = {
  type: 'boolean',
  description:
    "In a Kettu Bot's session it is for that Bot alone; pass true only when the user asked for " +
    'every session to get it. Elsewhere it changes nothing.',
}

export interface BotAddsDeps {
  record(sessionId: string): SessionRecord | undefined
  botAbove(record: SessionRecord): SessionRecord | null
  /** Whether the turn that runs was set off by someone else's text. */
  fromOutside(sessionId: string): boolean
  /** A Bot of this computer. */
  bot(botId: string): (BotToolFields & { id: string; name: string }) | undefined
  change(botId: string, edit: BotToolsEdit): Promise<unknown>
  /** Takes an item off the computer, unless another Bot or an ordinary session has it. */
  uninstall(item: BotToolItem): Promise<void>
}

export class BotAdds {
  constructor(private readonly deps: BotAddsDeps) {}

  /** The Bot an install in the session is for; null when it is for every session. Throws why not. */
  targetOf(sessionId: string, everyone: boolean): BotAddTarget | null {
    const record = this.deps.record(sessionId)
    if (!record) return null
    const owner = this.deps.botAbove(record)
    if (!owner?.bot && !record.remoteStartedBy?.tools) return null
    if (this.deps.fromOutside(sessionId)) {
      throw new Error(
        "work that came from outside cannot change a Bot's skills or MCP servers; the user can " +
          'ask for it in the Bot’s own chat',
      )
    }
    if (everyone) return null
    const bot = owner?.bot && !owner.botTools ? this.deps.bot(owner.bot.botId) : undefined
    if (!bot) {
      throw new Error(
        'this work belongs to a Bot of another computer, whose skills and MCP servers are changed ' +
          "in the Bot's own chat there; report it back instead",
      )
    }
    return { id: bot.id, name: bot.name }
  }

  has(target: BotAddTarget, tool: BotToolItem): boolean {
    const list = this.deps.bot(target.id)?.ownTools ?? []
    return list.some((item) => item.kind === tool.kind && findBotTool(item, [tool]) !== null)
  }

  async give(target: BotAddTarget, item: BotToolItem): Promise<void> {
    await this.deps.change(target.id, { put: [item] })
  }

  /** Undo on the line of an install for one Bot. */
  async undo(bot: BotToolReceipt, tool: BotToolRef): Promise<void> {
    const item = this.deps
      .bot(bot.id)
      ?.ownTools?.find((own) => own.kind === tool.kind && own.id === tool.id)
    if (!item) throw new Error(`${bot.name} no longer has it`)
    await this.deps.change(bot.id, { remove: [tool] })
    if (!bot.had) await this.deps.uninstall(item)
  }
}

/** The words of a result, for the agent. */
export function givenText(target: BotAddTarget, item: BotToolItem, had: boolean): string {
  return (
    `${had ? '' : 'Installed. '}${botToolTitle(item)} is now for the Bot "${target.name}" alone, ` +
    'from the next message on; the user can undo this from the thread.'
  )
}
