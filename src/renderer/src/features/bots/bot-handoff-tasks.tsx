import type { BotView } from '@shared/bots'
import { HandoffTaskRow } from './bot-handoff-task-row'
import type { BotTaskExtra } from './bot-task-extras'

/**
 * The jobs `bot` handed to other Bots, and the jobs those passed on: rows of its Tasks marked with
 * the Bot doing them, under Working while they run and with what is done once they end. Jobs
 * handed to `bot` itself are its own work already.
 */
export function handoffTaskRows(bot: BotView): BotTaskExtra[] {
  return (bot.handoffs ?? [])
    .filter((handoff) => handoff.toBotId !== bot.id)
    .map((handoff) => ({
      key: `handoff:${handoff.id}`,
      group: handoff.status === 'running' ? ('running' as const) : ('done' as const),
      at: handoff.status === 'running' ? handoff.createdAt : (handoff.endedAt ?? handoff.createdAt),
      chatSessionId: handoff.fromBotId === bot.id ? handoff.fromSessionId : null,
      node: <HandoffTaskRow key={handoff.id} bot={bot} handoff={handoff} />,
    }))
}
