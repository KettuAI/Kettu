import { harnessOf, type AgentId } from '@shared/thread'

/** Whether Kettu reads this agent's requests to its model, for the Requests pane. */
export function readsModelRequests(agentId: AgentId | undefined): boolean {
  // DeepSeek Harness 与 ZCode 独立 CLI 不产 Kettu 可读的模型请求原始日志。
  if (agentId === undefined) return false
  const harness = harnessOf(agentId)
  return harness !== 'deepseek' && harness !== 'zcode'
}
