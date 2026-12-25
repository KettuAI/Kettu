import { create } from 'zustand'
import type { PendingProviderSwitch } from '@shared/agent-providers'
import type { AgentId, SessionProviderView, SessionView } from '@shared/thread'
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
  /** By session id: a change of model provider, staged for the next message or just made. */
  providers: Record<string, PendingProviderSwitch>
}

export const useAgentSwitchStore = create<AgentSwitchStore>(() => ({ pending: {}, providers: {} }))

export function setPendingSwitch(sessionId: string, next: PendingSwitch | null): void {
  useAgentSwitchStore.setState((s) => {
    const pending = { ...s.pending }
    if (next) pending[sessionId] = next
    else delete pending[sessionId]
    return { pending }
  })
}

export function setProviderSwitch(sessionId: string, next: PendingProviderSwitch | null): void {
  useAgentSwitchStore.setState((s) => {
    if (!next && !(sessionId in s.providers)) return s
    const providers = { ...s.providers }
    if (next) providers[sessionId] = next
    else delete providers[sessionId]
    return { providers }
  })
}

/** The last choice wins: whatever was staged for the session's next message is not sent. */
export function dropStagedSwitch(sessionId: string): void {
  setPendingSwitch(sessionId, null)
  setProviderSwitch(sessionId, null)
}

export function updatePendingSwitch(sessionId: string, changes: Partial<PendingSwitch>): void {
  const current = useAgentSwitchStore.getState().pending[sessionId]
  if (current) setPendingSwitch(sessionId, { ...current, ...changes })
}

function sameProviderView(
  a: SessionProviderView | null | undefined,
  b: SessionProviderView | null | undefined,
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.providerId === b.providerId && a.model === b.model && a.protocol === b.protocol
}

/**
 * Whether the live session already reflects the target agent, role, and model provider staged in
 * `pending` (for example after another window or mobile device executed the handoff).
 */
export function isPendingSwitchSatisfied(
  pending: PendingSwitch,
  session: Pick<SessionView, 'agentId' | 'provider' | 'role'>,
  mustSwitch = false,
): boolean {
  if (mustSwitch) return false
  if (pending.agentId !== session.agentId) return false
  if (pending.role !== undefined) {
    const wantRole = pending.role?.ref ?? null
    const haveRole = session.role?.name ?? null
    if (wantRole !== haveRole) return false
  }
  if (pending.provider !== undefined && !sameProviderView(pending.provider, session.provider)) {
    return false
  }
  return true
}

/**
 * Clears a staged pending switch when the live session already matches its target agent, role,
 * and provider.
 */
export function reconcilePendingSwitch(
  sessionId: string,
  session: Pick<SessionView, 'agentId' | 'provider' | 'role'>,
  mustSwitch = false,
): void {
  const current = useAgentSwitchStore.getState().pending[sessionId]
  if (current && isPendingSwitchSatisfied(current, session, mustSwitch)) {
    setPendingSwitch(sessionId, null)
  }
}
