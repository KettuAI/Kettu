import type { BotView } from '@shared/bots'
import { HandoffTaskRow } from './bot-handoff-task-row'
import type { BotTaskExtra } from './bot-task-extras'

/**
 * Active jobs `bot` handed to other Bots (and jobs those passed on) while they run; completed
 * outgoing handoffs are listed in Today by `resolveBotTodayTasks`, and failed outgoing handoffs
 * from today are listed in Not done by `resolveBotNotDoneTasks`. Jobs handed to `bot` itself are
 * its own work already.
 */
export function handoffTaskRows(bot: BotView): BotTaskExtra[] {
  return (bot.handoffs ?? [])
    .filter((handoff) => handoff.toBotId !== bot.id && handoff.status === 'running')
    .map((handoff) => ({
      key: `handoff:${handoff.id}`,
      group: 'running' as const,
      at: handoff.createdAt,
      chatSessionId: handoff.fromBotId === bot.id ? handoff.fromSessionId : null,
      node: <HandoffTaskRow key={handoff.id} bot={bot} handoff={handoff} />,
    }))
}
