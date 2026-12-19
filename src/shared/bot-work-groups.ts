/**
 * Bot work in a project's sidebar list: once a project lists two or more work sessions of one Bot,
 * they fold into one row for the Bot, which opens to show them.
 */

/** The fewest work sessions of one Bot in a project that fold into a group row. */
export const BOT_WORK_GROUP_MIN = 2

/** The key of a project's group row for one Bot: the row's id and its entry in `expandedParents`. */
export function botWorkGroupKey(botId: string, projectKey: string): string {
  return `bot-work:${botId}:${projectKey}`
}

/** The fields that tell a Bot's work session from any other session. */
export interface BotWorkOwned {
  origin?: string
  bot?: { botId: string } | null
}

/** The Bot a work session belongs to, null for any other session. */
export function botWorkBotId(summary: BotWorkOwned): string | null {
  return summary.origin === 'bot_work' && summary.bot?.botId ? summary.bot.botId : null
}

/**
 * The items that fold into a group row, by Bot: those of each Bot that has enough in the list, in
 * the order given. Items of a Bot with fewer, and items that are no Bot's work, are left out.
 */
export function botWorkGroups<T>(
  items: readonly T[],
  botIdOf: (item: T) => string | null,
): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const botId = botIdOf(item)
    if (!botId) continue
    const group = groups.get(botId)
    if (group) group.push(item)
    else groups.set(botId, [item])
  }
  for (const [botId, group] of groups) {
    if (group.length < BOT_WORK_GROUP_MIN) groups.delete(botId)
  }
  return groups
}
