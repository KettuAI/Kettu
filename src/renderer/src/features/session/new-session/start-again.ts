import type { AgentId } from '@shared/thread'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { clearFirstRead } from './prepared'

/**
 * Starts agents that failed to start once more. `agents.retry` alone only lets the next session
 * start them, so nothing would be known of them until then; the first read of their options does
 * start them. One whose options are cached waits for its next session.
 */
export async function startAgain(
  hostId: string | null,
  agentIds: readonly AgentId[],
): Promise<void> {
  await Promise.all(
    agentIds.map(async (agentId) => {
      clearFirstRead(hostId, agentId)
      try {
        await hostAt(hostId, 'agents.retry', { agentId })
        await hostAt(hostId, 'agents.readFirstOptions', { agentId })
      } catch (error) {
        console.warn(`Could not start ${agentId}: ${errorMessage(error)}`)
      }
    }),
  )
}
