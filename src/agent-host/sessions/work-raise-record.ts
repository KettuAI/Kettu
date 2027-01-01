// What a Bot's work session keeps while its work is being raised.

import type { AgentId } from '@shared/agents'
import { isBotGrantLevel, type BotGrantLevel } from '@shared/bots'

/**
 * The level of the work before, and what its session ran with then. While it is kept, the session
 * runs no message before it is back at that level.
 */
export interface BotWorkRaiseRecord {
  level: BotGrantLevel
  agentId: AgentId
  mode: string | null
}

/** A stored session's `botWorkRaise`. */
export function workRaiseFields(value: unknown): { botWorkRaise?: BotWorkRaiseRecord } {
  if (typeof value !== 'object' || value === null) return {}
  const { level, agentId, mode } = value as Record<string, unknown>
  if (!isBotGrantLevel(level) || typeof agentId !== 'string') return {}
  const ran = { agentId: agentId as AgentId, mode: typeof mode === 'string' ? mode : null }
  return { botWorkRaise: { level, ...ran } }
}
