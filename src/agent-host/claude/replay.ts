// A session's stored history, replayed into its target and its subagents' own.

import { paced, type PaceOptions } from '../replay-pace'
import { ClaudeMapper, type Delivery } from './mapper'
import type { StoredMessage } from './sdk'

export interface ClaudeReplayHost {
  readonly sessionId: string
  readonly cwd: string
  readonly plans: string | null
  readonly mapper: ClaudeMapper
  deliver(delivery: Delivery): void
  /** Learns that a subagent runs under the session. */
  child(taskId: string): void
  /** A subagent's own history. */
  subagentMessages(taskId: string): Promise<StoredMessage[]>
  log(level: 'warn', message: string): void
}

export async function replayHistory(
  host: ClaudeReplayHost,
  history: readonly StoredMessage[],
  pace: PaceOptions,
): Promise<void> {
  const replay = async (batches: Iterable<Delivery[]>): Promise<void> => {
    // Every message is read before the first is mapped, since a call's row needs its result.
    const deliveries: Delivery[] = []
    await paced(batches, (batch) => void deliveries.push(...batch), pace)
    await paced(deliveries, (delivery) => host.deliver(delivery), pace)
  }
  await replay(host.mapper.replayBatches(history))
  // Each subagent's history is its own, replayed into its session after its parent's.
  for (const child of host.mapper.replayed) {
    host.child(child.taskId)
    const messages = await host.subagentMessages(child.taskId).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      host.log('warn', `Could not read subagent ${child.taskId}: ${reason}`)
      return []
    })
    const mapper = new ClaudeMapper(child.taskId, host.cwd, undefined, host.plans)
    const prompter = { parentId: host.sessionId, messageId: child.toolUseId }
    await replay(mapper.replayBatches(messages, prompter))
  }
}
