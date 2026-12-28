// Bot wrapper around the shared unified Agent + Model picker: filters the rail to agents
// that can run a Bot on its home host while keeping the Bot's current agent visible.

import { useMemo } from 'react'
import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { AgentModelPicker as SharedAgentModelPicker } from '@renderer/features/agents/agent-model-picker'
import type { BotAgentChoice } from '@renderer/lib/bot-ui-state'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotAgentChoices } from './bot-page-model'

/** What a Bot runs: the agent, its model and effort (null for the agent's own default). */
export type AgentChoice = BotAgentChoice

/** The rail's agents: the Bot's own stays listed whatever its state, so it always shows. */
function useRailAgents(hostId: string | null, current: AgentId): AgentStatus[] {
  const listed = useBotAgentChoices(hostId)
  const own = useAgentsStore((s) => agentsOn(s, hostId).byId[current])
  return useMemo(
    () => (own && !listed.some((a) => a.id === own.id) ? [own, ...listed] : listed),
    [own, listed],
  )
}

export function AgentModelPicker({
  hostId,
  value,
  owner,
  onChange,
  allowServiceTier = false,
  side = 'top',
  align = 'end',
  className,
}: {
  /** The Bot's home host, null for this computer. */
  hostId: string | null
  value: AgentChoice
  /** Whose agent this is, as the picker names it: "Pick a model to switch Dev to Codex". */
  owner: string
  onChange: (next: AgentChoice) => void
  /** Expose per-chat speed tier / Fast Mode toggle when the selected agent and model support it. */
  allowServiceTier?: boolean
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  className?: string
}) {
  const agents = useRailAgents(hostId, value.agentId)
  return (
    <SharedAgentModelPicker
      surface="bot"
      hostId={hostId}
      agentId={value.agentId}
      agents={agents}
      botChoice={value}
      allowServiceTier={allowServiceTier}
      owner={owner}
      onBotChange={onChange}
      side={side}
      align={align}
      className={className}
    />
  )
}
