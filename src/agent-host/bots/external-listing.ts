// What other agents get to know of the user's external Bots: that they are there and take jobs.
// The account's conversations are the user's own, so neither they nor their sessions are listed.

import type { BotView } from '@shared/bots'
import { EXTERNAL_NAMES } from '@shared/external-bots'

const HOW =
  "It is the user's own account at another service. Hand it a job with handoff_to_bot: the account " +
  'gets exactly your text and contextSummary, so put everything it needs in them. Its answer comes ' +
  'back; its other conversations are not readable, and it cannot use tools or files here.'

/** The Bots as `list_bots` names them, with only the names of external ones. */
export function listedBots(bots: readonly BotView[]): object[] {
  return bots.map((bot) => (bot.external ? externalBot(bot) : bot))
}

export function externalBot(bot: BotView): Record<string, unknown> {
  return {
    id: bot.id,
    handle: bot.handle,
    name: bot.name,
    description: bot.description,
    service: bot.external && EXTERNAL_NAMES[bot.external.provider],
    takesJobs: !bot.paused && (bot.externalState?.state ?? 'ready') === 'ready',
    how: HOW,
  }
}

export function externalBotLine(bot: BotView): string {
  const { service, takesJobs, description } = externalBot(bot)
  const fields = [`@${bot.handle}`, `id=${bot.id}`, `service=${String(service)}`]
  if (!takesJobs) fields.push('takes no jobs now')
  const about = description ? ` ${String(description)}` : ''
  return `- ${bot.name} (${fields.join(', ')}):${about} ${HOW}`
}
