import { create } from 'zustand'
import type { AgentId, SessionProviderView } from '@shared/thread'
import type { OptionValues } from '@renderer/stores/agent-options'

/** Target role selected for the next turn during a session switch. */
export interface PendingRoleChange {
  ref: string
  title: string
}

/** Another agent (or role) picked to take a session over from its next message, until that message goes. */
export interface PendingSwitch {
  agentId: AgentId
  /** The values chosen for it in the menu; the rest come from its remembered values. */
  values: OptionValues
  /** It reads the earlier conversation and summarizes it before carrying on. */
  summarize: boolean
  /** Target model provider across incompatible handoffs (null switches back to official sign-in). */
  provider?: SessionProviderView | null
  /** Target role for the next turn: omitted keeps the session role, object enters/switches, null exits. */
  role?: PendingRoleChange | null
  /** Title of the role being exited when `role === null`, shown in the pending switch strip. */
  prevRoleTitle?: string
}

interface AgentSwitchStore {
  /** By session id. */
  pending: Record<string, PendingSwitch>
}

export const useAgentSwitchStore = create<AgentSwitchStore>(() => ({ pending: {} }))

export function setPendingSwitch(sessionId: string, next: PendingSwitch | null): void {
  useAgentSwitchStore.setState((s) => {
    const pending = { ...s.pending }
    if (next) pending[sessionId] = next
    else delete pending[sessionId]
    return { pending }
  })
}

export function updatePendingSwitch(sessionId: string, changes: Partial<PendingSwitch>): void {
  const current = useAgentSwitchStore.getState().pending[sessionId]
  if (current) setPendingSwitch(sessionId, { ...current, ...changes })
}
