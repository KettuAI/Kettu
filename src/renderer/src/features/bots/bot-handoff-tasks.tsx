import type { BotView } from '@shared/bots'
import { HandoffTaskRow } from './bot-handoff-task-row'
import type { BotTaskExtra } from './bot-task-extras'

/**
 * The jobs `bot` handed to other Bots, and the jobs those passed on, while they run: rows of its
 * Tasks marked with the Bot doing them. Jobs handed to `bot` itself are its own work already.
 */
export function handoffTaskRows(bot: BotView): BotTaskExtra[] {
  return (bot.handoffs ?? [])
    .filter((handoff) => handoff.status === 'running' && handoff.toBotId !== bot.id)
    .map((handoff) => ({
      key: `handoff:${handoff.id}`,
      group: 'running' as const,
      at: handoff.createdAt,
      chatSessionId: handoff.fromBotId === bot.id ? handoff.fromSessionId : null,
      node: <HandoffTaskRow key={handoff.id} bot={bot} handoff={handoff} />,
    }))
}
