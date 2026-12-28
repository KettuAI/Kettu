// The agents and roles `list_agents` gives, of this computer or of another one.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { AgentLimitWindows } from '@shared/host-dispatch'
import type { AgentId } from '@shared/thread'
import type { OfferedServiceTier } from '../started-options'
import { limitOutput, limitText, modelsText, result, type ListAgentModel } from './text'
import type { ToolAgentStatus } from './types'

/** What `list_agents` answers, as text and as data. */
export function agentListText(
  listed: {
    id: AgentId
    name: string
    harness: string
    is_you: boolean
    status: ToolAgentStatus
    modes: { id: string; name: string; description: string }[]
    models: ListAgentModel[] | null
    efforts: string[] | null
    service_tiers?: OfferedServiceTier[] | null
  }[],
  roles: {
    id: string
    name: string
    description: string
    agent?: string
    model?: string
    effort?: string
  }[],
  options: { hostLabel?: string; limits?: AgentLimitWindows; note: string | null },
): CallToolResult {
  const { hostLabel, note } = options
  const agents = listed.map((item) => {
    const windows = options.limits?.[item.id]
    return windows ? { ...item, limits: windows.map(limitOutput) } : item
  })
  const roleLines = roles.map((role) => {
    const details = [
      role.description || null,
      role.agent ? `agent: ${role.agent}` : null,
      role.model ? `model: ${role.model}` : null,
      role.effort ? `effort: ${role.effort}` : null,
    ].filter((part): part is string => part !== null)
    return details.length > 0
      ? `${role.id}: ${role.name} (${details.join('; ')})`
      : `${role.id}: ${role.name}`
  })
  const where = hostLabel ? ` on "${hostLabel}"` : ' here'
  const text =
    agents.length === 0
      ? `No agent can be started${where}.`
      : agents
          .map(
            (item) =>
              `${item.id}: ${item.name} (${item.harness}), ${item.status}` +
              (item.is_you ? ', current account (used when agent is omitted)' : '') +
              (item.modes.length > 0 ? `; modes ${item.modes.map((m) => m.id).join(', ')}` : '') +
              (item.models
                ? `; models ${modelsText(item.models)}`
                : item.efforts
                  ? `; efforts ${item.efforts.join(', ')}`
                  : '') +
              (item.service_tiers && item.service_tiers.length > 0
                ? `; service_tiers ${item.service_tiers
                    .map((tier) => (tier.name !== tier.id ? `${tier.id} (${tier.name})` : tier.id))
                    .join(', ')}`
                : '') +
              ('limits' in item ? `; limits ${item.limits.map(limitText).join(', ')}` : ''),
          )
          .join('\n')
  const header = hostLabel ? `Agents on "${hostLabel}":\n${text}` : text
  const body = roleLines.length > 0 ? `${header}\nRoles:\n${roleLines.join('\n')}` : header
  return result(note ? `${body}\n${note}` : body, {
    agents,
    roles,
    ...(note ? { limits_note: note } : {}),
  })
}
