// Whether an agent may run a Bot.

import type { AgentStatus } from '@shared/agent-host'
import type { AgentId } from '@shared/agents'
import type { BotChangeFailReason } from '@shared/bots'
import { holdingLimit, modelOptionForValue } from '@shared/plan-limits'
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
  if (!agent || agent.limits.length === 0) return null
  const configured = typeof model === 'string' && model.trim() !== '' ? model.trim() : null
  const targetModel = configured ? modelOptionForValue(modelOption, configured) : modelOption
  // 跳过已开启按量付费兜底的窗口；holdingLimit 会按模型池过滤并自动忽略已过重置时间的过期窗口。
  const eligible = agent.limits.filter((limit) => !limit.extraUsage)
  const held = holdingLimit(eligible, targetModel, now)
  if (!held) return null
  const { limit } = held
  const percent = typeof limit.usedPercent === 'number' ? Math.round(limit.usedPercent) : 100
  return `${agent.name} (${limit.label}: ${percent}%)`
}

/** Verifies that the chosen agent is enabled and supports HTTP MCP required by Bots. */
export function assertBotAgentUsable(
  agentId: AgentId,
  agents: readonly AgentStatus[],
  settings: HostSettings,
): void {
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
