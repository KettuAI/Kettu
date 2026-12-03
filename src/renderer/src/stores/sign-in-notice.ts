import { create } from 'zustand'
import type { AgentId } from '@shared/thread'
import { readJson, writeJson } from '@renderer/lib/storage'

// Agents whose "needs sign-in" sidebar card was dismissed on this device, stored in localStorage.
// Once an agent signs in again its entry is cleared so a future sign-out notifies again.

const KEY = 'kettu.sign-in-dismissed'

/** How many dismissals are kept; the oldest is forgotten past it. */
const MAX_KEPT = 50

function load(): AgentId[] {
  const kept = readJson<unknown>(KEY, [])
  return Array.isArray(kept)
    ? kept.filter((entry): entry is AgentId => typeof entry === 'string')
    : []
}

export const useSignInNotice = create<{ dismissed: AgentId[] }>()(() => ({ dismissed: load() }))

export function dismissSignIn(agentIds: readonly AgentId[]): void {
  if (agentIds.length === 0) return
  const adding = new Set(agentIds)
  const kept = useSignInNotice.getState().dismissed.filter((id) => !adding.has(id))
  const next = [...kept, ...adding].slice(-MAX_KEPT)
  useSignInNotice.setState({ dismissed: next })
  writeJson(KEY, next)
}

export function clearSignInDismissed(agentIds: readonly AgentId[]): void {
  if (agentIds.length === 0) return
  const clearing = new Set(agentIds)
  const current = useSignInNotice.getState().dismissed
  const next = current.filter((id) => !clearing.has(id))
  if (next.length === current.length) return
  useSignInNotice.setState({ dismissed: next })
  writeJson(KEY, next)
}
