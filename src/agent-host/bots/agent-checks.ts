// Whether an agent may run a Bot.

import type { AgentStatus } from '@shared/agent-host'
import { isExternalAgent, type AgentId } from '@shared/agents'
import type { BotChangeFailReason } from '@shared/bots'
import { unattendedLimits } from '@shared/plan-limits'
import type { HostSettings } from '@shared/settings'
import type { ConfigOption } from '@shared/thread'
import { HostError, invalidParams } from '../errors'

/** 检查本地 Agent 目标模型所受约束的套餐窗口是否已达 90% 无人值守保护阈值。 */
export function highPlanUsage(
  agent: AgentStatus | undefined,
  modelOption: ConfigOption | undefined,
  model: string | null | undefined,
  now: number,
): string | null {
  if (!agent) return null
  const limit = unattendedLimits(agent.limits, modelOption, model, now)[0]
  if (!limit) return null
  const percent = typeof limit.usedPercent === 'number' ? Math.round(limit.usedPercent) : 100
  return `${agent.name} (${limit.label}: ${percent}%)`
}

/** Verifies that the chosen agent is enabled and supports HTTP MCP required by Bots. */
export function assertBotAgentUsable(
  agentId: AgentId,
  agents: readonly AgentStatus[],
  settings: HostSettings,
): void {
  if (isExternalAgent(agentId)) {
    throw botChangeError(
      'agent_unusable',
      invalidParams('An external account only answers as its own Bot.'),
    )
  }
  if (settings.disabledAgents.includes(agentId)) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(`Agent ${agentId} is disabled in Settings.`),
    )
  }
  if (settings.mcp.kettu.off.includes(agentId)) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(`Kettu MCP server is turned off for ${agentId}. Enable it to run a Bot.`),
    )
  }
  const status = agents.find((a) => a.id === agentId)
  if (status && status.capabilities.mcpHttp === false) {
    throw botChangeError(
      'agent_unusable',
      invalidParams(`Agent ${status.name} does not support MCP over HTTP required by Bots.`),
    )
  }
}

/** Tags a refused Bot change with why, so a change card can say it in the user's language. */
export function botChangeError(reason: BotChangeFailReason, error: HostError): HostError {
  return new HostError(error.code, error.message, { reason })
}
