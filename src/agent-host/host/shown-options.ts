// The options windows get for an agent whose permission modes are Kettu's own: they are the same in
// every session, so they can be chosen before the agent was used.

import type { AgentOptions } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import type { AgentId, ConfigOption } from '@shared/thread'
import { GROK_DEFAULT_MODE, grokModeOption } from '../acp/grok-access'
import { DEFAULT_OMP_MODE, ompModeOption } from '../acp/omp-access'

function kettuModeOption(agentId: AgentId): ConfigOption | null {
  switch (harnessOf(agentId)) {
    case 'omp':
      return ompModeOption(DEFAULT_OMP_MODE)
    case 'grok':
      return grokModeOption(GROK_DEFAULT_MODE)
    default:
      return null
  }
}

/**
 * The kept options, with Kettu's own modes for the agent when no session listed its modes yet. Null
 * when nothing is kept and its modes are not Kettu's.
 */
export function shownOptions(agentId: AgentId, kept: AgentOptions | null): AgentOptions | null {
  if (kept?.config.some((option) => option.category === 'mode')) return kept
  const mode = kettuModeOption(agentId)
  if (!mode) return kept
  // Nothing was read from the agent yet, so its options are still asked for.
  const entry = kept ?? { agentId, levels: {}, remembered: {}, observedAt: 0, provisional: true }
  return { ...entry, config: [mode, ...(kept?.config ?? [])] }
}
