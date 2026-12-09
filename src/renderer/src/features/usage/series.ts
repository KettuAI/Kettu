import { useCallback } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AgentId } from '@shared/thread'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { usageHosts, useUsageHost } from '@renderer/stores/usage'
import { agentColor } from './model'

/** 各 Agent 序列配色：按用量页当前筛选主机范围内的 Agent 顺序分配，切换设备时同步更新。 */
export function useAgentColor(): (agentId: AgentId) => string {
  // 订阅用量页设备筛选变化，避免受侧边栏全局主机切换影响。
  useUsageHost()
  const order = useAgentsStore(
    useShallow((s) => [...new Set(usageHosts().flatMap((hostId) => agentsOn(s, hostId).order))]),
  )
  return useCallback((agentId: AgentId) => agentColor(agentId, order), [order])
}

/** An agent's name on the first of the shown hosts that has it, or its harness's. */
export function usageAgentName(agentId: AgentId): string {
  const state = useAgentsStore.getState()
  for (const hostId of usageHosts()) {
    const name = agentsOn(state, hostId).byId[agentId]?.name
    if (name) return name
  }
  return agentName(agentId)
}
