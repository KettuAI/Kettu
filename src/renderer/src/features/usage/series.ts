import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { harnessOf, type AgentId } from '@shared/thread'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { usageHosts, useUsageHost, useUsageStore } from '@renderer/stores/usage'
import { agentColor } from './model'

/**
 * 各 Agent 序列配色：优先按当前用量页实际有用量的 Agent 顺序分配，避免 50+ 全局 Harness
 * 列表按 6 色取模导致同屏仅 2–3 个 Agent 就发生撞色；其余未入页的 Agent 再回退到主机顺序。
 */
export function useAgentColor(): (agentId: AgentId) => string {
  // 订阅用量页设备筛选变化，避免受侧边栏全局主机切换影响。
  useUsageHost()
  const pageAgents = useUsageStore((s) => s.page?.summary.agents)
  const hostOrder = useAgentsStore(
    useShallow((s) => [...new Set(usageHosts().flatMap((hostId) => agentsOn(s, hostId).order))]),
  )
  const order = useMemo(
    () =>
      pageAgents && pageAgents.length > 0 ? [...new Set([...pageAgents, ...hostOrder])] : hostOrder,
    [pageAgents, hostOrder],
  )
  return useCallback((agentId: AgentId) => agentColor(agentId, order), [order])
}

function addedAgentSlug(agentId: AgentId): string | null {
  const tilde = agentId.indexOf('~')
  return tilde >= 0 && tilde < agentId.length - 1 ? agentId.slice(tilde + 1) : null
}

/**
 * An agent's name on the first of the shown hosts that has it, or its harness's.
 * For removed/unlisted added instances (`<harness>~<slug>`), keep the slug visible so it is never
 * confused with the default instance of the same harness. When `peers` is provided and two distinct
 * agents share the exact same display name, disambiguate added instances with their slug.
 */
export function usageAgentName(agentId: AgentId, peers?: readonly AgentId[]): string {
  const state = useAgentsStore.getState()
  let resolved: string | null = null
  for (const hostId of usageHosts()) {
    const name = agentsOn(state, hostId).byId[agentId]?.name
    if (name) {
      resolved = name
      break
    }
  }
  const slug = addedAgentSlug(agentId)
  if (!resolved) {
    const fallback = agentName(agentId)
    // When an added instance is no longer present in live/settings lists, `agentName` falls back to
    // the bare harness name; append the slug so two distinct accounts never display identical names.
    if (slug && fallback === agentName(harnessOf(agentId))) {
      return `${fallback} (${slug})`
    }
    resolved = fallback
  }
  if (slug && peers && peers.length > 1) {
    const collides = peers.some(
      (other) => other !== agentId && usageAgentName(other) === resolved,
    )
    if (collides) return `${resolved} (${slug})`
  }
  return resolved
}
