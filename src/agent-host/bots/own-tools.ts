// The follow-ups of a change to a Bot's own skills and servers: its open sessions hear of it, and
// the computer's library takes what the Bot was given or let go of.

import type { BotToolFields, BotToolsEdit } from '@shared/bot-tools'
import type { Bot } from '@shared/bots'
import type { BotManagerDeps } from './manager-deps'

export class BotOwnTools {
  /** The list and switch of each Bot its open sessions last heard of. */
  private readonly told = new Map<string, string>()

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'toolsGiven' | 'releaseTools' | 'log' | 'sessions'>,
    private readonly bots: ReadonlyMap<string, Bot>,
  ) {}

  /** What every Bot of this computer has of its own. */
  all(): BotToolFields[] {
    return [...this.bots.values()]
  }

  changed(bot: Bot): void {
    const tools = JSON.stringify([bot.ownTools, bot.installedTools])
    if ((this.told.get(bot.id) ?? '[null,null]') === tools) return
    this.told.set(bot.id, tools)
    this.deps.sessions.botToolsChanged?.()
  }

  async edited(before: Bot, edit: BotToolsEdit): Promise<void> {
    if (edit.put?.length) await this.deps.toolsGiven?.(edit.put)
    if (!edit.uninstall || !edit.remove?.length) return
    const gone = (before.ownTools ?? []).filter((item) =>
      edit.remove!.some((ref) => ref.kind === item.kind && ref.id === item.id),
    )
    await this.deps.releaseTools?.(gone, this.all())
  }

  /** A Bot is gone from this computer; one that was deleted, not moved, lets go of its items. */
  async removed(bot: Bot, deleted: boolean): Promise<void> {
    this.told.delete(bot.id)
    if (!deleted || !bot.ownTools) return
    await this.deps.releaseTools?.(bot.ownTools, this.all()).catch((error: unknown) => {
      this.deps.log('warn', `Could not uninstall what Bot ${bot.id} had: ${String(error)}`)
    })
  }
}
